import { describe, expect, it } from "vitest";
import { closesLabel, liquidityLabel, marketEnded, tradeNote } from "./marketLabels";

const NOW = 1_800_000_000_000;
const m = (o: Partial<Parameters<typeof marketEnded>[0]> = {}) => ({ closesIn: "12m", ...o });

describe("segment market labels", () => {
  it("shows the pool's liquidity in the mode's unit, not 'pts traded' on SOL-equivalent units", () => {
    // 1,000 PTS deposited is 10 SOL-equivalent in the indexer's sum
    expect(liquidityLabel(10, "play")).toBe("1,000 pts liquidity");
    expect(liquidityLabel(0.25, "real")).toBe("0.250 SOL liquidity");
  });
  it("an open market closes in its time left and says what a tap buys", () => {
    expect(closesLabel(m(), NOW)).toBe("closes in 12m");
    expect(marketEnded(m({ endsAt: NOW + 60_000 }), NOW)).toBe(false);
    expect(tradeNote(m(), "play", NOW)).toBe("Each tap buys 100 pts · tap again to sell");
    expect(tradeNote(m(), "real", NOW)).toBe("Each tap buys 0.250 SOL · tap again to sell");
  });
  it("past its end the market is ended, and never reads 'closes in closed'", () => {
    expect(marketEnded(m({ endsAt: NOW - 1 }), NOW)).toBe(true);
    expect(closesLabel(m({ closesIn: "closed" }), NOW)).toBe("Trading ended");
    expect(closesLabel(m({ ended: true }), NOW)).toBe("Trading ended");
    expect(tradeNote(m({ endsAt: NOW - 1 }), "play", NOW)).toBe("Trading ended · result pending");
  });
  it("a resolved market says who won; a voided one is ended", () => {
    expect(closesLabel(m({ ended: true, outcome: "YES" }), NOW)).toBe("Resolved · YES won");
    expect(tradeNote(m({ ended: true, outcome: "NO" }), "play", NOW)).toBe("Resolved · NO won");
    expect(marketEnded(m({ voided: true }), NOW)).toBe(true);
  });
});
