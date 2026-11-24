/**
 * Session recording: every raw source record and every signed event and settle, one JSON object per line,
 * in `<dataDir>/sessions/<startedAt>-<sessionId>.jsonl`. Used for replays, for delivering a session after a
 * restart, and by `onair-bridge verify <file>`, which re-checks every signature, the sequence and hash
 * chain, each settle's evidence root and, with --replay, re-runs the raw records through the same mapper
 * and re-judges each settle.
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { canonicalJson, equalBytes, hexToBytes, pubkeyBytes } from "./bytes.ts";
import { templateById, type CallSpec, type SeqEvent } from "./calls.ts";
import { createMapper } from "./mappers.ts";
import {
  decodeEventMessage,
  decodeSettleMessage,
  digest,
  ed25519InstructionData,
  evidenceRoot,
  GRADE,
  kindName,
  programIdBytes,
  verifySig,
  ZERO32,
  type GameId,
  type Kind,
} from "./protocol.ts";
import type { FeedEvent, RawRecord } from "./sources/source.ts";

export interface SessionHeader {
  t: "header";
  v: 1;
  app: "onair-bridge";
  version: string;
  feedKey: string; // base58
  programId: string; // base58
  sessionId: string; // hex
  game: GameId;
  startedAtMs: number;
  mapper: Record<string, unknown>;
}

export type SessionLine =
  | SessionHeader
  | { t: "raw"; atMs: number; ch: string; data: string }
  | { t: "event"; seq: number; msg: string; sig: string }
  | { t: "settle"; seq: number; subject: string; settleMsg: string; settleSig: string; ed25519Ix: string; leaves: number[] }
  | { t: "end"; atMs: number; lastSeq: number };

export class SessionRecorder {
  readonly path: string;
  constructor(path: string) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
  }
  write(line: SessionLine): void {
    appendFileSync(this.path, JSON.stringify(line) + "\n", { mode: 0o600 });
  }
  raw(r: RawRecord): void {
    this.write({ t: "raw", atMs: r.atMs, ch: r.ch, data: r.data });
  }
}

export function readSession(path: string): SessionLine[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as SessionLine);
}

export const BOOKKEEPING: Kind[] = ["call", "settle", "cancel"];

export interface VerifyResult {
  ok: boolean;
  errors: string[];
  events: number;
  settles: number;
  raw: number;
  replayed?: number;
  rejudged?: number;
  header?: SessionHeader;
}

/** Re-check a recorded session. Never trusts the file: the feed key comes from the header unless given. */
export function verifySession(path: string, o: { replay?: boolean; expectedFeedKey?: string } = {}): VerifyResult {
  const lines = readSession(path);
  const errors: string[] = [];
  const res: VerifyResult = { ok: false, errors, events: 0, settles: 0, raw: 0 };
  const h = lines[0];
  if (!h || h.t !== "header") {
    errors.push("first line is not a session header");
    return res;
  }
  res.header = h;
  if (o.expectedFeedKey && o.expectedFeedKey !== h.feedKey) errors.push(`feed key ${h.feedKey} is not the expected ${o.expectedFeedKey}`);
  const pk = pubkeyBytes(h.feedKey);
  const programId = programIdBytes(h.programId);
  const sessionId = hexToBytes(h.sessionId);
  const msgs = new Map<number, Uint8Array>();
  const decoded = new Map<number, { kind: Kind; atMs: number; payload: Record<string, unknown> }>();
  let prev: Uint8Array = ZERO32;
  let nextSeq = 1;
  let lastAt = -Infinity;
  const raws: RawRecord[] = [];
  const settleLines: Extract<SessionLine, { t: "settle" }>[] = [];

  for (const l of lines.slice(1)) {
    if (l.t === "raw") {
      raws.push({ atMs: l.atMs, ch: l.ch, data: l.data });
      continue;
    }
    if (l.t === "event") {
      const m = hexToBytes(l.msg);
      if (!verifySig(pk, m, hexToBytes(l.sig))) errors.push(`event ${l.seq}: bad signature`);
      let e;
      try {
        e = decodeEventMessage(m);
      } catch (err) {
        errors.push(`event ${l.seq}: ${(err as Error).message}`);
        continue;
      }
      if (!equalBytes(e.sessionId, sessionId)) errors.push(`event ${l.seq}: other session`);
      if (Number(e.seq) !== l.seq || l.seq !== nextSeq) errors.push(`event ${l.seq}: expected seq ${nextSeq}`);
      if (!equalBytes(e.prevDigest, prev)) errors.push(`event ${l.seq}: hash chain broken`);
      if (Number(e.atMs) < lastAt) errors.push(`event ${l.seq}: time went backwards`);
      const kind = kindName(e.kind);
      if (!kind) errors.push(`event ${l.seq}: unknown kind ${e.kind}`);
      msgs.set(l.seq, m);
      decoded.set(l.seq, { kind: kind ?? "status", atMs: Number(e.atMs), payload: JSON.parse(e.payload) as Record<string, unknown> });
      prev = digest(m);
      nextSeq = l.seq + 1;
      lastAt = Number(e.atMs);
      res.events++;
      continue;
    }
    if (l.t === "settle") settleLines.push(l);
  }

  for (const s of settleLines) {
    res.settles++;
    const sm = hexToBytes(s.settleMsg);
    if (!verifySig(pk, sm, hexToBytes(s.settleSig))) errors.push(`settle ${s.subject}: bad signature`);
    let f;
    try {
      f = decodeSettleMessage(sm);
    } catch (err) {
      errors.push(`settle ${s.subject}: ${(err as Error).message}`);
      continue;
    }
    if (!equalBytes(f.programId, programId)) errors.push(`settle ${s.subject}: other program id`);
    if (f.grade !== GRADE.F || f.drandRound !== 0n) errors.push(`settle ${s.subject}: not Grade F`);
    if (!equalBytes(f.subject, pubkeyBytes(s.subject))) errors.push(`settle ${s.subject}: subject differs`);
    const leafMsgs = s.leaves.map((q) => msgs.get(q));
    if (leafMsgs.some((m) => !m)) errors.push(`settle ${s.subject}: leaf not in the session`);
    else if (!equalBytes(evidenceRoot(leafMsgs as Uint8Array[]), f.evidenceRoot)) errors.push(`settle ${s.subject}: evidence root mismatch`);
    const rec = decoded.get(s.seq);
    if (!rec || rec.kind !== "settle" || rec.payload.settleMsg !== s.settleMsg) errors.push(`settle ${s.subject}: no matching settle event in the chain`);
    if (!equalBytes(hexToBytes(s.ed25519Ix), ed25519InstructionData(pk, hexToBytes(s.settleSig), sm))) errors.push(`settle ${s.subject}: bad precompile data`);
    const call = decoded.get(s.leaves[0] ?? -1);
    if (!call || call.kind !== "call" || call.payload.subject !== s.subject) errors.push(`settle ${s.subject}: first leaf is not its call`);
  }
  res.raw = raws.length;

  if (o.replay) {
    const mapper = createMapper(h.game, h.mapper);
    const mapped: FeedEvent[] = raws.flatMap((r) => mapper.map(r));
    const recorded = [...decoded.entries()].filter(([, d]) => !BOOKKEEPING.includes(d.kind));
    res.replayed = mapped.length;
    if (mapped.length !== recorded.length) errors.push(`replay: ${mapped.length} events from raw records, ${recorded.length} recorded`);
    const n = Math.min(mapped.length, recorded.length);
    for (let i = 0; i < n; i++) {
      const m = mapped[i]!;
      const [seq, r] = recorded[i]!;
      const want = canonicalJson({ kind: m.kind, payload: m.tMs === undefined ? m.payload : { ...m.payload, tMs: m.tMs } });
      const got = canonicalJson({ kind: r.kind, payload: r.payload });
      if (want !== got || r.atMs < m.atMs) {
        errors.push(`replay: event ${seq} differs from the raw records`);
        break;
      }
    }
    // re-judge each settle with the events the Bridge had and the watermark it recorded
    const gameEvents: SeqEvent[] = recorded.map(([seq, d]) => ({ seq, ev: toFeedEvent(d) }));
    let rejudged = 0;
    for (const s of settleLines) {
      const rec = decoded.get(s.seq);
      const call = decoded.get(s.leaves[0] ?? -1);
      if (!rec || !call) continue;
      const spec = call.payload as unknown as CallSpec;
      const tpl = templateById(spec.template);
      if (!tpl) {
        errors.push(`rejudge ${s.subject}: unknown template`);
        continue;
      }
      const d = tpl.decide({ call: spec, events: gameEvents.filter((e) => e.seq < s.seq), watermark: rec.payload.watermark === null ? Number.POSITIVE_INFINITY : Number(rec.payload.watermark), now: Number(rec.payload.judgedAt), maxLagMs: Number(rec.payload.maxLagMs) });
      rejudged++;
      if (!d || d.outcome !== rec.payload.outcome) errors.push(`rejudge ${s.subject}: recorded ${String(rec.payload.outcome)}, judged ${d ? d.outcome : "pending"}`);
    }
    res.rejudged = rejudged;
  }
  res.ok = errors.length === 0;
  return res;
}

export function toFeedEvent(d: { kind: Kind; atMs: number; payload: Record<string, unknown> }): FeedEvent {
  const { tMs, ...rest } = d.payload;
  return typeof tMs === "number" ? { kind: d.kind, atMs: d.atMs, tMs, payload: rest } : { kind: d.kind, atMs: d.atMs, payload: rest };
}
