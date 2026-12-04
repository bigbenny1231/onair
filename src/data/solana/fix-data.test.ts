/**
 * Data-layer review fixes (devnet: nothing sample shown as real): published perks only, no creator coin bound to a house channel, honest
 * on-air status, per-mode coin caches, last good pool figures kept over a config read failure, no quotes on made-up market reserves, and
 * resolver stakes at their own pool's scale.
 */
import { describe, expect, it, vi } from "vitest";
import { services as mock } from "../mock";
import type { Mode } from "../types";
import { Indexer, type Catalog } from "./indexer";
import type { ChainPort, CoinCurveView } from "./port";
import { createSolanaServices } from "./services";

const T0 = 1_800_000_000;
const Q = 1n << 64n;
const curve = (sqrtPrice: bigint, extra: Partial<CoinCurveView> = {}): CoinCurveView => ({
  sqrtPrice, sqrtStartPrice: Q,
  points: [{ sqrtPrice: (3n * Q) / 2n, liquidity: 3_000_000_000_000n * Q }, { sqrtPrice: 2n * Q, liquidity: 6_000_000_000_000n * Q }],
  migrationQuoteThreshold: 8_500_000_000n, baseDecimals: 6, feeNumerator: 10_000_000n, feeOnQuote: true, done: false, ...extra,
});
const settle = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const empty = (): Catalog => ({ streams: [], markets: [], perps: [], coins: [], vaults: [] });

function build(opts: { catalog: Catalog; ix?: Record<string, unknown>; port?: Partial<Record<keyof ChainPort, unknown>>; mode?: Mode }) {
  let md: Mode = opts.mode ?? "play";
  const subs = new Set<() => void>();
  const f = async (url: string) => {
    const path = url.replace("http://ix", "").split("?")[0]!;
    const body = opts.ix?.[path];
    return { ok: body !== undefined, status: body !== undefined ? 200 : 404, json: async () => body };
  };
  const port = {
    owner: () => undefined, onOwner: () => () => {}, connect: async () => "O", nowSecs: () => T0, onAccount: () => () => {}, canSignSilently: () => true,
    balances: async () => ({ play: 0n, real: 0n }), appBalances: async () => ({ play: 0n, real: 0n }), eligible: async () => true,
    coinPool: async () => undefined, tokenBalance: async () => 0n, resolvers: async () => [], disputes: async () => [], proofConfig: async () => undefined, profile: async () => undefined,
    market: async () => undefined, perp: async () => undefined, coinVotes: async () => [], coinFunds: async () => [],
    ...opts.port,
  } as unknown as ChainPort;
  const api = createSolanaServices({
    port, indexer: new Indexer("http://ix", f), catalog: Promise.resolve(opts.catalog), base: mock, proofUrl: "http://w", now: () => (T0 + 2) * 1000, pollMs: 60_000,
    mode: { get: () => md, subscribe: (cb) => { subs.add(cb); return () => { subs.delete(cb); }; } },
  });
  return { api, port, setMode: (m: Mode) => { md = m; subs.forEach((cb) => cb()); } };
}

describe("perks: only what the creator published", () => {
  it("a coin whose creator published no perks shows none (no sample tiers, no '+10% payouts')", async () => {
    const { api } = build({ catalog: { ...empty(), coins: [{ sym: "ZED", play: "MintZed" }] }, ix: { "/v1/coins": [{ mint: "MintZed", sym: "ZED", name: "Zed" }] } });
    const [c] = await api.coins.list();
    expect(c!.perks).toEqual([]);
    expect(JSON.stringify(c)).not.toMatch(/10% payouts/);
  });
  it("a coin with published perks shows exactly those", async () => {
    const perks = [{ tier: "Fan", name: "Fan chat", hold: 500, desc: "Holder chat", icon: "chat" }];
    const { api } = build({ catalog: { ...empty(), coins: [{ sym: "ZED", play: "MintZed" }] }, ix: { "/v1/coins": [{ mint: "MintZed", sym: "ZED", name: "Zed", perks }] } });
    const [c] = await api.coins.list();
    expect(c!.perks).toEqual(perks);
  });
});

describe("a creator coin is never bound to a house channel", () => {
  it("pinning a coin that shares a house channel's demo symbol checks no house stream", async () => {
    const pin = vi.fn(async () => true);
    const { api } = build({
      catalog: { ...empty(), streams: [{ id: "botball", play: "StreamBotball" }], coins: [{ sym: "BOTS", play: "MintCreatorBots" }] },
      port: { pinCatalogAddress: pin },
    });
    await api.coins.list();
    const coinPins = pin.mock.calls.filter((c) => (c as unknown[])[0] === "coin");
    expect(coinPins).toHaveLength(1);
    expect((coinPins[0] as unknown[])[3]).toMatchObject({ sym: "BOTS", streams: [] });
  });
});

describe("on air: a call that never settled does not stay open", () => {
  const withStatus = (status: string, watchEndsAt = (T0 - 3600) * 1000) =>
    build({ catalog: { ...empty(), streams: [{ id: "me-zed", play: "StreamZed" }] }, ix: { "/v1/streams/StreamZed/call": { id: "C", status, opensAt: watchEndsAt - 60_000, watchEndsAt } } }).api;
  it("open and watch are open; resolving, closed and resolved are not (the time window decides those)", async () => {
    expect((await withStatus("open").streams.recentCall!("me-zed"))?.open).toBe(true);
    expect((await withStatus("watch").streams.recentCall!("me-zed"))?.open).toBe(true);
    expect((await withStatus("resolving").streams.recentCall!("me-zed"))?.open).toBe(false);
    expect((await withStatus("closed").streams.recentCall!("me-zed"))?.open).toBe(false);
    expect((await withStatus("resolved").streams.recentCall!("me-zed"))?.open).toBe(false);
    expect(await withStatus("resolving").streams.recentCall!("me-zed")).toMatchObject({ at: (T0 - 3600) * 1000 });
  });
});

describe("coin figures are kept per mode", () => {
  const cat = (): Catalog => ({ ...empty(), coins: [{ sym: "ZED", play: "MintPlay", real: "MintReal" }] });
  it("after a switch to Real, the Play pool's price and quotes are not shown; the Real pool's are once read", async () => {
    const pools: Record<string, unknown> = { MintPlay: { quoteReserve: 0n, curve: curve((5n * Q) / 4n) }, MintReal: { quoteReserve: 0n, curve: curve((11n * Q) / 8n) } };
    const { api, setMode } = build({ catalog: cat(), port: { coinPool: async (m: string) => pools[m] } });
    await api.coins.list(); await settle();
    const playPrice = api.coins.price("ZED");
    expect(playPrice).toBeGreaterThan(0);
    setMode("real");
    expect(api.coins.quote("ZED", 0.01).tokens).toBe(0); // the Play view is not used for a Real quote
    expect(api.coins.price("ZED")).toBe(0);
    await settle();
    const realPrice = api.coins.price("ZED");
    expect(realPrice).toBeGreaterThan(0);
    expect(realPrice).not.toBeCloseTo(playPrice, 12);
    setMode("play");
    expect(api.coins.price("ZED")).toBeCloseTo(playPrice, 12);
  });
  it("a Play read that lands after the switch to Real never shows as Real", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const { api, setMode } = build({ catalog: cat(), port: { coinPool: async (m: string) => (m === "MintPlay" ? (await gate, { quoteReserve: 0n, curve: curve((5n * Q) / 4n) }) : undefined) } });
    await api.coins.list();
    setMode("real");
    release(); await settle();
    expect(api.coins.price("ZED")).toBe(0);
    expect(api.coins.curve!("ZED")).toBeUndefined();
  });
});

describe("a failed pool config read keeps the last good figures", () => {
  it("configUnread keeps price and curve; a pool that is gone clears them", async () => {
    let pool: unknown = { quoteReserve: 0n, curve: curve((5n * Q) / 4n) };
    const { api } = build({ catalog: { ...empty(), coins: [{ sym: "ZED", play: "MintZed" }] }, port: { coinPool: async () => pool } });
    await api.coins.list(); await settle();
    const p = api.coins.price("ZED");
    expect(p).toBeGreaterThan(0);
    pool = { quoteReserve: 0n, configUnread: true };
    await api.coins.list(); await settle();
    expect(api.coins.price("ZED")).toBe(p);
    expect(api.coins.quote("ZED", 0.01).tokens).toBeGreaterThan(0);
    pool = undefined;
    await api.coins.list(); await settle();
    expect(api.coins.price("ZED")).toBe(0);
  });
  it("a graduated pool shows no live price, and says so", async () => {
    const { api } = build({ catalog: { ...empty(), coins: [{ sym: "ZED", play: "MintZed" }] }, port: { coinPool: async () => ({ quoteReserve: 0n, curve: curve((5n * Q) / 4n, { done: true }) }) } });
    await api.coins.list(); await settle();
    expect(api.coins.graduated!("ZED")).toBe(true);
    expect(api.coins.price("ZED")).toBe(0);
  });
  it("quotes use the base decimals the pool config states", async () => {
    const six = build({ catalog: { ...empty(), coins: [{ sym: "ZED", play: "MintZed" }] }, port: { coinPool: async () => ({ quoteReserve: 0n, curve: curve((5n * Q) / 4n) }) } }).api;
    const nine = build({ catalog: { ...empty(), coins: [{ sym: "ZED", play: "MintZed" }] }, port: { coinPool: async () => ({ quoteReserve: 0n, curve: curve((5n * Q) / 4n, { baseDecimals: 9 }) }) } }).api;
    await six.coins.list(); await nine.coins.list(); await settle();
    const a = six.coins.quote("ZED", 0.01).tokens, b = nine.coins.quote("ZED", 0.01).tokens;
    expect(a).toBeGreaterThan(0);
    expect(b / a).toBeCloseTo(1e-3, 6);
  });
});

describe("markets: no quote on made-up reserves", () => {
  it("a market whose account read fails is listed from the indexer but quotes 0 shares", async () => {
    const { api } = build({
      catalog: { ...empty(), streams: [{ id: "me-zed", play: "StreamZed" }], markets: [{ id: "zed-final", play: "LinkZed" }] },
      ix: { "/v1/markets": [{ id: "LinkZed", streamId: "StreamZed", question: "Zed lands it", yes: 0.4, volume: 1, closesIn: "9m", kind: "Stream", resolved: false }] },
    });
    const [m] = await api.markets.list();
    expect(m).toMatchObject({ id: "zed-final", yes: 40 });
    expect(api.markets.quote({ id: "zed-final", side: "YES", amount: 10 }).shares).toBe(0);
  });
});

describe("resolvers: each account's own pool and scale", () => {
  it("uses the indexer's per-account mode and stake, with no wallet matching or RPC scan", async () => {
    const resolvers = vi.fn(async () => [{ wallet: "W1", mode: "play", stake: 1n }]);
    const { api } = build({
      catalog: empty(),
      ix: { "/v1/resolvers": [
        { name: "a", wallet: "W1", address: "R1", mode: "play", tier: "Bronze", stake: 100, accuracy: 0.5, votes: 2, status: "active" },
        { name: "a", wallet: "W1", address: "R2", mode: "real", tier: "Bronze", stake: 0.5, accuracy: 0, votes: 0, status: "active" },
      ] },
      port: { resolvers },
    });
    const rs = await api.resolvers.list();
    expect(rs.map((r) => [r.mode, r.stake])).toEqual([["play", 100], ["real", 0.5]]);
    expect(resolvers).not.toHaveBeenCalled();
  });
});
