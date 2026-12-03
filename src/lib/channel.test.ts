import { describe, expect, it } from "vitest";
import { pausedNote } from "./channel";
describe("pausedNote", () => {
  it("names the time only while the gate is in the future", () => {
    const now = Date.UTC(2026, 11, 1, 12, 0, 0);
    expect(pausedNote((now + 600_000) / 1000, now)).toMatch(/^Channel paused until \d\d:\d\d$/);
    expect(pausedNote((now - 1000) / 1000, now)).toBeUndefined();
    expect(pausedNote(undefined, now)).toBeUndefined();
  });
});
