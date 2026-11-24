import type { Provider, ProviderRequest, ProviderResult } from "../types.js";

export interface OllamaOptions {
  baseUrl: string;
  /** Threads per request; matches the container's 2 vCPU cap. */
  numThread: number;
  /** How long each model stays loaded after a call, keyed by model id; default "30m". */
  keepAlive?: Record<string, string>;
}

/** Ollama /api/chat client. Local models cost $0; tokens per second are recorded in the ledger. */
export class OllamaProvider implements Provider {
  readonly kind = "ollama" as const;

  constructor(private readonly opts: OllamaOptions) {}

  async call(req: ProviderRequest): Promise<ProviderResult> {
    if (!req.model.id) throw new Error(`model ${req.model.alias} has no id`);
    const body: Record<string, unknown> = {
      model: req.model.id,
      stream: false,
      messages:
        // Qwen3Guard's chat template is the moderation prompt itself, so it gets the bare message.
        req.schema === null
          ? [{ role: "user", content: req.userText }]
          : [
              { role: "system", content: req.system },
              { role: "user", content: req.userText },
            ],
      options: { temperature: 0, num_predict: req.maxTokens, num_thread: this.opts.numThread },
      keep_alive: this.opts.keepAlive?.[req.model.id] ?? "30m",
    };
    if (req.schema) body.format = req.schema;
    const res = await fetch(`${this.opts.baseUrl.replace(/\/$/, "")}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: req.signal,
    });
    if (!res.ok) throw new Error(`ollama HTTP ${res.status}`);
    const j = (await res.json()) as {
      message?: { content?: string };
      prompt_eval_count?: number;
      eval_count?: number;
      eval_duration?: number;
      done_reason?: string;
    };
    const outputTokens = j.eval_count ?? 0;
    const tps = j.eval_duration && outputTokens ? outputTokens / (j.eval_duration / 1e9) : undefined;
    return {
      text: j.message?.content ?? "",
      usage: { inputTokens: j.prompt_eval_count ?? 0, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 },
      tokensPerSecond: tps,
      stopReason: j.done_reason,
    };
  }
}
