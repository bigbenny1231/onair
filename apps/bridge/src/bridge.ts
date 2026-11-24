/**
 * The Bridge: source -> mapper -> signed event chain -> relay, with calls judged from the chain and settled
 * with the exact on-chain settle message. One Bridge runs one game source and one session at a time.
 */
import { bytesToHex, canonicalJson, pubkeyBytes, randomBytes } from "./bytes.ts";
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
}

interface OpenCall {
  spec: CallSpec;
  seq: number;
  origin: "relay" | "local";
  settled?: { outcome: Outcome; seq: number; reason: string };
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
  private offset = 0;
  private lastNow = 0;
  private seq = 0;
  private prev: Uint8Array = ZERO32;
  private messages = new Map<number, Uint8Array>();
  private gameEvents: SeqEvent[] = [];
  private calls = new Map<string, OpenCall>();
  private timer: NodeJS.Timeout | null = null;
  readonly settles: SettleRecord[] = [];
  readonly recent: { seq: number; kind: Kind; atMs: number; payload: Record<string, unknown> }[] = [];
  private onSettleCbs: ((s: SettleRecord) => void)[] = [];

  constructor(o: BridgeOptions) {
    this.o = o;
    this.game = o.game;
    this.programIdStr = o.programId ?? PROOF_PROGRAM_ID;
    this.programId = programIdBytes(this.programIdStr);
    this.clock = o.clock ?? Date.now;
    this.sessionId = o.sessionId ?? randomBytes(16);
    this.startedAtMs = this.clock();
    if (o.mapper.game !== o.game || o.source.game !== o.game) throw new Error("source, mapper and game must match");
  }

  get sessionHex(): string {
    return bytesToHex(this.sessionId);
  }
  get lastSeq(): number {
    return this.seq;
  }

  /** Bridge clock: relay-corrected and never going backwards. */
  now(): number {
    const t = Math.max(this.lastNow, this.clock() + this.offset);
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
      onCall: (c) => this.openCall(c, "relay"),
      onCancel: (s) => this.cancelCall(s),
      onServerTime: (t) => {
        const off = t - this.clock();
        if (Math.abs(off - this.offset) > 250) {
          this.offset = off;
          this.o.log(`[clock] relay clock differs by ${off} ms; using the relay's time`);
        }
      },
      log: this.o.log,
    });
    this.timer = setInterval(() => this.tick(), this.o.tickMs ?? 250);
    this.timer.unref?.();
    await this.o.source.start({ raw: (r) => this.handleRaw(r), log: this.o.log, now: () => this.now() });
    this.o.log(`[bridge] session ${this.sessionHex} started for ${this.game}, feed key ${this.o.key.publicKeyBase58}`);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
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

  /** Accept a call to settle. Gives an error for calls this Bridge cannot settle. */
  openCall(spec: CallSpec, origin: "relay" | "local"): { ok: boolean; error?: string } {
    const err = validateCall(spec, this.game, pubkeyBytes);
    if (err) {
      this.o.log(`[calls] refused ${spec?.subject ?? "?"}: ${err}`);
      return { ok: false, error: err };
    }
    if (this.calls.has(spec.subject)) return { ok: false, error: "call already open or settled" };
    const tpl = templateById(spec.template)!;
    const clean: CallSpec = {
      subject: spec.subject,
      mode: spec.mode,
      template: spec.template,
      params: spec.params ?? {},
      question: spec.question ?? tpl.question(spec.params ?? {}),
      watchAt: spec.watchAt,
      watchEndsAt: spec.watchEndsAt,
    };
    const { seq } = this.emit("call", { ...clean, origin });
    this.calls.set(spec.subject, { spec: clean, seq, origin });
    this.o.log(`[calls] ${origin} call ${spec.subject.slice(0, 8)}… ${clean.question} (${spec.template})`);
    return { ok: true };
  }

  cancelCall(subject: string): void {
    const c = this.calls.get(subject);
    if (!c || c.settled) return;
    this.calls.delete(subject);
    this.emit("cancel", { subject });
    this.o.log(`[calls] cancelled ${subject.slice(0, 8)}…`);
  }

  openCalls(): CallSpec[] {
    return [...this.calls.values()].filter((c) => !c.settled).map((c) => c.spec);
  }

  /** Judge every open call; settle the decided ones. */
  tick(): void {
    const now = this.now();
    const watermark = this.o.mapper.watermark();
    const maxLagMs = this.o.maxLagMs ?? 120_000;
    for (const c of this.calls.values()) {
      if (c.settled) continue;
      const tpl = templateById(c.spec.template)!;
      const d = tpl.decide({ call: c.spec, events: this.gameEvents, watermark, now, maxLagMs });
      if (!d) continue;
      this.settle(c, d.outcome, d.reason, d.leaves, { watermark, now, maxLagMs });
    }
  }

  private settle(c: OpenCall, outcome: Outcome, reason: string, decided: number[], j: { watermark: number; now: number; maxLagMs: number }): void {
    let leaves = [c.seq, ...[...new Set(decided)].filter((s) => s !== c.seq).sort((a, b) => a - b)];
    if (leaves.length > MAX_LEAVES) leaves = [c.seq, ...leaves.slice(-(MAX_LEAVES - 1))];
    const root = evidenceRoot(leaves.map((s) => this.messages.get(s)!));
    const sm = settleMessage({ programId: this.programId, grade: GRADE.F, mode: c.spec.mode, subject: pubkeyBytes(c.spec.subject), outcome, evidenceRoot: root, drandRound: 0n });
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
    this.o.recorder?.write({ t: "settle", seq, subject: c.spec.subject, settleMsg: smHex, settleSig: frame.settleSig, ed25519Ix: frame.ed25519Ix, leaves });
    this.o.transport.send(frame);
    const rec: SettleRecord = { subject: c.spec.subject, outcome, reason, seq, frame };
    this.settles.push(rec);
    this.o.log(`[calls] settled ${c.spec.subject.slice(0, 8)}… ${outcome === 1 ? "YES" : outcome === 2 ? "NO" : "VOID"}: ${reason}`);
    for (const cb of this.onSettleCbs) cb(rec);
  }
}
