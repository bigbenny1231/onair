/**
 * Audit (verify-sdk-proof): Verify clip. Tests assert the correct behaviour; they fail on the audited code.
 *   OFFSDK-7b / OFF-PROOF-BRIDGE-7   a worker that repeats one genuine frame must not pass N/N
 *   OFFSDK-10 / OFF-PROOF-BRIDGE-5   Grade F "signed by the bonded feed key" needs a FINAL-able Grade F verdict
 */
import { frameLeaf, frameMerkleRoot, toHex, type FrameProof } from "@onair/sdk";
import { describe, expect, it } from "vitest";
import { verifyClip, type ProofFetch } from "./proofCheck";

const frames = [new Uint8Array([1, 1, 1]), new Uint8Array([2, 2, 2]), new Uint8Array([3, 3, 3])];
const leaves = frames.map(frameLeaf);
const root = toHex(frameMerkleRoot(leaves));
const h = leaves.map(toHex);
const proof0: FrameProof = { index: 0, frameCount: 3, leaf: h[0]!, root, path: [{ sibling: h[1]!, position: "right" }, { sibling: h[2]!, position: "right" }] };
const buf = (b: Uint8Array) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

describe("Verify clip frame set", () => {
  it("rejects a worker that lists the same genuine frame (index 0) three times", async () => {
    const fetch: ProofFetch = async (u) => {
      if (u.endsWith("/frames")) return { ok: true, status: 200, json: async () => ({ frames: [{ index: 0, hash: h[0]! }, { index: 0, hash: h[0]! }, { index: 0, hash: h[0]! }] }), arrayBuffer: async () => new ArrayBuffer(0) };
      if (u.includes("/calls/S/proof/")) return { ok: true, status: 200, json: async () => proof0, arrayBuffer: async () => new ArrayBuffer(0) };
      return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => buf(frames[0]!) };
    };
    const port = { verdict: async () => undefined, frameRoot: async () => ({ subject: "S", root, frameCount: 3, firstTs: 0, lastTs: 0, committedAt: 0 }) };
    const r = await verifyClip({ subject: "S", grade: "M", port: port as never, proofUrl: "/proof", fetch });
    expect(r.ok).toBe(false);
  });
});

describe("Verify clip Grade F", () => {
  const mk = (v: Record<string, unknown> | undefined) => ({ verdict: async () => v as never, frameRoot: async () => undefined });
  it("does not claim a feed-key signature for a Grade M verdict on a stream the catalog labels F", async () => {
    const r = await verifyClip({ subject: "S", grade: "F", port: mk({ grade: 1, status: 1, outcome: 1 }) as never, proofUrl: "/proof" });
    expect(r.ok).toBe(false);
  });
  it("does not report a PENDING verdict with no outcome as verified", async () => {
    const r = await verifyClip({ subject: "S", grade: "F", port: mk({ grade: 0, status: 0, outcome: 0 }) as never, proofUrl: "/proof" });
    expect(r.ok).toBe(false);
  });
});
