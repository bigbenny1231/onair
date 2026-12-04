import { describe, expect, it } from "vitest";
import { cardLabel, readableTactics } from "./coachText";
import { coachCards } from "./solana/relay";

describe("coach picks in words", () => {
  it("a tactic id reads as its card's name, never with underscores", () => {
    expect(cardLabel("park_the_bus")).toBe("Park the bus");
    expect(cardLabel("some_new_card")).toBe("some new card");
    expect(readableTactics("Up 2-0, so park_the_bus and see it out.")).toBe("Up 2-0, so park the bus and see it out.");
    expect(readableTactics("park_the_bus: they press high")).toBe("Park the bus: they press high");
    expect(readableTactics("Answer overload_left. long_ball next")).toBe("Answer overload left. Long ball next");
    expect(readableTactics("Plain reason")).toBe("Plain reason");
  });
  it("the relay's coach cards carry no raw ids in the card or the reason", () => {
    const [c] = coachCards([{ team: 1, card: "long_ball", reason: "they sit in park_the_bus" }]);
    expect(c).toEqual({ team: "blue", coach: "Coach Tide", card: "Long ball", reason: "they sit in park the bus" });
  });
});
