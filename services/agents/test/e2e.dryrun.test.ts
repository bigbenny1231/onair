import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// The real gateway, in process, in keyless dry-run mode.
import { buildFromEnv } from "../../ai-gateway/src/app.js";
import { silentLogger as gatewaySilent } from "../../ai-gateway/src/log.js";
import { createGatewayServer } from "../../ai-gateway/src/server.js";
import { rationaleHash } from "../src/canonical.js";
import { verifyIntent } from "../src/chain/adapter.js";
import { LoggingChainAdapter } from "../src/chain/logging.js";
import { HttpGatewayClient } from "../src/gateway-client.js";
import { defaultPolicies } from "../src/policies.js";
import { loadKeys, Runner } from "../src/runner.js";
import { createAgentsServer } from "../src/server.js";
import { frame } from "./helpers.js";

const GW_TOKEN = "gw-test-token-0123456789";
const AG_TOKEN = "agents-test-token-0123456789";
let gwServer: Server;
let agServer: Server;
let agUrl = "";
let gwUrl = "";
const chain = new LoggingChainAdapter();
let runner: Runner;

const listen = (s: Server) => new Promise<string>((r) => s.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));
const post = async (evt: unknown) => {
  const res = await fetch(`${agUrl}/events`, { method: "POST", headers: { authorization: `Bearer ${AG_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(evt) });
  return { status: res.status, body: (await res.json()) as any };
};
const get = async (path: string) => (await fetch(`${agUrl}${path}`, { headers: { authorization: `Bearer ${AG_TOKEN}` } })).json() as Promise<any>;

beforeAll(async () => {
  const { gateway } = buildFromEnv(
    { GATEWAY_DRY_RUN: "true", GATEWAY_LEDGER_PATH: "none", GATEWAY_TOKEN: GW_TOKEN, GEMINI_VISION_MODEL: "dry-gemini-vision", GATEWAY_JUDGING_WEEK: "off" },
    gatewaySilent,
  );
  gwServer = createGatewayServer({ gateway, token: GW_TOKEN, logger: gatewaySilent });
  gwUrl = await listen(gwServer);
  runner = new Runner({ gateway: new HttpGatewayClient(gwUrl, GW_TOKEN), chain, keys: loadKeys(undefined, true), policies: defaultPolicies() });
  agServer = createAgentsServer(runner, AG_TOKEN);
  agUrl = await listen(agServer);
});
afterAll(() => {
  agServer?.close();
  gwServer?.close();
});

const nowIso = () => new Date().toISOString();

describe("dry run end to end: agents -> gateway (stub providers) -> logging chain", () => {
  it("refuses events without the token", async () => {
    expect((await fetch(`${agUrl}/events`, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await post({ type: "nope" })).status).toBe(400);
  });

  it("Sentinel seeds a call at once", async () => {
    await post({ type: "vault_snapshot", snapshot: { kind: "sentinel", mode: "play", slot: 10, takenAt: nowIso(), free: "80000000000", reserved: "10000000000", outstanding: "10000000000", paused: false, drawdownBps: 0, disputesOpen: 0 } });
    const r = await post({ type: "call_opened", mode: "play", callId: "call-1", streamId: "botball", locksAt: Date.now() + 15_000 });
    expect(r.body).toMatchObject({ status: "seeded", amountPerSide: "50000000" });
    expect(chain.of("seedCall").at(-1)!.args).toMatchObject({ callId: "call-1" });
  });

  it("Oracle proposes, the gateway reviews, and the approve carries the rationale hash", async () => {
    const r = await post({
      type: "vault_snapshot",
      snapshot: { kind: "oracle", mode: "play", slot: 11, takenAt: nowIso(), free: "80000000000", reserved: "10000000000", outstanding: "10000000000", paused: false, drawdownBps: 0, disputesOpen: 0 },
      context: { markets: [{ marketId: "BOTS-SET-7", depth: "1000000000", secondsToEnd: 3600, resolved: false }] },
    });
    expect(r.status).toBe(200);
    const [rec] = r.body;
    expect(rec.decision).toBe("executed");
    expect(rec.rationale.review).toMatchObject({ approve: true, model: "sonnet-5-5" });
    const approve = chain.of("approveMove").at(-1)!;
    expect((approve.args as any).rationaleHash).toBe(rec.rationaleHash);
    // The service sends the rationale as canonical JSON; hashing it again reproduces the on-chain hash.
    expect(rationaleHash(rec.rationale).hex).toBe(rec.rationaleHash);
    expect(verifyIntent(approve.intent, "approveMove", approve.args)).toBe(true);
    const signers = await get("/signers");
    expect(approve.intent.signer).toBe(signers.oracle);
    expect((await get("/log")).map((d: any) => d.rationaleHash)).toContain(rec.rationaleHash);
  });

  it("screens a coin: clean passes and is attested, a flagged one fails", async () => {
    const base = { creator: "Creator11111111111111111111111111111111111", creatorBonded: true, creatorExcluded: false, links: ["https://example.org"] };
    const ok = await post({ type: "coin_created", coin: { ...base, mint: "MintA", name: "Robo Rally", symbol: "RALLY", description: "Fan coin." } });
    expect(ok.body).toMatchObject({ status: "passed", model: { status: "ok", pass: true } });
    const bad = await post({ type: "coin_created", coin: { ...base, mint: "MintB", name: "Real Nike Coin", symbol: "NIKE", description: "The official one." } });
    expect(bad.body).toMatchObject({ status: "failed", model: { pass: false, riskFlags: ["impersonation"] } });
    const dup = await post({ type: "coin_created", coin: { ...base, creator: "Creator22222222222222222222222222222222222", mint: "MintC", name: "Rally Two", symbol: "RALLY" } });
    expect(dup.body.status).toBe("failed");
    expect(chain.of("attestScreening").map((x) => (x.args as any).passed)).toEqual([true, false, false]);
  });

  it("grade M: agreement posts the AI verdict; a disagreement goes to the panel", async () => {
    const frames = [frame("m1"), frame("m2")];
    const a = await post({ type: "verdict_requested", grade: "M", subject: "call:7", question: "Did Red score?", frames });
    expect(a.body.route).toBe("ai_verdict");
    expect(chain.of("postAiVerdict").at(-1)!.args).toMatchObject({ subject: "call:7", rationaleHash: a.body.rationaleHash });
    const d = await post({ type: "verdict_requested", grade: "M", subject: "call:8", question: "Did Red score?", frames, context: "dryrun:disagree" });
    expect(d.body).toMatchObject({ route: "panel", reason: "outcome_mismatch" });
  });

  it("grade F: a feed that matches the scoreboard is confirmed; a mismatch drops to grade M", async () => {
    const c = await post({ type: "verdict_requested", grade: "F", subject: "match:1", feed: { home: 1, away: 0 }, frame: frame("board") });
    expect(c.body).toMatchObject({ grade: "F", crossCheck: "confirmed" });
    const m = await post({ type: "verdict_requested", grade: "F", subject: "match:2", feed: { home: 1, away: 0, label: "dryrun:mismatch" }, frame: frame("board"), moment: { question: "Did Home score?", frames: [frame("a"), frame("b")] } });
    expect(m.body).toMatchObject({ grade: "M", crossCheck: "mismatch", moment: { route: "ai_verdict" } });
  });

  it("checks a question", async () => {
    const q = await post({ type: "question_submitted", question: { question: "Will Blue score in the next 30 seconds?", kind: "call", windowSeconds: 30 } });
    expect(q.body.status).toBe("passed");
  });

  it("pre-generates host lines on pack commit and serves them instantly", async () => {
    const r = await post({ type: "pack_committed", pack: { packId: "p9", root: "cd".repeat(32), questions: [{ id: "q1", prompt: "Is Mount Everest over 8,000 m?" }] } });
    expect(r.body).toEqual({ accepted: true, packId: "p9", questions: 1 });
    for (let i = 0; i < 50 && (await get("/host/p9/q1/higher")).source !== "model"; i++) await new Promise((x) => setTimeout(x, 10));
    expect(await get("/host/p9/q1/higher")).toEqual({ source: "model", text: "Higher! The number climbed. Great read if you called it." });
    expect((await get("/host/p9/q1/intro")).text).toContain("Mount Everest");
  });

  it("the gateway recorded the spend against the cap", async () => {
    const usage = (await (await fetch(`${gwUrl}/v1/usage`, { headers: { authorization: `Bearer ${GW_TOKEN}` } })).json()) as any;
    expect(usage.capUsd).toBe(30);
    expect(usage.spentUsd).toBeGreaterThan(0);
    expect(usage.spentUsd).toBeLessThan(1);
  });
});
