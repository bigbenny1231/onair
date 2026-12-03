import { createPublicKey, randomBytes, verify } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { getAddressEncoder, getProgramDerivedAddress, address, type Address } from "@solana/kit";
import type { ChainReader } from "./chain/calls.js";
import type { CallSpec, SourceSpec, StreamSpec } from "./worker.js";
import { InputError } from "./worker.js";

/**
 * Studio routes: the creator's own browser starts and stops their ingest and registers their calls,
 * authenticated by a wallet signature instead of the internal bearer token.
 *
 * Signed request body: { message, signature } where message is the UTF-8 JSON
 *   { "domain": "onair-studio-v1", "action": "...", "authority": "<base58 wallet>", "ts": <unix s>, "payload": {...} }
 * and signature is the wallet's Ed25519 signature over those exact bytes, as 128 hex characters.
 * Messages older than five minutes and reused signatures are refused. When the worker has an audience
 * (PROOF_STUDIO_AUDIENCE, its public URL or deployment id) the message must carry the same "aud", so a
 * request captured for one worker cannot be replayed at another; the replay guard is kept on disk so a
 * restart does not reopen the window.
 *
 *   GET  /studio/config[?authority=]      { feedKeys, ingest }   feed keys this worker can sign frame roots with (the key derived for `authority` first)
 *   POST /studio/streams        start_stream { stream, mode }    -> { streamKey, ingestUrl, whipUrl?, kind, streamId }
 *   GET  /studio/streams/:key               stream info (running, frames, lastFrameAt); the key is the secret
 *   POST /studio/streams/stop   stop_stream  { streamKey }
 *   POST /studio/calls          open_call    { streamKey, callId, openAt, lockAt, watchEndsAt }  (unix ms)
 *
 * With a chain reader (PROOF_CHAIN=solana) start_stream requires the onair_calls Stream to be the signer's
 * (authority or operator), not a house stream, with a registered Creator whose feed key this worker holds; and
 * open_call requires the Call account to belong to the session's stream, unsettled, and takes its window from the
 * chain (the request's times are ignored). The worker then only ever pays FrameRoot rent for such calls.
 *
 * Frame roots are posted under the signer's onair_core Creator account. onair_proof only takes them when
 * that account's feed key is one this worker holds, so a creator whose feed key is their Bridge key keeps
 * frames and proofs here but gets no on-chain frame root.
 */
export const STUDIO_DOMAIN = "onair-studio-v1";
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const B58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

function b58decode(s: string): Uint8Array {
  let n = 0n;
  for (const ch of s) {
    const i = B58.indexOf(ch);
    if (i < 0) throw new InputError("not base58");
    n = n * 58n + BigInt(i);
  }
  const out: number[] = [];
  while (n > 0n) { out.unshift(Number(n & 0xffn)); n >>= 8n; }
  for (const ch of s) { if (ch !== "1") break; out.unshift(0); }
  return Uint8Array.from(out);
}

/**
 * Signatures already used, kept in memory and in an append-only file so a restart keeps the guard. One record per line,
 * `<128 hex signature> <unix s>\n`. A line is only a record once its newline is on disk: on load a torn last line (a crash
 * mid-append) is cut off, so the next append starts a fresh line and is never glued onto the fragment. Each append is
 * fsynced before the request is accepted (a failed append refuses the request). The file stays bounded: expired entries
 * are dropped when it loads and again whenever it has grown past twice the live entries (and at least COMPACT_MIN lines),
 * by an atomic rewrite; the number of live entries is capped too.
 */
const COMPACT_MIN = 2000;
const MAX_LIVE = 200_000;
export class ReplayGuard {
  private readonly seen = new Map<string, number>();
  private lines = 0;
  private dirty = false;
  /** What loading had to cut off (a torn tail) or skip. */
  readonly repaired = { tornBytes: 0, badLines: 0 };
  /** `file`: signatures are appended here and reloaded at start, so a restart keeps the guard. */
  constructor(private readonly windowS = 300, private readonly file?: string) {
    if (file && existsSync(file)) {
      const cut = Math.floor(Date.now() / 1000) - 2 * windowS;
      const buf = readFileSync(file);
      const text = buf.toString("utf8");
      const lastNl = text.lastIndexOf("\n");
      if (lastNl + 1 < text.length) {
        const keep = Buffer.byteLength(text.slice(0, lastNl + 1));
        this.repaired.tornBytes = buf.length - keep;
        truncateSync(file, keep);
      }
      for (const line of text.slice(0, lastNl + 1).split("\n")) {
        if (!line) continue;
        const m = /^([0-9a-f]{128}) (\d{1,12})$/.exec(line);
        if (!m) { this.repaired.badLines++; continue; }
        if (Number(m[2]) >= cut) this.seen.set(m[1]!, Number(m[2]));
      }
      this.rewrite();
    } else if (file) mkdirSync(dirname(file), { recursive: true });
  }
  /** Atomic rewrite with only the live entries. */
  private rewrite(): void {
    const file = this.file!;
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, [...this.seen].map(([k, t]) => `${k} ${t}\n`).join(""), { mode: 0o600 });
    const fd = openSync(tmp, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, file);
    this.lines = this.seen.size;
  }
  use(sig: string, nowS: number): boolean {
    for (const [k, t] of this.seen) if (t < nowS - 2 * this.windowS) this.seen.delete(k);
    if (this.seen.has(sig)) return false;
    if (this.seen.size >= MAX_LIVE) return false; // far more requests than any creator makes: refuse rather than grow without bound
    if (this.file) {
      if (this.dirty) {
        // an earlier append failed part way: cut the fragment before writing on
        const buf = readFileSync(this.file);
        if (buf.length && buf[buf.length - 1] !== 0x0a) truncateSync(this.file, buf.lastIndexOf(0x0a) + 1);
        this.dirty = false;
      }
      const fd = openSync(this.file, "a", 0o600);
      try {
        this.dirty = true;
        writeSync(fd, `${sig} ${nowS}\n`);
        fsyncSync(fd);
        this.dirty = false;
      } finally {
        closeSync(fd);
      }
      this.lines += 1;
    }
    this.seen.set(sig, nowS);
    if (this.file && this.lines > Math.max(COMPACT_MIN, 2 * this.seen.size)) this.rewrite();
    return true;
  }
}

export function verifyStudioRequest<P>(body: unknown, action: string, nowS: number, guard: ReplayGuard, windowS = 300, audience?: string): { authority: string; payload: P } {
  const b = body as { message?: unknown; signature?: unknown } | null;
  if (!b || typeof b.message !== "string" || typeof b.signature !== "string") throw new InputError("message and signature are required");
  if (!/^[0-9a-f]{128}$/i.test(b.signature)) throw new InputError("signature must be 64 bytes of hex");
  let m: { domain?: unknown; action?: unknown; aud?: unknown; authority?: unknown; ts?: unknown; payload?: unknown };
  try { m = JSON.parse(b.message); } catch { throw new InputError("message is not JSON"); }
  if (m.domain !== STUDIO_DOMAIN) throw new InputError("wrong domain");
  if (m.action !== action) throw new InputError(`message is for ${String(m.action)}, not ${action}`);
  if (audience !== undefined && m.aud !== audience) throw new InputError("message is for another worker (aud)");
  if (typeof m.authority !== "string" || !B58_RE.test(m.authority)) throw new InputError("authority must be a base58 public key");
  if (typeof m.ts !== "number" || Math.abs(nowS - m.ts) > windowS) throw new InputError("message is too old or from the future");
  const pub = b58decode(m.authority);
  if (pub.length !== 32) throw new InputError("authority is not a public key");
  const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(pub)]), format: "der", type: "spki" });
  if (!verify(null, Buffer.from(b.message, "utf8"), key, Buffer.from(b.signature, "hex"))) throw new InputError("bad signature");
  if (!guard.use(b.signature.toLowerCase(), nowS)) throw new InputError("signature already used");
  return { authority: m.authority, payload: (m.payload ?? {}) as P };
}

/** Where the creator's encoder sends video for one session. */
export interface IngestSession {
  streamKey: string;
  ingestUrl: string;
  whipUrl?: string;
  source: SourceSpec;
  close(): Promise<void>;
}
export interface StudioIngress {
  kind: "livekit" | "rtmp";
  open(streamId: string, opts?: { allowScreenShare?: boolean }): Promise<IngestSession>;
}

/** The worker's own RTMP ingest (an authenticating gate, then ffmpeg on stdin): one per session, on a port from a small pool. */
export function rtmpIngress(o: { listenUrl: string; publicUrl: string; portBase: number; ports: number }): StudioIngress {
  const used = new Set<number>();
  return {
    kind: "rtmp",
    async open(streamId) {
      let port: number | undefined;
      for (let p = o.portBase; p < o.portBase + o.ports; p++) if (!used.has(p)) { port = p; break; }
      if (port === undefined) throw new InputError("every Studio ingest port is busy; try again in a minute");
      used.add(port);
      const key = randomKey();
      const fill = (t: string) => t.replaceAll("{port}", String(port)).replaceAll("{streamKey}", key).replaceAll("{streamId}", streamId);
      return {
        streamKey: key,
        ingestUrl: fill(o.publicUrl),
        source: { kind: "url", url: fill(o.listenUrl), listen: true },
        close: async () => { used.delete(port!); },
      };
    },
  };
}

/** The LiveKit Ingress API, as far as the Studio uses it (real client or a fake in tests). */
export interface LiveKitIngressApi {
  createIngress(input: "rtmp" | "whip", o: { roomName: string; participantIdentity: string; name: string }): Promise<{ ingressId: string; url: string; streamKey: string }>;
  deleteIngress(id: string): Promise<unknown>;
}
/** LiveKit Ingress into a room per session; the proof worker then reads that room like any LiveKit stream. */
export function livekitIngress(api: LiveKitIngressApi, input: "rtmp" | "whip" = "rtmp"): StudioIngress {
  return {
    kind: "livekit",
    async open(streamId, opts) {
      const room = `onair-${streamId}`;
      const identity = "encoder";
      const ing = await api.createIngress(input, { roomName: room, participantIdentity: identity, name: room });
      return {
        streamKey: ing.streamKey,
        ingestUrl: ing.url,
        whipUrl: input === "whip" ? ing.url : undefined,
        source: { kind: "livekit", room, identity, ...(opts?.allowScreenShare ? { allowScreenShare: true } : {}) },
        close: async () => { await api.deleteIngress(ing.ingressId).catch(() => undefined); },
      };
    },
  };
}

function randomKey(): string {
  return randomBytes(18).toString("base64url").replace(/[-_]/g, "x");
}

export async function creatorPda(authority: string, coreProgram: Address): Promise<string> {
  const [pda] = await getProgramDerivedAddress({ programAddress: coreProgram, seeds: [Buffer.from("creator"), getAddressEncoder().encode(address(authority))] });
  return pda;
}

/** `tier`: "bonded" = the creator's REAL on-chain bond is at least the configured minimum (the payer covers its frame proofs); "credit" = no such bond, the creator prepays. */
interface Session { authority: string; stream: string; streamId: string; ingest: IngestSession; startedAt: number; calls: number; tier: "credit" | "bonded"; /** the creator's real bond in lamports (L4); undefined without a chain reader */ bond?: number }

/** The worker calls this layer needs (ProofWorker satisfies it). */
export interface StudioWorker {
  startStream(spec: StreamSpec): unknown;
  stopStream(streamId: string): Promise<boolean>;
  streamInfo(streamId: string): { running: boolean; frames: number; lastFrameAt: number | null; error: string | null } | undefined;
  openCall(spec: CallSpec): unknown;
  /** True when this call id is already registered (optional: without it every open_call counts as new). */
  hasCall?(callId: string): boolean;
}

export interface StudioLimits {
  /** a wallet may start a session at most this often, ms */
  minStartIntervalMs: number;
  /** ... and this many times per hour */
  maxStartsPerHour: number;
  /** a session with no frame for this long (counted from its start) is closed, ms */
  idleMs: number;
  /** a session that never got a single frame is closed this long after its start, ms (frees its RTMP port from a stale burner wallet) */
  noFrameIdleMs: number;
  /** a session never lives longer than this, ms */
  maxSessionMs: number;
  /** calls one session may register */
  maxCallsPerSession: number;
}
export const DEFAULT_STUDIO_LIMITS: StudioLimits = { minStartIntervalMs: 10_000, maxStartsPerHour: 20, idleMs: 15 * 60_000, noFrameIdleMs: 3 * 60_000, maxSessionMs: 12 * 3_600_000, maxCallsPerSession: 200 };

import { BudgetError, type PayerBudget } from "./budget.js";
import type { FeedKeyDeriver } from "./feedkey.js";

export interface StudioOptions {
  /** daily spend cap of the worker payer (P6-15); absent = unlimited */
  budget?: PayerBudget;
  worker: StudioWorker;
  ingress: StudioIngress;
  feedKeys: string[];
  /** derives a feed key per creator authority (see feedkey.ts); absent = only the static feedKeys are offered */
  feedDeriver?: FeedKeyDeriver;
  coreProgram: Address;
  now?: () => number;
  /** the worker's own name in signed messages (PROOF_STUDIO_AUDIENCE); signed requests must carry it as "aud" */
  audience?: string;
  /** replay guard file (default: memory only) */
  replayFile?: string;
  /** on-chain checks (set when the worker commits roots on chain) */
  chain?: ChainReader;
  limits?: Partial<StudioLimits>;
  /** the real bond (lamports) that makes a creator covered by the payer; 0 = every creator is covered */
  minBondLamports?: number;
  /** a posted Play bond counts as stake for coverage and the bond-weighted allowance is off (PROOF_PAYER_BOND_MULTIPLE=0): free Play creators are covered by the payer */
  coverPlayBonds?: boolean;
  /** the payer's address, where an uncovered creator sends its prepayment (published in GET /studio/config) */
  payerAddress?: string;
  /** what one call costs the payer, published so the app can prepay exactly that */
  callFeeLamports?: number;
}

export class StudioSessions {
  private readonly byKey = new Map<string, Session>();
  private readonly byAuthority = new Map<string, Session>();
  private readonly starts = new Map<string, number[]>();
  /** open_call registrations in flight (one debit per call id, however many requests race). */
  private readonly opening = new Map<string, Promise<unknown>>();
  readonly guard: ReplayGuard;
  private readonly limits: StudioLimits;

  constructor(private readonly o: StudioOptions) {
    this.guard = new ReplayGuard(300, o.replayFile);
    this.limits = { ...DEFAULT_STUDIO_LIMITS, ...o.limits };
  }

  private nowMs() { return this.o.now?.() ?? Date.now(); }
  private nowS() { return Math.floor(this.nowMs() / 1000); }
  private verify<P>(body: unknown, action: string) { return verifyStudioRequest<P>(body, action, this.nowS(), this.guard, 300, this.o.audience); }

  /** With an authority the derived feed key for that wallet comes first, then the static keys (older creators still hold those). */
  async configFor(authority: string) {
    const derived = this.o.feedDeriver ? [await this.o.feedDeriver.addressFor(authority)] : [];
    return { ...this.config(), feedKeys: [...derived, ...this.o.feedKeys] };
  }
  config() {
    return { feedKeys: this.o.feedKeys, ingest: this.o.ingress.kind, ...(this.o.payerAddress ? { payer: this.o.payerAddress, callFeeLamports: this.o.callFeeLamports ?? 0, minBondLamports: this.o.minBondLamports ?? 0 } : {}) };
  }

  /**
   * A creator without a real bond prepays the frame fees from its own wallet: it sends lamports to the payer and posts the transaction signature here
   * (signed by the same wallet). The transfer must be a SUCCESSFUL system transfer FROM this wallet TO the payer, and counts once. The credit pays for that
   * wallet's later open_call requests (one `callFeeLamports` each).
   */
  async addCredit(body: unknown) {
    const r = this.verify<{ feeTx?: unknown }>(body, "add_credit");
    const sig = r.payload.feeTx;
    if (typeof sig !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{64,100}$/.test(sig)) throw new InputError("payload.feeTx must be the signature of your fee transfer");
    if (!this.o.budget || !this.o.chain?.readTransfers || !this.o.payerAddress) throw new InputError("this worker does not take prepaid fees");
    const transfers = await this.o.chain.readTransfers(sig);
    if (!transfers) throw new InputError("that transaction was not found on chain yet; wait a moment and retry");
    const mine = transfers.filter((t) => t.ok && t.from === r.authority && t.to === this.o.payerAddress);
    const paid = mine.reduce((n, t) => n + t.lamports, 0);
    if (paid <= 0) throw new InputError("that transaction did not send lamports from your wallet to the worker's payer");
    // L3: the transfer's on-chain time ages it (a transfer older than the ledger's horizon can no longer be credited)
    const blockTime = mine.every((t) => typeof t.blockTime === "number") ? Math.min(...mine.map((t) => t.blockTime as number)) : null;
    try { return { credit: this.o.budget.addCredit(r.authority, paid, sig, blockTime), callFeeLamports: this.o.callFeeLamports ?? 0 }; } catch (e) { if (e instanceof BudgetError) throw new InputError(e.message); throw e; }
  }

  /** Closes sessions that are idle or too old (called on every start and on a timer). Returns how many. */
  async sweep(): Promise<number> {
    const now = this.nowMs();
    let n = 0;
    for (const s of [...this.byKey.values()]) {
      const info = this.o.worker.streamInfo(s.streamId);
      const last = info?.lastFrameAt ?? 0;
      const noFrames = !info?.frames && !last && now - s.startedAt > this.limits.noFrameIdleMs;
      const idle = noFrames || now - Math.max(s.startedAt, last) > this.limits.idleMs;
      if (idle || now - s.startedAt > this.limits.maxSessionMs) {
        await this.end(s).catch(() => undefined);
        n++;
      }
    }
    return n;
  }

  private async isDerivedFeedKey(authority: string, feedKey: string): Promise<boolean> {
    if (!this.o.feedDeriver) return false;
    try { return (await this.o.feedDeriver.addressFor(authority)) === feedKey; } catch { return false; }
  }

  async start(body: unknown) {
    await this.sweep();
    const r = this.verify<{ stream?: unknown; mode?: unknown; allowScreenShare?: unknown }>(body, "start_stream");
    const stream = r.payload.stream;
    if (typeof stream !== "string" || !B58_RE.test(stream)) throw new InputError("payload.stream must be the onair_calls stream address");
    // per-wallet rate limit (a wallet is free to make, so this is what bounds the ingest ports it can hold)
    const now = this.nowMs();
    const hist = (this.starts.get(r.authority) ?? []).filter((t) => t > now - 3_600_000);
    if (hist.length && now - hist.at(-1)! < this.limits.minStartIntervalMs) throw new InputError("start a session at most once every few seconds; wait and retry");
    if (hist.length >= this.limits.maxStartsPerHour) throw new InputError("too many sessions from this wallet this hour");
    let creator: string;
    let tier: "credit" | "bonded" = "bonded";
    let bond: number | undefined;
    if (this.o.chain) {
      const st = await this.o.chain.readStream(stream);
      if (!st) throw new InputError("that stream does not exist on chain");
      if (st.isHouse) throw new InputError("house streams are not run from the Studio");
      if (st.authority !== r.authority && st.operator !== r.authority) throw new InputError("that stream does not belong to this wallet");
      const cr = await this.o.chain.readCreator(st.creator);
      if (!cr) throw new InputError("register your creator account before you start a session");
      if (this.o.feedKeys.length && !this.o.feedKeys.includes(cr.feedKey) && !(await this.isDerivedFeedKey(cr.authority, cr.feedKey))) throw new InputError("your creator's feed key is not one this worker signs frame roots with");
      creator = st.creator;
      // the payer covers a creator only against REAL stake: the creator's real bond must reach the configured minimum
      const minBond = this.o.minBondLamports ?? 0;
      // A Play creator has a Play bond and no real one. With the bond-weighted allowance off (coverPlayBonds, i.e. PROOF_PAYER_BOND_MULTIPLE=0) a posted Play bond counts as stake too.
      const staked = (minBond > 0 && (cr.bond?.real ?? 0n) >= BigInt(minBond)) || (!!this.o.coverPlayBonds && (cr.bond?.play ?? 0n) > 0n);
      tier = minBond <= 0 || staked ? "bonded" : "credit";
      // With no minimum every creator is covered, so there is no real bond to weigh the allowance by (a Play creator's real bond is 0, which would give a 0 allowance).
      bond = minBond <= 0 || this.o.coverPlayBonds ? undefined : Number(cr.bond?.real ?? 0n);
    } else creator = await creatorPda(r.authority, this.o.coreProgram); // no chain reader (a logging worker): nothing is paid, so nothing is gated
    const prev = this.byAuthority.get(r.authority);
    if (prev) await this.end(prev);
    const streamId = `studio-${randomBytes(6).toString("hex")}`;
    const ingest = await this.o.ingress.open(streamId, { allowScreenShare: r.payload.allowScreenShare === true });
    try {
      this.o.worker.startStream({ streamId, creator, source: ingest.source });
    } catch (e) {
      await ingest.close();
      throw e;
    }
    hist.push(now);
    this.starts.set(r.authority, hist);
    const s: Session = { authority: r.authority, stream, streamId, ingest, startedAt: now, calls: 0, tier, ...(bond !== undefined ? { bond } : {}) };
    this.byKey.set(ingest.streamKey, s);
    this.byAuthority.set(r.authority, s);
    return { streamKey: ingest.streamKey, ingestUrl: ingest.ingestUrl, whipUrl: ingest.whipUrl, kind: this.o.ingress.kind, streamId };
  }

  info(key: string) {
    const s = this.byKey.get(key);
    if (!s) return undefined;
    const i = this.o.worker.streamInfo(s.streamId);
    return { streamId: s.streamId, stream: s.stream, running: i?.running ?? false, frames: i?.frames ?? 0, lastFrameAt: i?.lastFrameAt ?? null, error: i?.error ?? null };
  }

  private session(authority: string, key: unknown) {
    const s = typeof key === "string" ? this.byKey.get(key) : undefined;
    if (!s || s.authority !== authority) throw new InputError("unknown stream key for this wallet");
    return s;
  }

  private async end(s: Session) {
    this.byKey.delete(s.ingest.streamKey);
    if (this.byAuthority.get(s.authority) === s) this.byAuthority.delete(s.authority);
    await this.o.worker.stopStream(s.streamId);
    await s.ingest.close();
  }

  async stop(body: unknown) {
    const r = this.verify<{ streamKey?: unknown }>(body, "stop_stream");
    const s = this.session(r.authority, r.payload.streamKey);
    await this.end(s);
    return { stopped: true };
  }

  /**
   * Sync without a chain reader, async with one. ZR5 (L9): a call that is already registered (or being registered right now) is answered again without
   * another debit: a client retry never burns credit twice. The worker enforces that the repeat names the same stream and window.
   */
  openCall(body: unknown): unknown {
    const r = this.verify<{ streamKey?: unknown; callId?: unknown; openAt?: unknown; lockAt?: unknown; watchEndsAt?: unknown }>(body, "open_call");
    const p = r.payload;
    const s = this.session(r.authority, p.streamKey);
    const n = (v: unknown) => (v === undefined ? undefined : Number(v));
    const callId = String(p.callId ?? "");
    const flying = this.opening.get(`${s.streamId}:${callId}`);
    if (flying) return flying;
    const spec = () => ({ callId, streamId: s.streamId, openAt: n(p.openAt) ?? NaN, lockAt: n(p.lockAt), watchEndsAt: n(p.watchEndsAt) });
    if (this.o.worker.hasCall?.(callId)) {
      // registered already: no debit, no session count. Without a chain reader the repeat must still match; with one it must be this session's stream's call.
      if (!this.o.chain) return this.o.worker.openCall(spec());
      return this.openChecked(s, callId, false);
    }
    if (s.calls >= this.limits.maxCallsPerSession) throw new InputError("this session already registered the most calls it may");
    const budget = this.o.budget;
    let paid: "credit" | "bonded" | undefined;
    try { paid = budget?.charge(r.authority, s.tier, s.bond); } catch (e) { if (e instanceof BudgetError) throw new InputError(e.message); throw e; }
    try {
      if (!this.o.chain) {
        s.calls++;
        return this.o.worker.openCall(spec());
      }
      const key = `${s.streamId}:${callId}`;
      const pending = this.openChecked(s, callId, true).catch((e) => { if (paid) budget?.refund(r.authority, paid); throw e; }).finally(() => this.opening.delete(key));
      this.opening.set(key, pending);
      return pending;
    } catch (e) { if (paid) budget?.refund(r.authority, paid); throw e; }
  }

  /** The call must be on chain, on this session's stream, unsettled; its window is the chain's. */
  private async openChecked(s: Session, callId: string, count: boolean) {
    if (!B58_RE.test(callId)) throw new InputError("callId must be the call's base58 subject pubkey");
    const c = await this.o.chain!.readCall(callId);
    if (!c) throw new InputError("that call does not exist on chain");
    if (c.stream !== s.stream) throw new InputError("that call belongs to another stream");
    if (c.outcome !== 0) throw new InputError("that call is already settled");
    if (count) s.calls++;
    return this.o.worker.openCall({ callId, streamId: s.streamId, openAt: c.openedAt * 1000, lockAt: c.lockAt * 1000, watchEndsAt: c.watchEndsAt * 1000, verified: true });
  }

  async shutdown() {
    for (const s of [...this.byKey.values()]) await this.end(s).catch(() => undefined);
  }
}
