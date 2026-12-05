import { createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto";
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
  /** the session's secret: it authenticates the publisher and names the session in later Studio requests */
  streamKey: string;
  ingestUrl: string;
  whipUrl?: string;
  /** what the browser sends as its WHIP bearer token (default: streamKey) */
  whipToken?: string;
  /** where viewers watch the stream (HLS playlist), when the ingest serves one */
  hlsUrl?: string;
  /** the two OBS fields (Settings > Stream > Custom), when they differ from ingestUrl + streamKey */
  obs?: { server: string; streamKey: string };
  source: SourceSpec;
  /** what restore() needs besides the key and path to rebuild this session after a restart (absent: the session cannot be restored) */
  persist?: Record<string, unknown>;
  close(): Promise<void>;
  /** Disconnects the publisher of this session's path, if the ingest can (MediaMTX). Throws when it could not be done. */
  kick?(): Promise<void>;
}
export interface StudioIngress {
  kind: "livekit" | "rtmp" | "mediamtx";
  /** `path`: the stream's public on-chain address (MediaMTX names its path after it) */
  open(streamId: string, opts?: { allowScreenShare?: boolean; path?: string }): Promise<IngestSession>;
  /** Rebuilds a session saved before a restart (same key, same URLs); undefined when it cannot be. */
  restore?(saved: { streamId: string; streamKey: string; path: string; persist: Record<string, unknown> }): IngestSession | undefined;
  /** True when this ingest can take a phone's WHIP publish (known before a session starts). */
  whip?: boolean;
  /** Disconnects whoever publishes to `path` (a path whose session is gone); absent when the ingest cannot. */
  kickPath?(path: string): Promise<void>;
  /** The paths that have a publisher now; absent when the ingest cannot tell. */
  publishingPaths?(): Promise<string[]>;
  /** The paths that have a publisher now, with the publisher's kind (MediaMTX's source type: rtmpConn, webRTCSession, rtspSession, ...). */
  publishers?(): Promise<{ path: string; type: string }[]>;
}

/** The worker's own RTMP ingest (an authenticating gate, then ffmpeg on stdin): one per session, on a port from a small pool. */
export function rtmpIngress(o: { listenUrl: string; publicUrl: string; portBase: number; ports: number }): StudioIngress {
  const used = new Set<number>();
  const session = (streamId: string, port: number, key: string): IngestSession => {
    used.add(port);
    const fill = (t: string) => t.replaceAll("{port}", String(port)).replaceAll("{streamKey}", key).replaceAll("{streamId}", streamId);
    return {
      streamKey: key,
      ingestUrl: fill(o.publicUrl),
      source: { kind: "url", url: fill(o.listenUrl), listen: true },
      persist: { port },
      close: async () => { used.delete(port); },
    };
  };
  return {
    kind: "rtmp",
    async open(streamId) {
      let port: number | undefined;
      for (let p = o.portBase; p < o.portBase + o.ports; p++) if (!used.has(p)) { port = p; break; }
      if (port === undefined) throw new InputError("every Studio ingest port is busy; try again in a minute");
      return session(streamId, port, randomKey());
    },
    restore(saved) {
      const port = Number(saved.persist.port);
      if (!Number.isInteger(port) || port < o.portBase || port >= o.portBase + o.ports || used.has(port)) return undefined;
      return session(saved.streamId, port, saved.streamKey);
    },
  };
}

/** The MediaMTX API calls the Studio makes (kick a publisher whose session ended, find publishers with no session); real HTTP client or a fake in tests. */
export interface MediaMtxApi {
  /** Kicks the path's publisher. Resolves when there was none; throws when MediaMTX could not be asked or refused. */
  kickPublisher(path: string): Promise<void>;
  /** The paths that have a publisher now (ready or with a source). */
  listPublishing?(): Promise<string[]>;
  /** The same, with each publisher's source type (rtmpConn, webRTCSession, rtspSession, ...; "" when MediaMTX gives none). */
  listSources?(): Promise<{ path: string; type: string }[]>;
}
/** The user name the proof worker presents to MediaMTX's control API (its password is PROOF_MEDIAMTX_API_PASS). */
export const MEDIAMTX_API_USER = "worker";
/**
 * MediaMTX's control API (v3) over plain HTTP on the internal network. The API is behind MediaMTX's HTTP auth (the proof worker answers it,
 * see StudioSessions.authorizeMedia): every call carries Basic worker:<PROOF_MEDIAMTX_API_PASS>.
 */
export function mediamtxApi(base: string, pass?: string, fetchImpl: typeof fetch = fetch): MediaMtxApi {
  const headers: Record<string, string> = pass ? { authorization: `Basic ${Buffer.from(`${MEDIAMTX_API_USER}:${pass}`).toString("base64")}` } : {};
  const listSources = async () => {
    const r = await fetchImpl(`${base}/v3/paths/list?itemsPerPage=1000`, { headers, signal: AbortSignal.timeout(3000) });
    if (!r.ok) throw new Error(`MediaMTX API paths/list answered ${r.status}`);
    const j = (await r.json()) as { items?: { name?: string; ready?: boolean; source?: { type?: string } | null }[] };
    return (j.items ?? []).filter((i) => typeof i.name === "string" && (i.ready || i.source)).map((i) => ({ path: i.name!, type: String(i.source?.type ?? "") }));
  };
  return {
    async kickPublisher(path) {
      const signal = AbortSignal.timeout(3000);
      const r = await fetchImpl(`${base}/v3/paths/get/${encodeURIComponent(path)}`, { headers, signal });
      if (r.status === 404) return; // no such path: nobody is publishing
      if (!r.ok) throw new Error(`MediaMTX API paths/get answered ${r.status}`);
      const p = (await r.json()) as { source?: { type?: string; id?: string } | null };
      const kind = { rtmpConn: "rtmpconns", webRTCSession: "webrtcsessions", rtspSession: "rtspsessions", srtConn: "srtconns" }[p.source?.type ?? ""];
      if (!kind || !p.source?.id) return;
      const k = await fetchImpl(`${base}/v3/${kind}/kick/${encodeURIComponent(p.source.id)}`, { method: "POST", headers, signal });
      if (!k.ok && k.status !== 404) throw new Error(`MediaMTX API ${kind}/kick answered ${k.status}`);
    },
    async listPublishing() {
      return (await listSources()).map((p) => p.path);
    },
    listSources,
  };
}

/** What a creator is told when MediaMTX refuses a publish for one of these reasons (the auth hook's answer reaches a WHIP client). */
export const MEDIA_REFUSALS = {
  obs_live: "Your OBS stream is live; stop it to go live from the phone",
  phone_live: "Your phone is live; stop it to stream from OBS",
  phone_cap: "Too many phones are live on this server right now; try again in a few minutes, or stream from OBS",
} as const;

/** The user name a MediaMTX publisher presents; the password is the session's stream key. */
export const MEDIAMTX_USER = "publisher";
/** The user name of MediaMTX's own FFmpeg (deploy/mediamtx-aac.sh), which republishes a phone's video with AAC audio; its password is PROOF_MEDIAMTX_TRANSCODER_PASS. */
export const MEDIAMTX_TRANSCODER_USER = "transcoder";
/** A phone publishes over WHIP to this hidden path in front of the stream address (src/<address>); viewers and the worker read <address>. */
export const MEDIAMTX_SRC_PREFIX = "src/";
/**
 * The stream a MediaMTX path belongs to: <address> (OBS, or the transcoder) and src/<address> (the phone) are one session's two paths.
 * undefined for any other name.
 */
export function mediaPathStream(path: string): { stream: string; src: boolean } | undefined {
  const src = path.startsWith(MEDIAMTX_SRC_PREFIX);
  const stream = src ? path.slice(MEDIAMTX_SRC_PREFIX.length) : path;
  return B58_RE.test(stream) ? { stream, src } : undefined;
}

/**
 * MediaMTX ingest: OBS publishes over RTMP to the path named after the stream's on-chain address; the phone publishes over WHIP to the hidden
 * path src/<address>, whose H.264 + Opus MediaMTX's own FFmpeg republishes to <address> with the video copied and the audio in AAC (deploy/
 * mediamtx-aac.sh), so viewers on any iPhone can play it. The creator's password is the session's secret key (MediaMTX asks POST /mediamtx/auth,
 * see StudioSessions.authorizeMedia). Viewers read <address>'s HLS; the worker reads <address> back over RTSP (inside the compose network) with
 * the URL source's restart loop, so its frames are what viewers see.
 * OBS: Server = rtmp://<host>:<port>/<stream address>?user=publisher&pass=<key>, Stream key empty (MediaMTX's documented OBS form).
 */
export function mediamtxIngress(o: { rtspBase: string; publicRtmp: string; publicWhip?: string; publicHls?: string; api?: MediaMtxApi }): StudioIngress {
  const session = (path: string, key: string): IngestSession => {
    if (!B58_RE.test(path)) throw new InputError("the stream address is not base58");
    const server = `${o.publicRtmp}/${path}?user=${MEDIAMTX_USER}&pass=${key}`;
    return {
      streamKey: key,
      ingestUrl: server,
      obs: { server, streamKey: "" },
      ...(o.publicWhip ? { whipUrl: `${o.publicWhip}/${MEDIAMTX_SRC_PREFIX}${path}/whip`, whipToken: `${MEDIAMTX_USER}:${key}` } : {}),
      ...(o.publicHls ? { hlsUrl: `${o.publicHls}/${path}/index.m3u8` } : {}),
      // the path may have no publisher yet (OBS not started, or the phone's AAC republish still starting): retried every 2 s at most, so a
      // creator's first frames are read soon after the video reaches MediaMTX
      source: { kind: "url", url: `${o.rtspBase}/${path}`, retryMaxMs: 2000 },
      persist: {},
      close: async () => undefined,
      // the publisher was let in while the session lived: once it ends, it is kicked (it cannot come back: its key no longer matches a session).
      // StudioSessions.end() decides whether to (not when the path already belongs to a newer session) and logs a failure.
      ...(o.api ? { kick: () => kickStream(path) } : {}),
    };
  };
  // A stream address names both of the session's paths: the phone's src/<address> first (its FFmpeg stops with it), then <address> (OBS or the
  // transcoder, which cannot come back: the auth hook refuses it once the session is gone). A src/ path is kicked alone.
  const kickStream = async (path: string) => {
    if (path.startsWith(MEDIAMTX_SRC_PREFIX)) return o.api!.kickPublisher(path);
    let err: unknown;
    for (const p of [MEDIAMTX_SRC_PREFIX + path, path]) await o.api!.kickPublisher(p).catch((e) => { err ??= e; });
    if (err) throw err;
  };
  return {
    kind: "mediamtx",
    whip: !!o.publicWhip,
    ...(o.api ? { kickPath: kickStream } : {}),
    ...(o.api?.listPublishing ? { publishingPaths: () => o.api!.listPublishing!() } : {}),
    ...(o.api?.listSources ? { publishers: () => o.api!.listSources!() } : {}),
    async open(_streamId, opts) {
      if (!opts?.path) throw new InputError("a MediaMTX session needs the stream address");
      return session(opts.path, randomKey());
    },
    restore(saved) {
      try { return session(saved.path, saved.streamKey); } catch { return undefined; }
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

/** A loopback address as MediaMTX reports a client's IP (127.0.0.0/8, ::1, or IPv4-mapped 127.x). */
function isLoopback(ip: unknown): boolean {
  if (typeof ip !== "string") return false;
  const v4 = ip.startsWith("::ffff:") ? ip.slice(7) : ip;
  return v4 === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}
function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function randomKey(): string {
  return randomBytes(18).toString("base64url").replace(/[-_]/g, "x");
}

export async function creatorPda(authority: string, coreProgram: Address): Promise<string> {
  const [pda] = await getProgramDerivedAddress({ programAddress: coreProgram, seeds: [Buffer.from("creator"), getAddressEncoder().encode(address(authority))] });
  return pda;
}

/** `tier`: "bonded" = the creator's REAL on-chain bond is at least the configured minimum (the payer covers its frame proofs); "credit" = no such bond, the creator prepays. */
interface Session {
  authority: string; stream: string; streamId: string; creator: string; ingest: IngestSession; startedAt: number;
  /** the last publish refused because the creator's other encoder held the stream: which one held it, and when (shown by the app for 30 s) */
  blocked?: { by: "obs" | "phone"; at: number };
  /** when the idle clocks start: the start, or the restart that restored the session (the worker's frame counters start again at 0) */
  activeSince: number;
  calls: number; tier: "credit" | "bonded"; /** the creator's real bond in lamports (L4); undefined without a chain reader */ bond?: number;
}
/** One saved session (studio-sessions.json). The file holds stream keys: written 0600 in the worker's data dir. */
interface SavedSession { authority: string; stream: string; streamId: string; creator: string; streamKey: string; startedAt: number; calls: number; tier: "credit" | "bonded"; bond?: number; persist: Record<string, unknown> }

/** What MediaMTX posts to authHTTPAddress (docs: "HTTP-based authentication"); every field may be missing or empty. */
export interface MediaAuthRequest { user?: string; password?: string; token?: string; ip?: string; action?: string; path?: string; protocol?: string; id?: string | null; query?: string }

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
  /** live sessions are saved here (JSON, 0600) and reloaded by restore() after a restart (default: memory only) */
  sessionFile?: string;
  /** PROOF_MEDIAMTX_API_PASS: MediaMTX's control API is allowed (action "api") only for user "worker" with this password; absent: the API is refused */
  mediaApiPass?: string;
  /**
   * PROOF_MAX_LIVE_WHIP: phones (WHIP publishes) live at once on this MediaMTX, each with its own AAC FFmpeg (~45 MB, a few % of a core);
   * a phone beyond it is refused (default 10, sized to the mediamtx container's mem_limit). 0 = no cap.
   */
  maxLiveWhip?: number;
  /** PROOF_MEDIAMTX_TRANSCODER_PASS: an RTSP publish to a live session's <address> is allowed only from loopback, as user "transcoder" with this password (MediaMTX's own FFmpeg); absent: refused */
  transcoderPass?: string;
  /** warnings (a failed save, a failed kick) */
  log?: (level: "info" | "warn" | "error", msg: string, fields?: Record<string, unknown>) => void;
}

export class StudioSessions {
  private readonly byKey = new Map<string, Session>();
  private readonly byAuthority = new Map<string, Session>();
  /** live sessions by stream address (MediaMTX's path name) */
  private readonly byStream = new Map<string, Session>();
  private readonly starts = new Map<string, number[]>();
  /**
   * Who publishes what on MediaMTX, for the auth hook (which must answer at once: MediaMTX asks it from inside its path manager, so the hook can
   * never call MediaMTX's API back). `polled` is MediaMTX's own list (refreshPublishers, every 2 s while a session lives); `pending` holds the
   * publishes this hook allowed in the last 15 s, which MediaMTX may not list yet (a phone's ICE takes a moment).
   */
  private readonly publishing = { polled: new Map<string, string>(), pending: new Map<string, number>() };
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
    return { feedKeys: this.o.feedKeys, ingest: this.o.ingress.kind, ...(this.o.ingress.whip ? { whip: true } : {}), ...(this.o.payerAddress ? { payer: this.o.payerAddress, callFeeLamports: this.o.callFeeLamports ?? 0, minBondLamports: this.o.minBondLamports ?? 0 } : {}) };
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
  async sweep(opts: { orphans?: boolean } = {}): Promise<number> {
    const now = this.nowMs();
    let n = 0;
    for (const s of [...this.byKey.values()]) {
      const info = this.o.worker.streamInfo(s.streamId);
      const last = info?.lastFrameAt ?? 0;
      const noFrames = !info?.frames && !last && now - s.activeSince > this.limits.noFrameIdleMs;
      const idle = noFrames || now - Math.max(s.activeSince, last) > this.limits.idleMs;
      if (idle || now - s.startedAt > this.limits.maxSessionMs) {
        await this.end(s).catch(() => undefined);
        n++;
      }
    }
    if (opts.orphans !== false) await this.kickOrphans();
    return n;
  }

  /**
   * Publishers with no live session (left over from a session that ended while its kick failed, or one not restored after a restart):
   * every path that has a publisher but no entry in byStream is kicked. Best effort; failures are logged. Returns how many were kicked.
   */
  async kickOrphans(): Promise<number> {
    const { publishingPaths, kickPath } = this.o.ingress;
    if (!publishingPaths || !kickPath) return 0;
    let paths: string[];
    try { paths = await publishingPaths(); } catch (e) { this.warn("could not list MediaMTX publishers", e); return 0; }
    let n = 0;
    for (const p of paths) {
      // src/<address> (a phone) belongs to the session of <address>
      if (this.byStream.has(mediaPathStream(p)?.stream ?? p)) continue;
      try { await kickPath(p); n++; this.o.log?.("info", "kicked a publisher with no live session", { path: p }); } catch (e) { this.warn("could not kick a publisher with no live session", e, { path: p }); }
    }
    return n;
  }

  /** Reads MediaMTX's publishers for the auth hook's OBS/phone check and phone cap (see `publishing`). Best effort: a failed read keeps the last list. */
  async refreshPublishers(): Promise<void> {
    const list = this.o.ingress.publishers;
    if (!list) return;
    if (!this.byStream.size) { this.publishing.polled.clear(); return; }
    try {
      const rows = await list();
      this.publishing.polled = new Map(rows.map((r) => [r.path, r.type]));
    } catch (e) { this.warn("could not list MediaMTX publishers", e); }
  }

  private pendingLive(path: string) {
    const t = this.publishing.pending.get(path);
    if (t === undefined) return false;
    if (t > this.nowMs()) return true;
    this.publishing.pending.delete(path);
    return false;
  }
  /** A phone publishes (or was just let in to publish) src/<stream>. */
  private phoneLive(stream: string) { const p = MEDIAMTX_SRC_PREFIX + stream; return this.publishing.polled.has(p) || this.pendingLive(p); }
  /** OBS publishes (or was just let in to publish) <stream> over RTMP. The transcoder's RTSP publish of <stream> is the phone, not OBS. */
  private obsLive(stream: string) { return this.publishing.polled.get(stream) === "rtmpConn" || this.pendingLive(stream); }
  private livePhones() {
    const n = new Set<string>();
    for (const p of this.publishing.polled.keys()) if (p.startsWith(MEDIAMTX_SRC_PREFIX)) n.add(p);
    for (const p of [...this.publishing.pending.keys()]) if (p.startsWith(MEDIAMTX_SRC_PREFIX) && this.pendingLive(p)) n.add(p);
    return n.size;
  }

  private warn(msg: string, e: unknown, fields: Record<string, unknown> = {}) {
    this.o.log?.("warn", msg, { ...fields, error: e instanceof Error ? e.message : String(e) });
  }

  private async isDerivedFeedKey(authority: string, feedKey: string): Promise<boolean> {
    if (!this.o.feedDeriver) return false;
    try { return (await this.o.feedDeriver.addressFor(authority)) === feedKey; } catch { return false; }
  }

  async start(body: unknown) {
    // the orphan check (MediaMTX API calls) is left to the timer: a start must not wait on it
    await this.sweep({ orphans: false });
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
    const ingest = await this.o.ingress.open(streamId, { allowScreenShare: r.payload.allowScreenShare === true, path: stream });
    try {
      this.o.worker.startStream({ streamId, creator, source: ingest.source });
    } catch (e) {
      await ingest.close();
      throw e;
    }
    hist.push(now);
    this.starts.set(r.authority, hist);
    // a stream has one live session: another wallet's (the stream's operator) earlier session on it ends here
    const other = this.byStream.get(stream);
    if (other) await this.end(other).catch(() => undefined);
    const s: Session = { authority: r.authority, stream, streamId, creator, ingest, startedAt: now, activeSince: now, calls: 0, tier, ...(bond !== undefined ? { bond } : {}) };
    this.add(s);
    this.save();
    return {
      streamKey: ingest.streamKey, ingestUrl: ingest.ingestUrl, whipUrl: ingest.whipUrl, kind: this.o.ingress.kind, streamId,
      ...(ingest.whipToken ? { whipToken: ingest.whipToken } : {}), ...(ingest.hlsUrl ? { hlsUrl: ingest.hlsUrl } : {}), ...(ingest.obs ? { obs: ingest.obs } : {}),
    };
  }

  private add(s: Session) {
    this.byKey.set(s.ingest.streamKey, s);
    this.byAuthority.set(s.authority, s);
    this.byStream.set(s.stream, s);
  }

  /** Writes the live sessions that can be restored (atomic: temp file, fsync, rename). A failed write is logged by the caller's absence of a file, never fatal. */
  private save() {
    const file = this.o.sessionFile;
    if (!file) return;
    const rows: SavedSession[] = [...this.byKey.values()].filter((s) => s.ingest.persist).map((s) => ({
      authority: s.authority, stream: s.stream, streamId: s.streamId, creator: s.creator, streamKey: s.ingest.streamKey, startedAt: s.startedAt,
      calls: s.calls, tier: s.tier, ...(s.bond !== undefined ? { bond: s.bond } : {}), persist: s.ingest.persist!,
    }));
    try {
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ v: 1, sessions: rows }), { mode: 0o600 });
      const fd = openSync(tmp, "r");
      try { fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(tmp, file);
    } catch (e) { this.warn("studio sessions not saved (they still live in memory; a restart would lose them)", e, { file }); }
  }

  /**
   * After a restart: reloads the saved sessions that are still within their maximum age, rebuilds each one's ingest with the same key and URLs
   * (the creator's OBS and phone keep working) and restarts its frame source under the same stream id, so open calls keep getting frames.
   * Returns how many were restored.
   */
  async restore(): Promise<number> {
    const file = this.o.sessionFile;
    if (!file || !existsSync(file)) return 0;
    let rows: SavedSession[] = [];
    try { rows = (JSON.parse(readFileSync(file, "utf8")) as { sessions?: SavedSession[] }).sessions ?? []; } catch (e) { rows = []; this.warn("studio sessions file unreadable; publishers without a session are kicked", e, { file }); }
    const now = this.nowMs();
    let n = 0;
    // paths of rows that are not restored: their publishers (still streaming into MediaMTX) have no session any more
    const skipped: string[] = [];
    for (const row of rows) {
      if (!row || typeof row.streamKey !== "string" || typeof row.stream !== "string" || typeof row.streamId !== "string" || typeof row.authority !== "string") continue;
      if (now - Number(row.startedAt) > this.limits.maxSessionMs || this.byKey.has(row.streamKey) || this.byStream.has(row.stream) || this.byAuthority.has(row.authority)) { skipped.push(row.stream); continue; }
      const ingest = this.o.ingress.restore?.({ streamId: row.streamId, streamKey: row.streamKey, path: row.stream, persist: row.persist ?? {} });
      if (!ingest) { skipped.push(row.stream); continue; }
      try {
        this.o.worker.startStream({ streamId: row.streamId, creator: row.creator, source: ingest.source });
      } catch {
        await ingest.close().catch(() => undefined);
        skipped.push(row.stream);
        continue;
      }
      this.add({ authority: row.authority, stream: row.stream, streamId: row.streamId, creator: row.creator, ingest, startedAt: Number(row.startedAt), activeSince: now, calls: Number(row.calls) || 0, tier: row.tier === "credit" ? "credit" : "bonded", ...(typeof row.bond === "number" ? { bond: row.bond } : {}) });
      n++;
    }
    this.save();
    const kick = this.o.ingress.kickPath;
    if (kick) {
      for (const p of new Set(skipped)) {
        if (this.byStream.has(p)) continue; // another restored session owns that path now
        await kick(p).catch((e) => this.warn("could not kick the publisher of a session that was not restored", e, { path: p }));
      }
    }
    return n;
  }

  /**
   * MediaMTX's authHTTPAddress (POST /mediamtx/auth). Publishing is allowed only to a live session's paths: OBS over RTMP to <address> and the
   * phone over WHIP (WebRTC) to src/<address>, each with that session's key (as the password, a "publisher:<key>" or bare bearer token, or a pass=
   * query parameter); and MediaMTX's own FFmpeg over RTSP to <address>, from loopback, as user "transcoder" with PROOF_MEDIAMTX_TRANSCODER_PASS.
   * Reading is public over HLS and WebRTC (viewers) and RTSP (the worker and the transcoder, internal only); RTMP/SRT reads, playback and every
   * other action are refused.
   */
  authorizeMedia(req: MediaAuthRequest): boolean {
    return this.authorizeMediaDetail(req).ok;
  }

  /**
   * authorizeMedia with the reason of a refusal that the creator can act on (MediaMTX passes the hook's answer on to a WHIP client):
   *   obs_live    a phone's WHIP publish while OBS holds the stream (the two would take <address> from each other in turn)
   *   phone_live  an OBS publish while the phone holds it
   *   phone_cap   a phone beyond PROOF_MAX_LIVE_WHIP
   */
  authorizeMediaDetail(req: MediaAuthRequest): { ok: boolean; reason?: keyof typeof MEDIA_REFUSALS } {
    const ok = this.checkMedia(req);
    if (ok !== true) return ok === false ? { ok: false } : { ok: false, reason: ok };
    // a creator's publish that is let in counts as live at once (MediaMTX lists it only once it is up)
    const p = req.action === "publish" && req.protocol !== "rtsp" ? String(req.path ?? "") : "";
    if (p) this.publishing.pending.set(p, this.nowMs() + 15_000);
    return { ok: true };
  }

  private checkMedia(req: MediaAuthRequest): boolean | keyof typeof MEDIA_REFUSALS {
    const action = String(req.action ?? "");
    const protocol = String(req.protocol ?? "");
    // MediaMTX's control API (internal network only): the proof worker itself, with its own password, and nobody else on the network
    if (action === "api") return !!this.o.mediaApiPass && req.user === MEDIAMTX_API_USER && typeof req.password === "string" && safeEqual(req.password, this.o.mediaApiPass);
    // reads are excluded from the hook in deploy/mediamtx.yml (HLS keeps playing while the worker restarts); this answers when they are not
    if (action === "read") return protocol === "hls" || protocol === "webrtc" || protocol === "rtsp";
    if (action !== "publish") return false;
    const p = mediaPathStream(String(req.path ?? ""));
    const s = p ? this.byStream.get(p.stream) : undefined;
    if (!p || !s) return false;
    // the transcoder: RTSP to <address> only, from MediaMTX's own loopback (other containers reach 8554 from their network address), with its password
    if (protocol === "rtsp") {
      return !p.src && !!this.o.transcoderPass && isLoopback(req.ip) && req.user === MEDIAMTX_TRANSCODER_USER && typeof req.password === "string" && safeEqual(req.password, this.o.transcoderPass);
    }
    // the creator: OBS over RTMP to <address>, the phone over WHIP to src/<address> (a WHIP publish to <address> would skip the AAC transcode)
    const creatorPath = (protocol === "rtmp" && !p.src) || (protocol === "webrtc" && p.src);
    if (!creatorPath) return false;
    const want = s.ingest.streamKey;
    const q = new URLSearchParams(String(req.query ?? ""));
    const token = String(req.token ?? "");
    const given = [req.password, token, token.includes(":") ? token.slice(token.indexOf(":") + 1) : undefined, q.get("pass") ?? undefined]
      .filter((v): v is string => typeof v === "string" && v.length > 0);
    if (!given.some((g) => safeEqual(g, want))) return false;
    // One encoder at a time (overridePublisher would let OBS and the phone's transcoder take <address> from each other every few seconds).
    // The same encoder reconnecting is let in (it takes its own path back).
    if (protocol === "rtmp" && this.phoneLive(p.stream)) { s.blocked = { by: "phone", at: this.nowMs() }; return "phone_live"; }
    if (protocol === "webrtc" && this.obsLive(p.stream)) { s.blocked = { by: "obs", at: this.nowMs() }; return "obs_live"; }
    const cap = this.o.maxLiveWhip ?? 10;
    if (protocol === "webrtc" && cap > 0 && !this.phoneLive(p.stream) && this.livePhones() >= cap) return "phone_cap";
    return true;
  }

  info(key: string) {
    const s = this.byKey.get(key);
    if (!s) return undefined;
    const i = this.o.worker.streamInfo(s.streamId);
    const blocked = s.blocked && this.nowMs() - s.blocked.at < 30_000 ? { blockedBy: s.blocked.by } : {};
    return { streamId: s.streamId, stream: s.stream, running: i?.running ?? false, frames: i?.frames ?? 0, lastFrameAt: i?.lastFrameAt ?? null, error: i?.error ?? null, ...blocked };
  }

  private session(authority: string, key: unknown) {
    const s = typeof key === "string" ? this.byKey.get(key) : undefined;
    if (!s || s.authority !== authority) throw new InputError("unknown stream key for this wallet");
    return s;
  }

  private async end(s: Session) {
    this.byKey.delete(s.ingest.streamKey);
    if (this.byAuthority.get(s.authority) === s) this.byAuthority.delete(s.authority);
    if (this.byStream.get(s.stream) === s) this.byStream.delete(s.stream);
    this.save();
    await this.o.worker.stopStream(s.streamId);
    await s.ingest.close();
    // kick the publisher, unless the path already belongs to a newer session (started while this one was being ended): that publisher is not ours
    if (s.ingest.kick && !this.byStream.has(s.stream)) {
      await s.ingest.kick().catch((e) => this.warn("could not kick the publisher of an ended session (the idle sweep retries)", e, { path: s.stream }));
    }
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
        this.save();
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
    if (count) { s.calls++; this.save(); }
    return this.o.worker.openCall({ callId, streamId: s.streamId, openAt: c.openedAt * 1000, lockAt: c.lockAt * 1000, watchEndsAt: c.watchEndsAt * 1000, verified: true });
  }

  /**
   * Process exit: stops the worker's readers but keeps the saved sessions (and the publishers) so the next start restores them. Ending them is
   * what stop() and the idle sweep do.
   */
  async shutdown(opts: { endSessions?: boolean } = {}) {
    if (opts.endSessions || !this.o.sessionFile) {
      for (const s of [...this.byKey.values()]) await this.end(s).catch(() => undefined);
      return;
    }
    for (const s of [...this.byKey.values()]) await this.o.worker.stopStream(s.streamId).catch(() => undefined);
  }
}
