import { describe, expect, it } from "vitest";
import { bondCap, CREATOR_CALL_FEE, curvePrice, earningsBreakdown, FEE_SPLIT, GRADUATION_PTS, GRADUATION_SOL } from "./math";

describe("earningsBreakdown", () => {
  it("lists the three sources with their labels and rates, and sums the total", () => {
    const b = earningsBreakdown({ calls: 1.5, markets: 0.25, coin: 2 });
    expect(b.rows.map((r) => r.label)).toEqual(["30-second calls", "pm-AMM markets", "Show Coin"]);
    expect(b.rows.map((r) => r.rate)).toEqual(["0.8% of each call's losing pool", "0.5% of trading volume", "coin trading fees and perks"]);
    expect(b.rows.map((r) => r.amount)).toEqual([1.5, 0.25, 2]);
    expect(b.total).toBeCloseTo(3.75);
  });

  it("totals zero when nothing was earned", () => {
    expect(earningsBreakdown({ calls: 0, markets: 0, coin: 0 }).total).toBe(0);
  });
});

describe("creator constants", () => {
  it("bondCap is 80% of the bond", () => {
    expect(bondCap(1000)).toBe(800);
  });

  it("the call fee is the creator share of the split", () => {
    expect(CREATOR_CALL_FEE).toBe(FEE_SPLIT.creator);
  });

  it("graduation points are 100 points per SOL", () => {
    expect(GRADUATION_PTS / 100).toBe(GRADUATION_SOL);
  });

  it("the curve integrates to about 85 SOL over the 47M graduation supply", () => {
    // curvePrice is SOL per token at s million sold; each step is 0.01M tokens.
    const step = 0.01;
    let sol = 0;
    for (let s = 0; s < 47; s += step) sol += curvePrice(s + step / 2) * step * 1e6;
    expect(sol).toBeGreaterThanOrEqual(85);
    expect(sol).toBeLessThanOrEqual(86);
  });
});
