import { createPublicKey, randomBytes, verify } from "node:crypto";
import { getAddressEncoder, getProgramDerivedAddress, address, type Address } from "@solana/kit";
import type { CallSpec, SourceSpec, StreamSpec } from "./worker.js";
import { InputError } from "./worker.js";

/**
 * Studio routes: the creator's own browser starts and stops their ingest and registers their calls,
 * authenticated by a wallet signature instead of the internal bearer token.
 *
 * Signed request body: { message, signature } where message is the UTF-8 JSON
 *   { "domain": "onair-studio-v1", "action": "...", "authority": "<base58 wallet>", "ts": <unix s>, "payload": {...} }
 * and signature is the wallet's Ed25519 signature over those exact bytes, as 128 hex characters.
 * Messages older than five minutes and reused signatures are refused.
 *
 *   GET  /studio/config                    { feedKeys, ingest }   feed keys this worker can sign frame roots with
 *   POST /studio/streams        start_stream { stream, mode }    -> { streamKey, ingestUrl, whipUrl?, kind, streamId }
 *   GET  /studio/streams/:key               stream info (running, frames, lastFrameAt); the key is the secret
 *   POST /studio/streams/stop   stop_stream  { streamKey }
 *   POST /studio/calls          open_call    { streamKey, callId, openAt, lockAt, watchEndsAt }  (unix ms)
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

export class ReplayGuard {
  private readonly seen = new Map<string, number>();
  constructor(private readonly windowS = 300) {}
  use(sig: string, nowS: number): boolean {
    for (const [k, t] of this.seen) if (t < nowS - 2 * this.windowS) this.seen.delete(k);
    if (this.seen.has(sig)) return false;
    this.seen.set(sig, nowS);
    return true;
  }
}

export function verifyStudioRequest<P>(body: unknown, action: string, nowS: number, guard: ReplayGuard, windowS = 300): { authority: string; payload: P } {
  const b = body as { message?: unknown; signature?: unknown } | null;
  if (!b || typeof b.message !== "string" || typeof b.signature !== "string") throw new InputError("message and signature are required");
  if (!/^[0-9a-f]{128}$/i.test(b.signature)) throw new InputError("signature must be 64 bytes of hex");
  let m: { domain?: unknown; action?: unknown; authority?: unknown; ts?: unknown; payload?: unknown };
  try { m = JSON.parse(b.message); } catch { throw new InputError("message is not JSON"); }
  if (m.domain !== STUDIO_DOMAIN) throw new InputError("wrong domain");
  if (m.action !== action) throw new InputError(`message is for ${String(m.action)}, not ${action}`);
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
  open(streamId: string): Promise<IngestSession>;
}

/** The worker's own RTMP listener: one ffmpeg -listen 1 per session, on a port from a small pool. */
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
    async open(streamId) {
      const room = `onair-${streamId}`;
      const identity = "encoder";
      const ing = await api.createIngress(input, { roomName: room, participantIdentity: identity, name: room });
      return {
        streamKey: ing.streamKey,
        ingestUrl: ing.url,
        whipUrl: input === "whip" ? ing.url : undefined,
        source: { kind: "livekit", room, identity },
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

interface Session { authority: string; stream: string; streamId: string; ingest: IngestSession }

/** The worker calls this layer needs (ProofWorker satisfies it). */
export interface StudioWorker {
  startStream(spec: StreamSpec): unknown;
  stopStream(streamId: string): Promise<boolean>;
  streamInfo(streamId: string): { running: boolean; frames: number; lastFrameAt: number | null; error: string | null } | undefined;
  openCall(spec: CallSpec): unknown;
}

export class StudioSessions {
  private readonly byKey = new Map<string, Session>();
  private readonly byAuthority = new Map<string, Session>();
  readonly guard = new ReplayGuard();

  constructor(private readonly o: { worker: StudioWorker; ingress: StudioIngress; feedKeys: string[]; coreProgram: Address; now?: () => number }) {}

  private nowS() { return Math.floor((this.o.now?.() ?? Date.now()) / 1000); }

  config() {
    return { feedKeys: this.o.feedKeys, ingest: this.o.ingress.kind };
  }

  async start(body: unknown) {
    const r = verifyStudioRequest<{ stream?: unknown; mode?: unknown }>(body, "start_stream", this.nowS(), this.guard);
    const stream = r.payload.stream;
    if (typeof stream !== "string" || !B58_RE.test(stream)) throw new InputError("payload.stream must be the onair_calls stream address");
    const prev = this.byAuthority.get(r.authority);
    if (prev) await this.end(prev);
    const streamId = `studio-${randomBytes(6).toString("hex")}`;
    const ingest = await this.o.ingress.open(streamId);
    const creator = await creatorPda(r.authority, this.o.coreProgram);
    try {
      this.o.worker.startStream({ streamId, creator, source: ingest.source });
    } catch (e) {
      await ingest.close();
      throw e;
    }
    const s: Session = { authority: r.authority, stream, streamId, ingest };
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
    const r = verifyStudioRequest<{ streamKey?: unknown }>(body, "stop_stream", this.nowS(), this.guard);
    const s = this.session(r.authority, r.payload.streamKey);
    await this.end(s);
    return { stopped: true };
  }

  openCall(body: unknown) {
    const r = verifyStudioRequest<{ streamKey?: unknown; callId?: unknown; openAt?: unknown; lockAt?: unknown; watchEndsAt?: unknown }>(body, "open_call", this.nowS(), this.guard);
    const p = r.payload;
    const s = this.session(r.authority, p.streamKey);
    const n = (v: unknown) => (v === undefined ? undefined : Number(v));
    return this.o.worker.openCall({ callId: String(p.callId ?? ""), streamId: s.streamId, openAt: n(p.openAt) ?? NaN, lockAt: n(p.lockAt), watchEndsAt: n(p.watchEndsAt) });
  }

  async shutdown() {
    for (const s of [...this.byKey.values()]) await this.end(s).catch(() => undefined);
  }
}
