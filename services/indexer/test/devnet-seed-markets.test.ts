/** --seed-markets planning (src/devnet/bootstrap-devnet.ts): what it costs, how many daily claims it takes, and the house market's pm-AMM id. */
import { describe, expect, it } from "vitest";
import { fundersFor, marketIdFor, SEED_MARKETS, seedMarketsCost } from "../src/devnet/bootstrap-devnet.ts";
import { PTS } from "../src/dev/local.ts";

describe("seed markets plan", () => {
  it("one throwaway daily claim per started 1,000 points", () => {
    expect(fundersFor(0n)).toBe(0);
    expect(fundersFor(-5n)).toBe(0);
    expect(fundersFor(1n)).toBe(1);
    expect(fundersFor(1_000n * PTS)).toBe(1);
    expect(fundersFor(1_000n * PTS + 1n)).toBe(2);
    expect(fundersFor(9_000n * PTS)).toBe(9);
  });

  it("costs about 1.5 SOL with the defaults: 3,500 vault points, 3 resolvers at 10,000, the market and perp", () => {
    const all = seedMarketsCost({ markets: true });
    expect(all.pts).toBe(3_500 + 3 * 10_000);
    expect(all.funders).toBe(4 + 3 * 9); // each resolver claims its own first 1,000
    expect(all.sol).toBeCloseTo(31 * SEED_MARKETS.funderSol + 3 * SEED_MARKETS.resolverSol + SEED_MARKETS.marketAndPerpSol, 6);
    expect(all.sol).toBeLessThan(2);
    const resolversOnly = seedMarketsCost({ markets: false });
    expect(resolversOnly).toEqual({ sol: Math.round((27 * SEED_MARKETS.funderSol + 3 * SEED_MARKETS.resolverSol) * 1000) / 1000, pts: 30_000, funders: 27 });
  });

  it("derives a stable pm-AMM market id per house authority (pm-AMM's market PDA is global on a cluster)", () => {
    const a = marketIdFor("AjQFFgm2ThUTJwcraEjeWe99fDVy2FFNPVSot2EgQAE1");
    expect(a).toBe(marketIdFor("AjQFFgm2ThUTJwcraEjeWe99fDVy2FFNPVSot2EgQAE1"));
    expect(a).not.toBe(marketIdFor("7aEyu1PA6NpJyK2cxK3zT2tf2krn2VyEKWYddy6EVS1d"));
    expect(a >= 8_000_000n && a < 9_000_000n).toBe(true);
  });
});
