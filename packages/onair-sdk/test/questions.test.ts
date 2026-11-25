import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { actions, canonicalQuestionText, checkParams, QUESTION_TEMPLATES } from "../src";

describe("canonical Bridge question text", () => {
  it("the Bridge keeps an identical copy (node scripts/sync-questions.mjs)", () => {
    expect(readFileSync(new URL("../src/questions.ts", import.meta.url), "utf8")).toBe(readFileSync(new URL("../../../apps/bridge/src/questions.ts", import.meta.url), "utf8"));
  });
  it("the text hashes with the SDK's questionHash and equals sha256(utf8 text)", async () => {
    for (const t of QUESTION_TEMPLATES) {
      const text = canonicalQuestionText(t.id, {})!;
      const want = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
      expect(Array.from(await actions.proof.questionHash(text))).toEqual(Array.from(want));
    }
  });
  it("params are strict", () => {
    expect(checkParams("chess.flag", { who: ["opponent"] })).not.toBeNull();
    expect(canonicalQuestionText("chess.flag", { who: "opponent" })).toBe("Opponent flags in the next 30 s?");
    expect(canonicalQuestionText("nope", {})).toBeNull();
  });
});
