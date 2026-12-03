import { describe, expect, it, vi } from "vitest";
import { services as mock } from "../mock";
import type { Mode } from "../types";
import { Indexer, type Catalog } from "./indexer";
import type { ChainPort } from "./port";
import { createSolanaServices, reapPending } from "./services";
import { solanaConfig } from "./config";
import { WalletManager } from "./wallet";
import { mergeIndexed } from "../dynamic";
import type { Coin, Creator, Stream } from "../types";

const T0 = 1_800_000_000;
const empty: Catalog = { streams: [], markets: [], perps: [], coins: [], vaults: [] };
const build = (port: Record<string, unknown>, extra: Record<string, unknown> = {}, catalog: Catalog = empty) =>
  createSolanaServices({ port: { onOwner: () => () => {}, nowSecs: () => T0, onAccount: () => () => {}, canSignSilently: () => true, balances: async () => ({ play: 0n, real: 0n }), appBalances: async () => ({ play: 0n, real: 0n }), eligible: async () => true, ...port } as unknown as ChainPort,
    indexer: new Indexer(undefined), catalog: Promise.resolve(catalog), base: mock, proofUrl: "http://w", now: () => (T0 + 2) * 1000, pollMs: 60_000, mode: { get: () => "play" as Mode, subscribe: () => () => {} }, ...extra });

describe("freePoints on a fresh burner", () => {
  it("does not ask again right after connect gave the points", async () => {
    let owner: string | undefined;
    const refill = vi.fn(async () => ({ sol: "ok", points: "already" }));
    const api = build({ owner: () => owner, connect: async () => (owner = "B1"), walletKind: () => "burner", refillPlay: refill });
    expect(await api.wallet.freePoints!()).toEqual({ sol: "ok", points: "claimed" });
    expect(refill).not.toHaveBeenCalled();
    await api.wallet.freePoints!();
    expect(refill).toHaveBeenCalledTimes(1);
  });
});

describe("refreshCatalog", () => {
  it("reports a partial pin and tries the dropped entry again", async () => {
    let fail = true;
    const cat: Catalog = { ...empty, streams: [{ id: "me-a", play: "S1" }, { id: "botball", play: "S2" }] };
    const pin = vi.fn(async (_k: string, a: string) => { if (a === "S1" && fail) throw new Error("429"); return true; });
    const api = build({ pinCatalogAddress: pin }, { reloadCatalog: async () => cat }, empty);
    expect(await api.streams.refreshCatalog!()).toBe(false);
    fail = false;
    expect(await api.streams.refreshCatalog!()).toBe(true);
    expect(await api.streams.refreshCatalog!()).toBe(true);
    const calls = pin.mock.calls.filter((c) => c[1] === "S2").length;
    expect(calls).toBe(1); // a pass is remembered, only the dropped one cost RPC again
  });
});

describe("pending reaper", () => {
  it("drops only old pending positions, with no indexer needed", () => {
    const at = T0 * 1000;
    const pos = (id: string, status: string, age: number) => ({ id, status, at: at - age }) as never;
    const out = reapPending([pos("old", "pending", 11 * 60_000), pos("new", "pending", 60_000), pos("open", "open", 99 * 60_000)], at);
    expect(out.map((p) => p.id)).toEqual(["new", "open"]);
  });
});

describe("dynamic coins when /v1/coins fails", () => {
  it("keeps a listed coin's words", () => {
    const f = { streams: [] as Stream[], creators: [] as Creator[], coins: [] as Coin[] };
    const cat = { streams: [], coins: [{ sym: "ZED", play: "M1" }] };
    mergeIndexed(f, cat, [], [{ mint: "M1", name: "Zed Coin", pitch: "Hold me", hue: "200" }]);
    expect(f.coins[0]).toMatchObject({ name: "Zed Coin", hue: "hsl(200 85% 62%)" });
    expect(mergeIndexed(f, cat, [], undefined)).toBe(false);
    expect(f.coins[0]).toMatchObject({ name: "Zed Coin", pitch: "Hold me" });
  });
});

describe("a late browser wallet", () => {
  it("replaces the burner only when a standard wallet exists", async () => {
    const cfg = solanaConfig({ rpcUrl: "http://127.0.0.1:1", wsUrl: "ws://127.0.0.1:2", cluster: "devnet" });
    expect(new WalletManager(cfg, () => []).hasStandardWallet()).toBe(false);
    const w = new WalletManager(cfg, () => []);
    w.persistBurner = () => false;
    await w.connect();
    expect(w.kind).toBe("burner");
  });
});

import { metaWordsProblem } from "./studio";
describe("meta words", () => {
  it("refuses markup and control characters and over-long text before anything is signed", () => {
    expect(metaWordsProblem({ name: "Nova <b>" })).toMatch(/name/);
    expect(metaWordsProblem({ pitch: "x".repeat(141) })).toMatch(/140/);
    expect(metaWordsProblem({ name: "Nova", pitch: "Pick the city" })).toBeUndefined();
  });
});
