import type { JobName } from "./types.js";

type Schema = Record<string, unknown>;

const str = (maxLength?: number): Schema => (maxLength ? { type: "string", maxLength } : { type: "string" });
const strArr = (maxItems: number, maxLength = 200): Schema => ({ type: "array", items: str(maxLength), maxItems });
const obj = (properties: Record<string, Schema>, required: string[] = Object.keys(properties)): Schema => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const freeObj: Schema = { type: "object" };
const image: Schema = obj({
  mime: { type: "string", enum: ["image/jpeg", "image/png", "image/webp"] },
  data: { type: "string", minLength: 4, maxLength: 4_000_000 },
  hash: { type: "string", pattern: "^[0-9a-f]{64}$" },
}, ["mime", "data"]);

const RISK_FLAGS_VAULT = [
  "exceeds_policy",
  "concentration",
  "stale_data",
  "dispute_open",
  "liquidity",
  "drawdown",
  "anomaly",
  "other",
];
const RISK_FLAGS_COIN = [
  "impersonation",
  "offensive",
  "misleading_claims",
  "securities_language",
  "adult",
  "violence",
  "spam",
  "other",
];
const RISK_FLAGS_QUESTION = ["ambiguous", "unresolvable", "subjective", "harmful", "insider_info", "too_long_window", "other"];

/**
 * P4-09: frames per verdict call. Creator-authored Grade M calls (a moment on a stream the creator picked) get more evidence than the 2 to 4 of
 * the first version: up to 8, 6 by default. The per-call cost cap (budgets.perCallMaxUsd) still bounds every call.
 */
export const VERDICT_FRAMES = { min: 2, max: 8, defaultCreatorGradeM: 6 } as const;

const verdictOut = obj({
  outcome: { type: "string", enum: ["yes", "no", "unclear"] },
  confidence: { type: "number", minimum: 0, maximum: 1 },
  reasons: strArr(5),
});

const verdictIn = obj(
  {
    subject: str(64),
    question: str(300),
    frames: { type: "array", items: image, minItems: VERDICT_FRAMES.min, maxItems: VERDICT_FRAMES.max },
    context: str(500),
  },
  ["subject", "question", "frames"],
);

export interface JobSchemas {
  input: Schema;
  output: Schema;
  /** Free-text jobs (Qwen3Guard) parse plain text instead of JSON on some providers. */
  textOnProviders?: ("ollama" | "anthropic" | "gemini")[];
}

export const SCHEMAS: Record<JobName, JobSchemas> = {
  chat_moderation: {
    input: obj({ text: { type: "string", minLength: 1, maxLength: 500 }, streamId: str(64), userId: str(64) }, ["text"]),
    output: obj({
      verdict: { type: "string", enum: ["safe", "unsafe", "controversial"] },
      categories: strArr(9, 60),
    }),
    textOnProviders: ["ollama"],
  },
  host_lines: {
    input: obj(
      {
        packId: str(64),
        questionId: str(64),
        prompt: { type: "string", minLength: 1, maxLength: 300 },
        higherLabel: str(80),
        lowerLabel: str(80),
        style: str(120),
      },
      ["packId", "questionId", "prompt"],
    ),
    output: obj({ intro: str(160), higher: str(160), lower: str(160) }),
  },
  coach_pick: {
    input: obj(
      {
        matchId: str(64),
        window: { type: "integer", minimum: 0 },
        team: { type: "string", enum: ["red", "blue"] },
        persona: str(300),
        cards: { type: "array", items: str(40), minItems: 2, maxItems: 8 },
        state: freeObj,
      },
      ["matchId", "window", "team", "persona", "cards", "state"],
    ),
    output: obj({ card: str(40), reason: str(90) }),
  },
  question_check: {
    input: obj(
      {
        question: { type: "string", minLength: 3, maxLength: 300 },
        kind: { type: "string", enum: ["call", "market", "holder_call"] },
        resolution: str(500),
        source: str(200),
        windowSeconds: { type: "integer", minimum: 1 },
      },
      ["question", "kind"],
    ),
    output: obj({
      pass: { type: "boolean" },
      reasons: strArr(5),
      riskFlags: { type: "array", items: { type: "string", enum: RISK_FLAGS_QUESTION }, maxItems: 7 },
      rewrite: { anyOf: [str(300), { type: "null" }] },
    }),
  },
  coin_screening: {
    input: obj(
      {
        mint: str(64),
        name: { type: "string", minLength: 1, maxLength: 64 },
        symbol: { type: "string", minLength: 1, maxLength: 16 },
        description: str(1000),
        creator: str(64),
        links: strArr(5, 200),
        /** What the coin will register with: the metadata URI, the JSON fetched from it (as text) and its image. */
        uri: str(200),
        metadata: str(4000),
        image: image,
        deterministic: freeObj,
      },
      ["mint", "name", "symbol", "creator"],
    ),
    output: obj({
      pass: { type: "boolean" },
      reasons: strArr(5),
      riskFlags: { type: "array", items: { type: "string", enum: RISK_FLAGS_COIN }, maxItems: 8 },
    }),
  },
  headline_chess: {
    input: obj(
      {
        gameId: str(64),
        fen: { type: "string", minLength: 10, maxLength: 100 },
        side: { type: "string", enum: ["white", "black"] },
        legalMoves: { type: "array", items: str(8), minItems: 0, maxItems: 256 },
        history: strArr(1000, 8),
      },
      // legalMoves, side and gameId are ignored: the gateway derives them from the FEN and the move list (P4-01).
      ["fen"],
    ),
    output: obj({ move: str(8), comment: str(80) }),
  },
  vault_review: {
    input: obj(
      {
        vault: obj({
          kind: { type: "string", enum: ["sentinel", "oracle", "tempo", "herald"] },
          mode: { type: "string", enum: ["play", "real"] },
        }),
        move: obj(
          {
            action: str(40),
            amount: { type: "string", pattern: "^[0-9]{1,20}$" },
            params: freeObj,
          },
          ["action", "amount"],
        ),
        policy: freeObj,
        snapshot: freeObj,
        reasonCodes: strArr(10, 60),
        metrics: freeObj,
      },
      ["vault", "move", "policy", "snapshot", "reasonCodes"],
    ),
    output: obj({
      approve: { type: "boolean" },
      reasons: { type: "array", items: str(200), minItems: 1, maxItems: 5 },
      riskFlags: { type: "array", items: { type: "string", enum: RISK_FLAGS_VAULT }, maxItems: 8 },
    }),
  },
  verdict_moment: { input: verdictIn, output: verdictOut },
  verdict_moment_second: { input: verdictIn, output: verdictOut },
  verdict_feed_check: {
    input: obj(
      {
        subject: str(64),
        feed: obj({ home: { type: "integer", minimum: 0 }, away: { type: "integer", minimum: 0 }, label: str(80) }, [
          "home",
          "away",
        ]),
        frame: image,
      },
      ["subject", "feed", "frame"],
    ),
    output: obj({
      scoreboard: {
        anyOf: [obj({ home: { type: "integer", minimum: 0 }, away: { type: "integer", minimum: 0 } }), { type: "null" }],
      },
      matchesFeed: { type: "boolean" },
      confidence: { type: "number", minimum: 0, maximum: 1 },
    }),
  },
};

/** Keywords some providers' structured-output modes reject. Local validation still enforces them. */
const STRIP = new Set(["minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems", "pattern"]);

/** The schema sent to a provider: the job schema without numeric and length constraints. */
export function toWireSchema(schema: Schema): Schema {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (STRIP.has(k)) continue;
        out[k] = walk(val);
      }
      return out;
    }
    return v;
  };
  return walk(schema) as Schema;
}

/**
 * Checks a JSON schema cannot express: the output must refer to the input's own options.
 * Gives an error message, or null when the output is acceptable.
 */
export function semanticCheck(job: JobName, input: any, output: any): string | null {
  if (job === "coach_pick" && !input.cards.includes(output.card)) return `card ${output.card} is not one of the offered cards`;
  if (job === "headline_chess" && !input.legalMoves.includes(output.move)) return `move ${output.move} is not legal`;
  // An approval may not carry any risk flag: a reviewer that names a concern has not cleared the move.
  if (job === "vault_review" && output.approve && output.riskFlags.length > 0) {
    return `approval contradicts risk flags: ${output.riskFlags.join(",")}`;
  }
  return null;
}
