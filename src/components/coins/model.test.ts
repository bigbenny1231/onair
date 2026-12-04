import { describe, expect, it } from "vitest";
import { canAct, voteLevel } from "./model";

describe("who can vote (the pinned vote in the stream room and the holder moment cards use the same rule)", () => {
  const perks = (icons: string[]) => ({ perks: icons.map((icon) => ({ icon })) }) as unknown as Parameters<typeof voteLevel>[0];
  it("no vote level set: any holder votes, a non-holder does not", () => {
    const level = voteLevel(perks(["badge", "emote"]));
    expect(level).toBe(-1);
    expect(canAct({ level }, 0, -1)).toBe(false);
    expect(canAct({ level }, 5, -1)).toBe(true); // holds a little, below the first level
    expect(canAct({ level }, 50, 1)).toBe(true);
  });
  it("a vote level set: holders at or above it vote, those below and non-holders do not", () => {
    const level = voteLevel(perks(["badge", "emote", "vote"]));
    expect(level).toBe(2);
    expect(canAct({ level }, 0, -1)).toBe(false);
    expect(canAct({ level }, 5, -1)).toBe(false);
    expect(canAct({ level }, 20, 1)).toBe(false);
    expect(canAct({ level }, 90, 2)).toBe(true);
  });
});
