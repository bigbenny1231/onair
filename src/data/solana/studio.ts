/**
 * Studio and Show services on Solana (VITE_DATA=solana), over a StudioPort (studioPort.ts on @onair/sdk), the
 * proof worker's Studio routes (ingest + frame hashing), the agents' screening route and, when configured,
 * the Bridge relay's status route. Every write is a real transaction; nothing here is simulated.
 *
 * Studio requests to the proof worker and the agents are signed by the creator's wallet (signMessage over a
 * JSON message with a domain, action, authority and timestamp), so neither service needs a shared secret in
 * the browser. The routes and message format are documented in services/proof-worker/src/studio.ts and
 * services/agents/src/studio.ts; the Bridge status this reads is GET {relay}/bridges/:feedKey ->
 * { connected, game?, lastEventAt? }.
 */
import { getBase58Decoder } from "@solana/kit";
import { actions, CALL_PHASE, canonicalQuestionText, DISPUTE_STATUS, fromBase, OUTCOME, toBase, toSolEq, VERDICT_STATUS } from "@onair/sdk";
import type { Address } from "@solana/kit";
import type { CreatorDispute, HostCall, LaunchInput, LaunchResult, ShowService, StudioService, StudioState, Unsub } from "../services/contracts";
import type { Coin, CreatorKind, CreatorProfile, Mode, OwnCreator, ProfileInput, ShowPack, Side } from "../types";
import { coins, creators, streams } from "../fixtures";
import { forgetDynamic } from "../dynamic";
import { HANDLE_RE, hueFor, profileToCreator, profileToStream, streamCategory, streamIdFor, validateProfile } from "../creatorProfile";
import { fnv, MIN_BOND_PLAY_PTS } from "../math";
import { deriveSalt, fromBase64, isSealedV3, legacyPackKeyMessage, masterKey, PACK_APP_ID, PACK_BACKUP_DOMAIN, packKeyMessage, packKeyMessageV3, seal, sha256Hex, unseal } from "./packVault";
import { claimHandle, handleHolder, loadOwnCoin, loadProfile, storeOwnCoin, storeProfile, type ProfileStorage } from "./profileStore";
import type { StudioPort } from "./studioPort";
import { BUSY_MESSAGE, isRateLimited, plainError, withBackoff } from "@/lib/rpcErrors";
import { screeningProblems } from "@/lib/screeningCopy";
import { hlsUrlFor } from "@/lib/hls";

export interface StudioDeps {
  port: StudioPort;
  mode: { get(): Mode; subscribe(cb: () => void): Unsub };
  /** Proof worker base (its /studio routes). */
  proofUrl: string;
  /** The proof worker's PROOF_STUDIO_AUDIENCE: signed into every request to it as "aud" so a captured request cannot be replayed at another worker. */
  audience?: string;
  /** Audience signed into the agents service's screen_coin request (AGENTS_STUDIO_AUDIENCE); omitted when unset. */
  agentsAudience?: string;
  /** Indexer base: where the host console publishes a call's question text (signed, POST /v1/questions). */
  indexerUrl?: string;
  /** Agents base (its /studio/screen-coin route); unset = coin launch is refused with a clear message. */
  agentsUrl?: string;
  /** Bridge relay HTTP base; unset = Bridge status comes from the chain only. */
  relayUrl?: string;
  /** Base of the coin metadata uri, `${coinUriBase}/${mint}.json` (the indexer's /v1/coin-meta; the uri is bound on chain; empty by default = no uri). */
  coinUriBase?: string;
  /** Feed keys this build trusts the proof worker to sign frame roots with (VITE_PROOF_FEED_KEYS). With none, the worker must be reached over this origin, https or loopback. */
  feedKeyPins?: string[];
  /** The stable app id in the pack key message (VITE_PACK_APP_ID, default "onair"). Never change it after launch: packs sealed under one id open only with it. */
  packAppId?: string;
  /** Origins an older (v2) pack may have been sealed on besides this page's own (VITE_PACK_ORIGINS, comma separated): preview URLs, www and apex, localhost. */
  packOrigins?: string[];
  fetch?: typeof fetch;
  now?: () => number;
  /** Waits between retries (default setTimeout); tests pass an instant one. */
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  /** The Show Coin for a ticker (the coin catalog, with saved perks); undefined when the app does not know it. */
  coinLookup?: (sym: string) => Coin | undefined;
  /** The app (index.ts) sets this: goLive is refused until the creator has saved a profile. Off by default so the chain-only flows keep their behaviour. */
  requireProfile?: boolean;
}

export const STUDIO_DOMAIN = "onair-studio-v1";
/** Domain of the signed question metadata the indexer accepts (services/indexer/src/api.ts). */
export const QUESTION_META_DOMAIN = "onair-question-meta-v1";
const enc = new TextEncoder();
const hex = (b: ArrayLike<number>) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (h: string) => new Uint8Array((h.match(/../g) ?? []).map((x) => parseInt(x, 16)));
const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const sha = async (...parts: Uint8Array[]) => {
  const buf = new Uint8Array(parts.reduce((a, p) => a + p.length, 0)); let o = 0;
  for (const p of parts) { buf.set(p, o); o += p.length; }
  return new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
};
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const outcomeOf = (s: Side) => (s === "YES" ? OUTCOME.YES : OUTCOME.NO);
const short = (a: string) => (a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);
const errText = plainError;
/** The system program's "account already in use" (a create that finds its account there): the raw text is program error 0x0. */
export const isAlreadyInUse = (e: unknown) => /already in use|AccountAlreadyInUse|11111111111111111111111111111111 failed: (?:custom program error: 0x0\b|invalid instruction data)/i.test(errText(e));
/** onair_proof (wave 1d): a dispute with no panel drawn this long after it opened can be lapsed by anyone. */
const LAPSE_SECS = 6 * 3600;
/** onair_proof dispute_status::LAPSED (wave 1d): the verdict stands and the bond went back. */
const DISPUTE_LAPSED = 3;
/** Smallest real bond a creator can post (SOL). Play's minimum is MIN_BOND_PLAY_PTS points. */
const MIN_BOND_REAL_SOL = 0.1;

/**
 * What a bond can spend: the Wallet part of the balance. The app wallet is counted in the balance too, but a bond is paid from the Wallet,
 * so funds parked in the app wallet must be withdrawn first. Undefined when the balance cannot be read (the transaction then decides).
 */
async function bondFunds(port: StudioPort, owner: string, md: Mode): Promise<{ wallet: bigint; app: bigint } | undefined> {
  try {
    const f = await port.funds?.(owner);
    if (!f) return undefined;
    const app = f.app[md];
    return { wallet: f.total[md] > app ? f.total[md] - app : 0n, app };
  } catch { return undefined; }
}

/** Plain words for a bond the Wallet cannot pay: names the app wallet part when moving it over would cover the bond. */
function bondShortfall(md: Mode, amount: number, f: { wallet: bigint; app: bigint }): string {
  const unit = md === "play" ? "pts" : "SOL";
  const show = (base: bigint) => fromBase(md, base).toLocaleString("en-US", { maximumFractionDigits: md === "play" ? 0 : 4 });
  if (f.wallet + f.app >= toBase(md, amount)) return `You have ${show(f.wallet)} ${unit} in your wallet and ${show(f.app)} ${unit} in the app wallet. Move them to your wallet in Portfolio (Withdraw to wallet), then post the bond.`;
  return `The bond needs ${amount.toLocaleString("en-US")} ${unit}; your wallet has ${show(f.wallet)} ${unit}.`;
}

/** A same-origin path, https, or a loopback address: where a MITM cannot put its own answers in. */
export function trustedChannel(url: string): boolean {
  if (url.startsWith("/") && !url.startsWith("//")) return true;
  try { const u = new URL(url); return u.protocol === "https:" || ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname); } catch { return false; }
}

/** A Studio request body: the exact signed message and its Ed25519 signature (hex). */
export async function signStudio(port: StudioPort, action: string, payload: Record<string, unknown>, nowMs = Date.now(), aud?: string) {
  const authority = port.owner();
  if (!authority) throw new Error("Connect a wallet first");
  const message = JSON.stringify({ domain: STUDIO_DOMAIN, action, ...(aud !== undefined ? { aud } : {}), authority, ts: Math.floor(nowMs / 1000), payload });
  const signature = hex(await port.signMessage(enc.encode(message)));
  return { message, signature };
}

/** The words shown when a service answers busy or cannot be reached. */
export const SERVICE_BUSY = "Busy right now, try again in a few seconds";
/** An HTTP answer that was not ok: `status` lets callers tell "unknown stream key" (404) from a busy service. */
/** The indexer refused a published row (a 4xx other than "taken"): its own words, shown as a warning step instead of silence. */
export class MetaRejected extends Error {}
/** Words the indexer will not take: markup characters, control characters, or too long. Checked before anything is signed or sent. */
export function metaWordsProblem(w: { name?: string; pitch?: string; title?: string }): string | undefined {
  for (const [k, cap] of [["name", 60], ["title", 60], ["pitch", 140]] as const) {
    const v = w[k]; if (v === undefined) continue;
    if (/[<>\u0000-\u001f\u007f]/.test(v)) return `The ${k} can't hold < or > or control characters`;
    if (v.trim().length > cap) return `The ${k} is over ${cap} characters`;
  }
  return undefined;
}
export class HttpFail extends Error { constructor(message: string, readonly status: number) { super(message); } }

/** Sorted keys at every level, no whitespace: the exact bytes both sides hash (contract: POST /v1/creator-meta). */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}
export const CREATOR_META_DOMAIN = "onair-creator-meta-v1";
type MetaKind = "stream" | "coin" | "creator";
const b58 = getBase58Decoder();
/** A hue in degrees (0 to 359) from a word, for the indexer's coin meta. */
const hueDeg = (w: string) => fnv(w) % 360;
const KIND_OF_CATEGORY: Record<string, CreatorKind> = { IRL: "IRL", "Game Shows": "Game show", Gaming: "Game stream" };

/** Pack leaf (no subject: calls do not exist before air): sha256(question_hash | answer | salt). */
export async function packLeaf(qHash: Uint8Array, answer: number, salt: Uint8Array) { return sha(qHash, new Uint8Array([answer]), salt); }
export async function packRoot(leaves: Uint8Array[]) { return sha(...leaves); }

interface StoredPack extends ShowPack { subject: string; tx: string; calls: Record<number, { callId: string; tx: string; revealed?: boolean; ok?: boolean }> }

export function createSolanaStudio(d: StudioDeps): { studio: StudioService; shows: ShowService; refresh(): Promise<void> } {
  const { port, mode } = d;
  const http = d.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const now = d.now ?? (() => Date.now());
  const pollMs = d.pollMs ?? 4000;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const storage = d.storage === undefined ? (typeof localStorage !== "undefined" ? localStorage : null) : d.storage;

  let st: StudioState = {
    live: false, ingestUrl: "", bond: 0, exposure: 0, exposureCap: 0, fees30d: { calls: 0, markets: 0, coin: 0 }, fees30dKnown: { calls: false, markets: false, coin: false },
    source: "chain", registered: false, bridgeStatus: { state: "no-key", via: "chain" },
  };
  const subs = new Set<() => void>();
  const emit = () => subs.forEach((cb) => cb());
  /** The connected creator's profile: its handle (the stream id is me-<handle>) and the wallet whose profile is installed. */
  let ownHandle: string | undefined;
  let profileOwner: string | undefined;
  /** Keeps the own creator's fixture row on the chain figures, so own() reads the same numbers as the state. */
  const patchOwn = () => {
    const c = ownHandle ? creators.find((x) => x.id === streamIdFor(ownHandle!)) : undefined;
    if (!c) return;
    c.bond = st.bond; c.exposure = st.exposure; c.exposureCap = st.exposureCap; c.coin = st.coinSym;
    // the own stream's live video follows its on-chain address (the same HLS URL every viewer derives)
    const sv = streams.find((x) => x.id === streamIdFor(ownHandle!));
    const video = hlsUrlFor(st.streamAddress);
    if (sv && video && sv.video !== video) sv.video = video;
  };
  const set = (p: Partial<StudioState>) => { st = { ...st, ...p }; patchOwn(); emit(); };
  const upsert = <T extends { id: string }>(list: T[], row: T) => { const i = list.findIndex((x) => x.id === row.id); if (i >= 0) list[i] = row; else list.push(row); };
  const removeById = <T extends { id: string }>(list: T[], id: string) => { for (let i = list.length - 1; i >= 0; i--) if (list[i]!.id === id) list.splice(i, 1); };
  /** Puts the profile's creator and stream rows into the catalog fixtures (and takes out the previous handle's), then mirrors it in the state. */
  function installProfile(p: CreatorProfile | undefined) {
    const coin = st.coinSym ? d.coinLookup?.(st.coinSym) : undefined;
    if (ownHandle && (!p || p.handle !== ownHandle)) { removeById(creators, streamIdFor(ownHandle)); removeById(streams, streamIdFor(ownHandle)); }
    if (!p) { ownHandle = undefined; set({ profile: undefined, streamId: undefined }); return; }
    upsert(creators, profileToCreator(p, st.bond, st.exposure, st.exposureCap, coin));
    upsert(streams, profileToStream(p, coin, st.streamAddress));
    forgetDynamic(streamIdFor(p.handle)); // Studio's own rows: the indexer-driven merge must not overwrite them
    ownHandle = p.handle;
    set({ profile: p, streamId: streamIdFor(p.handle) });
  }
  /** Follows the connected wallet: its saved profile (if any) becomes the Studio's creator. */
  function adoptOwner(owner: string | undefined) {
    if (owner === profileOwner) return;
    profileOwner = owner;
    installProfile(owner ? loadProfile(owner, storage as ProfileStorage | null) : undefined);
  }
  /** The proof worker's feed keys per wallet: GET /studio/config?authority= puts the key derived for that wallet first. */
  const workerKeysByOwner = new Map<string, string[]>();
  let streamKey: string | undefined;
  /** The worker's payer and per-call fee (GET /studio/config): a creator without a real bond prepays its calls' frame proofs to it. */
  let feeInfo: { payer: string; callFeeLamports: number; minBondLamports: number } | undefined;
  /** Calls the worker did not register because this creator has no bond and no prepaid credit; they are registered after payFrameFees(). */
  /** ZR5 (M4): the frame-fee payment that was sent and not yet credited, per wallet (browser storage; blocked storage just means no memory of it). */
  const pendingFeeKey = (owner: string) => `onair.studio.pending-fee.v1.${owner}`;
  const readPendingFee = (owner: string): { sig: string; calls: number; at: number } | undefined => {
    try {
      const raw = storage?.getItem(pendingFeeKey(owner));
      if (!raw) return undefined;
      const v = JSON.parse(raw) as { sig?: unknown; calls?: unknown; at?: unknown };
      return typeof v.sig === "string" && v.sig && Number.isSafeInteger(v.calls) && (v.calls as number) > 0 ? { sig: v.sig, calls: v.calls as number, at: Number(v.at) || 0 } : undefined;
    } catch { return undefined; }
  };
  const writePendingFee = (owner: string, v: { sig: string; calls: number; at: number } | null) => {
    try { storage?.setItem(pendingFeeKey(owner), v ? JSON.stringify(v) : ""); } catch { /* storage blocked: the payment is still reported with its signature */ }
  };
  const unfunded = new Map<string, { openAt: number; lockAt: number; watchEndsAt: number }>();

  async function json<T>(url: string, init?: RequestInit): Promise<T> {
    let r: Response;
    try { r = await http(url, init); } catch { throw new HttpFail(SERVICE_BUSY, 0); }
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      const said = (body as { error?: string }).error;
      // A busy or unreachable service (and the proxy's own 5xx pages) get plain words; a 503 that says why (screener busy, store full) keeps its reason.
      if (r.status === 429 || r.status === 502 || r.status === 504 || (r.status === 503 && !said)) throw new HttpFail(SERVICE_BUSY, r.status);
      throw new HttpFail(said ?? `The service answered an error (${r.status})`, r.status);
    }
    return body as T;
  }
  const post = <T>(url: string, body: unknown) => json<T>(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  async function ensureOwner() { return port.owner() ?? (await port.connect()); }

  // ------------------------------------------------------------------ creator meta (the indexer's catalog rows)
  /** What the indexer already holds, by `${kind}:${address}`: the sha256 of the meta that was accepted, so an unchanged row is never re-signed. */
  const metaSent = new Map<string, string>();
  const metaTried = new Map<string, number>();
  const metaTaken = (kind: MetaKind) => (kind === "coin" ? "That ticker is taken" : "That handle is taken");
  /**
   * Publishes one off-chain row (stream title and slug, coin name and pitch, creator name and handle) to the indexer, signed by the wallet
   * (POST /v1/creator-meta). Without it the creator's stream and coin exist on chain but nobody can find them. Retries once on a network error.
   * Throws plain words only when the name is taken by another wallet (409); any other failure returns false (it is tried again at the next step).
   */
  async function publishMeta(kind: MetaKind, address: string, meta: Record<string, unknown>, force = false): Promise<boolean> {
    if (!d.indexerUrl) return false;
    const authority = port.owner(); if (!authority || !address) return false;
    const bad = metaWordsProblem(meta as { name?: string; pitch?: string; title?: string });
    if (bad) throw new MetaRejected(bad);
    const digest = await sha256Hex(enc.encode(canonicalJson(meta)));
    const key = `${kind}:${address}`;
    if (metaSent.get(key) === digest) return true;
    // The same words are already being sent again in the background, under a fresh signature: no second wallet prompt.
    if (metaResendDigest.get(key) === digest && metaResend.has(key)) return false;
    const last = metaTried.get(key);
    if (!force && last !== undefined && now() - last < 20_000) return false;
    metaTried.set(key, now());
    // Newer words for this row: an older background resend stops, so it can never land after them and put the old words back.
    metaResend.delete(key); metaResendDigest.delete(key);
    const ts = Math.floor(now() / 1000);
    let sig: string;
    try { sig = b58.decode(await port.signMessage(enc.encode(`${CREATOR_META_DOMAIN}\n${kind}\n${address}\n${digest}\n${ts}`))); } catch { return false; }
    const url = `${d.indexerUrl.replace(/\/$/, "")}/v1/creator-meta`;
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind, address, authority, meta, ts, sig }) };
    let r: Response | undefined;
    for (let i = 0; i < 2 && !r; i++) {
      try { r = await http(url, init); } catch { if (i === 0) await sleep(1500); }
    }
    if (r?.status === 409) throw new Error(metaTaken(kind));
    if (r?.ok) { metaSent.set(key, digest); return true; }
    // Not there yet: no answer, a 404 (the account is not on chain, or not indexed yet, as for a new creator before registration lands), a busy
    // indexer, or a stream slug before its creator row. The same signed body is sent again in the background while its signature is fresh,
    // so the row lands as soon as the indexer catches up, with no second wallet prompt.
    if (!r || (await metaWaitsOn(kind, r))) { resendLater(key, digest, url, init, ts); return false; }
    if (r.status >= 400 && r.status < 500 && r.status !== 429) {
      const why = ((await r.json().catch(() => undefined)) as { error?: string } | undefined)?.error;
      throw new MetaRejected(`The list refused the words${why ? `: ${why}` : ""}`);
    }
    return false;
  }
  /** Answers that mean "not yet", not "no". A stream's me- slug is refused (403) until its creator row is in, which may still be on its way. */
  const metaWaits = (kind: MetaKind, status: number) => status === 404 || status === 429 || status >= 500 || (kind === "stream" && status === 403);
  /** As metaWaits, but a stream's 403 only waits when it is the "publish your profile first" one; a house channel or another wallet's stream is a real no. */
  const metaWaitsOn = async (kind: MetaKind, r: Response) => {
    if (!metaWaits(kind, r.status)) return false;
    if (kind !== "stream" || r.status !== 403) return true;
    const why = ((await r.clone().json().catch(() => undefined)) as { error?: string } | undefined)?.error ?? "";
    return /publish your profile first/i.test(why);
  };
  /** One background resend per row; a newer publish of the same row replaces it. The indexer takes a signed body for 300 s; this stops at 270 s. */
  const metaResend = new Map<string, number>();
  const metaResendDigest = new Map<string, string>();
  let metaRuns = 0;
  function resendLater(key: string, digest: string, url: string, init: RequestInit, ts: number) {
    const run = ++metaRuns; metaResend.set(key, run); metaResendDigest.set(key, digest);
    void (async () => {
      for (let i = 0; i < 45 && metaResend.get(key) === run && now() / 1000 - ts < 270; i++) {
        await sleep(6000);
        if (metaResend.get(key) !== run || metaSent.get(key) === digest) return;
        let r: Response | undefined;
        try { r = await http(url, init); } catch { /* sent again on the next turn */ }
        if (metaResend.get(key) !== run) return; // newer words took over while this one was on its way
        if (r?.ok) { metaSent.set(key, digest); metaTried.delete(key); metaResend.delete(key); return; }
        if (r && !(await metaWaitsOn(key.split(":")[0] as MetaKind, r))) break;
      }
      if (metaResend.get(key) === run) { metaResend.delete(key); metaTried.delete(key); }
    })();
  }
  const metaOf = (p: CreatorProfile) => ({ name: p.name, handle: p.handle, ...(p.avatar && /^[A-Za-z0-9_-]{1,32}$/.test(p.avatar) ? { avatar: p.avatar } : {}) });
  const streamMetaOf = (p: CreatorProfile) => ({ slug: streamIdFor(p.handle), title: `${p.name} live`.slice(0, 60), category: streamCategory(p.kind) });
  /** The creator row and the stream row (when the stream exists) for the saved profile. `strict` lets a taken handle throw (a profile save). */
  async function syncMeta(strict: boolean, force = false) {
    const p = st.profile; const owner = port.owner();
    if (!p || !owner || !d.indexerUrl) return;
    const run = async (f: () => Promise<boolean>) => { try { await f(); } catch (e) { if (strict) throw e; } };
    const addr = await port.creatorAddress?.(owner).catch(() => undefined);
    if (addr) await run(() => publishMeta("creator", addr, metaOf(p), force));
    if (st.streamAddress) await run(() => publishMeta("stream", st.streamAddress!, streamMetaOf(p), force));
  }

  /** Puts the connected creator's own Show Coin into the catalog at once (the way the sample build does), so the Studio shows it without waiting for the indexer. */
  function ensureOwnCoin(_owner: string, c: { sym: string; name: string; pitch: string }) {
    if (coins.some((x) => x.sym === c.sym)) return;
    const creatorId = ownHandle ? streamIdFor(ownHandle) : "";
    const coin: Coin = {
      // No placeholder figures: supply and the graduation point come from the pool once the data layer reads it, holders from the indexer.
      sym: c.sym, name: c.name, creatorId, pitch: c.pitch, hue: st.profile?.hue ?? "#888888", supply: 0, maxSupply: 0, holders: 0, change24h: 0, known: { supply: false, holders: false, change24h: false },
      perks: [], // the creator adds perk levels in Studio; none are made up for them
      votes: [], topHolders: [],
    };
    coins.push(coin);
    forgetDynamic(undefined, c.sym);
    const stream = ownHandle ? streams.find((x) => x.id === streamIdFor(ownHandle!)) : undefined;
    if (stream) stream.coin = c.sym;
    patchOwn();
  }

  /** The creator's coin: once found it never changes (one per creator), so it is kept; while there is none the chain is asked at most every 30 s. */
  const coinCache = new Map<string, { at: number; coin?: NonNullable<Awaited<ReturnType<StudioPort["coinOf"]>>> }>();
  async function coinOfCached(owner: string, fresh = false) {
    const hit = coinCache.get(owner);
    if (hit?.coin) return hit.coin;
    if (!fresh && hit && now() - hit.at < 30_000) return undefined;
    coinCache.set(owner, { at: now() });
    const coin = await port.coinOf(owner);
    coinCache.set(owner, { at: now(), ...(coin ? { coin } : {}) });
    return coin;
  }

  /** A wallet with no saved profile on this browser (the Play burner returns after a reload, or another device): the indexer's creator row has its name and handle. Tried once per wallet, again after a minute if the indexer was unreachable. */
  const hydrated = new Map<string, number>();
  async function hydrateProfile(owner: string) {
    if (!d.indexerUrl || st.profile) return;
    const at = hydrated.get(owner);
    if (at !== undefined && (at === 0 || now() - at < 60_000)) return;
    hydrated.set(owner, now());
    try {
      const addr = await port.creatorAddress?.(owner);
      if (!addr) { hydrated.set(owner, 0); return; }
      const base = d.indexerUrl.replace(/\/$/, "");
      const r = await http(`${base}/v1/creators/${addr}`);
      if (r.status === 404) { hydrated.set(owner, 0); return; }
      if (!r.ok) return;
      const j = (await r.json().catch(() => ({}))) as { authority?: string; name?: string; handle?: string; avatar?: string };
      hydrated.set(owner, 0);
      // the indexer shows a handle with a leading "@"; the profile keeps it bare
      if (typeof j.handle === "string") j.handle = j.handle.replace(/^@/, "");
      if (j.authority !== owner || typeof j.handle !== "string" || !HANDLE_RE.test(j.handle) || typeof j.name !== "string" || j.name.trim().length < 2) return;
      if (port.owner() !== owner || st.profile) return;
      let kind: CreatorKind = "IRL";
      const sa = st.streamAddress;
      if (sa) {
        const sr = await http(`${base}/v1/streams/${sa}`).catch(() => undefined);
        const sj = sr?.ok ? ((await sr.json().catch(() => ({}))) as { category?: string }) : undefined;
        kind = (sj?.category && KIND_OF_CATEGORY[sj.category]) || kind;
      }
      const p: CreatorProfile = { name: j.name.trim().slice(0, 32), handle: j.handle, kind, hue: hueFor(j.handle), wallet: owner, createdAt: now() };
      try { storeProfile(owner, p, storage as ProfileStorage | null); claimHandle(j.handle, owner, storage as ProfileStorage | null); } catch { /* storage blocked: the profile still shows this visit */ }
      installProfile(p);
    } catch { /* indexer unreachable: tried again in a minute */ }
  }

  /**
   * Posts open_call to the proof worker. A creator without a real bond is not covered by the worker's payer (`credit_required`): the call is kept in
   * `unfunded` and the host console offers to prepay its frame fee (payFrameFees), instead of the call silently having no frame proof.
   */
  async function postOpenCall(callId: string, window: { openAt: number; lockAt: number; watchEndsAt: number }) {
    if (!streamKey) return;
    try {
      await post(`${d.proofUrl}/studio/calls`, await signStudio(port, "open_call", { streamKey, callId, ...window }, now(), d.audience));
      unfunded.delete(callId);
    } catch (e) {
      if (/credit_required/.test(errText(e))) { unfunded.set(callId, window); void (port.owner() ? workerConfig(port.owner()!) : Promise.resolve([])).catch(() => undefined).then(() => showEmit()); showEmit(); }
    }
  }
  /** Tell the proof worker about a call on the creator's session so its frames are hashed and rooted (best effort: the call itself is already on chain). */
  async function registerWithWorker(callId: string) {
    if (!streamKey) return;
    const c = await port.call(callId);
    if (c) await postOpenCall(callId, { openAt: c.openedAt * 1000, lockAt: c.lockAt * 1000, watchEndsAt: c.watchEndsAt * 1000 });
  }

  /**
   * Publish a call's question text (and a Bridge template and params when the question has them) to the indexer, signed by the
   * creator's wallet. The relay hands a creator's call to their Bridge only once the indexer has it. The indexer answers 409
   * until it has indexed the call, so this retries a few times; failures are not shown (the call itself is already on chain).
   */
  async function publishQuestion(stream: string, q: { q: string; template?: string; params?: Record<string, unknown> }) {
    if (!d.indexerUrl) return false;
    const authority = port.owner(); if (!authority) return false;
    const message = JSON.stringify({ domain: QUESTION_META_DOMAIN, authority, stream, questionHash: hex(await actions.proof.questionHash(q.q)), text: q.q, ...(q.template ? { template: q.template } : {}), ...(q.params ? { params: q.params } : {}), ts: Math.floor(now() / 1000) });
    const body = JSON.stringify({ message, signature: hex(await port.signMessage(enc.encode(message))) });
    for (let i = 0; i < 6; i++) {
      const r = await http(`${d.indexerUrl.replace(/\/$/, "")}/v1/questions`, { method: "POST", headers: { "content-type": "application/json" }, body });
      if (r.status !== 409) return r.ok;
      await new Promise((res) => setTimeout(res, 1500));
    }
    return false;
  }
  /**
   * Publish a fund title or a vote question to the agents' public text store (POST /studio/text, signed by the wallet): the chain keeps only
   * its sha256, and every viewer reads the words back from GET /text/:hash. Throws when it is not stored, so the launch stops BEFORE any
   * transaction (a challenge nobody can read is not worth the fee).
   */
  async function publishText(text: string) {
    if (!d.agentsUrl) throw new Error("Challenges and holder votes publish their wording through the agents service (set VITE_AGENTS_URL). Nothing was opened.");
    try { await post(`${d.agentsUrl.replace(/\/$/, "")}/studio/text`, await signStudio(port, "publish_text", { text }, now(), d.agentsAudience)); }
    catch (e) { throw new Error(`The wording could not be published (${errText(e)}). Nothing was opened.`); }
  }
  /**
   * Which worker answer may become this wallet's feed key on chain (RT-E-12): a key from a worker this build trusts, not from whatever answered /studio/config.
   * - Static key (the worker's own, keys[0] when it has no per-creator keys, or any later key): must be in the pins, or, with no pins, the channel must be trusted.
   * - Derived key (keys[0] of GET /studio/config?authority=, different for every wallet, so it can never be pinned): with pins configured it is accepted only
   *   when the static keys the same answer lists after it include a pinned one AND the channel is trusted (https, same origin or loopback). That is what a
   *   pin proves today: this is the worker we configured. A man in the middle on https cannot answer; without trust in the channel nothing is accepted.
   *   With no pins the channel check alone applies, as before.
   */
  function acceptableFeedKey(keys: string[]): boolean {
    const pins = d.feedKeyPins?.filter(Boolean) ?? [];
    if (!pins.length) return trustedChannel(d.proofUrl);
    if (pins.includes(keys[0]!)) return true;
    return trustedChannel(d.proofUrl) && keys.slice(1).some((k) => pins.includes(k));
  }
  /** Registers this wallet as a creator on chain with the proof worker's feed key for it. */
  async function registerFromWorker(owner: string) {
    const keys = await workerConfig(owner).catch((e) => { throw new Error(`The proof worker is not reachable (${errText(e)})`); });
    if (!keys[0]) throw new Error("The proof worker has no feed key configured");
    if (!acceptableFeedKey(keys)) throw new Error(d.feedKeyPins?.some(Boolean) ? "The proof worker's feed key is not one this app trusts. Nothing was registered." : "The proof worker is not reached over a trusted connection (use https, or pin its feed key). Nothing was registered.");
    await port.registerCreator(keys[0]);
  }
  /** A repeat of registration must not fail: if the Creator account exists now (an earlier send landed, a double tap) carry on. */
  async function ensureCreator(owner: string) {
    const have = await port.creator(owner);
    if (have) return have;
    try { await registerFromWorker(owner); } catch (e) {
      if (!isAlreadyInUse(e)) throw e;
      // "already in use": either this wallet's Creator account (fine) or the feed key's claim, which belongs to another creator
      let c = await port.creator(owner).catch(() => undefined);
      if (!c) { await sleep(1500); c = await port.creator(owner).catch(() => undefined); }
      if (c) return c;
      throw new Error("This wallet could not be registered as a creator because its game key is already taken. Reload the page and try again; if it keeps happening, tell the team.");
    }
    return port.creator(owner).catch(() => undefined);
  }
  /** POST /studio/streams answer (MediaMTX adds whipToken, hlsUrl and the OBS fields). */
  type StartStreamAnswer = { streamKey: string; ingestUrl: string; whipUrl?: string; whipToken?: string; hlsUrl?: string; obs?: { server: string; streamKey: string }; kind: "livekit" | "rtmp" | "mediamtx" };
  function ingestOf(r: StartStreamAnswer, frameRoots: boolean): NonNullable<StudioState["ingest"]> {
    return {
      kind: r.kind, whipUrl: r.whipUrl, ...(r.whipUrl ? { whip: true } : st.ingest?.whip ? { whip: true } : {}),
      ...(r.whipToken ? { whipToken: r.whipToken } : {}), ...(r.hlsUrl ? { hlsUrl: r.hlsUrl } : {}), ...(r.obs ? { obs: r.obs } : {}),
      proof: "running", frameRoots,
    };
  }
  async function workerConfig(owner: string) {
    let keys = workerKeysByOwner.get(owner);
    if (!keys) {
      const c = await withBackoff(() => json<{ feedKeys: string[]; ingest: "livekit" | "rtmp" | "mediamtx"; whip?: boolean; payer?: string; callFeeLamports?: number; minBondLamports?: number }>(`${d.proofUrl}/studio/config?authority=${encodeURIComponent(owner)}`));
      keys = c.feedKeys;
      workerKeysByOwner.set(owner, keys);
      // What the worker takes video over is known before going live: an RTMP-only worker has no phone camera path (no WHIP).
      if (!st.ingest && (c.ingest === "livekit" || c.ingest === "rtmp" || c.ingest === "mediamtx")) set({ ingest: { kind: c.ingest, ...(c.whip ? { whip: true } : {}), proof: "off" } });
      if (c.payer) feeInfo = { payer: c.payer, callFeeLamports: Number(c.callFeeLamports ?? 0), minBondLamports: Number(c.minBondLamports ?? 0) };
    }
    return keys;
  }

  async function bridgeStatus(owner: string, feedKey: string | undefined): Promise<StudioState["bridgeStatus"]> {
    const keys = workerKeysByOwner.get(owner) ?? [];
    if (!feedKey || keys.includes(feedKey)) return { state: "no-key", via: "chain" };
    if (!d.relayUrl) return { state: "key-on-chain", via: "chain" };
    try {
      const r = await json<{ connected: boolean; game?: string; lastEventAt?: number }>(`${d.relayUrl}/bridges/${feedKey}`);
      return { state: r.connected ? "connected" : "offline", via: "relay", game: r.game, lastEventAt: r.lastEventAt };
    } catch { return { state: "key-on-chain", via: "chain" }; }
  }

  async function refresh() {
    adoptOwner(port.owner());
    const owner = port.owner(); if (!owner) return;
    const md = mode.get();
    const [c, params, stream] = await Promise.all([port.creator(owner), port.coreParams(), port.stream(owner, md)]);
    await workerConfig(owner).catch(() => undefined);
    if (stream?.address && stream.address !== st.streamAddress) set({ streamAddress: stream.address });
    if (!st.profile) await hydrateProfile(owner);
    const found = await coinOfCached(owner).catch(() => undefined);
    const coinSym = found?.symbol ?? st.coinSym;
    // A coin the chain has but this page's catalog does not (a reload before the indexer lists it): shown from what this browser remembers of its words.
    if (found?.symbol && !coins.some((x) => x.sym === found.symbol)) { const mine = loadOwnCoin(owner, storage as ProfileStorage | null); ensureOwnCoin(owner, { sym: found.symbol, name: mine?.sym === found.symbol ? mine.name : found.symbol, pitch: mine?.sym === found.symbol ? mine.pitch : "" }); }
    if (!c) { set({ coinSym, registered: false, bond: 0, exposure: 0, exposureCap: 0, slashed: 0, bondMode: md, streamAddress: stream?.address, bridgeStatus: { state: "no-key", via: "chain" } }); return; }
    const bond = toSolEq(md, c.bond[md]);
    const exposure = toSolEq(md, c.exposure[md]);
    const capBps = params?.exposureCapBps ?? 8000;
    const cooldownEndsAt = (c.lastExposureAt + (params?.bondCooldown ?? 0)) * 1000;
    const free = c.exposure[md] === 0n && c.disputesOpen === 0 && now() >= cooldownEndsAt;
    set({
      coinSym, registered: true, bondMode: md, bond, exposure, exposureCap: (bond * capBps) / 10_000, slashed: toSolEq(md, c.slashed[md]), cooldownEndsAt, disputesOpen: c.disputesOpen,
      withdrawable: free ? bond : 0, feedKey: c.feedKey, streamAddress: stream?.address, bridgeStatus: await bridgeStatus(owner, c.feedKey),
      ingest: st.ingest ? { ...st.ingest, frameRoots: (workerKeysByOwner.get(owner) ?? []).includes(c.feedKey) } : st.ingest,
    });
  }
  const quietRefresh = () => { void refresh().catch(() => undefined); void refreshFees().catch(() => undefined); };

  /**
   * The creator's call fees over 30 days, from the indexer's GET /v1/streams/:addr/creator-fees (creator_fee summed over this stream's CallSettled
   * events since then, at the stream's mode). Markets and coin fees have no indexed per-creator source, so they stay unknown (the Earnings page
   * leaves them out). When the route fails the call fees are unknown too ("—"), never a partial sum. Read at most once a minute per stream and mode.
   */
  let feesRead = { key: "", at: 0 };
  /** The stream and mode the shown call fees were read for ("" = none shown). */
  let feesKey = "";
  async function refreshFees() {
    const owner = port.owner(); if (!owner || !d.indexerUrl) return;
    const md = mode.get();
    const stream = st.streamAddress; if (!stream) return;
    const key = `${stream}:${md}`;
    if (feesRead.key === key && now() - feesRead.at < 60_000) return;
    feesRead = { key, at: now() };
    // Another mode or stream than the figure on screen: it is not this one's, so it goes before the read (no Play fee shown as Real).
    if (feesKey && feesKey !== key) { feesKey = ""; set({ fees30d: { calls: 0, markets: 0, coin: 0 }, fees30dKnown: { calls: false, markets: false, coin: false } }); }
    const base = d.indexerUrl.replace(/\/+$/, "");
    const since = Math.floor(now() - 30 * 86_400_000);
    let r: { fee?: unknown; mode?: unknown; stream?: unknown } | undefined;
    try { const res = await http(`${base}/v1/streams/${stream}/creator-fees?since=${since}`); r = res.ok ? ((await res.json()) as typeof r) : undefined; } catch { r = undefined; }
    if (mode.get() !== md || st.streamAddress !== stream) return;
    const fee = Number(r?.fee);
    const ok = !!r && r.stream === stream && (r.mode === undefined || r.mode === md) && Number.isFinite(fee) && fee >= 0;
    // A failed read keeps the last figure read for this same stream and mode; anything else (another mode's or stream's figure) is unknown, not 0.
    if (!ok) { if (feesKey !== key) { feesKey = ""; set({ fees30d: { calls: 0, markets: 0, coin: 0 }, fees30dKnown: { calls: false, markets: false, coin: false } }); } return; }
    feesKey = key;
    set({ fees30d: { calls: fee, markets: 0, coin: 0 }, fees30dKnown: { calls: true, markets: false, coin: false } });
  }

  // Poll while someone watches: Bridge status, encoder frames, bond cooldown.
  let timer: ReturnType<typeof setInterval> | undefined;
  async function tick() {
    quietRefresh();
    if (streamKey) {
      try {
        const s = await json<{ running: boolean; frames: number; lastFrameAt: number | null; blockedBy?: unknown }>(`${d.proofUrl}/studio/streams/${streamKey}`);
        const live = s.running && s.lastFrameAt !== null && now() - s.lastFrameAt < 15_000;
        if (live !== st.live) set({ live });
        // one encoder at a time: the worker says for 30 s which one held the stream when the other was refused
        const blocked = s.blockedBy === "obs" || s.blockedBy === "phone" ? s.blockedBy : undefined;
        if (blocked !== st.encoderBlockedBy) set({ encoderBlockedBy: blocked });
      } catch (e) {
        // The worker no longer knows this key (it restarted, or closed an idle session): the session is over, so the page stops showing "on air".
        if (e instanceof HttpFail && e.status === 404) {
          streamKey = undefined;
          set({ live: false, streamKey: undefined, ingest: st.ingest ? { ...st.ingest, proof: "off" } : undefined });
        }
      }
    }
  }
  const watch = () => { if (!timer && subs.size) timer = setInterval(() => void tick(), pollMs); };
  mode.subscribe(quietRefresh);
  adoptOwner(port.owner());
  port.onOwner(() => { adoptOwner(port.owner()); quietRefresh(); });

  const studio: StudioService = {
    state: () => st,
    profile: () => st.profile,
    async saveProfile(input: ProfileInput): Promise<CreatorProfile> {
      const owner = await ensureOwner();
      const v = validateProfile(input);
      if (!v.ok) throw new Error(`${Object.entries(v.errors).map(([k, e]) => `${k}: ${e}`).join("; ")}`);
      const handle = input.handle;
      adoptOwner(owner);
      if (creators.some((c) => c.handle === handle && c.id !== streamIdFor(handle))) throw new Error(`@${handle} is taken`);
      const holder = handleHolder(handle, storage as ProfileStorage | null);
      if (holder && holder !== owner) throw new Error(`@${handle} is taken`);
      const prev = st.profile;
      const p: CreatorProfile = {
        name: input.name.trim(), handle, kind: input.kind, hue: hueFor(handle), ...(input.avatar ? { avatar: input.avatar } : {}),
        wallet: owner, createdAt: prev?.createdAt ?? now(),
      };
      // The indexer keeps the first claim on a handle: a taken one stops here, before anything is saved. Other failures are retried at the next step.
      if (d.indexerUrl) {
        const addr = await port.creatorAddress?.(owner).catch(() => undefined);
        // Only a real refusal stops the save: a handle another wallet holds (409) or words the list will not take. A new creator's account
        // is not on chain yet (404), so the row is sent again once registration lands (postBond / goLive).
        if (addr) {
          try { await publishMeta("creator", addr, metaOf(p), true); } catch (e) {
            if (e instanceof MetaRejected) throw e;
            throw new Error(`@${handle} is taken. Try a different handle.`);
          }
        }
      }
      storeProfile(owner, p, storage as ProfileStorage | null);
      claimHandle(handle, owner, storage as ProfileStorage | null, prev && prev.handle !== handle ? prev.handle : undefined);
      installProfile(p);
      await syncMeta(false).catch(() => undefined);
      return p;
    },
    own(): OwnCreator | undefined {
      if (!st.profile || !ownHandle) return undefined;
      const creator = creators.find((c) => c.id === streamIdFor(ownHandle!));
      const stream = streams.find((s) => s.id === streamIdFor(ownHandle!));
      if (!creator || !stream) return undefined;
      return { creator, stream, coin: st.coinSym ? d.coinLookup?.(st.coinSym) : undefined };
    },
    subscribe(cb) { subs.add(cb); quietRefresh(); watch(); return () => { subs.delete(cb); if (!subs.size && timer) { clearInterval(timer); timer = undefined; } }; },

    async goLive(opts) {
      const owner = await ensureOwner();
      adoptOwner(owner);
      if (d.requireProfile && !st.profile) throw new Error("Create your creator profile first");
      const md = mode.get();
      const keys = await workerConfig(owner).catch((e) => { throw new Error(`The proof worker is not reachable (${errText(e)})`); });
      const account = await ensureCreator(owner);
      let stream = (await port.stream(owner, md))?.address;
      if (!stream) stream = (await port.createStream(md)).stream;
      set({ streamAddress: stream });
      // The creator and stream rows are published once the accounts exist on chain (best effort; the video does not wait for them).
      await syncMeta(false, true).catch(() => undefined);
      const r = await post<StartStreamAnswer>(`${d.proofUrl}/studio/streams`, await signStudio(port, "start_stream", { stream, mode: md, ...(opts?.allowScreenShare ? { allowScreenShare: true } : {}) }, now(), d.audience));
      streamKey = r.streamKey;
      set({ streamKey: r.streamKey, ingestUrl: r.ingestUrl, streamAddress: stream, live: false, ingest: ingestOf(r, keys.includes(account?.feedKey ?? "")) });
      await refresh().catch(() => undefined);
      return { ingestUrl: r.ingestUrl, streamKey: r.streamKey };
    },
    async endLive() {
      const key = streamKey;
      try {
        if (key) {
          // A worker that restarted (or closed an idle session) no longer knows the key: the stream is already stopped, so ending it must not fail.
          try { await post(`${d.proofUrl}/studio/streams/stop`, await signStudio(port, "stop_stream", { streamKey: key }, now(), d.audience)); }
          catch (e) {
            if (/unknown stream key/i.test((e as Error).message)) return;
            // Any other failure (the worker restarting answers 502 for a while): the page still goes off air, and the worker's idle sweep ends
            // the session it may still hold. The caller shows this message.
            throw new Error(`You're off air here, but the proof worker didn't confirm the stop (${errText(e)}). It closes the session by itself within a few minutes.`);
          }
        }
      } finally {
        // Always: a stuck key would keep the page "on air" and send open calls to a session that is gone.
        if (streamKey === key) streamKey = undefined;
        set({ live: false, streamKey: undefined, ingest: st.ingest ? { ...st.ingest, proof: "off", whipUrl: undefined, whipToken: undefined, obs: undefined } : undefined });
      }
    },
    async connectGame({ game, key }) {
      const k = (key ?? "").trim();
      if (!B58.test(k)) throw new Error("Paste the public key the Bridge shows (npm run bridge -- pubkey)");
      const owner = await ensureOwner();
      const c = await port.creator(owner);
      if (c?.feedKey === k) { set({ bridge: { game, key: k, at: now() } }); return { key: k }; }
      if (c) await port.setFeedKey(k); else await port.registerCreator(k);
      set({ bridge: { game, key: k, at: now() } });
      await refresh();
      return { key: k };
    },
    async postBond({ amount, mode: md }) {
      // Refused before any wallet prompt or transaction: the Play minimum is 1,000 pts (10 SOL-equivalent), the Real minimum 0.1 SOL.
      if (md === "play" && amount < MIN_BOND_PLAY_PTS) throw new Error(`Bond must be at least ${MIN_BOND_PLAY_PTS.toLocaleString("en-US")} pts`);
      if (md !== "play" && amount < MIN_BOND_REAL_SOL) throw new Error(`Bond must be at least ${MIN_BOND_REAL_SOL} SOL`);
      const owner = await ensureOwner();
      // Checked before anything is sent: a short Wallet fails here with the reason, not in the chain's own words.
      const funds = await bondFunds(port, owner, md);
      if (funds && funds.wallet < toBase(md, amount)) throw new Error(bondShortfall(md, amount, funds));
      if (!st.registered) await ensureCreator(owner);
      const tx = await port.postBond({ amount: toBase(md, amount), mode: md }).catch(async (e: unknown) => {
        if (!/insufficient funds/i.test((e as Error)?.message ?? "")) throw e;
        // The chain refused the funds: say what the Wallet holds now, in the same words as the check above.
        const now = await bondFunds(port, owner, md);
        throw new Error(now && now.wallet < toBase(md, amount) ? bondShortfall(md, amount, now) : "This wallet is short on funds for the bond and its network fee. Top it up, then post the bond.");
      });
      await refresh();
      // Forced: the profile was usually saved seconds ago, and its row could not land before the creator account existed.
      await syncMeta(false, true).catch(() => undefined);
      return { tx: tx.signature };
    },
    async withdrawBond({ amount, mode: md }) {
      const owner = await ensureOwner();
      const c = await port.creator(owner);
      if (!c) throw new Error("No bond posted yet");
      if (c.exposure[md] > 0n) throw new Error("Markets on your stream still count against this bond");
      if (c.disputesOpen > 0) throw new Error("A dispute is open against you; the bond stays until it is ruled");
      const ready = (c.lastExposureAt + ((await port.coreParams())?.bondCooldown ?? 0)) * 1000;
      if (now() < ready) throw new Error(`Cooldown: withdrawals open in ${Math.ceil((ready - now()) / 60_000)} min`);
      const base = toBase(md, amount);
      if (base > c.bond[md]) throw new Error("That is more than your bond");
      const tx = await port.withdrawBond({ amount: base, mode: md });
      await refresh();
      return { tx: tx.signature };
    },
    async *launchCoin({ sym, name, pitch, mode: md }) {
      if (!d.agentsUrl) throw new Error("Coin launch needs the screening service (set VITE_AGENTS_URL)");
      const wordsBad = metaWordsProblem({ name, pitch }); if (wordsBad) throw new Error(wordsBad);
      const owner = await ensureOwner();
      const c = await port.creator(owner);
      if (!c || c.bond[md] === 0n) throw new Error("Post a bond first: screening checks it");
      // One creator, one coin. The check reads every coin account, so it is retried on a busy network and says so in plain words if it still cannot answer.
      const existing = await coinOfCached(owner, true).catch((e) => { throw new Error(isRateLimited(e) ? BUSY_MESSAGE : "Couldn't check whether you already have a Show Coin. Try again in a few seconds."); });
      if (existing) throw new Error("You already have a Show Coin (one per creator)");
      yield { step: "Creator bond checked", ok: true };
      const mint = await port.newMint();
      // The indexer serves the coin's metadata at <base>/<mint>.json (GET /v1/coin-meta, built from the screened name and symbol and the pitch published below).
      const uri = d.coinUriBase ? `${d.coinUriBase.replace(/\/+$/, "")}/${mint.address}.json` : "";
      // The fresh mint key signs the very same request: the screening is keyed by the mint address, and only whoever holds its key may claim it (RT-C-4).
      const signedReq = await signStudio(port, "screen_coin", { mint: mint.address, name, symbol: sym, uri, description: pitch, mode: md }, now(), d.agentsAudience);
      const mintSignature = hex(await port.signWithMint(mint, enc.encode(signedReq.message)));
      const r = await post<{ status: "passed" | "failed" | "held"; checks: { id: string; pass: boolean; detail?: string }[]; signer?: string; tx?: string; reasons?: string[]; contentHash?: string; heldReason?: string | null }>(
        `${d.agentsUrl}/studio/screen-coin`, { ...signedReq, mintSignature },
      );
      // heldReason is short plain text the screener already sanitized; it is shown as is.
      set({ screening: { status: r.status, checks: r.checks, signer: r.signer, tx: r.tx, heldReason: r.heldReason || undefined } });
      if (r.status === "failed") throw new Error(`${screeningProblems(r.checks) || (r.reasons ?? []).join(". ") || "Screening said no. See the checks"}.`);
      if (r.status === "held") throw new Error(r.heldReason ? `Screening couldn't finish: ${r.heldReason}. Nothing was launched; try again in a minute.` : "Screening is holding this coin for review; nothing was launched");
      if (!r.tx) throw new Error("Screening passed, but its on-chain record didn't save. Nothing was launched; try again in a minute.");
      yield { step: "Name and ticker screened", ok: true };
      yield { step: `Screening attested on chain by ${short(r.signer ?? "")}`, ok: true };
      // P3-07 / P6-09: register_coin repeats the digest the screener attested (sha256 of the metadata and image bytes it judged).
      if (!r.contentHash || !/^[0-9a-f]{64}$/.test(r.contentHash)) throw new Error("Screening did not return the content digest it attested; nothing was launched");
      // The screening's attestation can lag a moment behind its transaction: register_coin then fails with an uninitialized account. Retried (a failed send created nothing).
      let reg: Awaited<ReturnType<StudioPort["registerCoin"]>> | undefined;
      for (let attempt = 0; !reg; attempt++) {
        try { reg = await port.registerCoin({ mint, mode: md, name, symbol: sym, uri, contentHash: unhex(r.contentHash) }); }
        catch (e) {
          if (attempt >= 2 || !/AccountNotInitialized|not initialized|3012/i.test(errText(e))) throw e;
          await sleep(1500);
        }
      }
      yield { step: "Coin registered with onair_coins", ok: true };
      yield { step: "DBC pool opened", ok: true };
      // The coin is on chain: show it in the Studio now and remember its words; the indexer's list catches up on its own.
      coinCache.set(owner, { at: now(), coin: { mint: mint.address, symbol: sym, coin: reg.coin, mode: md } });
      const words = { sym, name, pitch };
      storeOwnCoin(owner, words, storage as ProfileStorage | null);
      ensureOwnCoin(owner, words);
      set({ coinLaunched: sym, coinSym: sym });
      try {
        await publishMeta("coin", reg.coin, { sym, name, pitch: pitch.slice(0, 140), hue: hueDeg(st.profile?.handle ?? sym) }, true);
      } catch (e) {
        yield { step: e instanceof MetaRejected ? `${e.message}. Your coin is on chain, but it may not be listed.` : `${(e as Error).message} in the Show Coin list. Your coin is on chain, but it may not be listed.`, ok: false };
      }
      return { tx: reg.signature };
    },
  };

  // ------------------------------------------------------------------ show pack + host console
  const packKey = () => `onair.studio.pack.${port.owner() ?? ""}`;
  let pack: StoredPack | undefined;
  let packOwner: string | undefined;
  /** Secrets (seed, answers) of the pack: in memory only, never in plain storage (P6-05). */
  interface PackSecrets { seed: string; answers: Side[]; /** packs committed before the sealed format: their salts were stored, not derived */ salts?: string[] }
  /** What the sealed blob holds: enough to rebuild the pack on another device. */
  interface PackBlob extends PackSecrets { id: string; title: string; committedAt: number; questions: { q: string; template?: string; params?: Record<string, unknown> }[]; calls: StoredPack["calls"] }
  let unlocked: PackSecrets | undefined;
  const masterKeys = new Map<string, CryptoKey>();
  /** Backups the last recoverPack() found but could not open (so the user is told, not left with a silent skip). */
  let recoverIssues: { root: string; reason: string }[] = [];
  let lastBackupTs = 0;
  const loadPack = () => {
    const owner = port.owner();
    if (owner === packOwner) return;
    packOwner = owner; pack = undefined; unlocked = undefined;
    Object.keys(hostCalls).forEach((k) => delete hostCalls[Number(k)]);
    if (!storage || !owner) return;
    try { const raw = storage.getItem(packKey()); if (raw) pack = JSON.parse(raw) as StoredPack; } catch { /* storage blocked */ }
    // A pack committed before the sealed format keeps its answers and salts in plain storage: use them (no throw), and the next save seals them.
    const legacy = pack as (StoredPack & { sealed?: string }) | undefined;
    if (legacy && !legacy.sealed && legacy.questions.length && legacy.questions.every((q) => (q.answer === "YES" || q.answer === "NO") && typeof q.salt === "string")) {
      unlocked = { seed: "", answers: legacy.questions.map((q) => q.answer), salts: legacy.questions.map((q) => q.salt!) };
    }
  };
  /**
   * The wallet signs the pack key message once per session; the same signature on any device gives the same key. `verify` (the first save of a
   * pack) signs a second time and refuses a wallet whose two signatures differ: such a wallet (multi-party, some smart-contract wallets) could never
   * derive the same key again, so a pack sealed with it could not be opened later.
   */
  async function packMaster(root: string, verify = false) {
    const ck = `v3|${root}`;
    const hit = masterKeys.get(ck); if (hit && !verify) return hit;
    const message = packKeyMessageV3(root, d.packAppId || PACK_APP_ID);
    const sig = await port.signMessage(message);
    if (verify) {
      const again = await port.signMessage(message);
      if (again.length !== sig.length || again.some((b, i) => b !== sig[i])) throw new Error("Your wallet signs the same message differently every time, so a key derived from it could not open this pack later. Use a wallet with ordinary (deterministic) Ed25519 signatures");
    }
    const k = await masterKey(sig);
    masterKeys.set(ck, k); return k;
  }
  /** The older keys, in the order they are tried: v2 for this page's origin and every configured origin (a preview or www/apex deployment sealed it), then v1. Each is cached per pack root. */
  function olderKeyCandidates(root: string): { id: string; message: () => Uint8Array }[] {
    const here = (globalThis as { location?: { origin?: string } }).location?.origin;
    const origins = [...new Set([...(here ? [here] : []), ...(d.packOrigins ?? [])])];
    return [...origins.map((o) => ({ id: `v2|${o}|${root}`, message: () => packKeyMessage(root, o) })), { id: `v1|${root}`, message: () => legacyPackKeyMessage(root) }];
  }
  /**
   * Opens a sealed pack. A blob with the v3 marker needs only the v3 key (one signature). Anything else was sealed before v3: the v2 key for each known origin,
   * then the v1 key (a signature each, cached per root so Recover never asks twice for one). A wallet that refuses to sign stops the search (no more prompts);
   * a key that does not open the blob moves on to the next.
   */
  async function unsealPack(root: string, sealed: string): Promise<PackBlob> {
    let first: unknown;
    if (isSealedV3(sealed)) {
      const key = await packMaster(root);
      try { return await unseal<PackBlob>(key, sealed, true); } catch (e) { first = e; }
    }
    for (const c of olderKeyCandidates(root)) {
      let key = masterKeys.get(c.id);
      if (!key) { key = await masterKey(await port.signMessage(c.message())); masterKeys.set(c.id, key); }
      try { return await unseal<PackBlob>(key, sealed); } catch (e) { first ??= e; }
    }
    throw first ?? new Error("This backup could not be opened with this wallet");
  }
  const saltsOf = (seed: string, n: number) => Promise.all(Array.from({ length: n }, (_, i) => deriveSalt(unhex(seed), i).then(hex)));
  /** Put the answers and salts back in memory (one wallet signature when this page does not hold them yet). */
  async function unlockPack(): Promise<void> {
    if (!pack || unlocked) return;
    const sealed = (pack as StoredPack & { sealed?: string }).sealed;
    if (!sealed) throw new Error("This pack's answers are not on this device. Use \"Recover pack\" to bring them back from your backup");
    const blob = await unsealPack(pack.root, sealed);
    unlocked = { seed: blob.seed, answers: blob.answers, ...(blob.salts ? { salts: blob.salts } : {}) };
    const salts = blob.salts ?? (await saltsOf(blob.seed, pack.questions.length));
    pack.questions.forEach((q, i) => { q.answer = blob.answers[i]!; q.salt = salts[i]!; });
  }
  async function blobOf(verify = false): Promise<string | undefined> {
    if (!pack || !unlocked) return undefined;
    const b: PackBlob = { ...unlocked, id: pack.id, title: pack.title, committedAt: pack.committedAt, questions: pack.questions.map((q) => ({ q: q.q, ...(q.template ? { template: q.template } : {}), ...(q.params ? { params: q.params } : {}) })), calls: pack.calls };
    return seal(await packMaster(pack.root, verify), b, true);
  }
  /**
   * Seals the pack under the wallet-derived key and writes it to storage (plain copy without answers or salts + the sealed blob), then backs the
   * ciphertext up to the indexer. `strict` (the first save, BEFORE the commit transaction) throws when the wallet refuses the key signature or
   * storage is unusable, so nothing is committed that this device cannot reveal later. The backup state is kept on the pack, so the user can be told
   * when it did not go through (`pack.backup`).
   */
  async function persistPack(o: { strict?: boolean; backup?: boolean } = {}): Promise<void> {
    if (!pack) return;
    const cur = pack as StoredPack & { sealed?: string };
    let sealed = cur.sealed;
    try { sealed = (await blobOf(!!o.strict)) ?? sealed; } catch (e) { if (o.strict) throw new Error(`The pack could not be sealed with your wallet (${errText(e)}). Nothing was committed.`); /* keep the older sealed copy */ }
    if (o.strict && !sealed) throw new Error("The pack could not be sealed. Nothing was committed.");
    cur.sealed = sealed;
    if (storage) {
      const stripped = { ...pack, questions: pack.questions.map(({ answer: _a, salt: _s, ...rest }) => rest) };
      try { storage.setItem(packKey(), JSON.stringify({ ...stripped, sealed })); } catch (e) { if (o.strict) throw new Error(`This browser would not keep the pack (${errText(e)}). Nothing was committed.`); }
    } else if (o.strict) throw new Error("This browser keeps nothing between visits, so the sealed pack could not be saved. Nothing was committed.");
    if (o.backup !== false && sealed) await backupPack(pack.root, sealed).then(() => setBackup("saved"), (e) => setBackup("failed", errText(e)));
  }
  /** Fire-and-forget save for edits that happen while the show runs (calls opened, reveals). */
  const savePack = () => { void persistPack().catch(() => undefined).then(() => showEmit()); };
  function setBackup(state: "saved" | "failed", reason?: string) {
    if (!pack) return;
    (pack as StoredPack & { backup?: unknown }).backup = { state, ...(reason ? { reason } : {}), at: now() };
    showEmit();
  }
  /** A short-lived indexer session (one wallet signature, POST /v1/follows/session): the stored ciphertext is read only with the owner's session. */
  let session: { owner: string; token: string; exp: number } | undefined;
  async function indexerSession(owner: string): Promise<string> {
    if (session && session.owner === owner && session.exp > now() + 30_000) return session.token;
    if (!d.indexerUrl) throw new Error("no indexer is configured, so there is no backup to recover from");
    const message = JSON.stringify({ domain: "onair-follows-session-v1", wallet: owner, ts: Math.floor(now() / 1000), nonce: hex(rand(16)) });
    const signature = hex(await port.signMessage(enc.encode(message)));
    const r = await http(`${d.indexerUrl.replace(/\/$/, "")}/v1/follows/session`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message, signature }) });
    const j = (await r.json().catch(() => ({}))) as { token?: string; expiresAt?: number; error?: string };
    if (!r.ok || !j.token) throw new Error(j.error ?? `the indexer answered ${r.status}`);
    session = { owner, token: j.token, exp: (j.expiresAt ?? 0) * 1000 };
    return j.token;
  }
  /** The indexer keeps only ciphertext (PUT /v1/pack-backups/:commitment, signed by the creator's wallet). Throws with the reason when it is not stored. */
  async function backupPack(commitment: string, sealed: string) {
    const owner = port.owner();
    if (!d.indexerUrl) throw new Error("no indexer is configured, so the pack lives on this device only");
    if (!owner) throw new Error("wallet not connected");
    const bytes = fromBase64(sealed);
    const ts = Math.max(Math.floor(now() / 1000), lastBackupTs + 1); lastBackupTs = ts;
    const message = JSON.stringify({ domain: PACK_BACKUP_DOMAIN, wallet: owner, commitment, ciphertextSha256: await sha256Hex(bytes), ts, nonce: hex(rand(16)) });
    const signature = hex(await port.signMessage(enc.encode(message)));
    // The indexer needs the commitment on chain before it takes a backup (it checks who committed it): retry a few times while it is indexed.
    let last = "";
    for (let i = 0; i < 6; i++) {
      const r = await http(`${d.indexerUrl.replace(/\/$/, "")}/v1/pack-backups/${commitment}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ message, signature, ciphertext: sealed }) });
      if (r.ok) return;
      last = ((await r.json().catch(() => ({}))) as { error?: string }).error ?? `the indexer answered ${r.status}`;
      if (r.status !== 404) break;
      await new Promise((res) => setTimeout(res, 1500));
    }
    throw new Error(last);
  }
  const showSubs = new Set<() => void>();
  const showEmit = () => showSubs.forEach((cb) => cb());
  const hostCalls: Record<number, HostCall> = {};
  let disputes: CreatorDispute[] = [];
  const watching = new Map<number, Unsub>();

  async function refreshCall(i: number) {
    const ref = pack?.calls[i]; if (!ref) return;
    const md = mode.get();
    const [c, v] = await Promise.all([port.call(ref.callId), port.verdict(ref.callId)]);
    if (!c) return;
    const q = pack!.questions[i]!;
    hostCalls[i] = {
      callId: ref.callId, tx: ref.tx,
      status: c.phase === CALL_PHASE.OPEN ? "open" : c.phase === CALL_PHASE.LOCKED ? "locked" : c.phase === CALL_PHASE.SETTLED ? "settled" : "void",
      yes: toSolEq(md, c.yesPool), no: toSolEq(md, c.noPool), lockAt: c.lockAt * 1000, watchEndsAt: c.watchEndsAt * 1000,
      revealed: !!v || ref.revealed, answer: v ? (v.outcome === OUTCOME.YES ? "YES" : v.outcome === OUTCOME.NO ? "NO" : undefined) : ref.revealed ? q.answer : undefined, ok: v ? true : ref.ok,
      verdict: v ? (v.status === VERDICT_STATUS.FINAL ? "final" : v.status === VERDICT_STATUS.DISPUTED ? "disputed" : v.status === VERDICT_STATUS.OVERTURNED ? "overturned" : "provisional") : undefined,
      disputeEndsAt: v ? v.disputeEndsAt * 1000 : undefined,
    };
  }
  async function refreshShows() {
    loadPack();
    if (!pack) return;
    await Promise.all(Object.keys(pack.calls).map((k) => refreshCall(Number(k))));
    const owner = port.owner();
    if (owner) {
      const ds = await port.disputes(owner);
      const t = port.nowSecs();
      disputes = ds.map((x) => {
        const i = Object.entries(pack?.calls ?? {}).find(([, r]) => r.callId === x.subject)?.[0];
        const p = x.panel;
        const lapseAt = x.openedAt + LAPSE_SECS;
        const next = x.status !== DISPUTE_STATUS.OPEN ? undefined : !p ? (t >= lapseAt && port.lapseDispute ? "lapse" : "draw") : !p.tallied && (t >= p.closesAt || p.votes === p.seats) ? "rule" : undefined;
        return {
          id: x.verdict, callId: x.subject, question: i !== undefined ? pack!.questions[Number(i)]?.q : undefined, bond: toSolEq(x.mode, x.bond), mode: x.mode, opener: short(x.disputer),
          status: x.status === DISPUTE_STATUS.OPEN ? "open" : x.status === DISPUTE_STATUS.UPHELD ? "upheld" : x.status === DISPUTE_LAPSED ? "lapsed" : "overturned", openedAt: x.openedAt * 1000,
          panel: p ? { closesAt: p.closesAt * 1000, votes: p.votes, seats: p.seats, tallied: p.tallied } : undefined, next,
          lapseAt: x.status === DISPUTE_STATUS.OPEN && !p ? lapseAt * 1000 : undefined,
        } as CreatorDispute;
      });
    }
    showEmit();
  }
  let showTimer: ReturnType<typeof setInterval> | undefined;
  const watchCall = (i: number, callId: string) => {
    if (watching.has(i)) return;
    watching.set(i, port.onAccount(callId, () => void refreshCall(i).then(showEmit).catch(() => undefined)));
  };

  /** How long a market or a vote runs for each length the Launch tab offers (a market needs at least 5 minutes on chain). */
  const MARKET_SECS = { "30s": 600, "5m": 900, Segment: 1800, Stream: 4 * 3600 } as const;
  const VOTE_SECS = { "30s": 60, "5m": 300, Segment: 3600, Stream: 24 * 3600 } as const;
  /** A viewer challenge raises for a day (create_fund needs a deadline in the future, at most 90 days). */
  const CHALLENGE_SECS = 24 * 3600;
  const marketKindOf = (t: LaunchInput["template"], dur: LaunchInput["dur"]) => (t === "perp" ? 2 : dur === "Stream" ? 1 : 0);

  async function launch(input: LaunchInput): Promise<LaunchResult> {
    const md = input.mode;
    const text = input.question.trim();
    const owner = await ensureOwner();
    if (!(await port.creator(owner))) throw new Error("Go live or connect your game first: that registers you as a creator");
    const stream = st.streamAddress ?? (await port.stream(owner, md))?.address;
    if (!stream) throw new Error("Go live first: your stream is not on chain yet");
    const needText = (min = 8) => { if (text.length < min) throw new Error("Write the question first (a clear yes or no that a camera can see)"); };
    switch (input.template) {
      case "call": {
        needText();
        const r = await port.openCall({ stream, questionHash: await actions.proof.questionHash(text) });
        void publishQuestion(stream, { q: text }).catch(() => undefined);
        await registerWithWorker(r.call);
        quietRefresh();
        return { kind: "call", id: r.call, tx: r.signature, title: "Call is on air", body: "Two vision models judge it from your stream; a panel hears any dispute" };
      }
      case "seg": case "ou": case "h2h": case "perp": {
        needText();
        const dur = MARKET_SECS[input.dur];
        const s = await port.stream(owner, md);
        const liquidity = toBase(md, md === "play" ? input.exposure * 100 : input.exposure);
        const r = await port.launchMarket({
          stream, mode: md, name: text.slice(0, 32), endTs: Math.floor(now() / 1000) + dur, kind: marketKindOf(input.template, input.dur), segment: s?.nextCall ?? 0, initialPriceBps: 5000, liquidity,
          ...(input.template === "perp" ? { perp: { sym: text.replace(/[^A-Za-z0-9]/g, "").slice(0, 10).toUpperCase() || "SEASON" } } : {}),
        });
        quietRefresh();
        return input.template === "perp" && r.perp
          ? { kind: "perp", id: r.perp, tx: r.perpTx ?? r.signature, title: "Season perp is on air", body: "Opened with liquidity from the Oracle vault; holders can long or short it" }
          : { kind: "market", id: r.market, tx: r.signature, title: "Market is on air", body: [r.seededNote ?? "Opened with liquidity from the Oracle vault", r.perpBlocked].filter(Boolean).join(". ") };
      }
      case "show": {
        loadPack();
        if (!pack) throw new Error("Commit a pack first (Show pack): a game show opens its sealed questions one by one");
        const i = pack.questions.findIndex((_, k) => !pack!.calls[k]);
        if (i < 0) throw new Error("Every question of this pack is already open");
        const r = await shows.open(i);
        return { kind: "show", id: r.callId, tx: pack.calls[i]?.tx ?? "", title: "Game show is on air", body: `Question ${i + 1} of ${pack.questions.length} is open` };
      }
      case "chal": case "vote": {
        needText();
        const coin = await port.coinOf(owner);
        if (!coin) throw new Error("Launch your Show Coin first: challenges and holder votes belong to it");
        if (coin.mode && coin.mode !== md) throw new Error(`Your Show Coin lives in ${coin.mode === "real" ? "Real" : "Play"} mode: switch mode to open this`);
        const qh = await actions.proof.questionHash(text);
        await publishText(text);
        if (input.template === "chal") {
          const goal = toBase(md, md === "play" ? input.exposure * 100 : input.exposure);
          const r = await port.createFund({ mint: coin.mint, goal, deadline: Math.floor(now() / 1000) + CHALLENGE_SECS, titleHash: qh });
          return { kind: "fund", id: r.fund, tx: r.signature, title: "Challenge is open", body: "Viewers can back it for 24 hours; holders vote to release it" };
        }
        const lim = await port.voteLimits();
        const want = VOTE_SECS[input.dur];
        const secs = lim ? Math.min(Math.max(want, lim.min), lim.max) : want;
        const r = await port.createVote({ mint: coin.mint, action: 0, questionHash: qh, durationSecs: secs });
        return { kind: "vote", id: r.vote, tx: r.signature, title: "Holder vote is open", body: "Holders lock their tokens on a side until it ends" };
      }
    }
  }

  const shows: ShowService = {
    launch,
    async commitPack({ title, questions }) {
      const owner = await ensureOwner();
      if (!(await port.creator(owner))) throw new Error("Go live or connect your game first: that registers you as a creator");
      const id = hex(rand(8));
      const seed = hex(rand(32));
      const salts = await saltsOf(seed, questions.length);
      const qs = await Promise.all(questions.map(async (q, i) => {
        const salt = unhex(salts[i]!);
        const leaf = await packLeaf(await actions.proof.questionHash(q.q), outcomeOf(q.answer), salt);
        return { q: q.q, answer: q.answer, salt: hex(salt), hash: hex(leaf), ...(q.template ? { template: q.template } : {}), ...(q.params ? { params: q.params } : {}) };
      }));
      const root = await packRoot(qs.map((q) => unhex(q.hash)));
      const subject = await actions.proof.packSubject(owner as Address, id);
      // P6-05: the pack is sealed and written to this device BEFORE the commit transaction. The wallet's key signature is asked first: if it is refused (or
      // storage is unusable) nothing is sent, so a committed root can never be left without its answers.
      const before = { pack, packOwner, unlocked };
      // the previous pack's stored copy, put back if this commit does not happen (it may be the only copy of its answers on this device)
      let previousRaw: string | null = null;
      try { previousRaw = storage?.getItem(packKey()) ?? null; } catch { /* storage blocked */ }
      const restoreStored = () => { try { storage?.setItem(packKey(), previousRaw ?? ""); } catch { /* ignore */ } };
      pack = { id, title, root: hex(root), questions: qs, committedAt: now(), subject, tx: "", calls: {} };
      packOwner = owner; unlocked = { seed, answers: qs.map((q) => q.answer) };
      try { await persistPack({ strict: true, backup: false }); } catch (e) { restoreStored(); ({ pack, packOwner, unlocked } = before); throw e; }
      let tx;
      try { tx = await port.commitPack({ subject, root }); } catch (e) {
        // not committed: take the sealed draft back out of storage and keep the previous pack
        restoreStored();
        ({ pack, packOwner, unlocked } = before); throw e;
      }
      pack.tx = tx.signature;
      Object.keys(hostCalls).forEach((k) => delete hostCalls[Number(k)]);
      showEmit();
      // the backup needs the commitment on chain; its result is kept on the pack (pack.backup) for the Show pack card to show
      await persistPack().catch(() => undefined);
      showEmit();
      return pack;
    },
    pack: () => { loadPack(); return pack; },
    async backupPack() {
      loadPack();
      if (!pack) return undefined;
      await ensureOwner();
      await persistPack();
      return (pack as StoredPack & { backup?: { state: "saved" | "failed"; reason?: string; at: number } }).backup;
    },
    recoverIssues: () => [...recoverIssues],
    frameFees: () => (unfunded.size && feeInfo && feeInfo.minBondLamports > 0 ? { unfunded: unfunded.size, perCallLamports: feeInfo.callFeeLamports, payer: feeInfo.payer, minBondLamports: feeInfo.minBondLamports } : undefined),
    async payFrameFees(calls = 20) {
      const owner = await ensureOwner();
      if (!feeInfo) await workerConfig(owner);
      if (!feeInfo || !feeInfo.callFeeLamports) throw new Error("This worker does not take prepaid frame fees");
      if (!port.sendLamports) throw new Error("This wallet connection cannot send the payment");
      let n = Math.max(unfunded.size, Math.min(200, Math.max(1, Math.floor(calls))));
      // ZR5 (M4): a payment that was sent but not yet credited is remembered (per wallet, in this browser's storage) and credited FIRST: a retry never sends
      // a second transfer, so the first can never be stranded.
      const pend = readPendingFee(owner);
      let sig: string;
      if (pend) { sig = pend.sig; n = pend.calls; }
      else {
        sig = await port.sendLamports(feeInfo.payer, BigInt(feeInfo.callFeeLamports) * BigInt(n));
        writePendingFee(owner, { sig, calls: n, at: now() });
      }
      // the worker looks the transfer up on chain: it may not see it for a moment
      let credit = 0, last: unknown;
      for (let i = 0; i < 8; i++) {
        try { credit = (await post<{ credit: number }>(`${d.proofUrl}/studio/credit`, await signStudio(port, "add_credit", { feeTx: sig }, now(), d.audience))).credit; last = undefined; break; }
        catch (e) {
          last = e;
          // credited by an earlier attempt whose answer was lost: nothing more to do for this payment
          if (/already credited/.test(errText(e))) { last = undefined; break; }
          if (!/not found/.test(errText(e))) break;
          await new Promise((res) => setTimeout(res, 1500));
        }
      }
      if (last) {
        // too old to credit: this payment cannot be recovered by retrying, so stop keeping it
        if (/can no longer be credited/.test(errText(last))) writePendingFee(owner, null);
        throw new Error(`Your payment went through (${sig}) but the worker has not credited it yet: ${errText(last)}. Try again in a moment; this payment is remembered and will not be paid twice.`);
      }
      writePendingFee(owner, null);
      for (const [callId, w] of [...unfunded]) await postOpenCall(callId, w);
      showEmit();
      return { credit, paid: Number(feeInfo.callFeeLamports) * n, calls: n, remaining: unfunded.size };
    },
    async recoverPack() {
      const owner = await ensureOwner();
      if (!d.indexerUrl || !port.commitmentsOf) return undefined;
      const rows = (await port.commitmentsOf()).slice(0, 40);
      const token = await indexerSession(owner);
      recoverIssues = [];
      for (const c of rows) {
        const r = await http(`${d.indexerUrl.replace(/\/$/, "")}/v1/pack-backups/${c.hash}`, { headers: { authorization: `Bearer ${token}` } }).catch(() => undefined);
        if (!r) { recoverIssues.push({ root: c.hash, reason: "the backup service could not be reached" }); continue; }
        if (!r.ok) { if (r.status !== 404) recoverIssues.push({ root: c.hash, reason: `the backup service answered ${r.status}` }); continue; }
        const b = (await r.json().catch(() => undefined)) as { ciphertext?: string } | undefined;
        if (!b?.ciphertext) continue;
        let opened: PackBlob | undefined;
        try { opened = await unsealPack(c.hash, b.ciphertext); } catch (e) { recoverIssues.push({ root: c.hash, reason: `it could not be opened with this wallet (${errText(e)})` }); continue; }
        const blob = opened;
        if (!blob || !Array.isArray(blob.questions) || !Array.isArray(blob.answers) || typeof blob.seed !== "string") { recoverIssues.push({ root: c.hash, reason: "it opened but is not a question pack" }); continue; }
        const salts = blob.salts ?? (await saltsOf(blob.seed, blob.questions.length));
        const qs = await Promise.all(blob.questions.map(async (q, i) => ({ ...q, answer: blob.answers[i]!, salt: salts[i]!, hash: hex(await packLeaf(await actions.proof.questionHash(q.q), outcomeOf(blob.answers[i]!), unhex(salts[i]!))) })));
        // the backup is only trusted if it rebuilds the root the chain holds
        if (hex(await packRoot(qs.map((q) => unhex(q.hash)))) !== c.hash) { recoverIssues.push({ root: c.hash, reason: "its contents do not rebuild the pack the chain holds" }); continue; }
        const calls = { ...(blob.calls ?? {}) };
        // The backup can be older than the chain: a question opened after it was written has a call on chain already, and opening it again would reopen it.
        if (port.callsOfStream) {
          const stream = st.streamAddress ?? (await port.stream(owner, mode.get()))?.address;
          if (stream) {
            const onChain = await port.callsOfStream(stream).catch(() => []);
            for (const [i, q] of qs.entries()) {
              if (calls[i]) continue;
              const qh = hex(await actions.proof.questionHash(q.q));
              const hit = onChain.find((x) => x.questionHash === qh && x.committed);
              if (hit) calls[i] = { callId: hit.call, tx: "" };
            }
          }
        }
        pack = { id: blob.id, title: blob.title, root: c.hash, questions: qs, committedAt: blob.committedAt, subject: c.subject, tx: "", calls, ...({ sealed: b.ciphertext } as object) } as StoredPack;
        packOwner = owner; unlocked = { seed: blob.seed, answers: blob.answers, ...(blob.salts ? { salts: blob.salts } : {}) };
        Object.keys(hostCalls).forEach((k) => delete hostCalls[Number(k)]);
        savePack(); showEmit();
        return pack;
      }
      return undefined;
    },
    async open(i) {
      loadPack();
      if (!pack) throw new Error("Commit a pack first");
      await unlockPack();
      const q = pack.questions[i]; if (!q) throw new Error("No such question");
      if (pack.calls[i]) throw new Error("This question is already open");
      const owner = await ensureOwner();
      const stream = st.streamAddress ?? (await port.stream(owner, mode.get()))?.address;
      if (!stream) throw new Error("Go live first: the host console opens calls on your stream");
      const r = await port.openQuestion({ stream, questionHash: await actions.proof.questionHash(q.q), answer: outcomeOf(q.answer), salt: unhex(q.salt) });
      pack.calls[i] = { callId: r.call, tx: r.signature };
      savePack();
      void publishQuestion(stream, q).catch(() => undefined);
      if (streamKey) {
        const c = await port.call(r.call);
        if (c) void postOpenCall(r.call, { openAt: c.openedAt * 1000, lockAt: c.lockAt * 1000, watchEndsAt: c.watchEndsAt * 1000 });
      }
      watchCall(i, r.call);
      await refreshCall(i); showEmit();
      return { callId: r.call, hash: r.commitment };
    },
    async openBridgeCall({ template, params }) {
      // The text is built by the SDK's canonical function, the very one the Bridge rebuilds from template + params to pin the call (RT-C-2).
      const question = canonicalQuestionText(template, params ?? {});
      if (!question) throw new Error("That is not a question your Bridge can judge");
      // The Bridge reads template + params from the indexer (the chain holds only the question hash), so without it the call could never be judged.
      if (!d.indexerUrl) throw new Error("Connect the indexer first: your Bridge reads this question's template from it, and without it nobody can judge this call");
      const owner = await ensureOwner();
      if (!(await port.creator(owner))) throw new Error("Go live or connect your game first: that registers you as a creator");
      if (st.bridgeStatus?.state === "no-key") throw new Error("Connect your game first: your Bridge's key must be your feed key, or nobody can settle this call");
      const stream = st.streamAddress ?? (await port.stream(owner, mode.get()))?.address;
      if (!stream) throw new Error("Go live first: calls open on your stream");
      const r = await port.openQuestion({ stream, questionHash: await actions.proof.questionHash(question), answer: outcomeOf("NO"), salt: rand(32) }); // the sealed answer is never revealed: the Bridge's signed settle decides
      // The indexer only accepts the text once the call is on chain, so it is published right after; the call is not announced on the stream until the Bridge can judge it.
      const published = await publishQuestion(stream, { q: question, template, params }).catch(() => false);
      if (!published) throw new Error("Your call is open but its question could not be published to the indexer, so your Bridge cannot judge it. It will void when its window ends; try again.");
      if (streamKey) {
        const c = await port.call(r.call);
        if (c) void postOpenCall(r.call, { openAt: c.openedAt * 1000, lockAt: c.lockAt * 1000, watchEndsAt: c.watchEndsAt * 1000 });
      }
      return { callId: r.call, question };
    },
    async reveal(i) {
      loadPack();
      if (!pack) throw new Error("Commit a pack first");
      await unlockPack();
      const q = pack.questions[i]!; const ref = pack.calls[i];
      if (!ref) throw new Error("Open this question first");
      let ok = true;
      try {
        const r = await port.revealAndSettle({ call: ref.callId, mode: mode.get(), questionHash: await actions.proof.questionHash(q.q), answer: outcomeOf(q.answer), salt: unhex(q.salt) });
        if (!r.settled) {
          // settle_call waits for the end of the watch window; crank it then.
          const c = await port.call(ref.callId);
          const wait = c ? Math.max(0, c.watchEndsAt * 1000 - now()) + 1500 : 0;
          setTimeout(() => void port.settle(ref.callId).then(() => refreshCall(i)).then(showEmit).catch(() => undefined), wait);
        }
      } catch (e) {
        if (!/CommitmentMismatch/.test(errText(e))) throw e;
        ok = false;
      }
      ref.revealed = true; ref.ok = ok; savePack();
      await refreshCall(i).catch(() => undefined); showEmit();
      return { ok, question: q };
    },
    subscribe(cb) {
      showSubs.add(cb);
      loadPack();
      if (pack) Object.entries(pack.calls).forEach(([k, r]) => watchCall(Number(k), r.callId));
      void refreshShows().catch(() => undefined);
      if (!showTimer) showTimer = setInterval(() => void refreshShows().catch(() => undefined), pollMs);
      return () => {
        showSubs.delete(cb);
        if (!showSubs.size) { if (showTimer) clearInterval(showTimer); showTimer = undefined; watching.forEach((u) => u()); watching.clear(); }
      };
    },
    calls: () => hostCalls,
    async settle(i) {
      const ref = pack?.calls[i]; if (!ref) throw new Error("Open this question first");
      const tx = await port.settle(ref.callId);
      await refreshCall(i); showEmit();
      return { tx: tx.signature };
    },
    disputes: () => disputes,
    async advanceDispute(id) {
      const x = disputes.find((y) => y.id === id); if (!x) throw new Error("Dispute not found");
      const tx = x.next === "draw" ? await port.drawPanel(id) : x.next === "rule" ? await port.ruleDispute(id) : x.next === "lapse" && port.lapseDispute ? await port.lapseDispute(id) : undefined;
      if (!tx) throw new Error("Nothing to do yet: the panel is still voting");
      await refreshShows();
      return { tx: tx.signature };
    },
  };

  return { studio, shows, refresh };
}
