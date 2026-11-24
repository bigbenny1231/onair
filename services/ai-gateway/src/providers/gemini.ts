import type { Provider, ProviderRequest, ProviderResult } from "../types.js";

export interface GeminiOptions {
  /** From GEMINI_API_KEY only; sent in a header, never in the URL, never logged. */
  apiKey: string;
  baseUrl?: string;
}

/** Build a generateContent body. Pure, so tests can check the request shape. */
export function buildGeminiBody(req: ProviderRequest): Record<string, unknown> {
  const parts: Record<string, unknown>[] = [
    ...req.images.map((img) => ({ inline_data: { mime_type: img.mime, data: img.data } })),
    { text: req.userText },
  ];
  const generationConfig: Record<string, unknown> = { maxOutputTokens: req.maxTokens, temperature: 0 };
  if (req.schema) {
    generationConfig.responseMimeType = "application/json";
    generationConfig.responseJsonSchema = req.schema;
  }
  return {
    systemInstruction: { parts: [{ text: req.system }] },
    contents: [{ role: "user", parts }],
    generationConfig,
  };
}

/** Gemini adapter for the second vision model on grade M verdicts (model id from GEMINI_VISION_MODEL). */
export class GeminiProvider implements Provider {
  readonly kind = "gemini" as const;

  constructor(private readonly opts: GeminiOptions) {}

  async call(req: ProviderRequest): Promise<ProviderResult> {
    if (!req.model.id) throw new Error(`model ${req.model.alias} has no id (set GEMINI_VISION_MODEL)`);
    const base = (this.opts.baseUrl ?? "https://generativelanguage.googleapis.com").replace(/\/$/, "");
    const res = await fetch(`${base}/v1beta/models/${encodeURIComponent(req.model.id)}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": this.opts.apiKey },
      body: JSON.stringify(buildGeminiBody(req)),
      signal: req.signal,
    });
    if (!res.ok) throw new Error(`gemini HTTP ${res.status}`);
    const j = (await res.json()) as {
      candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        thoughtsTokenCount?: number;
        cachedContentTokenCount?: number;
      };
    };
    const cand = j.candidates?.[0];
    const text = (cand?.content?.parts ?? []).map((p) => p.text ?? "").join("");
    const u = j.usageMetadata ?? {};
    const cached = u.cachedContentTokenCount ?? 0;
    return {
      text,
      usage: {
        inputTokens: Math.max(0, (u.promptTokenCount ?? 0) - cached),
        outputTokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
        cacheReadTokens: cached,
        cacheWriteTokens: 0,
      },
      stopReason: cand?.finishReason,
    };
  }
}
