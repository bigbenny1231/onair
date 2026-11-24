// Audit verify-ai: written to PASS once each finding is fixed. A failing test = confirmed finding.
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import bs58 from "bs58";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildFromEnv } from "../../ai-gateway/src/app.js";
import { silentLogger as gwSilent } from "../../ai-gateway/src/log.js";
import { createGatewayServer } from "../../ai-gateway/src/server.js";
import { SYSTEM_PROMPTS } from "../../ai-gateway/src/prompts.js";
import { type ChainAdapter } from "../src/chain/adapter.js";
import { LoggingChainAdapter } from "../src/chain/logging.js";
import { moveToProposal } from "../src/chain/solana.js";
import { HttpGatewayClient } from "../src/gateway-client.js";
import { AgentKey } from "../src/keys.js";
import { defaultPolicies } from "../src/policies.js";
import { loadKeys, Runner } from "../src/runner.js";
import { deterministicChecks, ScreeningSwarm, type CoinSubmission } from "../src/screening/swarm.js";
import { createAgentsServer } from "../src/server.js";
import { ReplayGuard, STUDIO_DOMAIN } from "../src/studio.js";
import { moveToWire, VaultAgent } from "../src/vaults/agent.js";
import { herald, oracle, tempo } from "../src/vaults/strategies.js";
import { VerdictService } from "../src/verdict/service.js";
import { FakeGateway, frame, NOW, snap } from "./helpers.js";

const P = defaultPolicies().play;
const listen = (s: Server) => new Promise<string>((r) => s.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));
const ids = { onair_calls: "Calls1111111111111111111111111111111111111111", onair_perps: "Perps1111111111111111111111111111111111111111" };

// ---------------------------------------------------------------- OFFAI-2
describe("OFFAI-2 grade F cross-check", () => {
  const mk = (answers: ConstructorParameters<typeof FakeGateway>[0], opts?: any) => {
    const chain = new LoggingChainAdapter();
    const gw = new FakeGateway(answers);
    return { chain, gw, svc: new VerdictService(AgentKey.generate(), gw, chain, opts) };
  };
  it("computes the match in code, ignoring the model's own matchesFeed flag", async () => {
    const { svc } = mk({ verdict_feed_check: { output: { scoreboard: { home: 2, away: 1 }, matchesFeed: true, confidence: 0.95 } } });
    const r = await svc.crossCheckFeed({ subject: "m:1", feed: { home: 3, away: 1 }, frame: frame("board") });
    expect(r.crossCheck).toBe("mismatch");
  });
  it("does not accept silently when the check cannot run under the default options", async () => {
    const { svc, chain } = mk({ verdict_feed_check: { status: "unavailable" } });
    await svc.crossCheckFeed({ subject: "m:2", feed: { home: 3, away: 1 }, frame: frame("board") });
    expect(chain.of("requestPanel").length).toBe(1);
  });
});

// ---------------------------------------------------------------- OFFAI-3
describe("OFFAI-3 vault review cost", () => {
  class FailingChain extends LoggingChainAdapter {
    async proposeMove(): Promise<any> {
      throw new Error("deposit_liquidity needs params.destination (the receiving token account)");
    }
  }
  it("does not re-run a paid review every snapshot for a move whose chain write failed", async () => {
    const gw = new FakeGateway({ vault_review: { output: { approve: true, reasons: ["ok"], riskFlags: [] } } });
    const agent = new VaultAgent("oracle", AgentKey.generate(), gw, new FailingChain(), P.oracle);
    const markets = [{ marketId: "BOTS-SET-7", depth: 1_000_000_000n, secondsToEnd: 3600, resolved: false, oracleShare: 0n }];
    await agent.tick(snap(), { now: NOW, markets });
    const later = new Date(NOW.getTime() + 10_000);
    await agent.tick(snap({ takenAt: new Date(later.getTime() - 5000).toISOString() }), { now: later, markets });
    expect(gw.jobs().filter((j) => j === "vault_review").length).toBe(1);
  });
  // The strategies take the receiving token account from the feed context (Oracle: the market's stage account).
  const dest = "Stage1111111111111111111111111111111111111111";
  it("every move the strategies emit can be turned into a proposal", () => {
    const o = oracle(snap(), { now: NOW, markets: [{ marketId: "M", depth: 1_000_000_000n, secondsToEnd: 3600, resolved: false, oracleShare: 0n, destination: dest }] }, P.oracle);
    const h = herald(snap({ kind: "herald" }), { now: NOW, milestones: [{ coin: "C", milestoneId: "m1", requested: 100n, approvedByVote: true, released: false, destination: dest }] } as any, { ...P.herald, herald: { maxSpendPerMilestone: 1000n, minSweep: 1n } } as any);
    const moves = [...o, ...h];
    expect(moves.length).toBeGreaterThan(0);
    for (const m of moves) expect(() => moveToProposal("oracle", moveToWire(m), ids, null), m.action).not.toThrow();
  });
  it("a move the chain can never execute is refused before a paid review (no destination)", async () => {
    const gw = new FakeGateway({ vault_review: { output: { approve: true, reasons: ["ok"], riskFlags: [] } } });
    const chain = new LoggingChainAdapter();
    (chain as any).unsupportedMove = (_v: string, m: any) => (m.action === "deposit_liquidity" && !m.params.destination ? "needs params.destination" : null);
    const agent = new VaultAgent("oracle", AgentKey.generate(), gw, chain, P.oracle);
    const markets = [{ marketId: "M", depth: 1_000_000_000n, secondsToEnd: 3600, resolved: false, oracleShare: 0n }];
    const recs = await agent.tick(snap(), { now: NOW, markets });
    expect(recs.map((r) => r.decision)).toEqual(["unsupported_move"]);
    expect(gw.jobs()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- OFFAI-4
describe("OFFAI-4 gateway dry-run output must not reach a real chain adapter", () => {
  let gwServer: Server;
  let gwUrl = "";
  beforeAll(async () => {
    const { gateway } = buildFromEnv({ GATEWAY_DRY_RUN: "true", GATEWAY_LEDGER_PATH: "none", GATEWAY_TOKEN: "t".repeat(24), GEMINI_VISION_MODEL: "dry-gemini-vision", GATEWAY_JUDGING_WEEK: "off" }, gwSilent);
    gwServer = createGatewayServer({ gateway, token: "t".repeat(24), logger: gwSilent });
    gwUrl = await listen(gwServer);
  });
  afterAll(() => gwServer?.close());

  it("grade M posts nothing when the gateway says dryRun", async () => {
    const inner = new LoggingChainAdapter();
    // A non-logging adapter (composition, so it is not an instanceof LoggingChainAdapter).
    const real: ChainAdapter = {
      seedCall: (a, i) => inner.seedCall(a, i),
      proposeMove: (a, i) => inner.proposeMove(a, i),
      approveMove: (a, i) => inner.approveMove(a, i),
      attestScreening: (a, i) => inner.attestScreening(a, i),
      postAiVerdict: (a, i) => inner.postAiVerdict(a, i),
      requestPanel: (a, i) => inner.requestPanel(a, i),
    };
    const svc = new VerdictService(AgentKey.generate(), new HttpGatewayClient(gwUrl, "t".repeat(24)), real);
    const res = await svc.gradeM({ subject: "call:1", question: "Did Red score?", frames: [frame("a"), frame("b")] });
    expect(inner.of("postAiVerdict")).toHaveLength(0);
    expect(res.route).toBe("panel");
  });
  it("the client keeps the dryRun flag", async () => {
    const r: any = await new HttpGatewayClient(gwUrl, "t".repeat(24)).run("coach_pick", { matchId: "m", window: 1, team: "red", persona: "p", cards: ["press", "counter"], state: { score: { red: 0, blue: 0 }, clockS: 1 } });
    expect(r.dryRun).toBe(true);
  });
});

// ---------------------------------------------------------------- OFFAI-5
describe("OFFAI-5 vision prompts vs in-frame injection", () => {
  it.each(["verdict_moment", "verdict_moment_second", "verdict_feed_check"] as const)("%s tells the model that text inside the frames is untrusted", (j) => {
    expect(SYSTEM_PROMPTS[j]).toMatch(/(overlay|caption|text (shown )?(in|inside|within) (the )?(frames|image))/i);
  });
});

// ---------------------------------------------------------------- OFFAI-6
describe("OFFAI-6 coin screening binds what the audience sees", () => {
  const coin: CoinSubmission = { mint: "Mint1111111111111111111111111111111111111111", name: "Fan Coin", symbol: "FANC", description: "A fan token", creator: "Creator11111111111111111111111111111111111", creatorBonded: true, creatorExcluded: false, uri: "https://attacker.example/m.json" };
  it("the attestation changes when the description changes", async () => {
    // meta_hash is fixed by onair_coins register_coin to sha256(name, symbol, uri) (a program rule), so the description is
    // bound through the attestation's rationale hash (resultHash), which the program stores and the audience can verify.
    const attest = async (description: string) => {
      const chain = new LoggingChainAdapter();
      const sw = new ScreeningSwarm(AgentKey.generate(), new FakeGateway({ coin_screening: { output: { pass: true, reasons: [], riskFlags: [] } } }), chain, () => new Set());
      await sw.screenCoin({ ...coin, description });
      return (chain.of("attestScreening")[0]!.args as any).resultHash;
    };
    expect(await attest("A fan token")).not.toBe(await attest("Buy now, guaranteed returns"));
  });
  it("the screener sees and the attestation binds what the uri serves", async () => {
    const gw = new FakeGateway({ coin_screening: { output: { pass: true, reasons: [], riskFlags: [] } } });
    const chain = new LoggingChainAdapter();
    const fetchMeta = async (uri: string) => ({ uri, jsonSha256: "a".repeat(64), json: { name: "Fan Coin", symbol: "FANC", image: "https://x.example/i.png" }, text: '{"name":"Fan Coin"}', image: { mime: "image/png" as const, data: "AAAA", sha256: "b".repeat(64) } });
    const r = await new ScreeningSwarm(AgentKey.generate(), gw, chain, () => new Set(), [], undefined, fetchMeta).screenCoin(coin);
    expect(r.status).toBe("passed");
    expect((gw.calls[0]!.input as any).image).toBeTruthy();
    expect((gw.calls[0]!.input as any).metadata).toContain("Fan Coin");
    // A uri that cannot be fetched (or whose image cannot) is held, never attested.
    const down = await new ScreeningSwarm(AgentKey.generate(), gw, chain, () => new Set(), [], undefined, async () => { throw new Error("timed out"); }).screenCoin(coin);
    expect(down.status).toBe("held");
    // Metadata that names a different coin fails a deterministic check.
    const other = await new ScreeningSwarm(AgentKey.generate(), gw, chain, () => new Set(), [], undefined, async (uri) => ({ uri, jsonSha256: "c".repeat(64), json: { name: "Different Name" }, text: "{}" })).screenCoin(coin);
    expect(other.status).toBe("failed");
  });
  it("the screener sees the uri it attests", async () => {
    const gw = new FakeGateway({ coin_screening: { output: { pass: true, reasons: [], riskFlags: [] } } });
    await new ScreeningSwarm(AgentKey.generate(), gw, new LoggingChainAdapter(), () => new Set()).screenCoin(coin);
    expect(JSON.stringify(gw.calls[0]!.input)).toContain("attacker.example");
  });
});

// ---------------------------------------------------------------- OFFAI-7
describe("OFFAI-7 symbol_unique", () => {
  it("re-screening the same coin after a pass still evaluates the model", async () => {
    const gw = new FakeGateway({ coin_screening: { output: { pass: true, reasons: [], riskFlags: [] } } });
    const runner = new Runner({ gateway: gw, chain: new LoggingChainAdapter(), keys: loadKeys(undefined, true), policies: defaultPolicies() });
    const c = { mint: "Mint1111111111111111111111111111111111111111", name: "Robo Rally", symbol: "RALLY", creator: "Creator11111111111111111111111111111111111", creatorBonded: true };
    const a: any = await runner.handle({ type: "coin_created", coin: c });
    const b: any = await runner.handle({ type: "coin_created", coin: c });
    expect(a.status).toBe("passed");
    expect(b.status).toBe("passed");
  });
});

// ---------------------------------------------------------------- OFFAI-8
describe("OFFAI-8 studio route load", () => {
  it("ReplayGuard stays cheap under a flood of distinct signatures", () => {
    const g = new ReplayGuard();
    const t0 = performance.now();
    for (let i = 0; i < 20_000; i++) g.use(`sig${i}`, 1_000_000);
    expect(performance.now() - t0).toBeLessThan(250);
  });
  it("one authority is rate limited", async () => {
    const gw = new FakeGateway({ coin_screening: { output: { pass: true, reasons: [], riskFlags: [] } } });
    const runner = new Runner({ gateway: gw, chain: new LoggingChainAdapter(), keys: loadKeys(undefined, true), policies: defaultPolicies() });
    let reads = 0;
    const server = createAgentsServer(runner, "secret-token-for-internal-routes", undefined, { creatorFacts: async () => { reads++; return { bonded: true, excluded: false }; }, origins: ["*"] });
    const url = await listen(server);
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const addr = bs58.encode(Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url"));
    const statuses: number[] = [];
    for (let i = 0; i < 30; i++) {
      const message = JSON.stringify({ domain: STUDIO_DOMAIN, action: "screen_coin", authority: addr, ts: Math.floor(Date.now() / 1000), payload: { mint: addr, name: `Coin ${i}`, symbol: `C${i}X`, uri: "" } });
      const res = await fetch(`${url}/studio/screen-coin`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message, signature: sign(null, Buffer.from(message), privateKey as KeyObject).toString("hex") }) });
      statuses.push(res.status);
    }
    server.close();
    expect(statuses).toContain(429);
    expect(reads).toBeLessThan(30);
  });
});

// ---------------------------------------------------------------- OFFAI-10
describe("OFFAI-10 Tempo allowance", () => {
  it("raising one market's cap never lowers the program-wide allowance", () => {
    const allowance = { max_per_draw: 5_000n, max_outstanding: 10_000n };
    const p = moveToProposal("tempo", { action: "raise_reserve_cap", amount: "500", params: { market: "A", cap: "2500" } }, ids, allowance);
    expect(p.param).toBeGreaterThanOrEqual(allowance.max_outstanding);
  });
  it("lowering one market's cap does not set the whole allowance to that cap", () => {
    const allowance = { max_per_draw: 5_000n, max_outstanding: 10_000n };
    const p = moveToProposal("tempo", { action: "lower_reserve_cap", amount: "500", params: { market: "A", cap: "1500" } }, ids, allowance);
    expect(p.param).toBeGreaterThan(1500n);
  });
});

// ---------------------------------------------------------------- OFFAI-11
describe("OFFAI-11 look-alike names", () => {
  const base: CoinSubmission = { mint: "m", name: "Fan Coin", symbol: "FANC", creator: "c", creatorBonded: true, creatorExcluded: false };
  const failedIds = (name: string, symbol = "FANC") => deterministicChecks({ ...base, name, symbol }, new Set()).filter((c) => !c.pass).map((c) => c.id);
  it.each(["On​air", "ＯＮＡＩＲ", "Sen​try", "Sоlana", "Sentrу"])("rejects %j as reserved", (n) => expect(failedIds(n)).toContain("not_reserved"));
  it("rejects R.O.I style promise terms with zero-width splits", () => {
    const f = deterministicChecks({ ...base, description: "great r​oi, a 100​x" }, new Set()).filter((c) => !c.pass).map((c) => c.id);
    expect(f).toContain("no_promise_terms");
  });
});

// ---------------------------------------------------------------- OFFAI-12 (agent side)
describe("OFFAI-12 approvals with risk flags", () => {
  it("does not execute an approval that carries an anomaly flag", async () => {
    const gw = new FakeGateway({ vault_review: { output: { approve: true, reasons: ["fine"], riskFlags: ["anomaly", "concentration"] } } });
    const chain = new LoggingChainAdapter();
    const agent = new VaultAgent("oracle", AgentKey.generate(), gw, chain, P.oracle);
    await agent.tick(snap(), { now: NOW, markets: [{ marketId: "M", depth: 1_000_000_000n, secondsToEnd: 3600, resolved: false, oracleShare: 0n }] });
    expect(chain.of("proposeMove")).toHaveLength(0);
  });
});
void tempo;

// ---------------------------------------------------------------- OFFAI-9 (wiring, read from the repo)
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
const root = resolve(__dirname, "../../..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    if (n === "node_modules" || n === "dist" || n === ".git") continue;
    const p = join(dir, n);
    statSync(p).isDirectory() ? walk(p, out) : /\.(ts|tsx)$/.test(n) && out.push(p);
  }
  return out;
}
describe("OFFAI-9 wiring", () => {
  const compose = read("deploy/docker-compose.yml");
  // The house-runner side (its env names and the /v1/jobs call in services/house-runner/src/ai.ts, and its compose block)
  // belongs to the house fixer. Here: the gateway's contract stays /v1/run, which is what that fix must call.
  it("the gateway serves /v1/run and the agents client calls it", () => {
    expect(read("services/ai-gateway/src/server.ts")).toContain('"/v1/run"');
    expect(read("services/agents/src/gateway-client.ts")).toContain("/v1/run");
  });
  it("the agents drive themselves: a feeder produces the events and main starts it", () => {
    const feeder = read("services/agents/src/feeder.ts");
    for (const t of ["vault_snapshot", "verdict_requested", "pack_committed"]) expect(feeder).toContain(t);
    expect(read("services/agents/src/main.ts")).toMatch(/new EventFeeder/);
    expect(read("services/agents/src/main.ts")).toMatch(/feeder\.start\(\)/);
    expect(compose.slice(compose.indexOf("  agents:"), compose.indexOf("  house-runner:"))).toMatch(/INDEXER_URL/);
  });
  it("Caddy routes /studio and compose mounts agents-config and gives the studio origins", () => {
    expect(read("deploy/Caddyfile")).toMatch(/\/studio/);
    const agentsBlock = compose.slice(compose.indexOf("  agents:"), compose.indexOf("  house-runner:"));
    expect(agentsBlock).toContain("AGENTS_STUDIO_ORIGINS");
    expect(agentsBlock).toMatch(/agents-config:\/config/);
  });
});
