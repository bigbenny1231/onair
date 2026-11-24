import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildProof, leafHash, levels, merkleRoot, parentHash, proofShape, toHex, verifyFrame, verifyProof, type Hash } from "../src/merkle.js";
import { buildVectors, VECTORS_PATH } from "../src/tools/vectors.js";

const h = (s: string) => new Uint8Array(createHash("sha256").update(s).digest());

/** Same rule written the way services/agents/src/verdict/service.ts merkleRoot writes it. */
function agentsMerkleRoot(leaves: Uint8Array[]): Uint8Array {
  let level = leaves;
  while (level.length > 1) {
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const l = level[i]!;
      const r = level[i + 1];
      next.push(r ? new Uint8Array(createHash("sha256").update(Buffer.concat([l, r])).digest()) : l);
    }
    level = next;
  }
  return level[0]!;
}

describe("frame merkle rule", () => {
  it("leaf is sha256 of the exact bytes, no prefix", () => {
    const bytes = new Uint8Array([0xff, 0xd8, 1, 2, 3]);
    expect(toHex(leafHash(bytes))).toBe(createHash("sha256").update(bytes).digest("hex"));
  });

  it("small trees by hand: 1, 2, 3 leaves (odd node carried up unchanged)", () => {
    const [a, b, c] = [h("a"), h("b"), h("c")];
    expect(merkleRoot([a])).toEqual(a);
    expect(merkleRoot([a, b])).toEqual(parentHash(a, b));
    expect(merkleRoot([a, b, c])).toEqual(parentHash(parentHash(a, b), c));
    const d = h("d"), e = h("e");
    expect(merkleRoot([a, b, c, d, e])).toEqual(parentHash(parentHash(parentHash(a, b), parentHash(c, d)), e));
  });

  it("matches the verdict service's merkleRoot for 1..64 leaves", () => {
    for (let n = 1; n <= 64; n++) {
      const leaves = Array.from({ length: n }, (_, i) => h(`leaf-${n}-${i}`));
      expect(toHex(merkleRoot(leaves))).toBe(toHex(agentsMerkleRoot(leaves)));
    }
  });

  it("refuses an empty tree", () => {
    expect(() => merkleRoot([])).toThrow();
  });

  it("every proof verifies for 1..70 leaves, and only at its own index", () => {
    for (let n = 1; n <= 70; n++) {
      const leaves = Array.from({ length: n }, (_, i) => h(`p-${n}-${i}`));
      const root = toHex(merkleRoot(leaves));
      for (let i = 0; i < n; i++) {
        const p = buildProof(leaves, i);
        expect(p.root).toBe(root);
        expect(p.path.map((s) => s.position)).toEqual(proofShape(i, n));
        expect(verifyProof(p, root)).toBe(true);
        if (n > 1) expect(verifyProof({ ...p, index: (i + 1) % n }, root)).toBe(false);
        if (proofShape(i, n + 1).join() !== proofShape(i, n).join()) expect(verifyProof({ ...p, frameCount: n + 1 }, root)).toBe(false);
      }
    }
  });

  it("tampering fails: leaf, sibling, position, root", () => {
    const leaves = Array.from({ length: 21 }, (_, i) => h(`t-${i}`));
    const root = toHex(merkleRoot(leaves));
    const p = buildProof(leaves, 7);
    expect(verifyProof({ ...p, leaf: toHex(h("x")) }, root)).toBe(false);
    const bad = structuredClone(p);
    bad.path[0]!.sibling = toHex(h("y"));
    expect(verifyProof(bad, root)).toBe(false);
    const flipped = structuredClone(p);
    flipped.path[0]!.position = flipped.path[0]!.position === "left" ? "right" : "left";
    expect(verifyProof(flipped, root)).toBe(false);
    expect(verifyProof(p, toHex(h("other")))).toBe(false);
    expect(verifyProof({ ...p, path: p.path.slice(1) }, root)).toBe(false);
  });

  it("an inner node cannot pass as a 64-byte frame (depth is bound to frameCount)", () => {
    const leaves = Array.from({ length: 8 }, (_, i) => h(`n-${i}`));
    const lv = levels(leaves);
    const root = toHex(merkleRoot(leaves));
    // Forge: claim the 64 bytes left||right of level-1 node 0 are a frame at index 0.
    const fake = Buffer.concat([leaves[0]!, leaves[1]!]);
    expect(toHex(leafHash(fake))).toBe(toHex(lv[1]![0]!));
    const real = buildProof(lv[1]! as Hash[], 0); // a valid path from level 1 to the root
    const forged = { ...real, frameCount: 8 };
    expect(verifyFrame(fake, { ...forged, leaf: toHex(leafHash(fake)) }, root)).toBe(false);
  });

  it("proofShape matches buildProof and rejects bad input", () => {
    expect(proofShape(0, 1)).toEqual([]);
    // index 2 of 3: carried up with no sibling, then it is the right child of the top node
    expect(proofShape(2, 3)).toEqual(["left"]);
    expect(proofShape(4, 5)).toEqual(["left"]);
    expect(() => proofShape(3, 3)).toThrow();
    expect(() => proofShape(0, 0)).toThrow();
  });
});

describe("cross-check vectors (shared with tests/litesvm/tests/frame_merkle.rs)", () => {
  it("test/vectors/frame_merkle.json is what the current code produces", async () => {
    const onDisk = JSON.parse(readFileSync(VECTORS_PATH, "utf8"));
    const fresh = JSON.parse(JSON.stringify(await buildVectors()));
    expect(onDisk).toEqual(fresh);
  });

  it("every vector proof verifies in TS", async () => {
    const v = JSON.parse(readFileSync(VECTORS_PATH, "utf8"));
    for (const t of v.trees) for (const p of t.proofs) expect(verifyProof(p, t.root)).toBe(true);
  });
});
