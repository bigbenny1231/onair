import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildFromEnv } from "../src/app.js";
import { JsonLogger } from "../src/log.js";
import { createGatewayServer } from "../src/server.js";
import { answer, coachInput, frame, makeGateway } from "./helpers.js";

const TOKEN = "test-gateway-token-123456";
let server: Server;
let url: string;
const logLines: string[] = [];

beforeAll(async () => {
  const logger = new JsonLogger([TOKEN], (l) => logLines.push(l));
  const { gateway } = buildFromEnv(
    { GATEWAY_DRY_RUN: "true", GATEWAY_LEDGER_PATH: "none", GATEWAY_TOKEN: TOKEN, GEMINI_VISION_MODEL: "gemini-dry" },
    logger,
  );
  server = createGatewayServer({ gateway, token: TOKEN, logger });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const run = async (job: string, input: unknown, token = TOKEN) => {
  const res = await fetch(`${url}/v1/run`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ job, input }),
  });
  return { status: res.status, body: (await res.json()) as any };
};

describe("dry-run gateway over HTTP (no API keys)", () => {
  it("requires the bearer token except on /healthz", async () => {
    expect((await run("coach_pick", coachInput, "wrong")).status).toBe(401);
    const h = await fetch(`${url}/healthz`);
    expect(await h.json()).toMatchObject({ ok: true, dryRun: true });
  });

  it("answers every job deterministically with schema-valid output", async () => {
    const jobs: [string, unknown][] = [
      ["chat_moderation", { text: "what a goal" }],
      ["host_lines", { packId: "p1", questionId: "q1", prompt: "Is the next city bigger than Denver?" }],
      ["coach_pick", coachInput],
      ["question_check", { question: "Goal in the next 30 s?", kind: "call" }],
      ["coin_screening", { mint: "Mint111", name: "Botball Fan", symbol: "BOTS", creator: "Creator111" }],
      ["headline_chess", { gameId: "g1", fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", side: "white", legalMoves: ["e4", "d4", "Nf3"] }],
      ["vault_review", { vault: { kind: "tempo", mode: "real" }, move: { action: "set_reserve_cap", amount: "1000" }, policy: {}, snapshot: {}, reasonCodes: ["utilization_high"] }],
      ["verdict_moment", { subject: "call1", question: "Did Blue score?", frames: [frame(1), frame(2)] }],
      ["verdict_moment_second", { subject: "call1", question: "Did Blue score?", frames: [frame(1), frame(2)] }],
      ["verdict_feed_check", { subject: "call2", feed: { home: 2, away: 1 }, frame: frame(3) }],
    ];
    for (const [job, input] of jobs) {
      const a = await run(job, input);
      const b = await run(job, input);
      expect(a.status, job).toBe(200);
      expect(a.body.status, job).toBe("ok");
      expect(a.body.dryRun).toBe(true);
      expect(a.body.output, job).toEqual(b.body.output);
    }
  });

  it("runs the moderation chain end to end: controversial goes to the second opinion", async () => {
    const r = await run("chat_moderation", { text: "this election talk again" });
    expect(r.body.attempts.map((a: any) => a.outcome)).toEqual(["escalated", "ok"]);
    expect(r.body.output.action).toBe("show");
    const bad = await run("chat_moderation", { text: "kys" });
    expect(bad.body.output.action).toBe("hide");
  });

  it("reports usage and a stable fingerprint", async () => {
    const u: any = await (await fetch(`${url}/v1/usage`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    expect(u).toMatchObject({ capUsd: 30 });
    expect(u.spentUsd).toBeGreaterThan(0);
    expect(u.spentUsd).toBeLessThan(0.1);
    const f1: any = await (await fetch(`${url}/v1/fingerprint`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    const f2: any = await (await fetch(`${url}/v1/fingerprint`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
    expect(f1.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(f1.hash).toBe(f2.hash);
    expect(f1.models["haiku-5-5"]).toBe("claude-haiku-5-5");
  });

  it("answers 400 for bad input and 404 for unknown jobs", async () => {
    expect((await run("coach_pick", { matchId: 3 })).status).toBe(400);
    expect((await run("nope", {})).status).toBe(404);
  });

  it("never writes the token to its logs", () => {
    expect(logLines.length).toBeGreaterThan(5);
    expect(logLines.join("\n")).not.toContain(TOKEN);
  });
});

describe("real Anthropic SDK request against a local fake API", () => {
  it("sends a valid Messages request, reads usage, and keeps the key out of logs", async () => {
    const KEY = "sk-ant-test-0000000000000000000000";
    const seen: any[] = [];
    const fake = createServer(async (req, res) => {
      let raw = "";
      for await (const c of req) raw += c;
      seen.push({ url: req.url, headers: req.headers, body: JSON.parse(raw) });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-haiku-5-5",
          content: [{ type: "text", text: JSON.stringify({ card: "press", reason: "Blue is tired." }) }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 120, output_tokens: 15, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 },
        }),
      );
    });
    await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
    const lines: string[] = [];
    try {
      const { gateway, ledger } = (() => {
        const built = buildFromEnv(
          {
            ANTHROPIC_API_KEY: KEY,
            ANTHROPIC_BASE_URL: `http://127.0.0.1:${(fake.address() as AddressInfo).port}`,
            GATEWAY_LEDGER_PATH: "none",
            OLLAMA_URL: "http://127.0.0.1:9",
          },
          new JsonLogger([KEY], (l) => lines.push(l)),
        );
        return { gateway: built.gateway, ledger: built.gateway.ledger };
      })();
      const r = await gateway.run("coach_pick", coachInput);
      expect(r).toMatchObject({ status: "ok", output: { card: "press" } });
      expect(seen[0].url).toBe("/v1/messages");
      expect(seen[0].headers["x-api-key"] ?? seen[0].headers.authorization).toContain(KEY);
      expect(seen[0].body).toMatchObject({
        model: "claude-haiku-5-5",
        thinking: { type: "disabled" },
        output_config: { effort: "low", format: { type: "json_schema" } },
      });
      expect(seen[0].body.system[0].cache_control).toEqual({ type: "ephemeral" });
      expect(ledger.spentUsd()).toBeCloseTo((120 * 0.1 + 15 * 0.5 + 900 * 0.01) / 1e6, 12);
      expect(lines.join("\n")).not.toContain(KEY);
    } finally {
      fake.close();
    }
  });
});

describe("per-caller tokens (OFFAI-14)", () => {
  it("a caller token runs only its jobs and reads nothing else", async () => {
    const { createGatewayServer, parseCallerTokens } = await import("../src/server.js");
    const { gateway } = makeGateway({ ollama: answer("Safety: Safe\nCategories: None") });
    const server = createGatewayServer({ gateway, token: "full-access-token-0123456789", callers: parseCallerTokens("relay:relay-token-0123456789:chat_moderation") });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    const post = (job: string, tok: string) => fetch(`${base}/v1/run`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tok}` }, body: JSON.stringify({ job, input: { text: "hi" } }) });
    expect((await post("chat_moderation", "relay-token-0123456789")).status).toBe(200);
    expect((await post("vault_review", "relay-token-0123456789")).status).toBe(403);
    expect((await fetch(`${base}/v1/usage`, { headers: { authorization: "Bearer relay-token-0123456789" } })).status).toBe(403);
    expect((await post("chat_moderation", "wrong-token-0123456789")).status).toBe(401);
    server.close();
  });
});
