/**
 * Live devnet findings (round 3): a market's lifecycle on screen, market positions after a reload, a perp's trading window and a coin
 * holder's balance on the coin page. Each runs the Solana services on a fake port and indexer.
 */
import { describe, expect, it, vi } from "vitest";
import { services as mock } from "../mock";
import type { Mode } from "../types";
import { catalogVersion } from "../dynamic";
import { Indexer, type Catalog } from "./indexer";
import type { ChainPort, MarketView } from "./port";
import { createSolanaServices } from "./services";

const T0 = 1_800_000_000;
const cat = (): Catalog => ({
  streams: [{ id: "me-zed", play: "StreamZed" }], markets: [{ id: "zed-final", play: "LinkZed" }],
  perps: [{ sym: "ZED-WIN", play: "PerpZed" }], coins: [{ sym: "ZED", play: "MintZed" }], vaults: [],
});
const ixRows = {
  "/v1/markets": [{ id: "LinkZed", streamId: "StreamZed", question: "Zed lands the kickflip tonight", yes: 0.5, volume: 10, closesIn: "9m", kind: "Stream", resolved: false }],
  "/v1/perps": [{ id: "PerpZed", sym: "ZED-WIN", title: "Zed wins the jam", streamId: "StreamZed", mark: 40, change24h: 0, oi: 3, borrowPerHour: 0.5, moment: false, series: [], settled: false, room: { long: 0.12, short: 0.12 }, oiCap: 0.2 }],
};
const openMarket = (link: string): MarketView => ({ link, mode: "play", reserveYes: 1_000_000_000n << 48n, reserveNo: 1_000_000_000n << 48n, resolved: false, outcome: 0, status: 0, endTs: T0 + 90 * 60, voidAt: 0 });

function build(o: { market?: (link: string) => MarketView; shares?: () => Record<string, { yes: bigint; no: bigint }>; perp?: Record<string, unknown>; coinBase?: () => bigint; owner?: string } = {}) {
  const f = async (url: string) => {
    const body = (ixRows as Record<string, unknown>)[url.replace("http://ix", "").split("?")[0]!];
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, json: async () => body };
  };
  let owner = o.owner;
  const ownerSubs: (() => void)[] = [];
  const sold: bigint[] = [];
  const port = {
    owner: () => owner, onOwner: (cb: () => void) => { ownerSubs.push(cb); return () => {}; }, connect: async () => (owner = "Owner1"), nowSecs: () => T0, onAccount: () => () => {}, canSignSilently: () => true,
    balances: async () => ({ play: 0n, real: 0n }), appBalances: async () => ({ play: 0n, real: 0n }), eligible: async () => true,
    coinPool: async () => undefined, tokenBalance: async () => o.coinBase?.() ?? 0n, resolvers: async () => [], disputes: async () => [], proofConfig: async () => undefined, profile: async () => undefined,
    coinVotes: async () => [], coinFunds: async () => [],
    market: async (link: string) => (o.market ?? openMarket)(link),
    marketShares: o.shares ? async () => o.shares!() : undefined,
    marketSell: async (i: { shares: bigint }) => { sold.push(i.shares); return { signature: "SellSig", events: [], proceeds: 280_000_000n }; },
    perp: async (a: string) => ({ address: a, mode: "play", lastMark: 400_000n, lastMarkTs: T0, borrowBpsHour: 7, maxLeverage: 10, gainCapK: 3, settled: false, moment: false, ...o.perp }),
  } as unknown as ChainPort;
  const api = createSolanaServices({ port, indexer: new Indexer("http://ix", f), catalog: Promise.resolve(cat()), base: mock, proofUrl: "http://w", now: () => (T0 + 2) * 1000, pollMs: 60_000, mode: { get: () => "play" as Mode, subscribe: () => () => {} } });
  return { api, sold, connect: (who = "Owner1") => { owner = who; ownerSubs.forEach((cb) => cb()); } };
}
const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));

describe("a market's lifecycle", () => {
  it("an open market carries its end time and is not ended", async () => {
    const { api } = build();
    const [m] = await api.markets.list();
    expect(m).toMatchObject({ endsAt: (T0 + 90 * 60) * 1000 });
    expect(m!.ended).toBeUndefined();
    expect(m!.outcome).toBeUndefined();
  });
  it("past its end (chain end_ts) the market is ended, before any verdict", async () => {
    const { api } = build({ market: (l) => ({ ...openMarket(l), endTs: T0 - 10 }) });
    const [m] = await api.markets.list();
    expect(m).toMatchObject({ ended: true, endsAt: (T0 - 10) * 1000, closesIn: "closed" });
    expect(m!.outcome).toBeUndefined();
  });
  it("a resolved market is ended with its outcome", async () => {
    const { api } = build({ market: (l) => ({ ...openMarket(l), endTs: T0 - 10, resolved: true, status: 1, outcome: 2 }) });
    const [m] = await api.markets.list();
    expect(m).toMatchObject({ ended: true, outcome: "NO" });
  });
});

describe("market positions after a reload", () => {
  it("are rebuilt from the wallet's YES / NO outcome tokens, and Sell sends exactly those tokens", async () => {
    const { api, sold, connect } = build({ shares: () => ({ LinkZed: { yes: 300_000_000n, no: 0n } }) });
    await api.markets.list(); // the room's list (question, stream)
    connect();
    await settle();
    const pos = api.wallet.get().positions.filter((p) => p.kind === "market");
    expect(pos).toHaveLength(1);
    expect(pos[0]).toMatchObject({ id: "LinkZed:YES", marketId: "zed-final", side: "YES", status: "open", mode: "play", label: "Zed lands the kickflip tonight", streamId: "me-zed", shares: 3 });
    const r = await api.markets.sell(pos[0]!.id);
    expect(sold).toEqual([300_000_000n]);
    expect(r.proceeds).toBe(280);
    expect(api.wallet.get().positions.find((p) => p.id === "LinkZed:YES")?.status).toBe("closed");
  });
  it("a market whose tokens could not be read keeps what is on screen; none held adds nothing", async () => {
    const { api, connect } = build({ shares: () => ({ LinkZed: { yes: 0n, no: 0n } }) });
    connect();
    await settle();
    expect(api.wallet.get().positions.filter((p) => p.kind === "market")).toEqual([]);
  });
});

describe("a perp's trading window", () => {
  it("carries the cut, the close-only start and the settled state from the PerpMarket", async () => {
    const { api } = build({ perp: { cutTs: T0 + 3600, closeOnlySecs: 60 } });
    await api.perps.subscribeMark("ZED-WIN", () => {}); // reads the PerpMarket
    await settle();
    const [p] = await api.perps.list();
    expect(p).toMatchObject({ cutAt: (T0 + 3600) * 1000, closeOnlyAt: (T0 + 3600 - 60) * 1000, settled: false, room: { long: 12, short: 12 } });
  });
  it("a settled perp says so", async () => {
    const { api } = build({ perp: { cutTs: T0 - 600, closeOnlySecs: 60, settled: true } });
    await api.perps.list(); await settle();
    const [p] = await api.perps.list();
    expect(p!.settled).toBe(true);
  });
});

describe("a coin holder on the coin page", () => {
  it("the wallet's token balance reaches the coin views (and tells them to re-render) once read", async () => {
    vi.useRealTimers();
    // 6.44M tokens at the default 6 decimals
    const { api, connect } = build({ coinBase: () => 6_440_000_000_000n });
    await settle();
    expect(api.coins.held("ZED", "play")).toBe(0); // no wallet yet
    const v0 = catalogVersion();
    connect();
    await settle();
    expect(api.coins.held("ZED", "play")).toBe(6_440_000);
    expect(catalogVersion()).toBeGreaterThan(v0);
  });
});
