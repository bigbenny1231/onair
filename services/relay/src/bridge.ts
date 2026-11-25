/**
 * Onair Bridge feeds (docs/build/BRIDGE_FEED.md). A Bridge connects to `/bridge?feedKey=<base58>&sessionId=<hex>`.
 * The expected feed key is the `feed_key` of a creator account on chain (read through the indexer, never
 * taken from a frame alone: an unknown key is refused). Every frame goes through apps/bridge's own
 * `FeedChecker`, the reference checker, so the relay accepts exactly what the protocol allows: signatures,
 * this deployment's program id, the nonce from this hello, no replay or gap, an intact hash chain, sane
 * clocks, and settles whose leaves, evidence root, decision event and precompile data all match.
 *
 * Accepted events are acked and forwarded to the rooms of the creator's streams. The relay also sends the Bridge the
 * creator's open calls (`call` frames, read from chain through the indexer; docs/build/BRIDGE_FEED.md).
 *
 * Accepted settles are written to the durable SettleStore first, then handed to the settler (the WebSocket subscribers
 * on `/settlers`, bearer token; and/or an HTTP POST target that answers `{"settled":true}`). The Bridge gets its
 * `settle_ack` only when the settler reports the verdict confirmed on chain (or refused for good), never when the settle
 * was merely queued; a Bridge that never got the ack resends and is answered from the store. Sessions are kept in
 * memory (only after a valid session frame, LRU, live sockets pinned) so a reconnecting Bridge resumes at the relay's seq.
 */
import { randomBytes } from "node:crypto";
import { fromBase58, hexToBytes } from "@onair/bridge/src/bytes.ts";
import { isScoreEvent, rememberScore, scoreForSettle, type ScoreEvent } from "./feed-value.ts";
import { decodeEventMessage, decodeSettleMessage, FeedChecker, kindName, programIdBytes, type BridgeFrame, type SettleFrame } from "@onair/bridge/src/protocol.ts";
import { toBase58 } from "@onair/bridge/src/bytes.ts";
import type { CreatorRow, IndexerClient } from "./indexer.ts";
import { SettleStore, settleKey, type SettleDelivery } from "./settle-store.ts";

export type { SettleDelivery } from "./settle-store.ts";

export interface BridgeSocket { send(msg: string): void; close(code?: number, reason?: string): void }
export interface SettlerSocket { send(msg: string): void }
export interface RoomSink { publish(line: { type: "bridge" | "system" | "call" | "retract"; room: string; [k: string]: unknown }): void }

interface Session {
  checker: FeedChecker;
  /** The creator this session speaks for; with an ambiguous (duplicated) feed key, the first of `creators`. */
  creator: CreatorRow;
  /** Every creator account whose on-chain feed key is this session's key (normally one; RT-C-8). */
  creators: CreatorRow[];
  rooms: string[];
  roomsAt: number;
  sock?: BridgeSocket;
  game?: string;
  lastEventAt?: number;
  /** subjects already sent to the connected Bridge as `call` frames (reset on every new connection) */
  callsSent: Set<string>;
  /** subjects the Bridge refused for good (unknown template, bad params): never sent again (bounded, counted in `bytes`) */
  callsRefused: Map<string, number>;
  /** bytes of event messages kept in checker.messages (see trim) */
  bytes: number;
  /** The latest score-bearing events (message + the Bridge's signature), for the Grade F cross-check feed (feed-value.ts). */
  scores: ScoreEvent[];
}

/** What Studio shows for a feed key: GET /bridges/:feedKey. */
export interface BridgeLive { connected: boolean; game?: string; lastEventAt?: number }

/**
 * Feed keys whose private half is public (derived from a published test string): the Bridge test vectors'
 * (apps/bridge/scripts/vectors.ts, tests/litesvm/fixtures/bridge_vectors.json). Anyone can sign as them, so a real
 * relay refuses them even if a creator account registered one (OFF-PROOF-BRIDGE-16). RELAY_ALLOW_FIXTURE_KEY=true lifts it.
 */
export const FIXTURE_FEED_KEYS: ReadonlySet<string> = new Set(["38Ve9X1zGgD2G2Dz2sED4sf3qEkuraGfytFJ2T5LcUp9"]);

export interface BridgeOptions {
  indexer: IndexerClient;
  /** Accept the published test fixture feed key (development only; default false). */
  allowFixtureKey?: boolean;
  rooms: RoomSink;
  proofProgramId: string;
  settleUrl?: string;
  settleToken?: string;
  /** Durable settle queue (default: memory only). */
  store?: SettleStore;
  /** Sessions kept for resume (authenticated ones only); live sockets are never evicted. */
  maxSessions?: number;
  /** Sessions one feed key may hold (a key holder only evicts its own oldest session, never another creator's; RT-D-2). */
  maxSessionsPerKey?: number;
  /** Per session: frames per second after a burst of `frameBurst`. */
  frameRatePerSec?: number;
  frameBurst?: number;
  /** Event messages kept per session for settle leaves (oldest dropped first), by count and by bytes. */
  maxMessages?: number;
  maxSessionBytes?: number;
  /** Bytes of kept event messages across ALL sessions: idle sessions are dropped first, then the oldest messages. */
  maxTotalBytes?: number;
  /** One event message (header + payload) above this is refused: real events are small. */
  maxEventBytes?: number;
  /** Most evidence leaves one settle may carry (the Bridge's own cap is 2000), distinct. */
  maxLeaves?: number;
  /** A socket with no valid session frame this long after connecting is closed. */
  authDeadlineMs?: number;
  log: (m: string, extra?: Record<string, unknown>) => void;
  now?: () => number;
  fetch?: typeof fetch;
}

/** A token bucket for frames on one connection. */
class FrameLimiter {
  private tokens: number;
  private at: number;
  private readonly cap: number;
  private readonly perSec: number;
  constructor(cap: number, perSec: number, now: number) {
    this.cap = cap;
    this.perSec = perSec;
    this.tokens = cap;
    this.at = now;
  }
  take(now: number): boolean {
    this.tokens = Math.min(this.cap, this.tokens + ((now - this.at) / 1000) * this.perSec);
    this.at = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

/** Calls one session remembers as refused by its Bridge (oldest forgotten first). */
const MAX_CALLS_REFUSED = 512;
const SETTLE_RETRY_MS = 20_000;
const CALL_POLL_MS = 3_000;
const SETTLE_MAX_AGE_MS = 24 * 3600_000;

export class BridgeHub {
  /** Authenticated sessions only (a valid session frame was accepted), least recently used first. */
  private sessions = new Map<string, Session>();
  private settlers = new Set<SettlerSocket>();
  /** Bridges waiting for the chain: settleKey(feedKey, subject) -> session keys that sent that settle. */
  private waiting = new Map<string, Set<string>>();
  /** Subjects the relay already told the rooms about (so a retry does not repeat the line). */
  private readonly store: SettleStore;
  private timers: NodeJS.Timeout[] = [];
  /** Sockets that connected but have not sent a valid session frame yet. */
  private authTimers = new Map<BridgeSocket, NodeJS.Timeout>();
  private totalBytes = 0;
  readonly programId: Uint8Array;
  accepted = 0;
  rejected = 0;

  private readonly o: BridgeOptions;
  constructor(o: BridgeOptions) {
    this.o = o;
    this.store = o.store ?? new SettleStore();
    this.programId = programIdBytes(o.proofProgramId);
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  /** Starts the call pusher and the settle retry loop. */
  start(): void {
    this.timers.push(setInterval(() => void this.pushCalls().catch((e) => this.o.log("call push failed", { error: String(e) })), CALL_POLL_MS).unref());
    this.timers.push(setInterval(() => this.redeliver(), SETTLE_RETRY_MS).unref());
    this.redeliver();
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  /** The durable queue of unfinished settles (oldest first). */
  get queue(): SettleDelivery[] {
    return this.store.pending().map((e) => e.delivery);
  }

  /** Writes the settle store now. */
  persist(): void {
    this.store.save();
  }

  /**
   * A Bridge connected; returns the frame handler, or undefined after refusing the connection. Nothing is kept for
   * the connection until its first frame (a valid session frame) has been checked, so unauthenticated sockets can
   * neither fill nor evict the session table.
   */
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
    if (FIXTURE_FEED_KEYS.has(feedKey) && !this.o.allowFixtureKey) {
      this.refuse(sock, "this feed key is the published test fixture key: anyone can sign with it. Generate your own key.");
      return undefined;
    }
    // A key on several creator accounts (a duplicate registered before feed keys were unique) is not refused: each call is
    // resolved through its own Stream -> Creator link on chain (subjectOwner), so a copied key cannot lock the owner out.
    const creators = await this.creatorsOf(feedKey);
    const creator = creators[0];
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
    const session: Session = {
      checker,
      creator,
      creators,
      rooms: prev?.rooms ?? [],
      roomsAt: prev?.roomsAt ?? 0,
      sock,
      game: prev?.game,
      lastEventAt: prev?.lastEventAt,
      callsSent: new Set(),
      callsRefused: prev?.callsRefused ?? new Map(),
      bytes: prev?.bytes ?? 0,
      scores: prev?.scores ?? [],
    };
    const resume = prev?.checker.sessionId ? { sessionId, nextSeq: Number(prev.checker.nextSeq) } : undefined;
    sock.send(JSON.stringify({ type: "hello", nonce: Buffer.from(nonce).toString("hex"), serverTimeMs: this.now(), ...(resume ? { resume } : {}) }));
    this.o.log("bridge connected", { creator: creator.id, sessionId, resume: resume?.nextSeq ?? null });
    // A socket that never proves its key holds nothing but is not kept forever either.
    const authTimer = setTimeout(() => {
      this.authTimers.delete(sock);
      this.refuse(sock, "no valid session frame in time");
    }, this.o.authDeadlineMs ?? 10_000);
    authTimer.unref();
    this.authTimers.set(sock, authTimer);
    const limiter = new FrameLimiter(this.o.frameBurst ?? 400, this.o.frameRatePerSec ?? 100, this.now());
    let registered = false;
    let chain = Promise.resolve();
    return (raw) => {
      chain = chain
        .then(async () => {
          if (!limiter.take(this.now())) return this.refuse(sock, "too many frames per second");
          const ok = await this.onFrame(sock, session, key, raw, registered);
          if (ok === "registered") {
            registered = true;
            this.clearAuthTimer(sock);
          }
        })
        .catch(() => undefined);
    };
  }

  /** Creator accounts on a feed key (the indexer client's list; a stub with only the single-creator lookup still works). */
  private async creatorsOf(feedKey: string, ttl?: number): Promise<CreatorRow[]> {
    const ix = this.o.indexer;
    if (typeof ix.creatorsByFeedKey === "function") return ix.creatorsByFeedKey(feedKey, ttl);
    const one = await ix.creatorByFeedKey(feedKey, ttl);
    return one ? [one] : [];
  }

  private clearAuthTimer(sock: BridgeSocket): void {
    const t = this.authTimers.get(sock);
    if (t) clearTimeout(t);
    this.authTimers.delete(sock);
  }

  private refuse(sock: BridgeSocket, message: string, code = 1008): void {
    this.rejected++;
    this.clearAuthTimer(sock);
    sock.send(JSON.stringify({ type: "error", message }));
    sock.close(code, message.slice(0, 120));
  }

  /** Makes an accepted session the one kept under `key`, evicting the least recently used idle session if full. */
  private register(key: string, s: Session): boolean {
    const old = this.sessions.get(key);
    if (old?.sock && old.sock !== s.sock) {
      try {
        old.sock.close(1000, "superseded by a newer connection");
      } catch {
        /* already closed */
      }
    }
    if (old) this.totalBytes -= old.bytes;
    this.sessions.delete(key);
    // One feed key holds at most `maxSessionsPerKey` sessions: past that it replaces ITS OWN oldest one (closing its
    // socket), so a single key can never occupy the table other creators need (RT-D-2).
    const feedKey = key.split(":")[0]!;
    const perKey = this.o.maxSessionsPerKey ?? 8;
    let mine = 0;
    for (const k of this.sessions.keys()) if (k.startsWith(`${feedKey}:`)) mine++;
    while (mine >= perKey) {
      const victim = [...this.sessions.keys()].find((k) => k.startsWith(`${feedKey}:`));
      if (victim === undefined) break;
      const v = this.sessions.get(victim);
      if (v?.sock) {
        try {
          v.sock.close(1000, "superseded: too many sessions for this feed key");
        } catch {
          /* already closed */
        }
      }
      this.dropSession(victim);
      mine--;
    }
    const max = this.o.maxSessions ?? 500;
    if (this.sessions.size >= max) {
      let victim: string | undefined;
      for (const [k, v] of this.sessions) if (!v.sock) { victim = k; break; }
      if (victim === undefined) {
        if (old) this.totalBytes += old.bytes, this.sessions.set(key, old);
        return false; // every kept session has a live socket: refuse the newcomer
      }
      this.dropSession(victim);
    }
    this.sessions.set(key, s);
    this.totalBytes += s.bytes;
    return true;
  }

  private dropSession(key: string): void {
    const v = this.sessions.get(key);
    if (v) this.totalBytes -= v.bytes;
    this.sessions.delete(key);
  }

  private touch(key: string, s: Session): void {
    if (this.sessions.get(key) === s) {
      this.sessions.delete(key);
      this.sessions.set(key, s);
    }
  }

  private async roomsOf(s: Session): Promise<string[]> {
    if (s.rooms.length && this.now() - s.roomsAt < 30_000) return s.rooms;
    const streams = (await Promise.all(s.creators.map((c) => this.o.indexer.streamsOf(c.id)))).flat();
    const rooms = new Set<string>();
    for (const st of streams) for (const r of (await this.o.indexer.roomsFor(st.id)).rooms) rooms.add(r);
    s.rooms = [...rooms];
    s.roomsAt = this.now();
    return s.rooms;
  }

  private async onFrame(sock: BridgeSocket, s: Session, key: string, raw: string, registered: boolean): Promise<"registered" | undefined> {
    let frame: BridgeFrame | { type: "call_rejected"; subject?: string; reason?: string };
    try {
      frame = JSON.parse(raw);
    } catch {
      this.refuse(sock, "frames must be JSON");
      return;
    }
    if (frame.type === "call_rejected") {
      if (!registered) {
        this.refuse(sock, "send a session frame first");
        return;
      }
      const subject = typeof frame.subject === "string" ? frame.subject : "";
      // "already open" is the Bridge telling us we sent a call twice: nothing to show anyone.
      if (/already open/i.test(String(frame.reason ?? "").slice(0, 200))) return;
      // Only a refusal of a call THIS relay sent counts (so the subject is from the indexer's own list of calls); an arbitrary string (the
      // frame is signed by nobody) is never kept, logged in full or published to rooms (RT-C-3).
      if (!s.callsSent.has(subject)) return;
      if (!s.callsRefused.has(subject)) {
        s.callsRefused.set(subject, subject.length);
        s.bytes += subject.length;
        if (this.sessions.get(key) === s) this.totalBytes += subject.length;
        while (s.callsRefused.size > MAX_CALLS_REFUSED) {
          const old = s.callsRefused.keys().next().value!;
          const len = s.callsRefused.get(old) ?? 0;
          s.callsRefused.delete(old);
          s.bytes -= len;
          if (this.sessions.get(key) === s) this.totalBytes -= len;
        }
      }
      this.o.log("bridge refused a call", { creator: s.creator.id, subject, reason: String(frame.reason ?? "").slice(0, 120) });
      for (const room of await this.roomsOf(s)) this.o.rooms.publish({ type: "system", room, text: "A call was not valid for this game and did not open", subject });
      return;
    }
    if (frame.type !== "session" && frame.type !== "event" && frame.type !== "settle") {
      this.refuse(sock, "unknown frame type");
      return;
    }
    try {
      if (frame.type === "event" && (typeof frame.msg !== "string" || frame.msg.length > 2 * (this.o.maxEventBytes ?? 8192))) throw new Error("event: message too large for the relay");
      const had = frame.type === "event" ? s.checker.messages.size : 0;
      s.checker.accept(frame as BridgeFrame, this.now());
      if (frame.type === "event" && s.checker.messages.size > had) {
        const len = frame.msg.length / 2;
        s.bytes += len;
        if (this.sessions.get(key) === s) this.totalBytes += len;
      }
      if (frame.type === "settle") this.checkSettleBinding(s, frame as SettleFrame);
    } catch (e) {
      this.o.log("bridge frame refused", { creator: s.creator.id, error: (e as Error).message });
      // A refused frame never deletes kept state: only the key holder may advance it, and a junk frame must not reset it.
      this.refuse(sock, (e as Error).message);
      return;
    }
    let first = false;
    if (!registered) {
      // The signature proved the key; re-read the creator fresh so a key that moved or became ambiguous is not accepted.
      const fresh = await this.creatorsOf(key.split(":")[0]!, 0);
      if (!fresh.length || !s.creators.every((c) => fresh.some((f) => f.id === c.id))) {
        this.refuse(sock, "this feed key is no longer on this creator account");
        return;
      }
      s.creators = fresh;
      if (!this.register(key, s)) {
        this.refuse(sock, "the relay is at its Bridge session limit, try again later");
        return;
      }
      first = true;
    } else this.touch(key, s);
    this.accepted++;
    if (frame.type === "session" && typeof (frame as { game?: unknown }).game === "string") s.game = (frame as { game: string }).game;
    if (frame.type === "event") {
      s.lastEventAt = this.now();
      this.trim(key, s);
      sock.send(JSON.stringify({ type: "ack", seq: frame.seq }));
      const msgBytes = hexToBytes(frame.msg);
      const e = decodeEventMessage(msgBytes);
      if (isScoreEvent(msgBytes)) rememberScore(s.scores, { seq: Number(e.seq), msg: frame.msg.toLowerCase(), sig: frame.sig.toLowerCase() });
      let payload: unknown = null;
      try {
        payload = JSON.parse(e.payload);
      } catch {
        /* decoders already reject non-canonical JSON */
      }
      const kind = kindName(e.kind) ?? `kind_${e.kind}`;
      for (const room of await this.roomsOf(s)) this.o.rooms.publish({ type: "bridge", room, creator: s.creator.id, seq: Number(e.seq), kind, atMs: Number(e.atMs), payload });
    } else if (frame.type === "settle") {
      // The subject must be a Call on one of THIS creator's streams (chain, through the indexer): a self-signed settle
      // for someone else's call, or for a call that does not exist yet, is never stored (settle poisoning).
      const { owner, creator: ownerId } = await this.subjectOwner(s, (frame as SettleFrame).subject);
      if (owner === "other") {
        this.o.log("bridge settle for a call that is not this creator's", { creator: s.creator.id, subject: (frame as SettleFrame).subject });
        this.refuse(sock, "settle: this call does not belong to this feed key's creator");
        return first ? "registered" : undefined;
      }
      if (owner === "unknown") {
        // Not indexed yet (or the indexer is down): nothing is stored or acked; the Bridge reconnects and resends.
        this.o.log("bridge settle held back: call not indexed yet", { creator: s.creator.id, subject: (frame as SettleFrame).subject });
        this.refuse(sock, "settle: the call is not known to the indexer yet, retry shortly", 1013);
        return first ? "registered" : undefined;
      }
      this.onSettle(sock, s, key, frame as SettleFrame, ownerId ?? s.creator.id);
    }
    return first ? "registered" : undefined;
  }

  /**
   * Keeps the newest event messages of a session within `maxMessages` and `maxSessionBytes` (settle leaves are always
   * recent), and all sessions within `maxTotalBytes`: idle sessions go first, then the oldest messages of the busiest.
   */
  private trim(key: string, s: Session): void {
    const max = this.o.maxMessages ?? 4000;
    const maxBytes = this.o.maxSessionBytes ?? 8 * 1024 * 1024;
    const m = s.checker.messages;
    const drop = () => {
      const k = m.keys().next().value!;
      const len = m.get(k)?.length ?? 0;
      m.delete(k);
      s.bytes -= len;
      if (this.sessions.get(key) === s) this.totalBytes -= len;
    };
    while (m.size > 1 && (m.size > max || s.bytes > maxBytes)) drop();
    const cap = this.o.maxTotalBytes ?? 96 * 1024 * 1024;
    if (this.totalBytes > cap) {
      for (const [k, v] of this.sessions) {
        if (this.totalBytes <= cap) break;
        if (!v.sock && v !== s) this.dropSession(k);
      }
      while (this.totalBytes > cap && m.size > 1) drop();
    }
  }

  /** Whether `subject` is a Call on a stream of this session's creator: "own", "other" (someone else's) or "unknown". */
  private async subjectOwner(s: Session, subject: string): Promise<{ owner: "own" | "other" | "unknown"; creator?: string }> {
    const call = await this.o.indexer.call(subject);
    if (!call) return { owner: "unknown" };
    const stream = await this.o.indexer.stream(call.streamId);
    if (!stream) return { owner: "unknown" };
    // The call's own Stream -> Creator link decides, so a key shared by several creator accounts serves each correctly.
    return s.creators.some((c) => c.id === stream.creatorId) ? { owner: "own", creator: stream.creatorId } : { owner: "other" };
  }

  /**
   * The checker verifies the signed settle message; the frame's own subject / mode / outcome / root are unsigned
   * metadata the relay and the settler route by, so they must equal what was signed, and the first leaf must be this
   * subject's own call event (OFF-PROOF-BRIDGE-13).
   */
  private checkSettleBinding(s: Session, f: SettleFrame): void {
    const m = decodeSettleMessage(hexToBytes(f.settleMsg));
    if (toBase58(m.subject) !== f.subject) throw new Error("settle: frame subject differs from the signed subject");
    if (m.mode !== f.mode) throw new Error("settle: frame mode differs from the signed mode");
    if (m.outcome !== f.outcome) throw new Error("settle: frame outcome differs from the signed outcome");
    if (Buffer.from(m.evidenceRoot).toString("hex") !== f.evidenceRoot.toLowerCase()) throw new Error("settle: frame evidence root differs from the signed root");
    const max = this.o.maxLeaves ?? 2000;
    if (!Array.isArray(f.leaves) || f.leaves.length < 1 || f.leaves.length > max || !f.leaves.every((q) => Number.isSafeInteger(q) && q >= 0) || new Set(f.leaves).size !== f.leaves.length) {
      throw new Error(`settle: leaves must be 1 to ${max} distinct event numbers`);
    }
    const first = s.checker.messages.get(f.leaves[0] ?? -1);
    if (!first) throw new Error("settle: no call event among the leaves");
    const e = decodeEventMessage(first);
    let subject: unknown;
    try {
      subject = (JSON.parse(e.payload) as { subject?: unknown }).subject;
    } catch {
      subject = undefined;
    }
    if (kindName(e.kind) !== "call" || subject !== f.subject) throw new Error("settle: first leaf is not this subject's call event");
  }

  /* ---------------- settles ---------------- */

  private onSettle(sock: BridgeSocket, s: Session, key: string, f: SettleFrame, creatorId: string): void {
    const sub = f.subject;
    const feedKey = key.split(":")[0]!;
    const sk = settleKey(feedKey, sub);
    const known = this.store.get(sub, feedKey);
    if (known && known.state !== "pending") {
      // Already on chain (or refused for good for THIS feed key): answer the resend straight away.
      sock.send(JSON.stringify({ type: "settle_ack", subject: sub }));
      return;
    }
    if (known) {
      // pending: the ack follows the chain result
      const w = this.waiting.get(sk) ?? new Set<string>();
      w.add(key);
      this.waiting.set(sk, w);
      return;
    }
    const leafMessages = f.leaves.map((q) => Buffer.from(s.checker.messages.get(q) ?? new Uint8Array(0)).toString("hex"));
    // the call's own event is the first leaf: a score event from before the call was opened is the previous match's, not this call's scoreboard
    const score = scoreForSettle(s.scores, f.seq, f.leaves[0] ?? -1);
    const d: SettleDelivery = { creator: creatorId, feedKey, sessionId: key.split(":")[1]!, frame: f, at: this.now(), leafMessages, ...(score ? { feed: { message: score.msg, signature: score.sig } } : {}) };
    let added: ReturnType<SettleStore["add"]>;
    try {
      added = this.store.add(d);
    } catch (e) {
      // Not durable: do not pretend. The Bridge keeps its copy (no ack) and resends on its next connection.
      this.o.log("settle could not be stored", { subject: sub, error: (e as Error).message });
      return;
    }
    if (added.refused) {
      // Full: refuse the NEWCOMER (nothing else is evicted or rejected). No ack: the Bridge keeps it and resends later.
      this.o.log("settle refused: queue limit", { subject: sub, creator: creatorId, why: added.refused });
      sock.send(JSON.stringify({ type: "error", message: `settle not queued (${added.refused}); it will be accepted when earlier settles have finished` }));
      return;
    }
    const w = this.waiting.get(sk) ?? new Set<string>();
    w.add(key);
    this.waiting.set(sk, w);
    void this.publishFeed(d);
    void this.deliver(d);
  }

  /** Sends a pending settle to every connected settler and the HTTP target; never acks the Bridge by itself. */
  private async deliver(d: SettleDelivery): Promise<void> {
    const msg = JSON.stringify({ type: "settle", ...d });
    let sent = 0;
    for (const s of this.settlers) {
      s.send(msg);
      sent++;
    }
    this.store.markSent(d.frame.subject, d.feedKey, this.now());
    if (this.o.settleUrl) {
      try {
        const r = await (this.o.fetch ?? fetch)(this.o.settleUrl, {
          method: "POST",
          headers: { "content-type": "application/json", ...(this.o.settleToken ? { authorization: `Bearer ${this.o.settleToken}` } : {}) },
          body: msg,
          signal: AbortSignal.timeout(10_000),
        });
        if (r.ok) {
          sent++;
          // An HTTP settler that has already confirmed the verdict says so in its answer.
          const body = (await r.json().catch(() => null)) as { settled?: boolean; signature?: string } | null;
          if (body?.settled === true) this.report({ type: "settled", subject: d.frame.subject, feedKey: d.feedKey, signature: body.signature });
        } else this.o.log("settle POST refused", { status: r.status, subject: d.frame.subject });
      } catch (e) {
        this.o.log("settle POST failed", { error: (e as Error).message, subject: d.frame.subject });
      }
    }
    this.o.log("bridge settle accepted", { creator: d.creator, subject: d.frame.subject, outcome: d.frame.outcome, delivered: sent, pending: this.store.pendingTotal });
  }

  /** Re-sends every unfinished settle to the connected settlers (they ignore ones they already have in flight). */
  private redeliver(): void {
    const cutoff = this.now() - SETTLE_MAX_AGE_MS;
    for (const e of this.store.pending()) {
      if (e.delivery.at < cutoff) {
        this.o.log("settle expired without reaching the chain", { subject: e.delivery.frame.subject });
        this.report({ type: "rejected", subject: e.delivery.frame.subject, feedKey: e.delivery.feedKey, reason: "expired before it could be recorded on chain" });
        continue;
      }
      void this.publishFeed(e.delivery);
      if (this.settlers.size) void this.deliver(e.delivery);
    }
  }

  /** Subjects whose feed value the indexer holds (bounded). */
  private readonly feedPublished = new Set<string>();

  /**
   * Posts the creator's signed scoreboard for this settle to the indexer (once it has answered ok; retried by the redeliver loop
   * while the settle is pending and again when the chain result arrives). Never blocks or fails a settle: no scoreboard, no indexer
   * route or a refusal only means the call has no cross-check.
   */
  private async publishFeed(d: SettleDelivery): Promise<void> {
    const subject = d.frame.subject;
    if (!d.feed || this.feedPublished.has(subject)) return;
    const put = (this.o.indexer as { putFeedValue?: (s: string, m: string, g: string) => Promise<boolean> }).putFeedValue;
    if (typeof put !== "function") return;
    try {
      if (await put.call(this.o.indexer, subject, d.feed.message, d.feed.signature)) {
        this.feedPublished.add(subject);
        if (this.feedPublished.size > 5000) this.feedPublished.delete(this.feedPublished.values().next().value as string);
      }
    } catch (e) {
      this.o.log("feed value could not be published", { subject, error: (e as Error).message });
    }
  }

  /** A settler subscribed: it gets every unfinished settle first. */
  addSettler(s: SettlerSocket): () => void {
    this.settlers.add(s);
    for (const e of this.store.pending()) {
      s.send(JSON.stringify({ type: "settle", ...e.delivery }));
      this.store.markSent(e.delivery.frame.subject, e.delivery.feedKey, this.now());
    }
    return () => this.settlers.delete(s);
  }

  /**
   * What a settler says about a settle: `settled` (the verdict exists on chain: confirmed, or already there) or
   * `rejected` (the chain will never take it: the call is gone, voided, wrong mode...). Both end the settle and are
   * the only things that acknowledge it to the Bridge.
   */
  report(m: { type?: string; subject?: string; feedKey?: string; signature?: string; reason?: string }): void {
    const subject = String(m.subject ?? "");
    const feedKey = String(m.feedKey ?? "");
    // A result belongs to one (feedKey, subject); a report with no feed key can finish nothing.
    if (!subject || !feedKey || (m.type !== "settled" && m.type !== "rejected")) return;
    const e = this.store.get(subject, feedKey);
    if (!e) return;
    const wasPending = e.state === "pending";
    try {
      this.store.finish(subject, feedKey, m.type === "settled" ? "settled" : "rejected", { signature: m.signature, reason: m.reason });
    } catch (err) {
      this.o.log("settle result could not be stored", { subject, error: (err as Error).message });
    }
    if (m.type === "settled") void this.publishFeed(e.delivery);
    if (!wasPending) return;
    this.o.log(m.type === "settled" ? "bridge settle on chain" : "bridge settle refused by the chain", { subject, signature: m.signature, reason: m.reason });
    const sk = settleKey(feedKey, subject);
    for (const key of this.waiting.get(sk) ?? []) this.sessions.get(key)?.sock?.send(JSON.stringify({ type: "settle_ack", subject }));
    this.waiting.delete(sk);
    if (m.type === "rejected") {
      const creator = e.delivery.creator;
      for (const s of this.sessions.values()) {
        if (!s.creators.some((c) => c.id === creator)) continue;
        void this.roomsOf(s).then((rooms) => {
          for (const room of rooms) this.o.rooms.publish({ type: "system", room, text: "A signed result could not be recorded on chain", subject });
        }).catch(() => undefined);
        break;
      }
    }
  }

  /* ---------------- calls to the Bridge ---------------- */

  /**
   * Sends every connected Bridge the open calls of its creator's own streams, as the chain has them (the indexer reads
   * subject, mode and watch window from the Call account; template and params come from the operator-published
   * question meta). A call with no template published cannot be judged by a Bridge and is not sent. The Bridge
   * answers `call_rejected` for what it cannot judge; "already open" answers are harmless repeats.
   */
  async pushCalls(): Promise<number> {
    let sent = 0;
    for (const s of [...this.sessions.values()]) {
      if (!s.sock) continue;
      const calls = (await Promise.all(s.creators.map((c) => this.o.indexer.bridgeCalls(c.id)))).flat();
      for (const c of calls) {
        if (!c.template || s.callsSent.has(c.subject) || s.callsRefused.has(c.subject)) continue;
        if (c.mode !== 0 && c.mode !== 1) continue;
        const call = { subject: c.subject, mode: c.mode, template: c.template, ...(c.params ? { params: c.params } : {}), ...(c.question ? { question: c.question } : {}), watchAt: c.watchAt, watchEndsAt: c.watchEndsAt };
        s.sock.send(JSON.stringify({ type: "call", call }));
        s.callsSent.add(c.subject);
        sent++;
      }
    }
    return sent;
  }

  /** A Bridge socket closed. */
  closed(sock: BridgeSocket): void {
    this.clearAuthTimer(sock);
    for (const s of this.sessions.values()) if (s.sock === sock) s.sock = undefined;
  }

  /**
   * The evidence-leaf event messages of a settled subject (public: a disputer rebuilds evidenceRoot from them). Only a
   * settle that actually landed on chain serves its leaves: never a pending or refused one, never another key's.
   */
  leavesOf(subject: string): { subject: string; evidenceRoot: string; leaves: number[]; leafMessages: string[] } | undefined {
    const e = this.store.settledFor(subject)[0];
    if (!e?.delivery.leafMessages) return undefined;
    const f = e.delivery.frame;
    return { subject, evidenceRoot: f.evidenceRoot, leaves: f.leaves, leafMessages: e.delivery.leafMessages };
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
    return { sessions: this.sessions.size, settlers: this.settlers.size, queuedSettles: this.store.pendingTotal, sessionBytes: this.totalBytes, accepted: this.accepted, rejected: this.rejected };
  }
}
