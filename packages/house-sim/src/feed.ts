/**
 * Canonical, byte-exact messages the house runner signs with its Ed25519 feed key.
 * The layouts are specified in docs/build/HOUSE_FEED.md; keep this file and that doc in lockstep.
 * All integers are little-endian; strings carry a u16 byte-length prefix; hashes are SHA-256.
 */
import { ed25519 } from "@noble/curves/ed25519.js";
import { ByteWriter, bytesToHex, concatBytes, equalBytes, hexToBytes, sha256, utf8ToBytes } from "./bytes.ts";
import { CHANNEL_ID, type ChannelName } from "./timing.ts";

export const TAG_OPEN = "ONAIR/HOUSE/OPEN/v1";
export const TAG_INPUT = "ONAIR/HOUSE/INPUT/v1";
export const TAG_CKPT = "ONAIR/HOUSE/CKPT/v1";
export const TAG_VERDICT = "ONAIR/HOUSE/VERDICT/v1";
export const TAG_SECRET = "ONAIR/HOUSE/SECRET/v1";
export const TAG_BIND = "ONAIR/HOUSE/BIND/v1";
export const TAG_CONFIG = "ONAIR/HOUSE/CONFIG/v1";
export const TAG_OPEN_ANCHOR = "ONAIR/HOUSE/OPENANCHOR/v1";
/** Final integration: marks the AI gateway's decision-log head inside the open anchor's preimage. */
export const TAG_ATTEST_HEAD = "ONAIR/HOUSE/ATTESTHEAD/v1";

export const OUTCOME = { YES: 1, NO: 2, VOID: 3 } as const;
export type OutcomeCode = (typeof OUTCOME)[keyof typeof OUTCOME];
export type Outcome = "YES" | "NO" | "VOID";
export const outcomeCode = (o: Outcome): OutcomeCode => OUTCOME[o];
export const outcomeName = (c: number): Outcome => (c === 1 ? "YES" : c === 2 ? "NO" : "VOID");

export const ZERO32 = new Uint8Array(32);

export interface OpenMsg {
  channel: ChannelName;
  windowId: number;
  openAtMs: number;
  lockAtMs: number;
  /** Live sim tick when the window was sealed. Informational: the start tick comes from the chain's lock_at and the committed clock (startTickFor), not from this. */
  openTick: number;
  secretHash: Uint8Array;
  questionId: number;
  questionHash: Uint8Array;
  configRoot: Uint8Array;
}

export function encodeOpen(m: OpenMsg): Uint8Array {
  return new ByteWriter()
    .ascii(TAG_OPEN)
    .u8(CHANNEL_ID[m.channel])
    .u64(m.windowId)
    .i64(m.openAtMs)
    .i64(m.lockAtMs)
    .u64(m.openTick)
    .bytes(m.secretHash, 32)
    .u16(m.questionId)
    .bytes(m.questionHash, 32)
    .bytes(m.configRoot, 32)
    .finish();
}

export interface InputMsg {
  channel: ChannelName;
  windowId: number;
  /** Tick offset inside the watch window at which the input takes effect (0 = window start). */
  offset: number;
  /** Botball: 0 Red coach, 1 Blue coach. Engine Room: 0 White, 1 Black. */
  actor: number;
  /** ASCII payload, e.g. "card:press" or "move:e2e4". */
  payload: string;
}

export function encodeInput(m: InputMsg): Uint8Array {
  return new ByteWriter().ascii(TAG_INPUT).u8(CHANNEL_ID[m.channel]).u64(m.windowId).u32(m.offset).u8(m.actor).str16(m.payload).finish();
}

export interface CheckpointMsg {
  channel: ChannelName;
  windowId: number;
  tick: number;
  stateHash: Uint8Array;
  /** sha256 of the previous checkpoint message on this channel (32 zero bytes for the first one). */
  prevDigest: Uint8Array;
}

export function encodeCheckpoint(m: CheckpointMsg): Uint8Array {
  return new ByteWriter()
    .ascii(TAG_CKPT)
    .u8(CHANNEL_ID[m.channel])
    .u64(m.windowId)
    .u64(m.tick)
    .bytes(m.stateHash, 32)
    .bytes(m.prevDigest, 32)
    .finish();
}

export interface VerdictMsg {
  channel: ChannelName;
  windowId: number;
  drandRound: number;
  drandSignature: Uint8Array;
  secret: Uint8Array;
  initialStateHash: Uint8Array;
  finalStateHash: Uint8Array;
  checkpointRoot: Uint8Array;
  outcome: OutcomeCode;
  questionId: number;
}

export function encodeVerdict(m: VerdictMsg): Uint8Array {
  return new ByteWriter()
    .ascii(TAG_VERDICT)
    .u8(CHANNEL_ID[m.channel])
    .u64(m.windowId)
    .u64(m.drandRound)
    .bytes(m.drandSignature, 48)
    .bytes(m.secret, 32)
    .bytes(m.initialStateHash, 32)
    .bytes(m.finalStateHash, 32)
    .bytes(m.checkpointRoot, 32)
    .u8(m.outcome)
    .u16(m.questionId)
    .finish();
}

/** Sealed fingerprint of a window secret, posted at open. */
export function secretHash(secret: Uint8Array): Uint8Array {
  if (secret.length !== 32) throw new Error("window secret must be 32 bytes");
  return sha256(utf8ToBytes(TAG_SECRET), secret);
}

/**
 * RT-C-1: the window secret is DERIVED, never drawn at random, so the on-chain commitment sha256("ONAIR_WINDOW_V1\0" || call || secret)
 * already pins the live world the window grows out of. secret = sha256(TAG_BIND || channel || windowId || configRoot || bindTick ||
 * bindStateHash || nonce), where bindStateHash is the hash of the live sim at bindTick (taken when the call is opened, before the
 * drand round exists). The initial world at the start tick is then a deterministic function of that pre-beacon state, so an operator
 * who learns the beacon cannot pick another world: a different world needs a different secret, hence a different on-chain commitment.
 */
export function bindSecret(p: { channel: ChannelName; windowId: number; configRoot: Uint8Array; bindTick: number; bindStateHash: Uint8Array; nonce: Uint8Array }): Uint8Array {
  if (p.nonce.length !== 32) throw new Error("bind nonce must be 32 bytes");
  return sha256(new ByteWriter().ascii(TAG_BIND).u8(CHANNEL_ID[p.channel]).u64(p.windowId).bytes(p.configRoot, 32).u64(p.bindTick).bytes(p.bindStateHash, 32).bytes(p.nonce, 32).finish());
}

/**
 * P4-02: the extra commitment posted right after open_call: sha256(TAG || open message || digest of the bind-time live checkpoint). It pins the
 * open message (so it cannot be re-signed with another lock, question or openTick) and the public checkpoint the bound world hangs off.
 * On chain: onair_proof commit_questions(kind CONFIG_ROOT, subject = base58(this hash), hash = this hash) under the house creator.
 */
export function openAnchorCommitment(openMsg: Uint8Array, bindCheckpointDigest: Uint8Array, call?: Uint8Array, attestHead?: { seq: number; h: string }): Uint8Array {
  // With the call's address (32 bytes) the commitment cannot be reused for another call (P4-02); without it the legacy preimage.
  const base = call ? [utf8ToBytes(TAG_OPEN_ANCHOR), openMsg, bindCheckpointDigest, call] : [utf8ToBytes(TAG_OPEN_ANCHOR), openMsg, bindCheckpointDigest];
  if (!attestHead) return sha256(...base);
  // A headline window also commits the AI gateway's decision-log head at the bind tick: sha256(... || TAG_ATTEST_HEAD || u64 seq || [32] h). The
  // head is then public before the window's first LLM move is decided, so a gateway whose log was rewritten or truncated cannot show the same
  // head later, and every attestation of the window must carry a log record after it (verify()).
  const h = hexToBytes(attestHead.h);
  if (h.length !== 32) throw new Error("attestation log head must be 32 bytes");
  return sha256(...base, new ByteWriter().ascii(TAG_ATTEST_HEAD).u64(attestHead.seq).bytes(h, 32).finish());
}

/** Window entropy = sha256(drand round signature || window secret). */
export function windowEntropy(drandSignature: Uint8Array, secret: Uint8Array): Uint8Array {
  if (drandSignature.length !== 48) throw new Error("drand signature must be 48 bytes");
  if (secret.length !== 32) throw new Error("window secret must be 32 bytes");
  return sha256(concatBytes(drandSignature, secret));
}

export function questionHash(text: string): Uint8Array {
  return sha256(utf8ToBytes(text));
}

export const digest = (msg: Uint8Array): Uint8Array => sha256(msg);

/* ---------------- Ed25519 ---------------- */

export interface FeedSigner {
  publicKey: Uint8Array;
  sign(msg: Uint8Array): Uint8Array;
}

export function signerFromSeed(seed: Uint8Array): FeedSigner {
  if (seed.length !== 32) throw new Error("feed key seed must be 32 bytes");
  const publicKey = ed25519.getPublicKey(seed);
  return { publicKey, sign: (msg) => ed25519.sign(msg, seed) };
}

export function verifySig(publicKey: Uint8Array | string, msg: Uint8Array, sig: Uint8Array | string): boolean {
  try {
    const pk = typeof publicKey === "string" ? hexToBytes(publicKey) : publicKey;
    const s = typeof sig === "string" ? hexToBytes(sig) : sig;
    if (pk.length !== 32 || s.length !== 64) return false;
    return ed25519.verify(s, msg, pk);
  } catch {
    return false;
  }
}

/* ---------------- Merkle ---------------- */

/** Binary Merkle root. leaf = sha256(0x00 || item), node = sha256(0x01 || left || right); an odd node moves up as is. */
export function merkleRoot(items: Uint8Array[]): Uint8Array {
  if (items.length === 0) return new Uint8Array(32);
  let level = items.map((it) => sha256(new Uint8Array([0]), it));
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 < level.length) next.push(sha256(new Uint8Array([1]), level[i]!, level[i + 1]!));
      else next.push(level[i]!);
    }
    level = next;
  }
  return level[0]!;
}

export interface MerkleStep {
  /** Sibling hash, hex. */
  hash: string;
  /** True when the sibling sits on the left. */
  left: boolean;
}

export function merkleProof(items: Uint8Array[], index: number): MerkleStep[] {
  if (index < 0 || index >= items.length) throw new Error("merkleProof: index out of range");
  let level = items.map((it) => sha256(new Uint8Array([0]), it));
  let idx = index;
  const proof: MerkleStep[] = [];
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 < level.length) next.push(sha256(new Uint8Array([1]), level[i]!, level[i + 1]!));
      else next.push(level[i]!);
    }
    const sib = idx % 2 === 0 ? idx + 1 : idx - 1;
    if (sib < level.length) proof.push({ hash: bytesToHex(level[sib]!), left: sib < idx });
    idx = Math.floor(idx / 2);
    level = next;
  }
  return proof;
}

export function verifyMerkleProof(item: Uint8Array, proof: MerkleStep[], root: Uint8Array): boolean {
  let h = sha256(new Uint8Array([0]), item);
  for (const step of proof) {
    const sib = hexToBytes(step.hash);
    h = step.left ? sha256(new Uint8Array([1]), sib, h) : sha256(new Uint8Array([1]), h, sib);
  }
  return equalBytes(h, root);
}
