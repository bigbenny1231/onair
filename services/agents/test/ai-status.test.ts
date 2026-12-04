import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { HttpGatewayClient } from "../src/gateway-client.js";
import { LoggingChainAdapter } from "../src/chain/logging.js";
import { AgentKey } from "../src/keys.js";
import { createAgentsServer } from "../src/server.js";
import { ScreeningSwarm, type CoinSubmission } from "../src/screening/swarm.js";
import { sanitizeDetail } from "../src/sanitize.js";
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

class FailingAttestChain extends LoggingChainAdapter {
  attestScreening(): Promise<never> {
    return Promise.reject(new Error("rpc down for key sk-ant-abc123"));
  }
}

const AI_ERROR = "haiku-5-5 error: 400 invalid_request_error: model claude-x is not available";

describe("held reasons on screened coins", () => {
  it("a held AI check says why, from the gateway's error", async () => {
    const gw = new FakeGateway({ coin_screening: { status: "unavailable", error: AI_ERROR } });
    const r = await new ScreeningSwarm(AgentKey.generate(), gw, new LoggingChainAdapter(), () => new Set()).screenCoin(coin());
    expect(r.status).toBe("held");
    expect(r.heldReason).toBe(`AI check unavailable: ${AI_ERROR}`);
  });

  it("the reason never changes the result hash", async () => {
    const plain = new FakeGateway({ coin_screening: { status: "unavailable" } });
    const explained = new FakeGateway({ coin_screening: { status: "unavailable", error: AI_ERROR } });
    const a = await new ScreeningSwarm(AgentKey.generate(), plain, new LoggingChainAdapter(), () => new Set()).screenCoin(coin());
    const b = await new ScreeningSwarm(AgentKey.generate(), explained, new LoggingChainAdapter(), () => new Set()).screenCoin(coin());
    expect(a.heldReason).toBe("AI check unavailable: unavailable");
    expect(b.resultHash).toBe(a.resultHash);
  });

  it("a failed attestation is held with the on-chain error, sanitized", async () => {
    const gw = new FakeGateway({ coin_screening: { output: { pass: true, reasons: [], riskFlags: [] } } });
    const r = await new ScreeningSwarm(AgentKey.generate(), gw, new FailingAttestChain(), () => new Set()).screenCoin(coin());
    expect(r.status).toBe("held");
    expect(r.heldReason).toBe("on-chain attestation failed: rpc down for key [redacted]");
    expect(r.heldReason!.length).toBeLessThanOrEqual(160);
  });

  it("a metadata host that cannot be read holds the coin with its error", async () => {
    const gw = new FakeGateway({ coin_screening: { output: { pass: true, reasons: [], riskFlags: [] } } });
    const swarm = new ScreeningSwarm(AgentKey.generate(), gw, new LoggingChainAdapter(), () => new Set(), [], undefined, async () => {
      throw new Error("metadata host returned 404");
    });
    const r = await swarm.screenCoin(coin({ uri: "https://example.org/m.json" }));
    expect(r.status).toBe("held");
    expect(r.heldReason).toBe("metadata could not be screened: metadata host returned 404");
    expect(gw.calls).toHaveLength(0);
  });

  it("a passed coin carries no reason", async () => {
    const gw = new FakeGateway({ coin_screening: { output: { pass: true, reasons: [], riskFlags: [] } } });
    const r = await new ScreeningSwarm(AgentKey.generate(), gw, new LoggingChainAdapter(), () => new Set()).screenCoin(coin());
    expect(r.status).toBe("passed");
    expect(r.heldReason).toBeUndefined();
  });
});

describe("sanitize (agents)", () => {
  it("strips keys and bearer tokens and caps at the given length", () => {
    expect(sanitizeDetail("sk-ant-XYZ_1 and Bearer tok.en", 160)).toBe("[redacted] and Bearer [redacted]");
    expect(sanitizeDetail("word ".repeat(100), 160)).toHaveLength(160);
    // other key shapes and long token-like strings are redacted too
    expect(sanitizeDetail("gemini AIza" + "B".repeat(30) + " x-api-key: abc123 tok " + "q".repeat(48))).toBe("gemini [redacted] x-api-key: [redacted] tok [redacted]");
  });
});

describe("GET /studio/ai-status", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));
  const listen = async (aiStatus?: () => Promise<any>) => {
    server = createAgentsServer({} as any, null, undefined, { origins: ["https://app.example"], ...(aiStatus ? { aiStatus } : {}) });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  it("reports the gateway up with its key flag and last failure", async () => {
    const url = await listen(async () => ({
      providers: { anthropic: true, gemini: false },
      lastFailure: { job: "coin_screening", model: "haiku-5-5", outcome: "error", detail: "400 invalid_request_error: bad sk-ant-zzz", at: 5 },
      lastOkAt: 1234,
    }));
    const res = await fetch(`${url}/studio/ai-status`, { headers: { origin: "https://app.example" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://app.example");
    const body = (await res.json()) as any;
    expect(body).toEqual({ gateway: "up", anthropicKey: true, lastFailure: { job: "coin_screening", model: "haiku-5-5", outcome: "error", detail: "400 invalid_request_error: bad [redacted]", at: 5 }, lastOkAt: 1234 });
  });

  it("answers down when the gateway cannot be read, and answers the preflight", async () => {
    const url = await listen(async () => undefined);
    const body = (await (await fetch(`${url}/studio/ai-status`)).json()) as any;
    expect(body).toEqual({ gateway: "down", anthropicKey: false, lastFailure: null, lastOkAt: null });
    const pre = await fetch(`${url}/studio/ai-status`, { method: "OPTIONS", headers: { origin: "https://app.example" } });
    expect(pre.status).toBe(204);
    expect((await fetch(`${url}/studio/ai-status`, { method: "POST" })).status).toBe(405);
  });
});

describe("HttpGatewayClient reads the gateway", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

  it("health() returns the gateway's record, and run() carries its error", async () => {
    server = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/healthz") return res.end(JSON.stringify({ ok: true, providers: { anthropic: true, gemini: true }, lastFailure: { job: "coin_screening", model: "haiku-5-5", outcome: "refusal", detail: "Bearer abc.def", at: 9 }, lastOkAt: null }));
      res.end(JSON.stringify({ status: "held", output: null, model: null, capped: false, costUsd: 0, requestId: "r", dryRun: false, error: "haiku-5-5 error: 500 api_error: boom" }));
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const client = new HttpGatewayClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, null);
    expect(await client.health()).toEqual({ providers: { anthropic: true, gemini: true }, lastFailure: { job: "coin_screening", model: "haiku-5-5", outcome: "refusal", detail: "Bearer [redacted]", at: 9 }, lastOkAt: null });
    const r = await client.run("coin_screening", {});
    expect(r.error).toBe("haiku-5-5 error: 500 api_error: boom");
  });

  it("health() is undefined when the gateway is not reachable", async () => {
    const client = new HttpGatewayClient("http://127.0.0.1:1", null);
    expect(await client.health()).toBeUndefined();
  });
});

describe("AI spend in the public status", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

  it("health() reads the month's spend by job and drops malformed rows", async () => {
    server = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, providers: { anthropic: true, gemini: false }, lastFailure: null, lastOkAt: 1, month: "2026-12", capUsd: 5, spentUsd: 1.23456789, remainingUsd: 3.7, byJob: { coin_screening: { calls: 4, costUsd: 0.5 }, "bad job!": { calls: 1, costUsd: 1 }, coach: { calls: -1, costUsd: 1 }, chess: { calls: 2, costUsd: 0.7345 } } }));
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const h = await new HttpGatewayClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, "t").health();
    expect(h?.spend).toEqual({ month: "2026-12", capUsd: 5, spentUsd: 1.2346, remainingUsd: 3.7, byJob: { coin_screening: { calls: 4, costUsd: 0.5 }, chess: { calls: 2, costUsd: 0.7345 } } });
  });

  it("the public status carries the spend when the gateway reports it", async () => {
    const spend = { month: "2026-12", capUsd: 5, spentUsd: 1.2, remainingUsd: 3.8, byJob: { coin_screening: { calls: 4, costUsd: 0.5 } } };
    server = createAgentsServer({} as any, null, undefined, { origins: ["https://app.example"], aiStatus: async () => ({ providers: { anthropic: true, gemini: false }, lastFailure: null, lastOkAt: 1, spend }) });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const body = (await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/studio/ai-status`)).json()) as any;
    expect(body.spend).toEqual(spend);
  });
});
