/**
 * Every byte string the Bridge signs or hashes. Two families:
 *
 * 1. The on-chain settle message (155 bytes), byte for byte the layout of `messages::settle_message` in
 *    programs/onair_proof/src/lib.rs and docs/build/SIGNED_MESSAGES.md section 1. `settle_feed` accepts it when an
 *    Ed25519 precompile instruction in the same transaction verifies it under the creator's `feed_key`.
 * 2. Bridge feed envelopes (session, event) that the relay checks before it trusts a feed event. They carry a
 *    session id, a sequence number, a timestamp and a hash link to the previous event, so a relay rejects
 *    replayed, reordered, dropped or forked events. Layouts are in docs/build/BRIDGE_FEED.md.
 *
 * Signatures are Ed25519 (RFC 8032) over the raw message bytes.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesToHex, canonicalJson, concatBytes, equalBytes, fromBase58, hexToBytes, pubkeyBytes, Reader, sha256, Writer } from "./bytes.ts";

/* ---------------- constants ---------------- */

/** onair_proof program id (declare_id! in programs/onair_proof/src/lib.rs). Overridable per deployment. */
export const PROOF_PROGRAM_ID = "TEX3wPwX2XiMc6urY5HWs8YVvpHXv3NqbV6m56pDW4Q";
export const ED25519_PROGRAM_ID = "Ed25519SigVerify111111111111111111111111111";

export const SETTLE_DOMAIN = new Uint8Array([...new TextEncoder().encode("ONAIR_SETTLE_V1"), 0]);
/** 123 bytes of fields + the 32-byte ProofConfig.cluster_tag (P1-14). */
export const SETTLE_MSG_LEN = 155;

export const GRADE = { F: 0, C: 1, R: 2, M: 3 } as const;
export const OUTCOME = { NONE: 0, YES: 1, NO: 2, VOID: 3 } as const;
export type Outcome = 1 | 2 | 3;
export const MODE = { play: 0, real: 1 } as const;

export const GAMES = ["lichess", "rocket-league", "cs2"] as const;
export type GameId = (typeof GAMES)[number];
export const gameCode = (g: GameId): number => GAMES.indexOf(g);

/** Event kind codes inside the event envelope. Append only. */
export const KINDS = {
  status: 0,
  call: 1,
  settle: 2,
  cancel: 3,
  game_start: 10,
  move: 11,
  check: 12,
  capture: 13,
  game_end: 14,
  resync: 15,
  goal: 20,
  save: 21,
  demo: 22,
  match_start: 23,
  match_end: 24,
  shot: 25,
  assist: 26,
  round_start: 30,
  round_end: 31,
  kill: 32,
  bomb_planted: 33,
  bomb_defused: 34,
  bomb_exploded: 35,
} as const;
export type Kind = keyof typeof KINDS;
const KIND_BY_CODE = new Map<number, Kind>(Object.entries(KINDS).map(([k, v]) => [v, k as Kind]));
export const kindName = (code: number): Kind | undefined => KIND_BY_CODE.get(code);

export const EVENT_TAG = "ONAIR/BRIDGE/EVENT/v1";
export const SESSION_TAG = "ONAIR/BRIDGE/SESSION/v1";
export const ZERO32 = new Uint8Array(32);

/* ---------------- 1. settle message (on chain) ---------------- */

export interface SettleFields {
  programId: Uint8Array; // 32
  grade: number; // 0 F (the Bridge only ever signs Grade F)
  mode: number; // 0 Play, 1 Real
  subject: Uint8Array; // 32
  outcome: Outcome;
  evidenceRoot: Uint8Array; // 32
  drandRound: bigint; // 0 for Grade F
  /** ProofConfig.cluster_tag the message is bound to (zero until the admin sets one); a message for another tag is refused on chain. */
  clusterTag?: Uint8Array;
}

export function settleMessage(f: SettleFields): Uint8Array {
  if (f.grade !== GRADE.F && f.grade !== GRADE.R) throw new Error("settle_feed only takes Grade F or R");
  if (f.mode !== 0 && f.mode !== 1) throw new Error("mode must be 0 or 1");
  if (![1, 2, 3].includes(f.outcome)) throw new Error("outcome must be 1, 2 or 3");
  const m = new Writer()
    .raw(SETTLE_DOMAIN, 16)
    .raw(f.programId, 32)
    .u8(f.grade)
    .u8(f.mode)
    .raw(f.subject, 32)
    .u8(f.outcome)
    .raw(f.evidenceRoot, 32)
    .u64(f.drandRound)
    .raw(f.clusterTag ?? ZERO32, 32)
    .bytes();
  if (m.length !== SETTLE_MSG_LEN) throw new Error("settle message length");
  return m;
}

export function decodeSettleMessage(m: Uint8Array): SettleFields {
  const r = new Reader(m);
  if (!equalBytes(r.raw(16), SETTLE_DOMAIN)) throw new Error("not a settle message");
  const programId = r.raw(32);
  const grade = r.u8();
  const mode = r.u8();
  const subject = r.raw(32);
  const outcome = r.u8();
  const evidenceRoot = r.raw(32);
  const drandRound = r.u64();
  const clusterTag = r.raw(32);
  r.done();
  if (![1, 2, 3].includes(outcome)) throw new Error("bad outcome");
  return { programId, grade, mode, subject, outcome: outcome as Outcome, evidenceRoot, drandRound, clusterTag };
}

/**
 * Ed25519 precompile instruction data for one signature with all data inside the instruction
 * (instruction indexes 0xFFFF), the exact layout onair_proof's `ed25519_ix_matches` reads and
 * `@solana/web3.js` `Ed25519Program.createInstructionWithPublicKey` writes.
 */
export function ed25519InstructionData(publicKey: Uint8Array, signature: Uint8Array, message: Uint8Array): Uint8Array {
  if (publicKey.length !== 32 || signature.length !== 64) throw new Error("bad key or signature length");
  const pkOff = 16;
  const sigOff = pkOff + 32;
  const msgOff = sigOff + 64;
  return new Writer()
    .u8(1)
    .u8(0)
    .u16(sigOff)
    .u16(0xffff)
    .u16(pkOff)
    .u16(0xffff)
    .u16(msgOff)
    .u16(message.length)
    .u16(0xffff)
    .raw(publicKey)
    .raw(signature)
    .raw(message)
    .bytes();
}

/* ---------------- 2. Bridge envelopes (relay) ---------------- */

export interface SessionFields {
  programId: Uint8Array; // 32, binds the feed to one deployment
  sessionId: Uint8Array; // 16
  game: number;
  startedAtMs: bigint;
  nextSeq: bigint; // first event seq this connection carries (resume point)
  prevDigest: Uint8Array; // 32, digest of the event before nextSeq (zeros before seq 1)
  relayNonce: Uint8Array; // 32, from the relay's hello, so a recorded session cannot be replayed to a relay
}

export function sessionMessage(f: SessionFields): Uint8Array {
  return new Writer()
    .tag(SESSION_TAG)
    .raw(f.programId, 32)
    .raw(f.sessionId, 16)
    .u8(f.game)
    .i64(f.startedAtMs)
    .u64(f.nextSeq)
    .raw(f.prevDigest, 32)
    .raw(f.relayNonce, 32)
    .bytes();
}

export function decodeSessionMessage(m: Uint8Array): SessionFields {
  const r = new Reader(m);
  r.tag(SESSION_TAG);
  const f = { programId: r.raw(32), sessionId: r.raw(16), game: r.u8(), startedAtMs: r.i64(), nextSeq: r.u64(), prevDigest: r.raw(32), relayNonce: r.raw(32) };
  r.done();
  return f;
}

export interface EventFields {
  sessionId: Uint8Array; // 16
  seq: bigint; // 1, 2, 3, ... per session
  atMs: bigint; // Bridge clock (relay-corrected) when the event was observed
  game: number;
  kind: number;
  prevDigest: Uint8Array; // sha256 of the previous event message in this session, zeros for seq 1
  payload: string; // canonical JSON
}

export function eventMessage(f: EventFields): Uint8Array {
  return new Writer()
    .tag(EVENT_TAG)
    .raw(f.sessionId, 16)
    .u64(f.seq)
    .i64(f.atMs)
    .u8(f.game)
    .u8(f.kind)
    .raw(f.prevDigest, 32)
    .str16(f.payload)
    .bytes();
}

export function decodeEventMessage(m: Uint8Array): EventFields {
  const r = new Reader(m);
  r.tag(EVENT_TAG);
  const f = { sessionId: r.raw(16), seq: r.u64(), atMs: r.i64(), game: r.u8(), kind: r.u8(), prevDigest: r.raw(32), payload: r.str16() };
  r.done();
  if (canonicalJson(JSON.parse(f.payload)) !== f.payload) throw new Error("event payload is not canonical JSON");
  return f;
}

export const digest = (msg: Uint8Array): Uint8Array => sha256(msg);

/* ---------------- Merkle (same rule as the house feed) ---------------- */

const LEAF = Uint8Array.of(0);
const NODE = Uint8Array.of(1);

/** Merkle root over items (each item is sha256 of a signed message). leaf = sha256(0x00||item), node = sha256(0x01||l||r), odd node moves up. */
export function merkleRoot(items: Uint8Array[]): Uint8Array {
  if (items.length === 0) throw new Error("empty Merkle tree");
  let level = items.map((it) => sha256(LEAF, it));
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? sha256(NODE, level[i]!, level[i + 1]!) : level[i]!);
    level = next;
  }
  return level[0]!;
}

/** Evidence root for a settle: Merkle root over sha256 of each event message in the evidence set, in seq order. */
export const evidenceRoot = (eventMessages: Uint8Array[]): Uint8Array => merkleRoot(eventMessages.map((m) => sha256(m)));

/* ---------------- signatures ---------------- */

export function verifySig(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  try {
    // zip215: false is the strict RFC 8032 rule set, which is at least as strict as the Solana precompile.
    return ed25519.verify(signature, message, publicKey, { zip215: false });
  } catch {
    return false;
  }
}

export const programIdBytes = (id: string = PROOF_PROGRAM_ID): Uint8Array => {
  const b = fromBase58(id);
  if (b.length !== 32) throw new Error("program id must be 32 bytes");
  return b;
};

/* ---------------- relay-side checker ---------------- */

/** Frames the Bridge sends to the relay (JSON over WebSocket). Hex is lowercase, no 0x. */
export interface SessionFrame {
  type: "session";
  feedKey: string; // base58
  sessionId: string; // hex 16
  game: GameId;
  msg: string;
  sig: string;
  bridgeVersion: string;
}
export interface EventFrame {
  type: "event";
  seq: number;
  msg: string;
  sig: string;
  event: { kind: Kind; atMs: number; payload: unknown };
}
export interface SettleFrame {
  type: "settle";
  seq: number; // seq of the "settle" event that records this decision in the chain
  subject: string; // base58
  mode: number;
  outcome: Outcome;
  evidenceRoot: string;
  leaves: number[]; // seqs of the event messages under evidenceRoot, in order
  settleMsg: string; // the 155-byte on-chain message
  settleSig: string;
  ed25519Ix: string; // ready-made precompile instruction data
  /**
   * The signed event messages (hex) of `leaves`, in the same order. Published with the settle so the relay
   * can store and serve the evidence a disputer needs to rebuild `evidenceRoot` (OFF-PROOF-BRIDGE-4).
   */
  leafMessages?: string[];
}
export type BridgeFrame = SessionFrame | EventFrame | SettleFrame;

/**
 * What a relay keeps per Bridge session to reject bad frames. A relay creates one with the expected feed
 * key (read from the creator account on chain, never from the frame) and the nonce it sent in its hello.
 */
export class FeedChecker {
  readonly feedKey: Uint8Array;
  private programId: Uint8Array;
  private nonce: Uint8Array;
  sessionId: Uint8Array | null = null;
  nextSeq = 0n;
  prevDigest: Uint8Array = ZERO32;
  lastAtMs = -1n;
  /** event messages by seq, kept so settle leaves can be checked */
  readonly messages = new Map<number, Uint8Array>();

  constructor(opts: { feedKey: Uint8Array; relayNonce: Uint8Array; programId?: Uint8Array; resume?: { sessionId: Uint8Array; nextSeq: bigint; prevDigest: Uint8Array } }) {
    this.feedKey = opts.feedKey;
    this.nonce = opts.relayNonce;
    this.programId = opts.programId ?? programIdBytes();
    if (opts.resume) {
      this.sessionId = opts.resume.sessionId;
      this.nextSeq = opts.resume.nextSeq;
      this.prevDigest = opts.resume.prevDigest;
    }
  }

  /** Throws with a reason on any problem; the relay closes the connection. */
  accept(frame: BridgeFrame, nowMs: number, maxSkewMs = 30_000): void {
    if (frame.type === "session") {
      const msg = hexToBytes(frame.msg);
      if (!verifySig(this.feedKey, msg, hexToBytes(frame.sig))) throw new Error("session: bad signature");
      const s = decodeSessionMessage(msg);
      if (!equalBytes(s.programId, this.programId)) throw new Error("session: other deployment");
      if (!equalBytes(s.relayNonce, this.nonce)) throw new Error("session: stale nonce (replay)");
      if (this.sessionId) {
        if (!equalBytes(s.sessionId, this.sessionId)) throw new Error("session: unknown session for resume");
        if (s.nextSeq > this.nextSeq || !equalBytes(s.prevDigest, this.digestBefore(s.nextSeq))) throw new Error("session: resume point does not match");
        this.nextSeq = s.nextSeq;
        this.prevDigest = s.prevDigest;
      } else {
        if (s.nextSeq !== 1n || !equalBytes(s.prevDigest, ZERO32)) throw new Error("session: new sessions start at seq 1");
        this.sessionId = s.sessionId;
        this.nextSeq = 1n;
      }
      return;
    }
    if (!this.sessionId) throw new Error("no session");
    if (frame.type === "event") {
      const msg = hexToBytes(frame.msg);
      if (!verifySig(this.feedKey, msg, hexToBytes(frame.sig))) throw new Error(`event ${frame.seq}: bad signature`);
      const e = decodeEventMessage(msg);
      if (!equalBytes(e.sessionId, this.sessionId)) throw new Error("event: other session");
      if (e.seq < this.nextSeq) throw new Error(`event ${e.seq}: replayed`);
      if (e.seq > this.nextSeq) throw new Error(`event ${e.seq}: gap, expected ${this.nextSeq}`);
      if (!equalBytes(e.prevDigest, this.prevDigest)) throw new Error(`event ${e.seq}: chain broken`);
      if (e.atMs < this.lastAtMs) throw new Error(`event ${e.seq}: time went backwards`);
      if (Number(e.atMs) > nowMs + maxSkewMs) throw new Error(`event ${e.seq}: from the future`);
      if (BigInt(frame.seq) !== e.seq) throw new Error("event: frame seq differs from signed seq");
      // write-once: a resumed session may never replace a message the relay already holds (evidence stays fixed)
      const held = this.messages.get(Number(e.seq));
      if (held && !equalBytes(held, msg)) throw new Error(`event ${e.seq}: differs from the message already held`);
      this.messages.set(Number(e.seq), msg);
      this.prevDigest = digest(msg);
      this.nextSeq = e.seq + 1n;
      this.lastAtMs = e.atMs;
      return;
    }
    const sm = hexToBytes(frame.settleMsg);
    if (!verifySig(this.feedKey, sm, hexToBytes(frame.settleSig))) throw new Error("settle: bad signature");
    const s = decodeSettleMessage(sm);
    if (!equalBytes(s.programId, this.programId)) throw new Error("settle: other deployment");
    if (s.grade !== GRADE.F || s.drandRound !== 0n) throw new Error("settle: the Bridge signs Grade F only");
    // the unsigned frame fields must say what the signed message says (the relay dedups and forwards by them)
    let frameSubject: Uint8Array;
    try { frameSubject = pubkeyBytes(frame.subject); } catch { throw new Error("settle: bad subject"); }
    if (!equalBytes(frameSubject, s.subject)) throw new Error("settle: frame subject differs from the signed message");
    if (frame.mode !== s.mode || frame.outcome !== s.outcome) throw new Error("settle: frame mode/outcome differ from the signed message");
    const leaves = frame.leaves.map((q) => {
      const m = this.messages.get(q);
      if (!m) throw new Error(`settle: unknown leaf ${q}`);
      return m;
    });
    if (!equalBytes(evidenceRoot(leaves), s.evidenceRoot)) throw new Error("settle: evidence root mismatch");
    if (frame.leafMessages) {
      if (frame.leafMessages.length !== leaves.length || frame.leafMessages.some((h, i) => !equalBytes(hexToBytes(h), leaves[i]!))) throw new Error("settle: published leaf messages differ from the signed events");
    }
    const rec = this.messages.get(frame.seq);
    if (!rec) throw new Error("settle: decision event not received");
    const p = JSON.parse(decodeEventMessage(rec).payload) as { settleMsg?: string };
    if (p.settleMsg !== frame.settleMsg) throw new Error("settle: decision event does not record this message");
    if (!equalBytes(hexToBytes(frame.ed25519Ix), ed25519InstructionData(this.feedKey, hexToBytes(frame.settleSig), sm))) throw new Error("settle: bad precompile data");
  }

  private digestBefore(seq: bigint): Uint8Array {
    if (seq === 1n) return ZERO32;
    if (seq === this.nextSeq) return this.prevDigest;
    const m = this.messages.get(Number(seq - 1n));
    if (!m) throw new Error("session: cannot rewind past what this relay holds");
    return digest(m);
  }
}

export const hex = bytesToHex;
export { concatBytes };
