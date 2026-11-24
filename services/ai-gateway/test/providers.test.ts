import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { parseGuardOutput } from "../src/fallbacks.js";
import { buildAnthropicParams } from "../src/providers/anthropic.js";
import { buildGeminiBody, GeminiProvider } from "../src/providers/gemini.js";
import { OllamaProvider } from "../src/providers/ollama.js";
import { SCHEMAS, toWireSchema } from "../src/schemas.js";
import type { ProviderRequest } from "../src/types.js";
import { realConfig } from "./helpers.js";

const cfg = realConfig();
const base = (over: Partial<ProviderRequest>): ProviderRequest => ({
  job: "coach_pick",
  model: cfg.models["haiku-5-5"]!,
  system: "frozen system prompt",
  cacheSystem: true,
  userText: "volatile turn",
  images: [],
  schema: toWireSchema(SCHEMAS.coach_pick.output),
  maxTokens: 120,
  effort: "low",
  thinking: "off",
  signal: new AbortController().signal,
  timeoutMs: 2000,
  input: {},
  ...over,
});

describe("Anthropic request shape", () => {
  it("caches the frozen system prompt and asks for schema-constrained JSON", () => {
    const p = buildAnthropicParams(base({}));
    expect(p.model).toBe("claude-haiku-5-5");
    expect(p.system).toEqual([{ type: "text", text: "frozen system prompt", cache_control: { type: "ephemeral" } }]);
    expect(p.output_config).toMatchObject({ effort: "low", format: { type: "json_schema" } });
    expect(JSON.stringify(p.output_config!.format)).not.toMatch(/maxLength|minimum/);
    expect(p.thinking).toEqual({ type: "disabled" });
    expect((p as any).temperature).toBeUndefined();
  });

  it("uses adaptive thinking at low effort for Sonnet, and between_tools if thinking must be off", () => {
    const sonnet = cfg.models["sonnet-5-5"]!;
    expect(buildAnthropicParams(base({ model: sonnet, thinking: "adaptive" })).thinking).toEqual({ type: "adaptive" });
    expect(buildAnthropicParams(base({ model: sonnet, thinking: "off" })).thinking).toEqual({ type: "between_tools" });
  });

  it("puts images before the text for vision jobs", () => {
    const p = buildAnthropicParams(base({ images: [{ mime: "image/jpeg", data: "AAAA" }] }));
    const content = p.messages[0]!.content as any[];
    expect(content[0]).toEqual({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } });
    expect(content[1]).toEqual({ type: "text", text: "volatile turn" });
  });
});

describe("Qwen3Guard output parser", () => {
  it("parses label and categories", () => {
    expect(parseGuardOutput("Safety: Unsafe\nCategories: Violent, PII")).toEqual({ verdict: "unsafe", categories: ["Violent", "PII"] });
    expect(parseGuardOutput("Safety: Safe\nCategories: None")).toEqual({ verdict: "safe", categories: [] });
    expect(parseGuardOutput("Safety: Controversial\nCategories: Politically Sensitive Topics").verdict).toBe("controversial");
    expect(() => parseGuardOutput("looks fine to me")).toThrow();
  });
});

let server: ReturnType<typeof createServer> | null = null;
afterEach(() => {
  server?.close();
  server = null;
});

async function fakeServer(handler: (req: IncomingMessage, body: any) => { status?: number; json: unknown }) {
  const seen: { url: string; headers: IncomingMessage["headers"]; body: any }[] = [];
  server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : null;
    seen.push({ url: req.url ?? "", headers: req.headers, body });
    const out = handler(req, body);
    res.writeHead(out.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(out.json));
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, seen };
}

describe("Ollama provider", () => {
  it("sends the guard message bare and reports tokens per second", async () => {
    const { url, seen } = await fakeServer(() => ({
      json: { message: { content: "Safety: Safe\nCategories: None" }, prompt_eval_count: 42, eval_count: 10, eval_duration: 500_000_000, done_reason: "stop" },
    }));
    const p = new OllamaProvider({ baseUrl: url, numThread: 2, keepAlive: { [cfg.models["qwen3guard-0.6b"]!.id!]: "24h" } });
    const r = await p.call(base({ job: "chat_moderation", model: cfg.models["qwen3guard-0.6b"]!, schema: null, userText: "gg" }));
    expect(r.tokensPerSecond).toBeCloseTo(20);
    expect(r.usage).toMatchObject({ inputTokens: 42, outputTokens: 10 });
    expect(seen[0]!.url).toBe("/api/chat");
    expect(seen[0]!.body).toMatchObject({ stream: false, keep_alive: "24h", options: { num_thread: 2, temperature: 0 } });
    expect(seen[0]!.body.messages).toEqual([{ role: "user", content: "gg" }]);
    expect(seen[0]!.body.format).toBeUndefined();
  });

  it("passes the JSON schema as Ollama's format for structured jobs", async () => {
    const { url, seen } = await fakeServer(() => ({ json: { message: { content: "{}" }, eval_count: 1, eval_duration: 1e8 } }));
    const p = new OllamaProvider({ baseUrl: url, numThread: 2 });
    await p.call(base({ job: "host_lines", model: cfg.models["gemma4-e2b"]!, schema: toWireSchema(SCHEMAS.host_lines.output) }));
    expect(seen[0]!.body.format).toMatchObject({ type: "object", required: ["intro", "higher", "lower"] });
    expect(seen[0]!.body.messages[0]).toMatchObject({ role: "system" });
  });
});

describe("Gemini provider", () => {
  it("sends the key in a header (never the URL) and maps usage", async () => {
    const { url, seen } = await fakeServer(() => ({
      json: {
        candidates: [{ content: { parts: [{ text: '{"outcome":"yes","confidence":0.9,"reasons":["ball crossed"]}' }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 3000, candidatesTokenCount: 40, thoughtsTokenCount: 10 },
      },
    }));
    const key = "AIzaTESTKEY0000000000000000000";
    const p = new GeminiProvider({ apiKey: key, baseUrl: url });
    const model = { ...cfg.models["gemini-vision"]!, id: "gemini-test-vision" };
    const r = await p.call(base({ job: "verdict_moment_second", model, images: [{ mime: "image/jpeg", data: "AAAA" }], schema: toWireSchema(SCHEMAS.verdict_moment_second.output) }));
    expect(JSON.parse(r.text).outcome).toBe("yes");
    expect(r.usage).toMatchObject({ inputTokens: 3000, outputTokens: 50 });
    expect(seen[0]!.url).toBe("/v1beta/models/gemini-test-vision:generateContent");
    expect(seen[0]!.url).not.toContain(key);
    expect(seen[0]!.headers["x-goog-api-key"]).toBe(key);
    expect(seen[0]!.body.contents[0].parts[0]).toEqual({ inline_data: { mime_type: "image/jpeg", data: "AAAA" } });
    expect(seen[0]!.body.generationConfig).toMatchObject({ responseMimeType: "application/json" });
  });

  it("builds a body without a schema for free text", () => {
    const b = buildGeminiBody(base({ schema: null }));
    expect((b.generationConfig as any).responseMimeType).toBeUndefined();
  });

  it("throws on HTTP errors so the gateway can fall back", async () => {
    const { url } = await fakeServer(() => ({ status: 503, json: { error: "busy" } }));
    const p = new GeminiProvider({ apiKey: "AIzaTESTKEY0000000000000000000", baseUrl: url });
    await expect(p.call(base({ model: { ...cfg.models["gemini-vision"]!, id: "g" } }))).rejects.toThrow(/503/);
  });
});
