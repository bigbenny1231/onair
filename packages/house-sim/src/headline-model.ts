/**
 * P4-01 independence: a re-derivable headline model.
 *
 * A gateway signature only proves "signed by the key the operator named". The strongest check an outsider can run is to RE-DERIVE the move:
 * the committed config pins a local model by its Ollama manifest digest, fixes the prompt, the constrained output schema and greedy
 * decoding parameters (all below), and verify() asks the same pinned model (through `VerifyOptions.rederiveMove`) for every attested ply and
 * requires the identical move. Then the operator cannot choose a move: the only inputs are the position and the game's move list, both
 * replayed from the signed inputs, and the model is deterministic at temperature 0 with a fixed seed and a single thread.
 *
 * services/ai-gateway/src/headline-local.ts builds the SAME request; a shared test vector (HEADLINE_REQUEST_VECTOR) pins both copies.
 * Honest limit: greedy decoding is reproducible on the same Ollama build and CPU architecture (llama.cpp float order); a verifier on a
 * different build can see a mismatch, which verify() reports as a failure (fail closed), never as a pass.
 */
import { bytesToHex, sha256, utf8ToBytes } from "./bytes.ts";

export const HEADLINE_MODEL_PART = "gateway.headline.model";
export const HEADLINE_MODEL_IDS_PART = "gateway.headline.model-ids";
export const HEADLINE_MODE_LOCAL = "ollama-greedy/1";

export const HEADLINE_SYSTEM = [
  "You are playing the Engine Room headline chess game on Onair, live, against another AI model.",
  "Pick exactly one move from the list of legal moves for your side.",
  'Answer with JSON only: {"move": "<uci move copied from the list>"}.',
].join("\n");

/** Decoding parameters committed with the model: greedy, fixed seed, one thread (llama.cpp sums in a fixed order). */
export const HEADLINE_OPTIONS = { temperature: 0, top_k: 1, top_p: 1, seed: 0, num_ctx: 4096, num_predict: 24, num_thread: 1 } as const;

export interface HeadlineCtx {
  fen: string;
  side: "white" | "black";
  /** UCI moves of the game so far (the full list, replayed from the standard start to the FEN). */
  history: string[];
  /** Legal UCI moves at the FEN, any order (sorted here). */
  legal: string[];
}

/** Key-sorted JSON, so both packages hash the same bytes. */
export function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

export const headlineUser = (c: HeadlineCtx): string =>
  [`You play ${c.side}.`, `FEN: ${c.fen}`, `Moves so far: ${c.history.join(" ") || "(none)"}`, `Legal moves: ${[...c.legal].sort().join(" ")}`].join("\n");

/** The exact Ollama /api/chat body. keep_alive is not part of the committed request (it does not change the answer). */
export function headlineChatBody(model: string, c: HeadlineCtx): Record<string, unknown> {
  const legal = [...c.legal].sort();
  return {
    model,
    stream: false,
    messages: [
      { role: "system", content: HEADLINE_SYSTEM },
      { role: "user", content: headlineUser(c) },
    ],
    format: { type: "object", properties: { move: { type: "string", enum: legal } }, required: ["move"], additionalProperties: false },
    options: { ...HEADLINE_OPTIONS },
  };
}

/** Hash of everything but the model name and the position: prompt, schema shape and decoding parameters (committed in the part). */
export function headlineSpecHash(): string {
  return bytesToHex(sha256(utf8ToBytes(stableJson({ mode: HEADLINE_MODE_LOCAL, system: HEADLINE_SYSTEM, options: HEADLINE_OPTIONS, user: "v1: side, fen, history, sorted legal moves", format: "enum of the sorted legal moves" }))));
}

export const headlineModelId = (model: string, manifest: string): string => `ollama:${model}@sha256:${manifest.toLowerCase()}`;

export function headlineModelPartValue(model: string, manifest: string): string {
  return stableJson({ mode: HEADLINE_MODE_LOCAL, model, manifest: manifest.toLowerCase(), spec: headlineSpecHash() });
}

/** The committed local headline model, or null ("none", absent or not this verifier's request spec). */
export function parseHeadlineModelPart(v: string | undefined): { model: string; manifest: string } | null {
  if (!v || v === "none") return null;
  try {
    const o = JSON.parse(v) as Record<string, unknown>;
    if (o.mode !== HEADLINE_MODE_LOCAL || o.spec !== headlineSpecHash()) return null;
    if (typeof o.model !== "string" || !o.model || typeof o.manifest !== "string" || !/^[0-9a-f]{64}$/.test(o.manifest)) return null;
    return { model: o.model, manifest: o.manifest };
  } catch {
    return null;
  }
}

/** The ids a committed config accepts in an attestation (part value: comma separated). */
export const headlineModelIdsFromParts = (parts: { key: string; value: string }[]): string[] | null => {
  const p = parts.find((x) => x.key === HEADLINE_MODEL_IDS_PART);
  if (!p || p.value === "none" || !p.value) return null;
  return p.value.split(",").map((s) => s.trim()).filter(Boolean);
};

export interface RederiveCtx extends HeadlineCtx {
  model: string;
  manifest: string;
}

/** Asks the pinned model for the move at a position: the legal move it answers, or null when its answer is not legal. Throws when it cannot ask. */
export type RederiveFn = (ctx: RederiveCtx) => Promise<string | null>;

/**
 * A rederiver over a local Ollama (the verifier's own, not the operator's). It refuses to run when the model on that Ollama is not the
 * pinned manifest digest.
 */
export function ollamaRederiver(opts: { baseUrl: string; fetchImpl?: typeof fetch; timeoutMs?: number }): RederiveFn {
  const f = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const base = opts.baseUrl.replace(/\/+$/, "");
  const checked = new Set<string>();
  return async (ctx) => {
    const sig = AbortSignal.timeout(opts.timeoutMs ?? 120_000);
    const want = `${ctx.model}|${ctx.manifest}`;
    if (!checked.has(want)) {
      const tags = (await (await f(`${base}/api/tags`, { signal: sig })).json()) as { models?: { name?: string; model?: string; digest?: string }[] };
      const m = (tags.models ?? []).find((x) => x.name === ctx.model || x.model === ctx.model);
      if (!m || (m.digest ?? "").replace(/^sha256:/, "").toLowerCase() !== ctx.manifest.toLowerCase()) throw new Error(`the local Ollama does not hold ${ctx.model} at the committed manifest digest`);
      checked.add(want);
    }
    const res = await f(`${base}/api/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(headlineChatBody(ctx.model, ctx)), signal: sig });
    if (!res.ok) throw new Error(`ollama HTTP ${res.status}`);
    const j = (await res.json()) as { message?: { content?: string } };
    try {
      const move = (JSON.parse(j.message?.content ?? "") as { move?: unknown }).move;
      return typeof move === "string" && ctx.legal.includes(move) ? move : null;
    } catch {
      return null;
    }
  };
}

/** Shared test vector: sha256 of stableJson(headlineChatBody("m:1", ctx)) for this ctx. Pinned in both packages' tests. */
export const HEADLINE_REQUEST_VECTOR_CTX: HeadlineCtx = {
  fen: "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1",
  side: "black",
  history: ["e2e4"],
  legal: ["a7a6", "e7e5", "g8f6"],
};
