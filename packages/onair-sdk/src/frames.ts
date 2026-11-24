/**
 * Frame Merkle rule shared with onair_proof (FrameRoot.root), the proof worker and the verdict service:
 *   leaf = sha256(exact frame bytes), parent = sha256(left || right), an odd last node moves up unchanged,
 *   no prefixes. A proof must have exactly the sibling positions that (index, frameCount) imply, which pins
 *   the leaf's position and depth. Pinned by test/vectors/frame_merkle.json (copied from the proof worker).
 * Browser-safe: synchronous sha256 from @noble/hashes, no node:crypto.
 */
import { sha256 } from "@noble/hashes/sha2.js";

export type FrameHash = Uint8Array;
export interface FrameProofStep { sibling: string; position: "left" | "right" }
export interface FrameProof { index: number; frameCount: number; leaf: string; root: string; path: FrameProofStep[] }

export const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export function fromHex(h: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/.test(h)) throw new Error("expected 32 bytes of lower-case hex");
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export const frameLeaf = (frame: Uint8Array): FrameHash => sha256(frame);
const parent = (l: FrameHash, r: FrameHash) => { const b = new Uint8Array(64); b.set(l, 0); b.set(r, 32); return sha256(b); };

export function frameMerkleRoot(leaves: FrameHash[]): FrameHash {
  if (leaves.length === 0) throw new Error("a frame root needs at least one frame");
  let level = leaves;
  while (level.length > 1) {
    const next: FrameHash[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(level[i + 1] ? parent(level[i]!, level[i + 1]!) : level[i]!);
    level = next;
  }
  return level[0]!;
}

/** Sibling positions a valid proof for (index, count) must have, bottom up. */
export function frameProofShape(index: number, count: number): ("left" | "right")[] {
  if (!Number.isInteger(count) || count < 1 || count > 0xffff_ffff) throw new Error("bad frame count");
  if (!Number.isInteger(index) || index < 0 || index >= count) throw new Error("index out of range");
  const shape: ("left" | "right")[] = [];
  for (let i = index, n = count; n > 1; i = Math.floor(i / 2), n = Math.ceil(n / 2)) {
    if (i % 2 === 1) shape.push("left");
    else if (i + 1 < n) shape.push("right");
  }
  return shape;
}

/** True when the proof has the right shape and walks from its leaf to `expectedRoot` (hex). */
export function verifyFrameProof(p: FrameProof, expectedRoot: string): boolean {
  try {
    const shape = frameProofShape(p.index, p.frameCount);
    if (shape.length !== p.path.length) return false;
    let h = fromHex(p.leaf);
    for (let k = 0; k < shape.length; k++) {
      const step = p.path[k]!;
      if (step.position !== shape[k]) return false;
      const s = fromHex(step.sibling);
      h = step.position === "left" ? parent(s, h) : parent(h, s);
    }
    return toHex(h) === expectedRoot && p.root === expectedRoot;
  } catch {
    return false;
  }
}
