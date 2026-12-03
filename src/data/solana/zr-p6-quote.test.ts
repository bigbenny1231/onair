/** P6-23: coin quotes come from the DBC pool's own curve when it can be read, and say so. */
import { describe, expect, it } from "vitest";
import { services as mock } from "../mock";
import type { Mode } from "../types";
import { Indexer, type Catalog } from "./indexer";
import type { ChainPort } from "./port";
import { createSolanaServices } from "./services";

const T0 = 1_800_000_000;
const Q = 1n << 64n;
const catalog: Catalog = { streams: [], markets: [], perps: [], coins: [{ sym: "NOVA", play: "MintNova" }], vaults: [] };
const view = { ...{},  curve: [{ sqrtPrice: 2n * Q, liquidity: 1_000_000_000_000n * Q }], sqrtStartPrice: Q, sqrtPrice: (3n * Q) / 2n, feeNumerator: 0n, feeOnQuote: true };

function build(pool: unknown) {
  const port = {
    owner: () => undefined, onOwner: () => () => {}, connect: async () => "O", nowSecs: () => T0, onAccount: () => () => {}, canSignSilently: () => true,
    balances: async () => ({ play: 0n, real: 0n }), appBalances: async () => ({ play: 0n, real: 0n }), eligible: async () => true,
    coinPool: async () => pool, tokenBalance: async () => 0n, resolvers: async () => [], disputes: async () => [], proofConfig: async () => undefined,
  } as unknown as ChainPort;
  return createSolanaServices({ port, indexer: new Indexer(undefined), catalog: Promise.resolve(catalog), base: mock, proofUrl: "http://w", now: () => (T0 + 2) * 1000, pollMs: 60_000, mode: { get: () => "play" as Mode, subscribe: () => () => {} } });
}
const settle = () => new Promise((r) => setTimeout(r, 60));

describe("P6-23 coin quote exactness", () => {
  it("is exact from the pool's curve: 10 PTS (1e7 base) of a flat 1..2 segment buys what the curve says", async () => {
    const api = build({ quoteReserve: 0n, dbc: view });
    await api.coins.list(); await settle(); await api.coins.list();
    const q = api.coins.quote("NOVA", 0.1); // 0.1 SOL = 10 PTS = 1e7 quote base units
    expect(q.exact).toBe(true);
    // L_real 1e12 over sqrt 1.5 -> 2: 1e7 quote moves sqrt by 1e-5, base = 1e12 x (1/1.5 - 1/1.50001) = about 4444439
    expect(q.tokens * 1e6).toBeGreaterThan(4_444_000);
    expect(q.tokens * 1e6).toBeLessThan(4_444_500);
    expect(api.coins.sellQuote("NOVA", q.tokens).exact).toBe(true);
  });
  it("is an estimate (no exact flag) when the pool's fee is not the flat base fee", async () => {
    const api = build({ quoteReserve: 1_000_000_000n });
    await api.coins.list(); await settle(); await api.coins.list();
    expect(api.coins.quote("NOVA", 0.1).exact).toBeUndefined();
  });
  it("a coin page opened before the coin list reads the pool itself, so the first level gets a real price", async () => {
    const api = build({ quoteReserve: 0n, dbc: view });
    // wait for the catalog, without listing the coins (a link straight to a coin page)
    await settle();
    const first = api.coins.quote("NOVA", 0.1);
    expect(first.tokens).toBe(0); // not read yet
    await settle();
    const q = api.coins.quote("NOVA", 0.1);
    expect(q.tokens).toBeGreaterThan(0);
    expect(q.exact).toBe(true);
  });
});
