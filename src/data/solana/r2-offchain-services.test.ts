/** R2 (RT-E-3): the app hangs every market, perp and coin on the pinned stream its own list names, and drops what contradicts it. */
import { describe, expect, it, vi } from "vitest";
import { services as mock } from "../mock";
import type { Mode } from "../types";
import { Indexer, type Catalog } from "./indexer";
import type { ChainPort } from "./port";
import { createSolanaServices } from "./services";

const T0 = 1_800_000_000;
const flush = () => new Promise((r) => setTimeout(r, 30));
const noIx = new Indexer(undefined);

describe("catalog entries are pinned to the entry they are shown as", () => {
  it("passes the pinned stream to markets and perps, the carrying streams to coins, and drops entries the chain contradicts", async () => {
    const calls: [string, string, string, unknown][] = [];
    // The chain: MGood is on SBot, MOther is on another stream; the BOTS coin is carried by SBot (mint MintBots); MintOther is a different genuine coin.
    const chain: Record<string, string> = { MGood: "SBot", MOther: "SAttacker", PGood: "SBot", POther: "SAttacker" };
    const coinOf: Record<string, string> = { SBot: "MintBots" };
    const port = new Proxy({
      owner: () => undefined, onOwner: () => () => undefined, nowSecs: () => T0, onAccount: () => () => undefined,
      pinCatalogAddress: vi.fn(async (kind: string, a: string, m: string, o: { stream?: string; streams?: string[] } = {}) => {
        calls.push([kind, a, m, o]);
        if (kind === "market" || kind === "perp") return o.stream === undefined || chain[a] === o.stream;
        if (kind === "coin") return (o.streams ?? []).every((s) => !coinOf[s] || coinOf[s] === a);
        return true;
      }),
    } as unknown as ChainPort, { get: (t, k) => (k in t ? (t as never)[k] : async () => undefined) });
    const catalog: Catalog = {
      streams: [{ id: "botball", play: "SBot" }],
      markets: [{ id: "s8", play: "MGood" }, { id: "not-a-listed-market", play: "MGood" }],
      perps: [{ sym: "BOTS-SWEEP", play: "PGood" }],
      coins: [{ sym: "BOTS", play: "MintBots" }],
      vaults: [],
    };
    const api = createSolanaServices({ port, indexer: noIx, catalog: Promise.resolve(catalog), base: mock, proofUrl: "http://w", now: () => (T0 + 2) * 1000, pollMs: 60_000, mode: { get: () => "play" as Mode, subscribe: () => () => undefined } });
    await api.markets.list("botball"); await flush();
    const find = (kind: string, a: string) => calls.find((c) => c[0] === kind && c[1] === a);
    expect(find("stream", "SBot")?.[3]).toEqual({ house: true, label: "botball" });
    expect(find("market", "MGood")?.[3]).toEqual({ stream: "SBot", house: true });
    expect(find("perp", "PGood")?.[3]).toEqual({ stream: "SBot", house: true });
    // a coin is never bound to a house channel by the fixtures' demo symbol (a creator's $BOTS would be attached to Botball, or dropped
    // because Botball's account holds another mint): house streams are not passed as its carrying streams
    expect(find("coin", "MintBots")?.[3]).toEqual({ sym: "BOTS", streams: [] });
    // an entry the app's own list does not place on a pinned stream is never shown or pinned for use
    expect(calls.filter((c) => c[0] === "market" && c[1] === "MGood")).toHaveLength(1);
  });

  it("a catalog that points the market at a genuine market on another stream shows no such market", async () => {
    const chain: Record<string, string> = { MGood: "SBot", MOther: "SAttacker" };
    const port = new Proxy({
      owner: () => undefined, onOwner: () => () => undefined, nowSecs: () => T0, onAccount: () => () => undefined,
      pinCatalogAddress: vi.fn(async (kind: string, a: string, _m: string, o: { stream?: string } = {}) => (kind === "market" ? chain[a] === o.stream : true)),
      market: async () => ({ reserveYes: 1n << 48n, reserveNo: 1n << 48n, status: 0, outcome: 0, endTs: T0 + 100, resolved: false, voidAt: 0 }),
    } as unknown as ChainPort, { get: (t, k) => (k in t ? (t as never)[k] : async () => undefined) });
    const mkApi = (market: string) => createSolanaServices({ port, indexer: noIx, catalog: Promise.resolve({ streams: [{ id: "botball", play: "SBot" }], markets: [{ id: "s8", play: market }], perps: [], coins: [], vaults: [] }), base: mock, proofUrl: "http://w", now: () => (T0 + 2) * 1000, pollMs: 60_000, mode: { get: () => "play" as Mode, subscribe: () => () => undefined } });
    expect((await mkApi("MGood").markets.list("botball")).map((m) => m.id)).toContain("s8");
    expect((await mkApi("MOther").markets.list("botball")).map((m) => m.id)).not.toContain("s8");
  });
});

describe("RT-D-7 (R2): the indexer client shares identical in-flight reads and survives a 429", () => {
  it("30 per-row markets reads at once are one request; a 429 keeps the last good answer", async () => {
    let n = 0; let limited = false;
    const ix = new Indexer("http://ix", async () => { n++; await new Promise((r) => setTimeout(r, 5)); return limited ? { ok: false, status: 429, json: async () => ({}) } : { ok: true, status: 200, json: async () => [{ id: "L" }] }; });
    const rows = await Promise.all(Array.from({ length: 30 }, () => ix.markets()));
    expect(n).toBe(1);
    expect(rows.every((r) => r?.[0]?.id === "L")).toBe(true);
    limited = true;
    expect((await ix.markets())?.[0]?.id).toBe("L");
    expect(n).toBe(2);
    const other = new Indexer("http://ix", async () => ({ ok: false, status: 429, json: async () => ({}) }));
    expect(await other.markets()).toBeUndefined(); // nothing good to fall back to
  });
  it("the agents audience defaults to <origin of VITE_AGENTS_URL>/studio, the compose default", async () => {
    const { solanaConfig } = await import("./config");
    expect(solanaConfig({ cluster: "localnet", agentsUrl: "https://onair.example" }).agentsAudience).toBe("https://onair.example/studio");
    expect(solanaConfig({ cluster: "localnet", agentsUrl: "https://onair.example", agentsAudience: "https://x/y" }).agentsAudience).toBe("https://x/y");
    expect(solanaConfig({ cluster: "localnet" }).agentsAudience).toBeUndefined();
  });
});
