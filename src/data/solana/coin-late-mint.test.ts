/**
 * A Show Coin launched after this page loaded: the page's catalog has no mint for it at first, and a brand-new pool may not be readable on
 * the first try. The buy box must still get a quote once the mint arrives (refreshCatalog) and once the pool can be read (a retry of its
 * own), without a page reload and without waiting for some other view to re-render (e2e: "Hold to buy" stayed disabled with "+0 $SYM").
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { services as mock } from "../mock";
import type { Mode } from "../types";
import { catalogMemo, catalogVersion } from "../dynamic";
import { Indexer, type Catalog } from "./indexer";
import type { ChainPort, CoinCurveView } from "./port";
import { createSolanaServices } from "./services";

const T0 = 1_800_000_000;
const Q = 1n << 64n;
const curve: CoinCurveView = {
  sqrtPrice: Q, sqrtStartPrice: Q,
  points: [{ sqrtPrice: (3n * Q) / 2n, liquidity: 3_000_000_000_000n * Q }, { sqrtPrice: 2n * Q, liquidity: 6_000_000_000_000n * Q }],
  migrationQuoteThreshold: 8_500_000_000n, baseDecimals: 6, feeNumerator: 10_000_000n, feeOnQuote: true, done: false,
};
const empty = (): Catalog => ({ streams: [], markets: [], perps: [], coins: [], vaults: [] });
const withCoin = (): Catalog => ({ ...empty(), streams: [{ id: "me-zed", play: "StreamZed" }], coins: [{ sym: "ZED", play: "MintZed" }] });

function build(o: { first: Catalog; next: () => Catalog; pool: () => unknown }) {
  const f = async () => ({ ok: false, status: 404, json: async () => undefined });
  const port = {
    owner: () => undefined, onOwner: () => () => {}, connect: async () => "O", nowSecs: () => T0, onAccount: () => () => {}, canSignSilently: () => true,
    balances: async () => ({ play: 0n, real: 0n }), appBalances: async () => ({ play: 0n, real: 0n }), eligible: async () => true,
    coinPool: async () => o.pool(), tokenBalance: async () => 0n, resolvers: async () => [], disputes: async () => [], proofConfig: async () => undefined, profile: async () => undefined,
    coinVotes: async () => [], coinFunds: async () => [],
  } as unknown as ChainPort;
  return createSolanaServices({
    port, indexer: new Indexer("http://ix", f), catalog: Promise.resolve(o.first), reloadCatalog: async () => o.next(), base: mock, proofUrl: "http://w",
    now: () => Date.now(), pollMs: 60_000, mode: { get: () => "play" as Mode, subscribe: () => () => {} },
  });
}
const settle = () => new Promise((r) => setTimeout(r, 30));

afterEach(() => { vi.useRealTimers(); });

describe("a coin launched after the page loaded", () => {
  it("is quoted once a refreshed catalog has its mint, and the coin views are told to re-render", async () => {
    let cat = empty();
    const api = build({ first: empty(), next: () => cat, pool: () => ({ quoteReserve: 0n, curve }) });
    await settle();
    expect(api.coins.quote("ZED", 1).tokens).toBe(0); // no mint in this page's catalog yet
    const v0 = catalogVersion();
    cat = withCoin();
    await api.streams.refreshCatalog!();
    await settle();
    expect(api.coins.quote("ZED", 1).tokens).toBeGreaterThan(0);
    expect(api.coins.price("ZED")).toBeGreaterThan(0);
    expect(catalogVersion()).toBeGreaterThan(v0);
  });
  it("a pool that cannot be read yet is read again on its own until it can", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    let pool: unknown = undefined;
    const api = build({ first: withCoin(), next: () => withCoin(), pool: () => pool });
    await vi.advanceTimersByTimeAsync(50);
    expect(api.coins.quote("ZED", 1).tokens).toBe(0);
    pool = { quoteReserve: 0n, curve };
    // nothing re-renders in between: the retry alone picks the pool up
    await vi.advanceTimersByTimeAsync(4_100);
    expect(api.coins.quote("ZED", 1).tokens).toBeGreaterThan(0);
  });
  it("a config read that fails (an RPC hiccup) is retried too", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    let pool: unknown = { quoteReserve: 0n, configUnread: true };
    const api = build({ first: withCoin(), next: () => withCoin(), pool: () => pool });
    await vi.advanceTimersByTimeAsync(50);
    expect(api.coins.quote("ZED", 1).tokens).toBe(0);
    pool = { quoteReserve: 0n, curve };
    await vi.advanceTimersByTimeAsync(4_100);
    expect(api.coins.quote("ZED", 1).tokens).toBeGreaterThan(0);
  });
  it("the buy box's quote follows the pool in, with the same amount and no remount", async () => {
    let cat = empty();
    const api = build({ first: empty(), next: () => cat, pool: () => ({ quoteReserve: 0n, curve }) });
    const quoteOf = catalogMemo((s: string, x: number) => api.coins.quote(s, x)); // what CoinBuy keeps across renders
    await settle();
    expect(quoteOf("ZED", 5).tokens).toBe(0);
    cat = withCoin();
    await api.streams.refreshCatalog!();
    await settle();
    expect(quoteOf("ZED", 5).tokens).toBeGreaterThan(0); // a memo keyed on (sym, amount) alone kept the 0 and the buy disabled
  });
});
