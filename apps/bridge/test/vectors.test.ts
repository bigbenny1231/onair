import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { hexToBytes } from "../src/bytes.ts";
import { decodeSettleMessage, OUTCOME, verifySig } from "../src/protocol.ts";
import { buildVectors, vectorsJson, VECTORS_PATH } from "../scripts/vectors.ts";

describe("on-chain cross-check vectors", () => {
  it("are deterministic, signed, and match the committed file the LiteSVM test reads", async () => {
    const v = await buildVectors();
    expect(vectorsJson(await buildVectors())).toBe(vectorsJson(v));
    expect(v.vectors.map((x) => [x.mode, x.outcome])).toEqual([[0, OUTCOME.YES], [1, OUTCOME.NO], [0, OUTCOME.VOID]]);
    for (const x of v.vectors) {
      const msg = hexToBytes(x.settleMsg);
      expect(msg).toHaveLength(155);
      expect(verifySig(hexToBytes(v.feedKeyHex), msg, hexToBytes(x.signature))).toBe(true);
      expect(decodeSettleMessage(msg)).toMatchObject({ grade: 0, mode: x.mode, outcome: x.outcome, drandRound: 0n });
    }
    expect(existsSync(VECTORS_PATH)).toBe(true);
    expect(readFileSync(VECTORS_PATH, "utf8")).toBe(vectorsJson(v)); // run `npm run vectors` after changing the format
  });
});
