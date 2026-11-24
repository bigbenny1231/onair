import Anthropic from "@anthropic-ai/sdk";
import type { Provider, ProviderRequest, ProviderResult } from "../types.js";

export class RefusalError extends Error {}

/** Build Messages API params for a gateway request. Pure, so tests can check the request shape. */
export function buildAnthropicParams(req: ProviderRequest): Anthropic.MessageCreateParamsNonStreaming {
  if (!req.model.id) throw new Error(`model ${req.model.alias} has no id`);
  const content: Anthropic.ContentBlockParam[] = [
    ...req.images.map(
      (img): Anthropic.ImageBlockParam => ({ type: "image", source: { type: "base64", media_type: img.mime, data: img.data } }),
    ),
    { type: "text", text: req.userText },
  ];
  const params: Anthropic.MessageCreateParamsNonStreaming = {
    model: req.model.id,
    max_tokens: req.maxTokens,
    // Frozen prompt first with a cache breakpoint; the volatile turn comes after it.
    system: [
      req.cacheSystem
        ? { type: "text", text: req.system, cache_control: { type: "ephemeral" } }
        : { type: "text", text: req.system },
    ],
    messages: [{ role: "user", content }],
  };
  const outputConfig: Anthropic.OutputConfig = {};
  if (req.effort) outputConfig.effort = req.effort;
  if (req.schema) outputConfig.format = { type: "json_schema", schema: req.schema };
  if (Object.keys(outputConfig).length) params.output_config = outputConfig;
  if (req.thinking === "off") {
    // Haiku 5.5 accepts disabled thinking at effort high or below; Sonnet 5.5 rejects "disabled"
    // and uses between_tools to keep thinking off.
    params.thinking = req.model.id.startsWith("claude-sonnet") ? { type: "between_tools" } : { type: "disabled" };
  } else if (req.thinking === "adaptive") {
    params.thinking = { type: "adaptive" };
  }
  return params;
}

export class AnthropicProvider implements Provider {
  readonly kind = "anthropic" as const;
  private client: Anthropic;

  /** apiKey comes from ANTHROPIC_API_KEY only; it is never logged. */
  constructor(apiKey: string, baseURL?: string) {
    this.client = new Anthropic({ apiKey, baseURL, maxRetries: 0 });
  }

  async call(req: ProviderRequest): Promise<ProviderResult> {
    const params = buildAnthropicParams(req);
    const msg = await this.client.messages.create(params, { signal: req.signal, timeout: req.timeoutMs, maxRetries: 0 });
    const usage = {
      inputTokens: msg.usage.input_tokens ?? 0,
      outputTokens: msg.usage.output_tokens ?? 0,
      cacheReadTokens: msg.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: msg.usage.cache_creation_input_tokens ?? 0,
    };
    if (msg.stop_reason === "refusal") {
      const err = new RefusalError("model declined the request");
      (err as any).usage = usage;
      throw err;
    }
    const text = msg.content
      .filter((b): b is Anthropic.TextBlock => b.type === "text")
      .map((b) => b.text)
      .join("");
    return { text, usage, stopReason: msg.stop_reason ?? undefined };
  }
}
