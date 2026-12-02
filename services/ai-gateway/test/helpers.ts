import { parseConfig, loadConfig, type LoadedConfig } from "../src/config.js";
import { Gateway } from "../src/gateway.js";
import { Ledger } from "../src/ledger.js";
import { stubOutput } from "../src/providers/stub.js";
import type { Provider, ProviderKind, ProviderRequest, ProviderResult, RoutesConfig } from "../src/types.js";

export const realConfig = () => loadConfig(undefined, { GEMINI_VISION_MODEL: "gemini-test-vision" });

/** The shipped routes with every timeout and deadline scaled down so tests run fast. Judging week is forced off unless env says
 * otherwise, so the outcome never depends on the wall clock (routes.json switches headline chess to Sonnet for Dec 1-8 2026). */
export function fastConfig(scale = 0.01, env: Record<string, string> = { GEMINI_VISION_MODEL: "gemini-test-vision" }): LoadedConfig {
  const raw = structuredClone(realConfig().raw) as RoutesConfig;
  for (const route of Object.values(raw.jobs)) {
    route.deadlineMs = Math.max(20, Math.round(route.deadlineMs * scale));
    for (const s of route.steps) if (s.timeoutMs) s.timeoutMs = Math.max(10, Math.round(s.timeoutMs * scale));
  }
  return parseConfig(raw, { GATEWAY_JUDGING_WEEK: "off", ...env });
}

export type Handler = (req: ProviderRequest) => Promise<ProviderResult> | ProviderResult;

export class FakeProvider implements Provider {
  calls: ProviderRequest[] = [];
  constructor(
    readonly kind: ProviderKind,
    private handler: Handler,
  ) {}
  async call(req: ProviderRequest) {
    this.calls.push(req);
    return this.handler(req);
  }
}

export const usage = (inputTokens = 100, outputTokens = 20) => ({ inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 });

/** A provider that answers with the dry-run stub output after `delayMs`, honouring abort. */
export function slow(delayMs: number, text?: (req: ProviderRequest) => string): Handler {
  return (req) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        const out = text ? text(req) : JSON.stringify(stubOutput(req.job, req.input, req.model.provider));
        resolve({ text: out, usage: usage() });
      }, delayMs);
      req.signal.addEventListener("abort", () => {
        clearTimeout(t);
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      });
    });
}

export const answer = (obj: unknown, u = usage()): Handler => () => ({ text: typeof obj === "string" ? obj : JSON.stringify(obj), usage: u });

export function makeGateway(opts: {
  config?: LoadedConfig;
  anthropic?: Handler;
  ollama?: Handler;
  gemini?: Handler;
  capUsd?: number;
  now?: () => Date;
}) {
  const config = opts.config ?? fastConfig();
  const ledger = new Ledger(opts.capUsd ?? config.monthlyCapUsd, null, opts.now);
  const providers: Partial<Record<ProviderKind, FakeProvider>> = {};
  if (opts.anthropic) providers.anthropic = new FakeProvider("anthropic", opts.anthropic);
  if (opts.ollama) providers.ollama = new FakeProvider("ollama", opts.ollama);
  if (opts.gemini) providers.gemini = new FakeProvider("gemini", opts.gemini);
  const gateway = new Gateway({ config, ledger, providers, now: opts.now });
  return { gateway, ledger, providers };
}

export const coachInput = {
  matchId: "m1",
  window: 7,
  team: "red",
  persona: "Aggressive pressing coach",
  cards: ["press", "overload_left", "overload_right", "park_the_bus", "counter", "long_ball"],
  state: { score: { red: 1, blue: 2 }, clockS: 120 },
};

export const frame = (n: number) => ({ mime: "image/jpeg" as const, data: Buffer.from(`frame-${n}`).toString("base64") });
