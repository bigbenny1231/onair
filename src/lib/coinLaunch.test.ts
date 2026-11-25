import { describe, expect, it } from "vitest";
import type { PerkTier } from "@/data/types";
import { launchFacts, MAX_PERKS, sortPerks, suggestTicker, validateCoin, validatePerk } from "./coinLaunch";

const perk = (hold: number, name = "Holder call"): PerkTier => ({ tier: "Bronze", name, hold, desc: "Holder-only calls", icon: "chat" });

describe("suggestTicker", () => {
  it("keeps short names whole, uppercased, without punctuation", () => {
    expect(suggestTicker("Nova")).toBe("NOVA");
    expect(suggestTicker("sam & jo")).toBe("SAMJO");
  });

  it("drops vowels only when the name is longer than 8 characters", () => {
    expect(suggestTicker("Kettle Club")).toBe("KTTLCLB");
    expect(suggestTicker("Kettle")).toBe("KETTLE");
  });

  it("never returns more than 8 characters", () => {
    expect(suggestTicker("Extraordinarily Long Name").length).toBeLessThanOrEqual(8);
  });

  it("returns an empty string for a name with no letters or digits", () => {
    expect(suggestTicker("   ")).toBe("");
  });
});

describe("validateCoin", () => {
  const ok = { sym: "KETTLE", name: "Kettle Club", pitch: "Vote on the next stall" };

  it("accepts a valid coin", () => {
    expect(validateCoin(ok, ["NOVA"])).toEqual({});
  });

  it("rejects tickers that are too short, too long or not uppercase alphanumerics", () => {
    expect(validateCoin({ ...ok, sym: "AB" }, []).sym).toBe("Use 3 to 8 letters or digits");
    expect(validateCoin({ ...ok, sym: "ABCDEFGHI" }, []).sym).toBe("Use 3 to 8 letters or digits");
    expect(validateCoin({ ...ok, sym: "ab-c" }, []).sym).toBe("Use 3 to 8 letters or digits");
  });

  it("flags a duplicate ticker", () => {
    expect(validateCoin({ ...ok, sym: "NOVA" }, ["NOVA"]).sym).toBe("$NOVA is already taken");
  });

  it("checks the name length after trimming", () => {
    expect(validateCoin({ ...ok, name: " A " }, []).name).toBe("Use 2 to 32 characters");
    expect(validateCoin({ ...ok, name: "x".repeat(33) }, []).name).toBe("Use 2 to 32 characters");
  });

  it("checks the pitch length", () => {
    expect(validateCoin({ ...ok, pitch: "short" }, []).pitch).toBe("Use 8 to 80 characters");
    expect(validateCoin({ ...ok, pitch: "x".repeat(81) }, []).pitch).toBe("Use 8 to 80 characters");
  });
});

describe("launchFacts", () => {
  it("states graduation in SOL in real mode", () => {
    expect(launchFacts("real")).toEqual({ curve: "p = 1e-8 x s^1.6", graduation: "47M tokens · 85 SOL" });
  });

  it("states graduation in points in play mode", () => {
    expect(launchFacts("play").graduation).toBe("47M tokens · 8,500 pts");
  });
});

describe("validatePerk", () => {
  it("accepts a perk with a unique holder level", () => {
    expect(validatePerk(perk(1000), [perk(5000)])).toBeUndefined();
  });

  it("rejects a name outside 2 to 24 characters", () => {
    expect(validatePerk(perk(1000, "A"), [])).toBe("Perk name must be 2 to 24 characters");
    expect(validatePerk(perk(1000, "x".repeat(25)), [])).toBe("Perk name must be 2 to 24 characters");
  });

  it("rejects a description over 80 characters", () => {
    expect(validatePerk({ ...perk(1000), desc: "x".repeat(81) }, [])).toBe("Description must be 80 characters or fewer");
  });

  it("rejects a holder level of zero or less", () => {
    expect(validatePerk(perk(0), [])).toBe("Holder level must be more than 0");
  });

  it("rejects a duplicate holder level", () => {
    expect(validatePerk(perk(1000), [perk(1000)])).toBe("Another level already uses this holder amount");
  });

  it("rejects a seventh perk", () => {
    const six = Array.from({ length: MAX_PERKS }, (_, i) => perk((i + 1) * 100));
    expect(validatePerk(perk(9999), six)).toBe("A coin has at most 6 perks");
    expect(validatePerk(perk(9999), six.slice(1))).toBeUndefined();
  });
});

describe("sortPerks", () => {
  it("returns a copy ordered by holder level", () => {
    const input = [perk(5000), perk(100), perk(1000)];
    expect(sortPerks(input).map((p) => p.hold)).toEqual([100, 1000, 5000]);
    expect(input.map((p) => p.hold)).toEqual([5000, 100, 1000]);
  });
});
