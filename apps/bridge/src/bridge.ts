/**
 * The Bridge: source -> mapper -> signed event chain -> relay, with calls judged from the chain and settled
 * with the exact on-chain settle message. One Bridge runs one game source and one session at a time.
 */
import { bytesToHex, canonicalJson, pubkeyBytes, randomBytes, toBase58 } from "./bytes.ts";
import { verifyAgainstChain, type CallChain } from "./chain.ts";
import type { ClockGuard } from "./clockguard.ts";
import { MemoryLedger, type SubjectLedger } from "./ledger.ts";
import { templateById, validateCall, type CallSpec, type SeqEvent } from "./calls.ts";
import type { FeedKey } from "./keystore.ts";
import type { Log } from "./log.ts";
import {
  digest,
  ed25519InstructionData,
  evidenceRoot,
  eventMessage,
  gameCode,
  GRADE,
  KINDS,
  programIdBytes,
  PROOF_PROGRAM_ID,
  sessionMessage,
  settleMessage,
  ZERO32,
  type EventFrame,
  type GameId,
  type Kind,
  type Outcome,
  type SessionFrame,
  type SettleFrame,
} from "./protocol.ts";
import { BOOKKEEPING, SessionRecorder } from "./session.ts";
import type { FeedEvent, GameSource, Mapper, RawRecord } from "./sources/source.ts";
import type { Transport } from "./transport.ts";

export const BRIDGE_VERSION = "0.1.0";
const MAX_LEAVES = 2000;
/**
 * A settle frame carries the leaf messages inline only while the whole frame stays under this many bytes (the relay's
 * /bridge socket takes 256 KB per message). The relay builds its own copy of the leaf messages from the event frames it
 * already checked, so a frame without them loses nothing; a frame the relay would reject can never be sent.
 */
export const MAX_SETTLE_FRAME_BYTES = 192 * 1024;
/** How long a settle that failed (disk error and the like) waits before the next try, ms. */
const SETTLE_RETRY_MS = 5_000;
/** A relay clock further than this from the local one only produces a warning: the relay's time is never used (RT-C-7). */
export const MAX_RELAY_CLOCK_SKEW_MS = 10_000;
/** A call may not start further ahead than this, nor end in the past. */
export const MAX_CALL_START_AHEAD_MS = 5 * 60_000;
/** One subject spelling for every map and ledger: base58 of the 32 bytes. */
const canon = (subject: string): string => toBase58(pubkeyBytes(subject));

export interface BridgeOptions {
  key: FeedKey;
  game: GameId;
  source: GameSource;
  mapper: Mapper;
  transport: Transport;
  recorder?: SessionRecorder;
  log: Log;
  programId?: string;
  /** wall clock (tests pass a fake one) */
  clock?: () => number;
  maxLagMs?: number;
  tickMs?: number;
  sessionId?: Uint8Array;
  /** Subjects already signed, kept across restarts (default: in memory only). */
  ledger?: SubjectLedger;
  /** Reads the Call account for relay calls. Without it relay calls are refused unless trustRelayCalls. */
  chain?: CallChain;
  /** Compares this machine's clock with the chain's; while the skew is above 2 s nothing is signed and no relay call is taken (RT-C-7). */
  clockGuard?: ClockGuard;
  /** Accept relay calls without a chain check (local development only). */
  trustRelayCalls?: boolean;
  /** Settle frames above this size go without inline leaf messages (default MAX_SETTLE_FRAME_BYTES). */
  maxSettleFrameBytes?: number;
}

interface OpenCall {
  spec: CallSpec;
  seq: number;
  origin: "relay" | "local";
  settled?: { outcome: Outcome; seq: number; reason: string };
  /** A crash interrupted an earlier settle of this subject: only this outcome may be signed for it (never another). */
  forced?: Outcome;
  /** A failed settle is tried again after this time. */
  retryAt?: number;
}

export interface SettleRecord {
  subject: string;
  outcome: Outcome;
  reason: string;
  seq: number;
  frame: SettleFrame;
}

export class Bridge {
  readonly sessionId: Uint8Array;
  readonly game: GameId;
  readonly startedAtMs: number;
  private o: BridgeOptions;
  private programId: Uint8Array;
  private programIdStr: string;
  private clock: () => number;
  private lastNow = 0;
  private seq = 0;
  private prev: Uint8Array = ZERO32;
  private messages = new Map<number, Uint8Array>();
  private gameEvents: SeqEvent[] = [];
  private calls = new Map<string, OpenCall>();
  private timer: NodeJS.Timeout | null = null;
  readonly settles: SettleRecord[] = [];
  readonly recent: { seq: number; kind: Kind; atMs: number; payload: Record<string, unknown> }[] = [];
  private readonly ledger: SubjectLedger;
  private readonly pendingRelay = new Set<string>();
  private onSettleCbs: ((s: SettleRecord) => void)[] = [];

  constructor(o: BridgeOptions) {
    this.o = o;
    this.game = o.game;
    this.programIdStr = o.programId ?? PROOF_PROGRAM_ID;
    this.programId = programIdBytes(this.programIdStr);
    this.clock = o.clock ?? Date.now;
    this.sessionId = o.sessionId ?? randomBytes(16);
    this.startedAtMs = this.clock();
    this.ledger = o.ledger ?? new MemoryLedger();
    if (o.mapper.game !== o.game || o.source.game !== o.game) throw new Error("source, mapper and game must match");
  }

  get sessionHex(): string {
    return bytesToHex(this.sessionId);
  }
  get lastSeq(): number {
    return this.seq;
  }

  /** Bridge clock: this machine's clock, never going backwards. The relay never adjusts it. */
  now(): number {
    const t = Math.max(this.lastNow, this.clock());
    this.lastNow = t;
    return t;
  }

  onSettle(cb: (s: SettleRecord) => void): void {
    this.onSettleCbs.push(cb);
  }

  async start(): Promise<void> {
    this.o.recorder?.write({
      t: "header",
      v: 1,
      app: "onair-bridge",
      version: BRIDGE_VERSION,
      feedKey: this.o.key.publicKeyBase58,
      programId: this.programIdStr,
      sessionId: this.sessionHex,
      game: this.game,
      startedAtMs: this.startedAtMs,
      mapper: this.o.mapper.options,
    });
    this.o.transport.start({
      sessionFrame: (nonce, nextSeq, prevDigest) => this.sessionFrame(nonce, nextSeq, prevDigest),
      onCall: (c) => this.openRelayCall(c),
      onCancel: (s) => this.cancelCall(s),
      // The relay's clock is only a diagnostic: it is unsigned, so judging with it would let a hostile relay shift every un-dated
      // event across a window edge (RT-C-7). Events are stamped with this machine's clock (keep it NTP-synced); the call's window
      // is the chain's.
      onServerTime: (t) => {
        const off = t - this.clock();
        if (Number.isFinite(off) && Math.abs(off) > MAX_RELAY_CLOCK_SKEW_MS) this.o.log(`[clock] the relay's clock differs from this machine's by ${off} ms; this machine's clock is used. Check that it is synced (NTP).`);
      },
      log: this.o.log,
    });
    void this.refreshClusterTag();
    this.tagTimer = setInterval(() => void this.refreshClusterTag(), 60_000);
    this.tagTimer.unref?.();
    this.timer = setInterval(() => this.tick(), this.o.tickMs ?? 250);
    this.timer.unref?.();
    this.o.clockGuard?.start();
    await this.o.source.start({ raw: (r) => this.handleRaw(r), log: this.o.log, now: () => this.now() });
    this.o.log(`[bridge] session ${this.sessionHex} started for ${this.game}, feed key ${this.o.key.publicKeyBase58}`);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.tagTimer) clearInterval(this.tagTimer);
    this.tagTimer = null;
    this.o.clockGuard?.stop();
    await this.o.source.stop();
    this.tick();
    this.o.recorder?.write({ t: "end", atMs: this.now(), lastSeq: this.seq });
  }

  sessionFrame(nonce: Uint8Array, nextSeq: number, prevDigest: Uint8Array): SessionFrame {
    const msg = sessionMessage({ programId: this.programId, sessionId: this.sessionId, game: gameCode(this.game), startedAtMs: BigInt(this.startedAtMs), nextSeq: BigInt(nextSeq), prevDigest, relayNonce: nonce });
    return { type: "session", feedKey: this.o.key.publicKeyBase58, sessionId: this.sessionHex, game: this.game, msg: bytesToHex(msg), sig: bytesToHex(this.o.key.sign(msg)), bridgeVersion: BRIDGE_VERSION };
  }

  /** A raw record from the source: record it, map it, sign what it means. */
  handleRaw(r: RawRecord): void {
    this.o.recorder?.raw(r);
    let evs: FeedEvent[];
    try {
      evs = this.o.mapper.map(r);
    } catch (err) {
      this.o.log(`[bridge] could not read a ${r.ch} record: ${(err as Error).message}`);
      return;
    }
    for (const e of evs) this.emit(e.kind, e.payload, e.atMs, e.tMs);
    if (evs.length > 0) this.tick();
  }

  private emit(kind: Kind, payload: Record<string, unknown>, atMs?: number, tMs?: number): { seq: number; msg: Uint8Array } {
    const at = Math.max(atMs ?? this.now(), this.lastNow);
    this.lastNow = at;
    const body = tMs === undefined ? payload : { ...payload, tMs };
    const json = canonicalJson(body);
    const seq = ++this.seq;
    const msg = eventMessage({ sessionId: this.sessionId, seq: BigInt(seq), atMs: BigInt(at), game: gameCode(this.game), kind: KINDS[kind], prevDigest: this.prev, payload: json });
    const sig = this.o.key.sign(msg);
    this.prev = digest(msg);
    this.messages.set(seq, msg);
    const parsed = JSON.parse(json) as Record<string, unknown>;
    if (!BOOKKEEPING.includes(kind)) {
      const ev: FeedEvent = tMs === undefined ? { kind, atMs: at, payload } : { kind, atMs: at, tMs, payload };
      this.gameEvents.push({ seq, ev });
    }
    this.recent.push({ seq, kind, atMs: at, payload: parsed });
    if (this.recent.length > 200) this.recent.shift();
    this.o.recorder?.write({ t: "event", seq, msg: bytesToHex(msg), sig: bytesToHex(sig) });
    const frame: EventFrame = { type: "event", seq, msg: bytesToHex(msg), sig: bytesToHex(sig), event: { kind, atMs: at, payload: parsed } };
    this.o.transport.send(frame);
    return { seq, msg };
  }

  /** Shape, window and duplicate checks shared by every origin. Gives an error string or null. */
  private precheck(spec: CallSpec): string | null {
    const err = validateCall(spec, this.game, pubkeyBytes);
    if (err) return err;
    const key = canon(spec.subject);
    if (this.calls.has(key)) return "call already open or settled";
    // Signed before: refused, unless a crash cut that settle short (it was never recorded or sent): that one may finish, for the same outcome.
    if (this.ledger.has(key) && this.ledger.pendingOutcome?.(key) === undefined) return "call already open or settled";
    const now = this.now();
    if (spec.watchEndsAt <= now) return "watch window already ended";
    if (spec.watchAt > now + MAX_CALL_START_AHEAD_MS) return "watch window starts too far ahead";
    return null;
  }

  /**
   * A call from the relay: read the Call account on chain and compare it with what the relay said before
   * anything is signed. Without a chain reader this refuses (unless trustRelayCalls is set for local runs).
   */
  async openRelayCall(spec: CallSpec): Promise<{ ok: boolean; error?: string }> {
    const refuse = (error: string) => {
      this.o.log(`[calls] refused ${spec?.subject ?? "?"}: ${error}`);
      return { ok: false, error };
    };
    if (this.o.clockGuard?.refusing()) return refuse("this machine's clock is out of step with the chain's; sync it (NTP)");
    const err = this.precheck(spec);
    if (err) return refuse(err);
    const key = canon(spec.subject);
    if (this.pendingRelay.has(key)) return refuse("call already open or settled");
    this.pendingRelay.add(key);
    try {
      if (this.o.chain) {
        const v = await verifyAgainstChain(spec, this.o.chain, this.o.key.publicKeyBase58, this.now());
        if ("error" in v) return refuse(v.error);
        // Judge the CHAIN's window and the question the chain holds, whatever the relay said.
        return this.openCall({ ...spec, question: v.question, watchAt: v.call.watchStartsAt * 1000, watchEndsAt: v.call.watchEndsAt * 1000 }, "relay");
      } else if (!this.o.trustRelayCalls) return refuse("no chain reader configured (set ONAIR_RPC_URL); relay calls are not signed unchecked");
      return this.openCall(spec, "relay");
    } finally {
      this.pendingRelay.delete(key);
    }
  }

  /** Accept a call to settle (already trusted: local, or checked by openRelayCall). */
  openCall(spec: CallSpec, origin: "relay" | "local"): { ok: boolean; error?: string } {
    const err = this.precheck(spec);
    if (err) {
      this.o.log(`[calls] refused ${spec?.subject ?? "?"}: ${err}`);
      return { ok: false, error: err };
    }
    const key = canon(spec.subject);
    const tpl = templateById(spec.template)!;
    const clean: CallSpec = {
      subject: key,
      mode: spec.mode,
      template: spec.template,
      params: spec.params ?? {},
      // A relay call always carries the template's own question text; a local caller may word its own.
      question: origin === "relay" ? tpl.question(spec.params ?? {}) : (spec.question ?? tpl.question(spec.params ?? {})),
      watchAt: spec.watchAt,
      watchEndsAt: spec.watchEndsAt,
    };
    const { seq } = this.emit("call", { ...clean, origin });
    const forced = this.ledger.pendingOutcome?.(key) as Outcome | undefined;
    this.calls.set(key, { spec: clean, seq, origin, ...(forced !== undefined ? { forced } : {}) });
    this.o.log(`[calls] ${origin} call ${key.slice(0, 8)}… ${clean.question} (${spec.template})`);
    return { ok: true };
  }

  cancelCall(subject: string): void {
    let key: string;
    try {
      key = canon(subject);
    } catch {
      return;
    }
    const c = this.calls.get(key);
    if (!c || c.settled) return;
    this.calls.delete(key);
    this.emit("cancel", { subject: key });
    this.o.log(`[calls] cancelled ${key.slice(0, 8)}…`);
  }

  openCalls(): CallSpec[] {
    return [...this.calls.values()].filter((c) => !c.settled).map((c) => c.spec);
  }

  /** ProofConfig.cluster_tag the settle messages are bound to; read from chain (undefined until the first read when a chain is configured). */
  private clusterTag: Uint8Array | undefined;
  private tagTimer: NodeJS.Timeout | null = null;

  /** Reads the cluster tag (P1-14). A failed read keeps the last known tag; with none, nothing is signed (fail closed). */
  async refreshClusterTag(): Promise<void> {
    const read = this.o.chain?.clusterTag;
    if (!read) { this.clusterTag = new Uint8Array(32); return; }
    try {
      this.clusterTag = await read.call(this.o.chain);
    } catch (e) {
      this.o.log(`[chain] could not read the proof config's cluster tag (${(e as Error).message}); ${this.clusterTag ? "keeping the last one" : "signing nothing until it is read"}`);
    }
  }

  /** Judge every open call; settle the decided ones. */
  tick(): void {
    const now = this.now();
    const watermark = this.o.mapper.watermark();
    const maxLagMs = this.o.maxLagMs ?? 120_000;
    // A clock that is out of step with the chain's would shift every window edge: judge nothing (the calls stay open) until it is synced.
    if (this.o.clockGuard?.refusing()) return;
    // a settle message names the cluster it is for: without the tag nothing is signed (the calls stay open)
    if (!this.clusterTag) { if (!this.o.chain?.clusterTag) this.clusterTag = new Uint8Array(32); else return; }
    for (const c of this.calls.values()) {
      if (c.settled || (c.retryAt !== undefined && now < c.retryAt)) continue;
      try {
        const tpl = templateById(c.spec.template)!;
        const d = tpl.decide({ call: c.spec, events: this.gameEvents, watermark, now, maxLagMs });
        if (!d) continue;
        this.settle(c, d.outcome, d.reason, d.leaves, { watermark, now, maxLagMs });
      } catch (err) {
        // A disk error (the ledger cannot be written) or any other failure: the call stays open and is tried again later.
        // Nothing is signed that the ledger does not hold, so an unwritable data dir never costs a double signature.
        c.retryAt = now + SETTLE_RETRY_MS;
        this.o.log(`[calls] could not settle ${c.spec.subject.slice(0, 8)}…: ${(err as Error).message}; keeping the call open`);
      }
    }
  }

  private settle(c: OpenCall, outcome: Outcome, reason: string, decided: number[], j: { watermark: number; now: number; maxLagMs: number }): void {
    if (c.forced !== undefined && c.forced !== outcome) {
      // An earlier settle of this subject was cut short by a crash with another outcome: never sign a different one.
      c.settled = { outcome: c.forced, seq: 0, reason: "refused" };
      this.o.log(`[calls] ${c.spec.subject.slice(0, 8)}… was being settled as ${c.forced} before a restart; this session judges ${outcome}; signing nothing`);
      return;
    }
    let leaves = [c.seq, ...[...new Set(decided)].filter((s) => s !== c.seq).sort((a, b) => a - b)];
    if (leaves.length > MAX_LEAVES) leaves = [c.seq, ...leaves.slice(-(MAX_LEAVES - 1))];
    const root = evidenceRoot(leaves.map((s) => this.messages.get(s)!));
    // Durable first: once the ledger holds the subject, no restart or other spelling can get a second signature.
    this.ledger.add(c.spec.subject, { outcome, sessionId: this.sessionHex, atMs: j.now });
    c.forced = outcome; // a retry after a failure from here on may only sign this outcome
    const sm = settleMessage({ programId: this.programId, grade: GRADE.F, mode: c.spec.mode, subject: pubkeyBytes(c.spec.subject), outcome, evidenceRoot: root, drandRound: 0n, clusterTag: this.clusterTag });
    const sig = this.o.key.sign(sm);
    const rootHex = bytesToHex(root);
    const smHex = bytesToHex(sm);
    const { seq } = this.emit("settle", {
      subject: c.spec.subject,
      mode: c.spec.mode,
      template: c.spec.template,
      outcome,
      reason,
      evidenceRoot: rootHex,
      leaves,
      settleMsg: smHex,
      judgedAt: j.now,
      watermark: Number.isFinite(j.watermark) ? j.watermark : null,
      maxLagMs: j.maxLagMs,
    });
    c.settled = { outcome, seq, reason };
    const frame: SettleFrame = {
      type: "settle",
      seq,
      subject: c.spec.subject,
      mode: c.spec.mode,
      outcome,
      evidenceRoot: rootHex,
      leaves,
      settleMsg: smHex,
      settleSig: bytesToHex(sig),
      ed25519Ix: bytesToHex(ed25519InstructionData(this.o.key.publicKey, sig, sm)),
    };
    const withLeaves: SettleFrame = { ...frame, leafMessages: leaves.map((q) => bytesToHex(this.messages.get(q)!)) };
    // Inline leaf messages only while the frame fits the relay's limit (it holds the same messages from the event frames).
    const out = JSON.stringify(withLeaves).length <= (this.o.maxSettleFrameBytes ?? MAX_SETTLE_FRAME_BYTES) ? withLeaves : frame;
    this.o.recorder?.write({ t: "settle", seq, subject: c.spec.subject, settleMsg: smHex, settleSig: frame.settleSig, ed25519Ix: frame.ed25519Ix, leaves });
    this.o.transport.send(out);
    this.ledger.markSent?.(c.spec.subject);
    const rec: SettleRecord = { subject: c.spec.subject, outcome, reason, seq, frame: out };
    this.settles.push(rec);
    this.o.log(`[calls] settled ${c.spec.subject.slice(0, 8)}… ${outcome === 1 ? "YES" : outcome === 2 ? "NO" : "VOID"}: ${reason}`);
    for (const cb of this.onSettleCbs) cb(rec);
  }
}
