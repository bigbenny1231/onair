/** --seed-markets planning (src/devnet/bootstrap-devnet.ts): what it costs, how many daily claims it takes, and the house market's pm-AMM id. */
import { describe, expect, it } from "vitest";
import { CLAIMS_PER_TX, DEFAULT_ALLOWANCE_PTS, e2eMarketIdFor, fundersFor, HOUSE_BOND_BASE_PTS, HOUSE_BOND_PTS, marketIdFor, mergeSeeded, MIN_ORACLE_ALLOWANCE_PTS, MIN_TEMPO_ALLOWANCE_PTS, perpDelistable, PROFILE_SPACE, SEED_HOUSE_MARKETS, SEED_MARKETS, seedMarketsCost, vaultDepositSettled, vaultTopUp, WIDE_CUT_TS, WIDE_END_TS, wideCut, wideRoomPts, wideTimes } from "../src/devnet/bootstrap-devnet.ts";
import { latestCut } from "../src/chain/onair-ix.ts";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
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

  it("costs about 1.2 SOL on a fresh chain with the defaults: 109,500 vault points, 3 resolvers at 10,000, the s8 market and the three wide rooms", () => {
    const all = seedMarketsCost({ markets: true });
    expect(all.pts).toBe(109_500 + 3 * 10_000);
    expect(all.funders).toBe(110 + 3 * 9); // each resolver claims its own first 1,000
    expect(all.sol).toBeCloseTo(137 * SEED_MARKETS.funderSol + 3 * SEED_MARKETS.resolverSol + 4 * SEED_MARKETS.marketAndPerpSol, 2);
    expect(all.sol).toBeLessThan(1.25);
    const resolversOnly = seedMarketsCost({ markets: false });
    expect(resolversOnly).toEqual({ sol: Math.round((27 * SEED_MARKETS.funderSol + 3 * SEED_MARKETS.resolverSol) * 1000) / 1000, pts: 30_000, funders: 27 });
  });

  it("a daily claim leaves only its claimer's Profile behind (55 bytes, as onair_core's IDL lays it out), two claimers to a transaction", () => {
    const idl = JSON.parse(readFileSync(new URL("../../../idls/onair_core.json", import.meta.url), "utf8")) as { types: { name: string; type: { fields: { type: string }[] } }[] };
    const size: Record<string, number> = { pubkey: 32, i64: 8, u64: 8, u32: 4, u16: 2, u8: 1, bool: 1 };
    const fields = idl.types.find((t) => t.name === "Profile")!.type.fields;
    expect(8 + fields.reduce((n, f) => n + size[f.type]!, 0)).toBe(PROFILE_SPACE);
    expect(PROFILE_SPACE).toBe(55);
    // rent of 55 bytes ((55 + 128) x 6,960 lamports) plus a share of a two-claim transaction's fees (three signatures)
    expect(SEED_MARKETS.funderSol).toBeGreaterThanOrEqual(((PROFILE_SPACE + 128) * 6_960 + 15_000 / CLAIMS_PER_TX) / 1e9);
    expect(CLAIMS_PER_TX).toBe(2);
  });

  it("delists a retired perp only when onair_perps delist_market would: never opened, nothing held, no fees, not settled", () => {
    const fresh = { next_position_id: "0", open_positions: 0, total_collateral: "0", total_reserved: "0", fees_collected: "0", oi_long: "0", oi_short: "0", settle_kind: 0 };
    expect(perpDelistable(fresh)).toBe(true);
    // opened and closed again (devnet's CHESS-3WK): flat, but the position counter and the fee stay
    expect(perpDelistable({ ...fresh, next_position_id: "1", fees_collected: "20000" })).toBe(false);
    for (const k of Object.keys(fresh)) expect(perpDelistable({ ...fresh, [k]: 1 }), k).toBe(false);
  });

  it("keeps s8 and the retired three-week markets, then one wide-room market in each house room, each with its own id, its room's rule, room in the caps and the bond", () => {
    const h = "AjQFFgm2ThUTJwcraEjeWe99fDVy2FFNPVSot2EgQAE1";
    expect(SEED_HOUSE_MARKETS.map((m) => [m.room, m.slug, Number(m.liquidity / PTS), m.perpSym, "retired" in m ? "retired" : "wide" in m ? "wide" : ""])).toEqual([
      ["botball", "s8", 1_000, "BOTS-SWEEP", ""],
      ["botball", "s9", 4_000, "BOTS-3WK", "retired"], ["engine-room", "e1", 4_000, "CHESS-3WK", "retired"], ["hilo", "h1", 4_000, "HILO-3WK", "retired"],
      ["botball", "s10", 30_000, "BOTS-DEC", "wide"], ["engine-room", "e2", 30_000, "CHESS-DEC", "wide"], ["hilo", "h2", 30_000, "HILO-DEC", "wide"],
    ]);
    expect(marketIdFor(h, SEED_HOUSE_MARKETS[0].salt)).toBe(marketIdFor(h));
    // the retired markets keep the salts devnet's were opened with, so a run finds them
    expect(SEED_HOUSE_MARKETS.filter((m) => "retired" in m).map((m) => m.salt)).toEqual(["s9", "e1", "h1"]);
    const ids = SEED_HOUSE_MARKETS.map((m) => marketIdFor(h, m.salt));
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id >= 8_000_000n && id < 9_000_000n).toBe(true);
    for (const m of SEED_HOUSE_MARKETS) expect(Object.keys(HOUSE_RULES)).toContain(m.room);
    expect(new Set(SEED_HOUSE_MARKETS.map((m) => m.slug)).size).toBe(SEED_HOUSE_MARKETS.length);
    expect(new Set(SEED_HOUSE_MARKETS.map((m) => m.perpSym)).size).toBe(SEED_HOUSE_MARKETS.length);
    for (const m of SEED_HOUSE_MARKETS) {
      expect(new TextEncoder().encode(m.perpSym).length).toBeLessThanOrEqual(16);
      expect(m.name.length).toBeLessThanOrEqual("Blue wins the set".length);
    }
    expect(new Set(SEED_HOUSE_MARKETS.map((m) => `${m.room}:${m.segment}`)).size).toBe(SEED_HOUSE_MARKETS.length);
    const total = SEED_HOUSE_MARKETS.reduce((n, m) => n + m.liquidity / PTS, 0n);
    expect(total).toBe(103_000n);
    // one draw per market: the Oracle cap covers each draw and all of them outstanding, plus room for the e2e run's short market (up to 100 PTS by default)
    expect(DEFAULT_ALLOWANCE_PTS.oracle).toBeGreaterThanOrEqual(MIN_ORACLE_ALLOWANCE_PTS);
    expect(MIN_ORACLE_ALLOWANCE_PTS).toBe(total + 500n);
    // the liquidity sits on the house's bond (exposure cap 80%, the top 10% of it kept free): three calls of 4,000 still fit beside it
    expect(HOUSE_BOND_PTS * 8n / 10n * 9n / 10n - total).toBeGreaterThanOrEqual(12_000n);
    expect(HOUSE_BOND_BASE_PTS * 8n / 10n).toBeGreaterThanOrEqual(12_000n);
  });

  it("the wide rooms close 27 Dec 16:00 UTC and stop trading 18 Dec 00:00 UTC, after judging (9 to 15 Dec), which the program allows from any run before then", () => {
    expect(new Date(WIDE_END_TS * 1000).toISOString()).toBe("2026-12-27T16:00:00.000Z");
    expect(new Date(WIDE_CUT_TS * 1000).toISOString()).toBe("2026-12-18T00:00:00.000Z");
    const judgingEnds = Date.UTC(2026, 11, 16) / 1000;
    for (const day of [7, 8, 10, 12, 15]) {
      const now = Date.UTC(2026, 11, day, 12) / 1000;
      expect(wideTimes(now)).toEqual({ endTs: WIDE_END_TS, cutTs: WIDE_CUT_TS });
      expect(wideCut(now, WIDE_END_TS)).toBe(WIDE_CUT_TS);
      // onair_perps create_market: now < cut <= latest_cut(now, end); opens stop 60 s before the cut
      expect(WIDE_CUT_TS).toBeGreaterThan(now);
      expect(WIDE_CUT_TS).toBeLessThanOrEqual(latestCut(now, WIDE_END_TS));
      expect(WIDE_CUT_TS - 60).toBeGreaterThan(judgingEnds);
    }
    // a run later on (a test chain): 21 days from then, the latest cut allowed
    const late = Date.UTC(2027, 0, 20) / 1000;
    expect(wideTimes(late)).toEqual({ endTs: late + 21 * 86_400, cutTs: latestCut(late, late + 21 * 86_400) });
    expect(wideCut(late, late + 21 * 86_400)).toBe(latestCut(late, late + 21 * 86_400));
    // the market exists but its perp is listed within two days of the cut: the latest cut instead
    const close = WIDE_CUT_TS - 86_400;
    expect(wideCut(close, WIDE_END_TS)).toBe(latestCut(close, WIDE_END_TS));
  });

  it("gives each wide room about 525 PTS per side (ten times the three-week perps' 50), and the Tempo cap holds a full one on both sides", () => {
    const listed = Date.UTC(2026, 11, 8) / 1000;
    // the three-week perps as devnet has them: 4,000 PTS listed 6 Dec, cut a quarter of 21 days before the end: 50 PTS
    const old = Date.UTC(2026, 11, 6, 15, 57) / 1000;
    expect(wideRoomPts(4_000, old, old + 21 * 86_400, latestCut(old, old + 21 * 86_400))).toBe(50);
    const room = wideRoomPts(30_000, listed, WIDE_END_TS, WIDE_CUT_TS);
    expect(room).toBeGreaterThanOrEqual(500);
    expect(room).toBeLessThan(560);
    // one perp holds at most 25% of the Tempo allowance in reserve; a full perp reserves up to twice its room per side
    expect(MIN_TEMPO_ALLOWANCE_PTS).toBe(5_000n);
    expect(DEFAULT_ALLOWANCE_PTS.tempo).toBeGreaterThanOrEqual(MIN_TEMPO_ALLOWANCE_PTS);
    for (const day of [7, 10, 14]) expect(Number(DEFAULT_ALLOWANCE_PTS.tempo) / 4).toBeGreaterThanOrEqual(2 * wideRoomPts(30_000, Date.UTC(2026, 11, day) / 1000, WIDE_END_TS, WIDE_CUT_TS));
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

describe("seed-meta.mjs: retired markets and perps", () => {
  it("writes a retired market as hidden (with its question and rule) and a retired perp still on chain as hidden; a delisted perp needs nothing", async () => {
    const got: { kind: string; id: string; data: Record<string, unknown> }[] = [];
    const server = createServer((req, res) => {
      let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
        if (req.method === "POST") got.push(...(JSON.parse(body).items as typeof got));
        res.setHeader("content-type", "application/json"); res.end(req.method === "POST" ? "{}" : JSON.stringify({ streams: [] }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const L = (c: string) => c.repeat(43);
    const rule = { id: "engine-room.white-better-at-end.v1", text: "White" };
    const b = {
      houseStreams: { botball: L("B"), "engine-room": L("E"), hilo: L("H") }, houseCreator: L("C"),
      seeded: {
        markets: [{ slug: "e1", question: "q (Dec 27)", rule, link: L("L"), hidden: true }, { slug: "e2", question: "q (Dec 27)", rule, link: L("M") }],
        perps: [{ sym: "BOTS-3WK", address: L("P"), hidden: true, delisted: true }, { sym: "CHESS-3WK", address: L("Q"), hidden: true }, { sym: "CHESS-DEC", address: L("R") }],
      },
    };
    try {
      await new Promise<void>((resolve, reject) => {
        const c = spawn(process.execPath, [new URL("../../../deploy/indexer/seed-meta.mjs", import.meta.url).pathname], { env: { ...process.env, PORT: String(port), INDEXER_ADMIN_TOKEN: "x", ONAIR_BOOTSTRAP_JSON: JSON.stringify(b) }, stdio: "ignore" });
        c.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`seed-meta exited ${code}`))));
      });
    } finally { server.close(); }
    expect(got.filter((i) => i.kind === "market")).toEqual([
      { kind: "market", id: L("L"), data: { slug: "e1", question: "q (Dec 27)", rule, hidden: true } },
      { kind: "market", id: L("M"), data: { slug: "e2", question: "q (Dec 27)", rule } },
    ]);
    expect(got.filter((i) => i.kind === "perp")).toEqual([{ kind: "perp", id: L("Q"), data: { hidden: true } }]);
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
