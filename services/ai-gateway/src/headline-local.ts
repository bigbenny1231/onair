import { canonicalJson, sha256Hex } from "./canonical.js";
import type { Position } from "./headline.js";

/**
 * P4-01 independence: the re-derivable headline model. Mirror of packages/house-sim/src/headline-model.ts (a shared test vector pins both
 * request bodies): a local Ollama model pinned by its manifest digest, a fixed prompt, a schema that only admits the legal moves and
 * greedy decoding with a fixed seed. Anyone with the same model can re-derive every move, so the operator chooses nothing.
 */
export const HEADLINE_MODE_LOCAL = "ollama-greedy/1";

export const HEADLINE_SYSTEM = [
  "You are playing the Engine Room headline chess game on Onair, live, against another AI model.",
  "Pick exactly one move from the list of legal moves for your side.",
  'Answer with JSON only: {"move": "<uci move copied from the list>"}.',
].join("\n");

export const HEADLINE_OPTIONS = { temperature: 0, top_k: 1, top_p: 1, seed: 0, num_ctx: 4096, num_predict: 24, num_thread: 1 } as const;

/** The fixed local timeout (committed through the fingerprint); the caller never chooses it. */
export const LOCAL_TIMEOUT_MS = 30_000;

export function stableJson(v: unknown): string {
  return canonicalJson(v);
}

export function headlineChatBody(model: string, c: { fen: string; side: "white" | "black"; history: string[]; legal: string[] }): Record<string, unknown> {
  const legal = [...c.legal].sort();
  return {
    model,
    stream: false,
    messages: [
      { role: "system", content: HEADLINE_SYSTEM },
      { role: "user", content: [`You play ${c.side}.`, `FEN: ${c.fen}`, `Moves so far: ${c.history.join(" ") || "(none)"}`, `Legal moves: ${legal.join(" ")}`].join("\n") },
    ],
    format: { type: "object", properties: { move: { type: "string", enum: legal } }, required: ["move"], additionalProperties: false },
    options: { ...HEADLINE_OPTIONS },
  };
}

export function headlineSpecHash(): string {
  return sha256Hex(canonicalJson({ mode: HEADLINE_MODE_LOCAL, system: HEADLINE_SYSTEM, options: HEADLINE_OPTIONS, user: "v1: side, fen, history, sorted legal moves", format: "enum of the sorted legal moves" }));
}

export const headlineModelId = (model: string, manifest: string): string => `ollama:${model}@sha256:${manifest.toLowerCase()}`;

/** The config part value the house commits (`gateway.headline.model`). */
export const headlineModelPartValue = (model: string, manifest: string): string => canonicalJson({ mode: HEADLINE_MODE_LOCAL, model, manifest: manifest.toLowerCase(), spec: headlineSpecHash() });

export class LocalModelError extends Error {}

export interface LocalHeadlineOptions {
  baseUrl: string;
  model: string;
  /** The Ollama manifest digest (64 hex, as /api/tags reports it) the model must have, every time. */
  manifest: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** How long a matching /api/tags answer is trusted, ms (default 15000). */
  recheckMs?: number;
}

export class LocalHeadline {
  readonly modelId: string;
  private checkedAt = 0;

  constructor(private readonly o: LocalHeadlineOptions) {
    if (!/^[0-9a-fA-F]{64}$/.test(o.manifest)) throw new LocalModelError("the headline model needs a 64-hex manifest digest (run deploy/ollama/pin.sh)");
    this.modelId = headlineModelId(o.model, o.manifest);
  }

  get model(): string {
    return this.o.model;
  }
  get manifest(): string {
    return this.o.manifest.toLowerCase();
  }
  partValue(): string {
    return headlineModelPartValue(this.o.model, this.o.manifest);
  }

  /** Fail closed: the model on this Ollama must have exactly the pinned manifest digest. */
  private async checkPin(f: typeof fetch, base: string, signal: AbortSignal): Promise<void> {
    if (Date.now() - this.checkedAt < (this.o.recheckMs ?? 15_000)) return;
    const res = await f(`${base}/api/tags`, { signal });
    if (!res.ok) throw new LocalModelError(`ollama HTTP ${res.status}`);
    const tags = (await res.json()) as { models?: { name?: string; model?: string; digest?: string }[] };
    const m = (tags.models ?? []).find((x) => x.name === this.o.model || x.model === this.o.model);
    if (!m || (m.digest ?? "").replace(/^sha256:/, "").toLowerCase() !== this.manifest) {
      this.checkedAt = 0;
      throw new LocalModelError(`the local model ${this.o.model} is not at the pinned manifest digest`);
    }
    this.checkedAt = Date.now();
  }

  /** The model's legal move, or null when its answer is not a legal move. Throws on any outage or mismatch (nothing is signed then). */
  async move(pos: Position): Promise<string | null> {
    const f = this.o.fetchImpl ?? globalThis.fetch;
    const base = this.o.baseUrl.replace(/\/+$/, "");
    const signal = AbortSignal.timeout(this.o.timeoutMs ?? LOCAL_TIMEOUT_MS);
    try {
      await this.checkPin(f, base, signal);
      const res = await f(`${base}/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...headlineChatBody(this.o.model, pos), keep_alive: "30m" }), signal });
      if (!res.ok) throw new LocalModelError(`ollama HTTP ${res.status}`);
      const j = (await res.json()) as { message?: { content?: string } };
      try {
        const move = (JSON.parse(j.message?.content ?? "") as { move?: unknown }).move;
        return typeof move === "string" && pos.legal.includes(move) ? move : null;
      } catch {
        return null;
      }
    } catch (e) {
      if (e instanceof LocalModelError) throw e;
      throw new LocalModelError(e instanceof Error ? e.message : "local model unavailable");
    }
  }
}
