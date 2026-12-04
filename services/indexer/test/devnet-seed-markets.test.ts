/** --seed-markets planning (src/devnet/bootstrap-devnet.ts): what it costs, how many daily claims it takes, and the house market's pm-AMM id. */
import { describe, expect, it } from "vitest";
import { e2eMarketIdFor, fundersFor, marketIdFor, mergeSeeded, SEED_MARKETS, seedMarketsCost, vaultDepositSettled } from "../src/devnet/bootstrap-devnet.ts";
import { PTS } from "../src/dev/local.ts";
import { readFileSync } from "node:fs";
import { SEED, seedQuestion } from "../src/dev/seed.ts";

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

  it("gives the e2e run's short house market its own id range, never the seeded market's", () => {
    for (const h of ["AjQFFgm2ThUTJwcraEjeWe99fDVy2FFNPVSot2EgQAE1", "7aEyu1PA6NpJyK2cxK3zT2tf2krn2VyEKWYddy6EVS1d"]) {
      const e = e2eMarketIdFor(h);
      expect(e).toBe(e2eMarketIdFor(h));
      expect(e >= 9_000_000n && e < 10_000_000n).toBe(true);
      expect(e).not.toBe(marketIdFor(h));
    }
  });
});

describe("seeded record across runs (devnet/bootstrap.json)", () => {
  const ORACLE = "Orac1e1111111111111111111111111111111111111", TEMPO = "Temp111111111111111111111111111111111111111";
  const market = { id: "8123456", slug: "blue-wins", question: "Blue wins the set", link: "Link111111111111111111111111111111111111111", pmMarket: "Pm11111111111111111111111111111111111111111", stream: "Strm111111111111111111111111111111111111111", endTs: 1_800_000_000 };
  const marketsRun = {
    vaultDeposits: { oracle: "2000 PTS", tempo: "1500 PTS" }, vaultDepositDone: { oracle: ORACLE, tempo: TEMPO }, market, perp: { sym: "BLUE", address: "Perp111111111111111111111111111111111111111" },
    resolvers: { "resolver-play-0": "Res0111111111111111111111111111111111111111" }, skipped: [],
  };

  it("--seed-resolvers alone keeps the earlier market, perp, deposits and flags, and takes the new resolvers", () => {
    const resolversRun = { resolvers: { "resolver-play-0": "Res0111111111111111111111111111111111111111", "resolver-play-1": "Res1111111111111111111111111111111111111111" }, skipped: [] };
    expect(mergeSeeded(marketsRun, resolversRun)).toEqual({ ...marketsRun, resolvers: resolversRun.resolvers });
  });

  it("a run with no seeding keeps the record; a first run is written as is; a --seed-markets run replaces the market fields", () => {
    expect(mergeSeeded(marketsRun, undefined)).toBe(marketsRun);
    expect(mergeSeeded(undefined, marketsRun)).toBe(marketsRun);
    const why = "house market and perp skipped: pm-AMM (x) not deployed on this cluster";
    const again = { vaultDeposits: marketsRun.vaultDeposits, vaultDepositDone: { oracle: ORACLE, tempo: TEMPO }, resolvers: marketsRun.resolvers, skipped: [why] };
    const m = mergeSeeded(marketsRun, again)!;
    expect(m.market).toBeUndefined();
    expect(m.skipped).toEqual([why]);
    // skip notes of the markets part survive a resolvers-only run
    expect(mergeSeeded(again, { resolvers: marketsRun.resolvers, skipped: [] })!.skipped).toEqual([why]);
  });

  it("the vault deposit is done once recorded for that vault, even when the vault's value fell below its cap since (a loss is not refilled)", () => {
    const cap = 2_000n * 1_000_000n;
    expect(vaultDepositSettled(marketsRun, "oracle", ORACLE, cap / 2n, cap)).toBe(true);
    expect(vaultDepositSettled(undefined, "oracle", ORACLE, cap / 2n, cap)).toBe(false);
    expect(vaultDepositSettled(undefined, "oracle", ORACLE, cap, cap)).toBe(true); // an older record without flags: the value says so
    expect(vaultDepositSettled(marketsRun, "oracle", "NewVau1t11111111111111111111111111111111111", cap / 2n, cap)).toBe(false); // another vault (a fresh cluster)
  });
});

describe("the seeded house market's question and rule", () => {
  it("says what the house runner decides it by, with the closing day; the on-chain pm-AMM name stays short", () => {
    expect(seedQuestion(1_796_836_978)).toBe("Blue leads the Botball match when this market closes (Dec 9)");
    expect(SEED.rule.id).toBe("botball.blue-leads-at-end.v1");
    expect(SEED.marketName.length).toBeLessThanOrEqual("Blue wins the set".length);
  });

  it("devnet/bootstrap.json (what the next indexer-deploy publishes through seed-meta.mjs) holds the same question and rule", () => {
    const m = JSON.parse(readFileSync(new URL("../../../devnet/bootstrap.json", import.meta.url), "utf8")).seeded.market;
    expect(m.question).toBe(seedQuestion(m.endTs));
    expect(m.rule).toEqual(SEED.rule);
  });
});
