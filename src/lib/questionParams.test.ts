import { describe, expect, it } from "vitest";
import { canonicalQuestionText, QUESTION_TEMPLATES } from "../../packages/onair-sdk/src/questions";
import { paramNeedsAny } from "./questionParams";

describe("Bridge question picker: what it shows is what is hashed (R2)", () => {
  it("chess.capture: leaving the piece out means ANY piece, so the picker must start on any, not on pawn", () => {
    const t = QUESTION_TEMPLATES.find((x) => x.id === "chess.capture")!;
    expect(canonicalQuestionText("chess.capture", {})).toBe("A capture in the next 30 s?");
    expect(canonicalQuestionText("chess.capture", { piece: "p" })).toBe("A p capture in the next 30 s?");
    expect(paramNeedsAny("chess.capture", {}, "piece", t.params.piece!)).toBe(true);
    expect(paramNeedsAny("chess.capture", { by: "streamer" }, "piece", t.params.piece!)).toBe(true);
  });
  it("params whose first value is the omitted default (by: either, who: streamer) keep their picker as it was", () => {
    for (const t of QUESTION_TEMPLATES) for (const [k, vals] of Object.entries(t.params)) {
      const needs = paramNeedsAny(t.id, {}, k, vals);
      if (t.id === "chess.capture" && k === "piece") continue;
      // either no "any" row is needed, or the first value really reads differently from leaving the key out
      expect(needs).toBe(canonicalQuestionText(t.id, {}) !== canonicalQuestionText(t.id, { [k]: vals[0]! }));
    }
    expect(paramNeedsAny("chess.check", {}, "by", ["either", "streamer", "opponent"])).toBe(false);
  });
});
