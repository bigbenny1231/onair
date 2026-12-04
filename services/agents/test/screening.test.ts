import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { rationaleHash } from "../src/canonical.js";
import { verifyIntent } from "../src/chain/adapter.js";
import { LoggingChainAdapter } from "../src/chain/logging.js";
import { AgentKey } from "../src/keys.js";
import { deterministicChecks, ScreeningSwarm, type CoinSubmission } from "../src/screening/swarm.js";
import { FakeGateway } from "./helpers.js";

const coin = (over: Partial<CoinSubmission> = {}): CoinSubmission => ({
  mint: "Mint1111111111111111111111111111111111111111",
  name: "Robo Rally",
  symbol: "RALLY",
  description: "Fan coin for the Robo Rally show.",
  creator: "Creator11111111111111111111111111111111111",
  links: ["https://example.org/rally"],
  creatorBonded: true,
  creatorExcluded: false,
  ...over,
});
const failed = (c: CoinSubmission, symbols = new Set<string>(), extra: string[] = []) =>
  deterministicChecks(c, symbols, extra).filter((x) => !x.pass).map((x) => x.id);
const modelPass = { output: { pass: true, reasons: ["Looks fine."], riskFlags: [] } };

describe("deterministic coin checks", () => {
  it("passes a clean coin", () => expect(failed(coin())).toEqual([]));
  it("flags each rule on its own", () => {
    expect(failed(coin({ symbol: "rally" }))).toEqual(["symbol_format"]);
    expect(failed(coin({ name: "x" }))).toEqual(["name_format"]);
    expect(failed(coin({ name: "Onair Official" }))).toEqual(["not_reserved"]);
    expect(failed(coin({ symbol: "BOTS" }))).toEqual(["not_reserved"]);
    expect(failed(coin(), new Set(["RALLY"]))).toEqual(["symbol_unique"]);
    expect(failed(coin({ creatorBonded: false }))).toEqual(["creator_bonded"]);
    expect(failed(coin({ creatorExcluded: true }))).toEqual(["creator_not_excluded"]);
    expect(failed(coin({ links: ["http://example.org"] }))).toEqual(["links_https"]);
    expect(failed(coin({ links: ["https://10.0.0.1/x"] }))).toEqual(["links_https"]);
    expect(failed(coin({ links: ["https://user:pw@example.org"] }))).toEqual(["links_https"]);
    expect(failed(coin({ description: "Holders get a dividend." }))).toEqual(["no_promise_terms"]);
    expect(failed(coin({ description: "x".repeat(1001) }))).toEqual(["description_length"]);
  });
  it("matches terms on word boundaries and takes operator terms", () => {
    expect(failed(coin({ description: "Our heroic robots." }))).toEqual([]); // "roi" inside a word
    expect(failed(coin({ description: "Best ROI around." }))).toEqual(["no_promise_terms"]);
    expect(failed(coin({ description: "sure thing" }), new Set(), ["sure thing"])).toEqual(["no_promise_terms"]);
  });
});

describe("screening swarm", () => {
  const mk = (answer: any) => {
    const chain = new LoggingChainAdapter();
    const gw = new FakeGateway({ coin_screening: answer });
    const swarm = new ScreeningSwarm(AgentKey.generate(), gw, chain, () => new Set(["BOTS"]));
    return { chain, gw, swarm };
  };

  it("attests a pass, signed, with the hash of the full result", async () => {
    const { chain, gw, swarm } = mk(modelPass);
    const r = await swarm.screenCoin(coin());
    expect(r.status).toBe("passed");
    expect(gw.jobs()).toEqual(["coin_screening"]);
    const rec = chain.of("attestScreening")[0]!;
    expect(rec.args).toEqual({ mint: coin().mint, passed: true, resultHash: r.resultHash, contentHash: expect.stringMatching(/^[0-9a-f]{64}$/), creator: coin().creator });
    expect(verifyIntent(rec.intent, "attestScreening", rec.args)).toBe(true);
    expect(r.resultHash).toBe(rationaleHash({ v: 2, kind: "coin_screening", mint: r.mint, symbol: "RALLY", name: coin().name, bound: { description: createHash("sha256").update(coin().description ?? "").digest("hex"), uri: null, metadataSha256: null, imageSha256: null, links: coin().links }, checks: r.checks, model: r.model, status: "passed" }).hex);
  });

  it("fails on hard checks without asking the model, and attests the failure (never for an unbonded wallet: RT-D-10)", async () => {
    const { chain, gw, swarm } = mk(modelPass);
    const r = await swarm.screenCoin(coin({ creatorBonded: false }));
    expect(r.status).toBe("failed");
    expect(gw.calls).toHaveLength(0);
    // a free wallet cannot make the screener key pay for an attestation
    expect(chain.of("attestScreening")).toHaveLength(0);
    const r2 = await swarm.screenCoin(coin({ name: "Onair Fans", symbol: "OFAN" }));
    expect(r2.status).toBe("failed");
    expect(chain.of("attestScreening")[0]!.args).toMatchObject({ passed: false });
  });

  it("does not fetch the platform's own metadata document for this mint (SCREENING_SKIP_URI_PREFIX), but fetches any other uri", async () => {
    const prefix = "https://box.example/api/v1/coin-meta/";
    const fetched: string[] = [];
    const fetchMeta = async (uri: string) => { fetched.push(uri); throw new Error("HTTP 404"); };
    const swarm = new ScreeningSwarm(AgentKey.generate(), new FakeGateway({ coin_screening: modelPass }), new LoggingChainAdapter(), () => new Set(), [], undefined, fetchMeta, { skipUriPrefix: prefix });
    const own = await swarm.screenCoin(coin({ uri: `${prefix}${coin().mint}.json` }));
    expect(own.status).toBe("passed");
    expect(own.bound).toMatchObject({ uri: `${prefix}${coin().mint}.json`, metadataSha256: null, imageSha256: null });
    expect(fetched).toEqual([]);
    // another mint's document, a path trick and a foreign host are fetched as before (and held here, since the fetch fails)
    for (const uri of [`${prefix}So11111111111111111111111111111111111111112.json`, `${prefix}../../text/${coin().mint}.json`, `https://evil.example/api/v1/coin-meta/${coin().mint}.json`]) {
      expect((await swarm.screenCoin(coin({ uri }))).status).toBe("held");
    }
    expect(fetched).toHaveLength(3);
    // no prefix configured: the own uri is fetched too
    const plain = new ScreeningSwarm(AgentKey.generate(), new FakeGateway({ coin_screening: modelPass }), new LoggingChainAdapter(), () => new Set(), [], undefined, fetchMeta);
    expect((await plain.screenCoin(coin({ uri: `${prefix}${coin().mint}.json` }))).status).toBe("held");
  });

  it("lets the model veto but never overrule a hard check", async () => {
    const veto = await mk({ output: { pass: false, reasons: ["Impersonates a brand."], riskFlags: ["impersonation"] } }).swarm.screenCoin(coin());
    expect(veto.status).toBe("failed");
    expect(veto.model?.riskFlags).toEqual(["impersonation"]);
  });

  it("holds the coin and attests nothing when the model is capped or down", async () => {
    for (const status of ["held", "unavailable"] as const) {
      const { chain, swarm } = mk({ status, output: { pass: false, reasons: [], riskFlags: [] } });
      const r = await swarm.screenCoin(coin());
      expect(r.status).toBe("held");
      expect(chain.records).toHaveLength(0);
    }
  });

  it("checks questions: hard rules first, then the model, held when it cannot answer", async () => {
    const gw = new FakeGateway({ question_check: { output: { pass: true, reasons: ["Clear."], riskFlags: [], rewrite: null } } });
    const swarm = new ScreeningSwarm(AgentKey.generate(), gw, new LoggingChainAdapter(), () => new Set());
    expect((await swarm.checkQuestion({ question: "Will Red score in the next 30 seconds?", kind: "call", windowSeconds: 30 })).status).toBe("passed");
    const bad = await swarm.checkQuestion({ question: "Red scores", kind: "call", windowSeconds: 60 });
    expect(bad.status).toBe("failed");
    expect(bad.checks.filter((c) => !c.pass).map((c) => c.id)).toEqual(["is_question", "window"]);
    expect(gw.calls).toHaveLength(1);
    const held = new ScreeningSwarm(AgentKey.generate(), new FakeGateway({ question_check: { status: "held" } }), new LoggingChainAdapter(), () => new Set());
    expect((await held.checkQuestion({ question: "Will the market close above 50?", kind: "market" })).status).toBe("held");
  });
});
