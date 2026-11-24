import { createHash } from "node:crypto";

/**
 * Frame Merkle tree, the rule shared with onair_proof (FrameRoot.root), the verdict service's
 * evidence root (services/agents merkleRoot) and the Rust reference in
 * tests/litesvm/tests/frame_merkle.rs:
 *
 *   leaf   = sha256(exact frame bytes)                      (no prefix)
 *   parent = sha256(left || right)                          (no prefix)
 *   a level with an odd count carries its last node up unchanged.
 *
 * There is no domain prefix, so a 64-byte "frame" could pose as an inner node. Two guards close
 * that: frames are JPEGs far larger than 64 bytes (the worker refuses 64-byte frames), and
 * verifyProof binds the proof's shape to the leaf index and the committed frame_count, which fixes
 * the tree depth for that leaf.
 */

export type Hash = Uint8Array;

export function sha256(...parts: Uint8Array[]): Hash {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return new Uint8Array(h.digest());
}

export const leafHash = (frame: Uint8Array): Hash => sha256(frame);
export const parentHash = (left: Hash, right: Hash): Hash => sha256(left, right);

export const toHex = (b: Uint8Array) => Buffer.from(b).toString("hex");
export function fromHex(h: string): Hash {
  if (!/^[0-9a-f]{64}$/.test(h)) throw new Error("expected 32 bytes of lower-case hex");
  return new Uint8Array(Buffer.from(h, "hex"));
}

/** Every level of the tree, leaves first, root last. */
export function levels(leaves: Hash[]): Hash[][] {
  if (leaves.length === 0) throw new Error("a frame root needs at least one frame");
  for (const l of leaves) if (l.length !== 32) throw new Error("leaves must be 32-byte hashes");
  const out: Hash[][] = [leaves];
  let level = leaves;
  while (level.length > 1) {
    const next: Hash[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const r = level[i + 1];
      next.push(r ? parentHash(level[i]!, r) : level[i]!);
    }
    out.push(next);
    level = next;
  }
  return out;
}

export const merkleRoot = (leaves: Hash[]): Hash => levels(leaves).at(-1)![0]!;

export interface ProofStep {
  /** 32-byte sibling hash, hex. */
  sibling: string;
  /** Where the sibling sits: "left" means parent = sha256(sibling || node). */
  position: "left" | "right";
}

export interface InclusionProof {
  index: number;
  frameCount: number;
  leaf: string;
  root: string;
  path: ProofStep[];
}

/** The sibling positions a valid proof for (index, count) must have, bottom up. */
export function proofShape(index: number, count: number): ("left" | "right")[] {
  if (!Number.isInteger(count) || count < 1 || count > 0xffff_ffff) throw new Error("bad frame count");
  if (!Number.isInteger(index) || index < 0 || index >= count) throw new Error("index out of range");
  const shape: ("left" | "right")[] = [];
  let i = index;
  let n = count;
  while (n > 1) {
    if (i % 2 === 1) shape.push("left");
    else if (i + 1 < n) shape.push("right");
    // else: last node of an odd level, carried up with no sibling
    i = Math.floor(i / 2);
    n = Math.ceil(n / 2);
  }
  return shape;
}

export function buildProof(leaves: Hash[], index: number): InclusionProof {
  const lv = levels(leaves);
  if (!Number.isInteger(index) || index < 0 || index >= leaves.length) throw new Error("index out of range");
  const path: ProofStep[] = [];
  let i = index;
  for (let d = 0; d < lv.length - 1; d++) {
    const level = lv[d]!;
    if (i % 2 === 1) path.push({ sibling: toHex(level[i - 1]!), position: "left" });
    else if (i + 1 < level.length) path.push({ sibling: toHex(level[i + 1]!), position: "right" });
    i = Math.floor(i / 2);
  }
  return { index, frameCount: leaves.length, leaf: toHex(leaves[index]!), root: toHex(lv.at(-1)![0]!), path };
}

/**
 * Checks a proof against a root (hex). The path must have exactly the shape that (index,
 * frameCount) gives, so a proof cannot move a leaf to another position or depth.
 */
export function verifyProof(proof: InclusionProof, expectedRoot: string): boolean {
  try {
    const shape = proofShape(proof.index, proof.frameCount);
    if (shape.length !== proof.path.length) return false;
    let h = fromHex(proof.leaf);
    for (let k = 0; k < shape.length; k++) {
      const step = proof.path[k]!;
      if (step.position !== shape[k]) return false;
      const s = fromHex(step.sibling);
      h = step.position === "left" ? parentHash(s, h) : parentHash(h, s);
    }
    return toHex(h) === expectedRoot && proof.root === expectedRoot;
  } catch {
    return false;
  }
}

/** Convenience for a clip check: does these exact bytes sit at `index` under `root`? */
export function verifyFrame(frame: Uint8Array, proof: InclusionProof, root: string): boolean {
  return toHex(leafHash(frame)) === proof.leaf && verifyProof(proof, root);
}
