import { describe, expect, it } from "vitest";
import { LoggingChainAdapter } from "../src/chain/logging.js";
import { moveToProposal, SolanaChainAdapter } from "../src/chain/solana.js";
import { AgentKey } from "../src/keys.js";
import { defaultPolicies } from "../src/policies.js";
import { loadKeys, Runner } from "../src/runner.js";
import { createMetaFetcher, isBlockedIp } from "../src/screening/metadata.js";
import { foldForChecks } from "../src/screening/swarm.js";
import { DailyCap, RateLimiter, ReplayGuard } from "../src/studio.js";
import { VaultAgent } from "../src/vaults/agent.js";
import { FakeGateway, NOW, snap } from "./helpers.js";

const ids = { onair_calls: "Calls1111111111111111111111111111111111111111", onair_perps: "Perps1111111111111111111111111111111111111111" };
const P = defaultPolicies().play;

describe("Tempo allowance moves by the step, never replaced (OFFAI-10)", () => {
  it("raise adds the step, lower subtracts it, max_per_draw is kept, and never below what is drawn", () => {
    const allowance = { max_per_draw: 5_000n, max_outstanding: 10_000n, outstanding: 9_800n };
    const up = moveToProposal("tempo", { action: "raise_reserve_cap", amount: "500", params: { market: "A", cap: "2500" } }, ids, allowance);
    expect(up).toMatchObject({ amount: 5_000n, param: 10_500n });
    const down = moveToProposal("tempo", { action: "lower_reserve_cap", amount: "500", params: { market: "A", cap: "1500" } }, ids, allowance);
    expect(down.param).toBe(9_800n);
    const first = moveToProposal("tempo", { action: "raise_reserve_cap", amount: "500", params: { market: "A", cap: "2500" } }, ids, null);
    expect(first.param).toBe(2_500n);
  });
});

describe("a failed or rejected move does not cost a review every snapshot (OFFAI-3)", () => {
  class Failing extends LoggingChainAdapter {
    async proposeMove(): Promise<any> {
      throw new Error("rpc down");
    }
  }
  const markets = [{ marketId: "M", depth: 1_000_000_000n, secondsToEnd: 3600, resolved: false, oracleShare: 0n }];
  it("backs off exponentially after chain errors", async () => {
    const gw = new FakeGateway({ vault_review: { output: { approve: true, reasons: ["ok"], riskFlags: [] } } });
    const agent = new VaultAgent("oracle", AgentKey.generate(), gw, new Failing(), P.oracle);
    const at = (s: number) => new Date(NOW.getTime() + s * 1000);
    await agent.tick(snap(), { now: at(0), markets });
    await agent.tick(snap({ takenAt: at(599).toISOString() }), { now: at(599), markets });
    expect(gw.jobs()).toHaveLength(1);
    await agent.tick(snap({ takenAt: at(601).toISOString() }), { now: at(601), markets }); // one failure: 1200 s backoff
    expect(gw.jobs()).toHaveLength(1);
    await agent.tick(snap({ takenAt: at(1201).toISOString() }), { now: at(1201), markets });
    expect(gw.jobs()).toHaveLength(2);
    await agent.tick(snap({ takenAt: at(3000).toISOString() }), { now: at(3000), markets }); // two failures: 2400 s backoff
    expect(gw.jobs()).toHaveLength(2);
  });
  it("a rejected review also waits out the cooldown", async () => {
    const gw = new FakeGateway({ vault_review: { output: { approve: false, reasons: ["no"], riskFlags: ["anomaly"] } } });
    const agent = new VaultAgent("oracle", AgentKey.generate(), gw, new LoggingChainAdapter(), P.oracle);
    await agent.tick(snap(), { now: NOW, markets });
    await agent.tick(snap(), { now: new Date(NOW.getTime() + 60_000), markets });
    expect(gw.jobs()).toHaveLength(1);
  });
  it("the Solana adapter says which moves have no proposal before a review is paid for", () => {
    const a = new SolanaChainAdapter({ rpcUrl: "http://127.0.0.1:1", keys: [] });
    expect(a.unsupportedMove("oracle", { action: "withdraw_liquidity", amount: "1", params: {} })).toMatch(/no quorum_vaults proposal/);
    expect(a.unsupportedMove("oracle", { action: "withdraw_liquidity", amount: "1", params: { market: "Market11111111111111111111111111111111111" } })).toBeNull();
    expect(a.unsupportedMove("tempo", { action: "withdraw_liquidity", amount: "1", params: { market: "Market11111111111111111111111111111111111" } })).toMatch(/no quorum_vaults proposal/);
    expect(a.unsupportedMove("oracle", { action: "deposit_liquidity", amount: "1", params: { market: "M" } })).toMatch(/destination/);
    expect(a.unsupportedMove("oracle", { action: "deposit_liquidity", amount: "1", params: { market: "M", destination: "Stage1111111111111111111111111111111111111111" } })).toBeNull();
  });
});

describe("dry-run gateway output never reaches a real chain adapter (OFFAI-4)", () => {
  it("a vault review answered in dry run is held", async () => {
    const gw: any = new FakeGateway({ vault_review: { output: { approve: true, reasons: ["ok"], riskFlags: [] } } });
    const orig = gw.run.bind(gw);
    gw.run = async (j: string, i: unknown) => ({ ...(await orig(j, i)), dryRun: true });
    const inner = new LoggingChainAdapter();
    const real = { seedCall: (a: any, i: any) => inner.seedCall(a, i), proposeMove: (a: any, i: any) => inner.proposeMove(a, i), approveMove: (a: any, i: any) => inner.approveMove(a, i), attestScreening: (a: any, i: any) => inner.attestScreening(a, i), postAiVerdict: (a: any, i: any) => inner.postAiVerdict(a, i), requestPanel: (a: any, i: any) => inner.requestPanel(a, i) };
    const markets = [{ marketId: "M", depth: 1_000_000_000n, secondsToEnd: 3600, resolved: false, oracleShare: 0n }];
    const recs = await new VaultAgent("oracle", AgentKey.generate(), gw, real, P.oracle).tick(snap(), { now: NOW, markets });
    expect(recs[0]!.decision).toBe("held_no_review");
    expect(inner.of("proposeMove")).toHaveLength(0);
    // The logging adapter (no real chain) still works in dry runs.
    const rec2 = await new VaultAgent("oracle", AgentKey.generate(), gw, new LoggingChainAdapter(), P.oracle).tick(snap(), { now: NOW, markets });
    expect(rec2[0]!.decision).toBe("executed");
  });
});

describe("symbols come from the chain, not memory (OFFAI-7)", () => {
  const coin = (mint: string, symbol: string, creator = "Creator11111111111111111111111111111111111") => ({ mint, name: "Robo Rally", symbol, creator, creatorBonded: true });
  it("a symbol registered on chain by another mint is taken, and the list is re-read after a restart", async () => {
    const gw = new FakeGateway({ coin_screening: { output: { pass: true, reasons: [], riskFlags: [] } } });
    const mk = () => new Runner({ gateway: gw, chain: new LoggingChainAdapter(), keys: loadKeys(undefined, true), policies: defaultPolicies(), symbolSource: async () => [{ symbol: "RALLY", mint: "OtherMint" }] });
    const r1: any = await mk().handle({ type: "coin_created", coin: coin("MintA", "RALLY") });
    expect(r1.status).toBe("failed");
    expect(r1.checks.find((c: any) => c.id === "symbol_unique").pass).toBe(false);
    const r2: any = await mk().handle({ type: "coin_created", coin: coin("MintA", "FRESH") });
    expect(r2.status).toBe("passed");
  });
  it("a passing screening reserves the symbol for its own mint only", async () => {
    const gw = new FakeGateway({ coin_screening: { output: { pass: true, reasons: [], riskFlags: [] } } });
    const runner = new Runner({ gateway: gw, chain: new LoggingChainAdapter(), keys: loadKeys(undefined, true), policies: defaultPolicies() });
    expect(((await runner.handle({ type: "coin_created", coin: coin("MintA", "RALLY") })) as any).status).toBe("passed");
    expect(((await runner.handle({ type: "coin_created", coin: coin("MintB", "RALLY", "Creator22222222222222222222222222222222222") })) as any).status).toBe("failed");
    expect(((await runner.handle({ type: "coin_created", coin: coin("MintA", "RALLY") })) as any).status).toBe("passed");
  });
  it("fails closed when the symbol list cannot be read", async () => {
    const gw = new FakeGateway({ coin_screening: { output: { pass: true, reasons: [], riskFlags: [] } } });
    const runner = new Runner({ gateway: gw, chain: new LoggingChainAdapter(), keys: loadKeys(undefined, true), policies: defaultPolicies(), symbolSource: async () => { throw new Error("indexer down"); } });
    await expect(runner.handle({ type: "coin_created", coin: coin("MintA", "RALLY") })).rejects.toThrow(/symbol list unavailable/);
    expect(gw.calls).toHaveLength(0);
  });
});

describe("metadata fetcher (OFFAI-6)", () => {
  it("refuses private, loopback, link-local and metadata addresses", () => {
    for (const ip of ["127.0.0.1", "10.0.0.5", "192.168.1.1", "172.20.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) expect(isBlockedIp(ip), ip).toBe(true);
    for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) expect(isBlockedIp(ip), ip).toBe(false);
  });
  it("reads the JSON and the image, binds their hashes, and rejects a non-image", async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20)]);
    const get: any = async (url: string) => ({ status: 200, headers: {}, body: url.endsWith(".json") ? Buffer.from(JSON.stringify({ name: "Fan Coin", symbol: "FANC", description: "d", image: "https://cdn.example/i.png" })) : png });
    const m = await createMetaFetcher({}, get)("https://x.example/m.json");
    expect(m.json.name).toBe("Fan Coin");
    expect(m.image?.mime).toBe("image/png");
    expect(m.jsonSha256).toMatch(/^[0-9a-f]{64}$/);
    const notImg: any = async (url: string) => ({ status: 200, headers: {}, body: url.endsWith(".json") ? Buffer.from(JSON.stringify({ image: "https://cdn.example/i.png" })) : Buffer.from("<html>") });
    expect((await createMetaFetcher({}, notImg)("https://x.example/m.json")).imageNote).toMatch(/not jpeg/);
    await expect(createMetaFetcher({})("http://x.example/m.json")).rejects.toThrow(/https/);
  });
});

describe("studio limits (OFFAI-8)", () => {
  it("the replay guard is bounded and prunes only the expired front", () => {
    const g = new ReplayGuard(300, 1000);
    for (let i = 0; i < 5000; i++) g.use(`s${i}`, 1_000_000 + Math.floor(i / 100));
    expect(g.size).toBeLessThanOrEqual(1000);
    expect(g.use("s4999", 1_000_060)).toBe(false);
  });
  it("token buckets and the daily cap", () => {
    const rl = new RateLimiter(2, 10);
    expect([rl.take("a", 0), rl.take("a", 0), rl.take("a", 0)].map((x) => x > 0)).toEqual([false, false, true]);
    expect(rl.take("a", 10_000)).toBe(0);
    expect(rl.take("b", 0)).toBe(0);
    const d = new DailyCap(2);
    expect([d.take("a", 0), d.take("a", 0), d.take("a", 0), d.take("b", 0)]).toEqual([true, true, false, true]);
    expect(d.take("a", 86_400_000)).toBe(true);
  });
});

describe("name folding (OFFAI-11)", () => {
  it("folds width, zero-width, accents and look-alikes", () => {
    expect(foldForChecks("ＯＮＡＩＲ")).toBe("onair");
    expect(foldForChecks("Sen​try")).toBe("sentry");
    expect(foldForChecks("Sоlana")).toBe("solana");
    expect(foldForChecks("Sôlána")).toBe("solana");
    expect(foldForChecks("r.o.i and 1-0-0-x")).toContain("roi");
  });
});
