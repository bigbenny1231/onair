/**
 * Onair Bridge feeds (docs/build/BRIDGE_FEED.md). A Bridge connects to `/bridge?feedKey=<base58>&sessionId=<hex>`.
 * The expected feed key is the `feed_key` of a creator account on chain (read through the indexer, never
 * taken from a frame alone: an unknown key is refused). Every frame goes through apps/bridge's own
 * `FeedChecker`, the reference checker, so the relay accepts exactly what the protocol allows: signatures,
 * this deployment's program id, the nonce from this hello, no replay or gap, an intact hash chain, sane
 * clocks, and settles whose leaves, evidence root, decision event and precompile data all match.
 *
 * Accepted events are acked and forwarded to the rooms of the creator's streams. Accepted settles go to whoever
 * settles: WebSocket subscribers on `/settlers` (bearer token) and/or an HTTP POST target; with none connected
 * they are queued and handed over when a settler connects. Sessions are kept in memory so a reconnecting
 * Bridge resumes at the relay's seq.
 */
import { randomBytes } from "node:crypto";
import { fromBase58, hexToBytes } from "@onair/bridge/src/bytes.ts";
import { decodeEventMessage, FeedChecker, kindName, programIdBytes, type BridgeFrame, type SettleFrame } from "@onair/bridge/src/protocol.ts";
import type { CreatorRow, IndexerClient } from "./indexer.ts";

export interface BridgeSocket { send(msg: string): void; close(code?: number, reason?: string): void }
export interface SettlerSocket { send(msg: string): void }
export interface RoomSink { publish(line: { type: "bridge" | "system" | "call"; room: string; [k: string]: unknown }): void }

interface Session { checker: FeedChecker; creator: CreatorRow; rooms: string[]; roomsAt: number; settled: Set<string>; sock?: BridgeSocket; game?: string; lastEventAt?: number }

/** What Studio shows for a feed key: GET /bridges/:feedKey. */
export interface BridgeLive { connected: boolean; game?: string; lastEventAt?: number }

export interface SettleDelivery { creator: string; feedKey: string; sessionId: string; frame: SettleFrame; at: number }

export interface BridgeOptions {
  indexer: IndexerClient;
  rooms: RoomSink;
  proofProgramId: string;
  settleUrl?: string;
  settleToken?: string;
  log: (m: string, extra?: Record<string, unknown>) => void;
  now?: () => number;
  fetch?: typeof fetch;
}

export class BridgeHub {
  private sessions = new Map<string, Session>();
  private settlers = new Set<SettlerSocket>();
  private queue: SettleDelivery[] = [];
  readonly programId: Uint8Array;
  accepted = 0;
  rejected = 0;

  private readonly o: BridgeOptions;
  constructor(o: BridgeOptions) {
    this.o = o;
    this.programId = programIdBytes(o.proofProgramId);
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  /** A Bridge connected; returns the frame handler, or undefined after refusing the connection. */
  async open(sock: BridgeSocket, query: URLSearchParams): Promise<((raw: string) => void) | undefined> {
    const feedKey = query.get("feedKey") ?? "";
    const sessionId = (query.get("sessionId") ?? "").toLowerCase();
    let keyBytes: Uint8Array;
    try {
      keyBytes = fromBase58(feedKey);
      if (keyBytes.length !== 32 || !/^[0-9a-f]{32}$/.test(sessionId)) throw new Error();
    } catch {
      this.refuse(sock, "feedKey (base58, 32 bytes) and sessionId (16 bytes hex) are required");
      return undefined;
    }
    const creator = await this.o.indexer.creatorByFeedKey(feedKey);
    if (!creator) {
      this.refuse(sock, "this feed key is not on any creator account");
      return undefined;
    }
    const nonce = new Uint8Array(randomBytes(32));
    const key = `${feedKey}:${sessionId}`;
    const prev = this.sessions.get(key);
    let checker: FeedChecker;
    if (prev?.checker.sessionId) {
      checker = new FeedChecker({ feedKey: keyBytes, relayNonce: nonce, programId: this.programId, resume: { sessionId: prev.checker.sessionId, nextSeq: prev.checker.nextSeq, prevDigest: prev.checker.prevDigest } });
      for (const [k, v] of prev.checker.messages) checker.messages.set(k, v);
      checker.lastAtMs = prev.checker.lastAtMs;
    } else checker = new FeedChecker({ feedKey: keyBytes, relayNonce: nonce, programId: this.programId });
    const session: Session = { checker, creator, rooms: prev?.rooms ?? [], roomsAt: prev?.roomsAt ?? 0, settled: prev?.settled ?? new Set(), sock, game: prev?.game, lastEventAt: prev?.lastEventAt };
    this.sessions.set(key, session);
    if (this.sessions.size > 500) this.sessions.delete(this.sessions.keys().next().value!);
    const resume = prev?.checker.sessionId ? { sessionId, nextSeq: Number(prev.checker.nextSeq) } : undefined;
    sock.send(JSON.stringify({ type: "hello", nonce: Buffer.from(nonce).toString("hex"), serverTimeMs: this.now(), ...(resume ? { resume } : {}) }));
    this.o.log("bridge connected", { creator: creator.id, sessionId, resume: resume?.nextSeq ?? null });
    let chain = Promise.resolve();
    return (raw) => {
      chain = chain.then(() => this.onFrame(sock, session, key, raw)).catch(() => undefined);
    };
  }

  private refuse(sock: BridgeSocket, message: string): void {
    this.rejected++;
    sock.send(JSON.stringify({ type: "error", message }));
    sock.close(1008, message.slice(0, 120));
  }

  private async roomsOf(s: Session): Promise<string[]> {
    if (s.rooms.length && this.now() - s.roomsAt < 30_000) return s.rooms;
    const streams = await this.o.indexer.streamsOf(s.creator.id);
    const rooms = new Set<string>();
    for (const st of streams) for (const r of (await this.o.indexer.roomsFor(st.id)).rooms) rooms.add(r);
    s.rooms = [...rooms];
    s.roomsAt = this.now();
    return s.rooms;
  }

  private async onFrame(sock: BridgeSocket, s: Session, key: string, raw: string): Promise<void> {
    let frame: BridgeFrame | { type: "call_rejected"; subject?: string; reason?: string };
    try {
      frame = JSON.parse(raw);
    } catch {
      return this.refuse(sock, "frames must be JSON");
    }
    if (frame.type === "call_rejected") {
      for (const room of await this.roomsOf(s)) this.o.rooms.publish({ type: "system", room, text: "A call was not valid for this game and did not open", subject: String(frame.subject ?? "") });
      return;
    }
    if (frame.type !== "session" && frame.type !== "event" && frame.type !== "settle") return this.refuse(sock, "unknown frame type");
    try {
      s.checker.accept(frame as BridgeFrame, this.now());
    } catch (e) {
      this.o.log("bridge frame refused", { creator: s.creator.id, error: (e as Error).message });
      this.sessions.delete(key);
      return this.refuse(sock, (e as Error).message);
    }
    this.accepted++;
    if (frame.type === "session" && typeof (frame as { game?: unknown }).game === "string") s.game = (frame as { game: string }).game;
    if (frame.type === "event") {
      s.lastEventAt = this.now();
      sock.send(JSON.stringify({ type: "ack", seq: frame.seq }));
      const e = decodeEventMessage(hexToBytes(frame.msg));
      let payload: unknown = null;
      try {
        payload = JSON.parse(e.payload);
      } catch {
        /* decoders already reject non-canonical JSON */
      }
      const kind = kindName(e.kind) ?? `kind_${e.kind}`;
      for (const room of await this.roomsOf(s)) this.o.rooms.publish({ type: "bridge", room, creator: s.creator.id, seq: Number(e.seq), kind, atMs: Number(e.atMs), payload });
      return;
    }
    if (frame.type === "settle") {
      const f = frame as SettleFrame;
      if (!s.settled.has(f.subject)) {
        s.settled.add(f.subject);
        await this.deliver({ creator: s.creator.id, feedKey: key.split(":")[0]!, sessionId: key.split(":")[1]!, frame: f, at: this.now() });
      }
      sock.send(JSON.stringify({ type: "settle_ack", subject: f.subject }));
    }
  }

  private async deliver(d: SettleDelivery): Promise<void> {
    const msg = JSON.stringify({ type: "settle", ...d });
    let sent = 0;
    for (const s of this.settlers) {
      s.send(msg);
      sent++;
    }
    if (this.o.settleUrl) {
      try {
        const r = await (this.o.fetch ?? fetch)(this.o.settleUrl, {
          method: "POST",
          headers: { "content-type": "application/json", ...(this.o.settleToken ? { authorization: `Bearer ${this.o.settleToken}` } : {}) },
          body: msg,
          signal: AbortSignal.timeout(10_000),
        });
        if (r.ok) sent++;
        else this.o.log("settle POST refused", { status: r.status, subject: d.frame.subject });
      } catch (e) {
        this.o.log("settle POST failed", { error: (e as Error).message, subject: d.frame.subject });
      }
    }
    if (!sent) {
      this.queue.push(d);
      if (this.queue.length > 1000) this.queue.shift();
    }
    this.o.log("bridge settle accepted", { creator: d.creator, subject: d.frame.subject, outcome: d.frame.outcome, delivered: sent, queued: sent ? 0 : this.queue.length });
  }

  /** A settler (keeper, proof worker) subscribed: it gets every queued settle first. */
  addSettler(s: SettlerSocket): () => void {
    this.settlers.add(s);
    for (const d of this.queue.splice(0)) s.send(JSON.stringify({ type: "settle", ...d }));
    return () => this.settlers.delete(s);
  }

  /** A Bridge socket closed. */
  closed(sock: BridgeSocket): void {
    for (const s of this.sessions.values()) if (s.sock === sock) s.sock = undefined;
  }

  /** Live state of every session of one feed key (connected while any of its sockets is open). */
  live(feedKey: string): BridgeLive {
    const out: BridgeLive = { connected: false };
    for (const [k, s] of this.sessions) {
      if (!k.startsWith(`${feedKey}:`)) continue;
      if (s.sock) out.connected = true;
      if (s.lastEventAt != null && s.lastEventAt >= (out.lastEventAt ?? -1)) { out.lastEventAt = s.lastEventAt; if (s.game) out.game = s.game; }
      else if (s.game && !out.game) out.game = s.game;
    }
    return out;
  }

  status(): Record<string, unknown> {
    return { sessions: this.sessions.size, settlers: this.settlers.size, queuedSettles: this.queue.length, accepted: this.accepted, rejected: this.rejected };
  }
}
