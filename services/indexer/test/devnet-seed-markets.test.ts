/** --seed-markets planning (src/devnet/bootstrap-devnet.ts): what it costs, how many daily claims it takes, and the house market's pm-AMM id. */
import { describe, expect, it } from "vitest";
import { DEFAULT_ALLOWANCE_PTS, e2eMarketIdFor, fundersFor, HOUSE_BOND_PTS, marketIdFor, mergeSeeded, MIN_ORACLE_ALLOWANCE_PTS, SEED_HOUSE_MARKETS, SEED_MARKETS, seedMarketsCost, vaultDepositSettled, vaultTopUp } from "../src/devnet/bootstrap-devnet.ts";
import { PTS } from "../src/dev/local.ts";
import { readFileSync } from "node:fs";
import { HOUSE_RULES, SEED, seedQuestion } from "../src/dev/seed.ts";

describe("seed markets plan", () => {
  it("one throwaway daily claim per started 1,000 points", () => {
    expect(fundersFor(0n)).toBe(0);
    expect(fundersFor(-5n)).toBe(0);
    expect(fundersFor(1n)).toBe(1);
    expect(fundersFor(1_000n * PTS)).toBe(1);
    expect(fundersFor(1_000n * PTS + 1n)).toBe(2);
    expect(fundersFor(9_000n * PTS)).toBe(9);
  });

  it("costs about 3.8 SOL on a first run with the defaults: 16,500 vault points, 3 resolvers at 10,000, four markets and perps", () => {
    const all = seedMarketsCost({ markets: true });
    expect(all.pts).toBe(16_500 + 3 * 10_000);
    expect(all.funders).toBe(17 + 3 * 9); // each resolver claims its own first 1,000
    expect(all.sol).toBeCloseTo(44 * SEED_MARKETS.funderSol + 3 * SEED_MARKETS.resolverSol + 4 * SEED_MARKETS.marketAndPerpSol, 6);
    expect(all.sol).toBeLessThan(4);
    const resolversOnly = seedMarketsCost({ markets: false });
    expect(resolversOnly).toEqual({ sol: Math.round((27 * SEED_MARKETS.funderSol + 3 * SEED_MARKETS.resolverSol) * 1000) / 1000, pts: 30_000, funders: 27 });
  });

  it("opens the original 5-day market (unsalted id, so devnet's s8 is found and skipped) and a 21-day one in each house room, each with its own id, its room's rule, room in the caps and the bond", () => {
    const h = "AjQFFgm2ThUTJwcraEjeWe99fDVy2FFNPVSot2EgQAE1";
    expect(SEED_HOUSE_MARKETS.map((m) => [m.room, m.slug, m.days, Number(m.liquidity / PTS), m.perpSym])).toEqual([
      ["botball", "s8", 5, 1_000, "BOTS-SWEEP"], ["botball", "s9", 21, 4_000, "BOTS-3WK"], ["engine-room", "e1", 21, 4_000, "CHESS-3WK"], ["hilo", "h1", 21, 4_000, "HILO-3WK"],
    ]);
    expect(marketIdFor(h, SEED_HOUSE_MARKETS[0].salt)).toBe(marketIdFor(h));
    const ids = SEED_HOUSE_MARKETS.map((m) => marketIdFor(h, m.salt));
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id >= 8_000_000n && id < 9_000_000n).toBe(true);
    for (const m of SEED_HOUSE_MARKETS) expect(Object.keys(HOUSE_RULES)).toContain(m.room);
    expect(new Set(SEED_HOUSE_MARKETS.map((m) => m.slug)).size).toBe(SEED_HOUSE_MARKETS.length);
    for (const m of SEED_HOUSE_MARKETS) {
      expect(new TextEncoder().encode(m.perpSym).length).toBeLessThanOrEqual(16);
      expect(m.name.length).toBeLessThanOrEqual("Blue wins the set".length);
    }
    expect(new Set(SEED_HOUSE_MARKETS.map((m) => `${m.room}:${m.segment}`)).size).toBe(SEED_HOUSE_MARKETS.length);
    const total = SEED_HOUSE_MARKETS.reduce((n, m) => n + m.liquidity / PTS, 0n);
    // one draw per market: the Oracle cap covers each draw and all of them outstanding, plus room for the e2e run's short market (up to 100 PTS by default)
    expect(DEFAULT_ALLOWANCE_PTS.oracle).toBeGreaterThanOrEqual(MIN_ORACLE_ALLOWANCE_PTS);
    expect(MIN_ORACLE_ALLOWANCE_PTS).toBe(total + 500n);
    // the liquidity sits on the house's bond (exposure cap 80%): three calls of 4,000 still fit beside it
    expect(HOUSE_BOND_PTS * 8n / 10n - total).toBeGreaterThanOrEqual(12_000n);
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

  it("a raised cap tops a filled vault up by the raise only, never refilling a loss", () => {
    const P = 1_000_000n;
    // devnet today: Oracle filled to 2,000, 1,000 of it out in s8's pool (nav still 2,000); the cap goes to 6,500
    expect(vaultTopUp(marketsRun, "oracle", ORACLE, 2_000n * P, 6_500n * P)).toBe(4_500n * P);
    // after a loss of 300: still only the raise
    expect(vaultTopUp(marketsRun, "oracle", ORACLE, 1_700n * P, 6_500n * P)).toBe(4_500n * P);
    // after a gain: no more than tops it up to the cap
    expect(vaultTopUp(marketsRun, "oracle", ORACLE, 2_400n * P, 6_500n * P)).toBe(4_100n * P);
    // the run after the top-up recorded the new cap: nothing, even below it
    const after = { ...marketsRun, vaultDeposits: { oracle: "6500 PTS", tempo: "2500 PTS" } };
    expect(vaultTopUp(after, "oracle", ORACLE, 6_000n * P, 6_500n * P)).toBe(0n);
    expect(vaultDepositSettled(after, "oracle", ORACLE, 6_000n * P, 6_500n * P)).toBe(true);
    // a record without a readable cap: nothing (as before)
    expect(vaultTopUp({ ...marketsRun, vaultDeposits: undefined }, "oracle", ORACLE, 1_000n * P, 6_500n * P)).toBe(0n);
    // a fresh vault: up to the cap
    expect(vaultTopUp(marketsRun, "oracle", "NewVau1t11111111111111111111111111111111111", 0n, 6_500n * P)).toBe(6_500n * P);
  });

  it("keeps every seeded market and perp across a resolvers-only run", () => {
    const two = { ...marketsRun, markets: [market, { ...market, slug: "s9", link: "Link211111111111111111111111111111111111111" }], perps: [marketsRun.perp, { sym: "BOTS-LONG", address: "Perp211111111111111111111111111111111111111" }] };
    const m = mergeSeeded(two, { resolvers: marketsRun.resolvers, skipped: [] })!;
    expect(m.markets).toEqual(two.markets);
    expect(m.perps).toEqual(two.perps);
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
