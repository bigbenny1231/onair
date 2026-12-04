/**
 * The devnet build shows only figures the chain or the indexer give: a coin's price and curve from its DBC pool, markets, perps and
 * vaults from the catalog plus the indexer, nothing taken from the sample fixtures.
 */
import { describe, expect, it } from "vitest";
import { services as mock } from "../mock";
import type { Mode } from "../types";
import { curveFigures, estimateView, sqrtAtSold, baseBetween } from "./coinCurve";
import { Indexer, type Catalog } from "./indexer";
import type { ChainPort, CoinCurveView } from "./port";
import { createSolanaServices } from "./services";

const T0 = 1_800_000_000;
const Q = 1n << 64n;
// A two-segment curve over base units: price 1 quote unit per base unit at the start (sqrt 1.0), 2.25 at the end of the first segment, 4 at the stop.
const curve: CoinCurveView = {
  sqrtPrice: (5n * Q) / 4n, sqrtStartPrice: Q,
  points: [{ sqrtPrice: (3n * Q) / 2n, liquidity: 3_000_000_000_000n * Q }, { sqrtPrice: 2n * Q, liquidity: 6_000_000_000_000n * Q }],
  migrationQuoteThreshold: 8_500_000_000n, baseDecimals: 6, feeNumerator: 10_000_000n, feeOnQuote: true, done: false,
};

describe("coin curve figures from the DBC pool", () => {
  it("prices from the pool's sqrt price, scaled by the token decimals and the quote unit", () => {
    const f = curveFigures(curve, 1e8)!; // play: 1e8 quote base units per SOL-equivalent
    // (1.25)^2 = 1.5625 quote units per base unit = 1.5625e6 per whole token = 0.015625 SOL-eq
    expect(f.price).toBeCloseTo(1.5625e6 / 1e8, 12);
    expect(f.gradSol).toBe(85);
  });
  it("supply sold and the graduation point come from the curve's base amounts", () => {
    const f = curveFigures(curve, 1e8)!;
    // first segment from 1.0 to 1.25: L (1.25 - 1) / (1 x 1.25) = 3e12 x 0.2 = 6e11 base units = 0.6M tokens
    expect(f.soldM).toBeCloseTo(0.6, 6);
    // whole curve: 3e12 x (1/1 - 1/1.5) + 6e12 x (1/1.5 - 1/2) = 1e12 + 1e12 = 2e12 base units = 2M tokens
    expect(f.maxM).toBeCloseTo(2, 6);
    expect(Number(baseBetween(curve, Q, 2n * Q))).toBeCloseTo(2e12, -3);
  });
  it("the curve chart's price at a supply walks the same curve (start, now, the end)", () => {
    const f = curveFigures(curve, 1e8)!;
    expect(f.priceAt(0)).toBeCloseTo(1e6 / 1e8, 10);
    expect(f.priceAt(f.soldM)).toBeCloseTo(f.price, 6);
    expect(f.priceAt(f.maxM)).toBeCloseTo(4e6 / 1e8, 6);
    expect(f.priceAt(1)).toBeGreaterThan(f.priceAt(0.6));
    expect(sqrtAtSold(curve, 3_000_000_000_000n)).toBeUndefined(); // past the end of the curve
  });
  it("prefers the config's swap base amount for the graduation point, and gives an estimate view unless the pool is done", () => {
    expect(curveFigures({ ...curve, swapBaseAmount: 1_500_000_000_000n }, 1e8)!.maxM).toBeCloseTo(1.5, 6);
    expect(estimateView(curve)?.feeNumerator).toBe(10_000_000n);
    expect(estimateView({ ...curve, done: true })).toBeUndefined();
  });
});

function build(opts: { catalog: Catalog; ix?: Record<string, unknown>; pool?: unknown; perpMark?: bigint }) {
  const f = async (url: string) => {
    const path = url.replace("http://ix", "").split("?")[0]!;
    const body = opts.ix?.[path];
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, json: async () => body };
  };
  const port = {
    owner: () => undefined, onOwner: () => () => {}, connect: async () => "O", nowSecs: () => T0, onAccount: () => () => {}, canSignSilently: () => true,
    balances: async () => ({ play: 0n, real: 0n }), appBalances: async () => ({ play: 0n, real: 0n }), eligible: async () => true,
    coinPool: async () => opts.pool, tokenBalance: async () => 0n, resolvers: async () => [], disputes: async () => [], proofConfig: async () => undefined, profile: async () => undefined,
    market: async (link: string) => ({ link, mode: "play", reserveYes: 1_000_000_000n << 48n, reserveNo: 1_000_000_000n << 48n, resolved: false, outcome: 0, status: 0, endTs: T0 + 90 * 60, voidAt: 0 }),
    perp: async (a: string) => (opts.perpMark !== undefined ? { address: a, mode: "play", lastMark: opts.perpMark, lastMarkTs: T0, borrowBpsHour: 7, maxLeverage: 10, gainCapK: 2, settled: false, moment: true } : undefined),
    coinVotes: async () => [], coinFunds: async () => [],
  } as unknown as ChainPort;
  return createSolanaServices({ port, indexer: new Indexer("http://ix", f), catalog: Promise.resolve(opts.catalog), base: mock, proofUrl: "http://w", now: () => (T0 + 2) * 1000, pollMs: 60_000, mode: { get: () => "play" as Mode, subscribe: () => () => {} } });
}
const settle = () => new Promise((r) => setTimeout(r, 60));
const empty = (): Catalog => ({ streams: [], markets: [], perps: [], coins: [], vaults: [] });

describe("lists on chain carry no sample figures", () => {
  it("a coin the fixtures never had is listed with its pool's price and graduation point; unknown holders stay unknown", async () => {
    const api = build({ catalog: { ...empty(), coins: [{ sym: "ZED", play: "MintZed" }] }, ix: { "/v1/coins": [{ mint: "MintZed", sym: "ZED", name: "Zed", holders: 0, change24h: 0 }] }, pool: { quoteReserve: 0n, curve } });
    await api.coins.list(); await settle();
    const [c] = await api.coins.list();
    expect(c!.sym).toBe("ZED");
    expect(c!.name).toBe("Zed");
    expect(c!.known).toEqual({ supply: true, holders: false, change24h: false });
    expect(c!.supply).toBeCloseTo(0.6, 3);
    expect(c!.maxSupply).toBeCloseTo(2, 3);
    expect(c!.votes).toEqual([]);
    expect(c!.topHolders).toEqual([]);
    expect(api.coins.price("ZED")).toBeCloseTo(1.5625e6 / 1e8, 12);
    expect(api.coins.curve!("ZED")).toMatchObject({ gradSol: 85 });
    // a quote on the base fee is an estimate from the same curve, not the old model
    const q = api.coins.quote("ZED", 0.01);
    expect(q.tokens).toBeGreaterThan(0);
    expect(q.exact).toBeUndefined();
  });
  it("a coin whose pool is not read yet has no price rather than a sample one", async () => {
    const api = build({ catalog: { ...empty(), coins: [{ sym: "ZED", play: "MintZed" }] }, pool: undefined });
    await settle();
    expect(api.coins.price("ZED")).toBe(0);
    expect(api.coins.curve!("ZED")).toBeUndefined();
    expect(api.coins.quote("ZED", 0.1).tokens).toBe(0);
  });
  it("markets come from the catalog and the indexer (its question, its stream), closing time from the chain", async () => {
    const api = build({
      catalog: { ...empty(), streams: [{ id: "me-zed", play: "StreamZed" }], markets: [{ id: "zed-final", play: "LinkZed" }] },
      ix: { "/v1/markets": [{ id: "LinkZed", streamId: "StreamZed", question: "Zed lands the kickflip tonight", yes: 0.5, volume: 12, closesIn: "9m", kind: "Stream", resolved: false }] },
    });
    const [m, ...rest] = await api.markets.list();
    expect(rest).toEqual([]);
    expect(m).toMatchObject({ id: "zed-final", streamId: "me-zed", question: "Zed lands the kickflip tonight", kind: "Stream", volume: 12, closesIn: "1h 29m" });
    expect(await api.markets.list("botball")).toEqual([]);
    expect(await api.streams.segmentMarkets("me-zed")).toHaveLength(1);
  });
  it("no markets on chain: an empty list, never the sample rows", async () => {
    const api = build({ catalog: empty(), ix: { "/v1/markets": [] } });
    expect(await api.markets.list()).toEqual([]);
    expect(await api.perps.list()).toEqual([]);
    expect(await api.vaults.list()).toEqual([]);
  });
  it("perps: mark, borrow and kind from the PerpMarket, title and stream from the indexer", async () => {
    const api = build({
      catalog: { ...empty(), streams: [{ id: "me-zed", play: "StreamZed" }], perps: [{ sym: "ZED-WIN", play: "PerpZed" }] },
      ix: { "/v1/perps": [{ id: "PerpZed", sym: "ZED-WIN", title: "Zed wins the jam", streamId: "StreamZed", mark: 40, change24h: 0, oi: 3, borrowPerHour: 0.5, moment: false, series: [], settled: false }] },
      perpMark: 612_300n,
    });
    const [p] = await api.perps.list();
    expect(p).toMatchObject({ sym: "ZED-WIN", title: "Zed wins the jam", streamId: "me-zed", mark: 61.23, borrowPerHour: 0.0007, moment: true, oi: 3 });
  });
  it("vaults: every field from the indexer's row; a kind it has no row for is left out", async () => {
    const api = build({
      catalog: { ...empty(), vaults: [{ id: "sentinel", kind: 0 }, { id: "oracle", kind: 1 }] },
      ix: { "/v1/vaults": [{ id: "VaultS", kind: 0, mode: "play", name: "Sentinel (Play)", tagline: "Seeds both sides of new calls", risk: "Medium", tvl: 40, navChange30d: 0.01, drawdown: 0, agents: 5, quorum: [3, 5], alloc: [["Free", 30], ["Reserved", 10], ["Lent", 0], ["Deployed", 0]], series: [], log: [], paused: false }] },
    });
    const vs = await api.vaults.list();
    expect(vs).toHaveLength(1);
    expect(vs[0]).toMatchObject({ id: "sentinel", name: "Sentinel (Play)", tagline: "Seeds both sides of new calls", risk: "Medium", agents: 5, quorum: [3, 5], alloc: [["Free", 75], ["Reserved", 25]] });
  });
});
