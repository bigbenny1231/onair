/**
 * Shared types for the Onair AI gateway.
 *
 * Every Onair AI job (chat moderation, host lines, coach picks, question checks, coin screening,
 * headline chess, vault reviews and verdicts) goes through one gateway. A job names a route in
 * config/routes.json; a route is an ordered chain of model aliases plus a deadline and a policy
 * for what happens when the monthly spend cap is reached.
 */

export type ProviderKind = "anthropic" | "ollama" | "gemini";

export type JobName =
  | "chat_moderation"
  | "host_lines"
  | "coach_pick"
  | "question_check"
  | "coin_screening"
  | "headline_chess"
  | "vault_review"
  | "verdict_moment"
  | "verdict_moment_second"
  | "verdict_feed_check";

export const JOB_NAMES: readonly JobName[] = [
  "chat_moderation",
  "host_lines",
  "coach_pick",
  "question_check",
  "coin_screening",
  "headline_chess",
  "vault_review",
  "verdict_moment",
  "verdict_moment_second",
  "verdict_feed_check",
];

/** Prices in US dollars per million tokens. */
export interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Some models bill more above a prompt size (Haiku 5.5: above 100K input tokens). */
  longContext?: { thresholdTokens: number; input: number; output: number };
}

export interface ModelSpec {
  alias: string;
  provider: ProviderKind;
  /** Provider model id, e.g. "claude-haiku-5-5", "gemma4:e2b". May come from an env var. */
  id: string | null;
  price: Price;
  /** Accepts image input. */
  vision: boolean;
}

export type Effort = "low" | "medium" | "high";

export type CapPolicy =
  /** Chat: keep the message hidden for human review. */
  | "hold"
  /** Host lines: read a template line. */
  | "template"
  /** Coaches: pick a card with deterministic scripted logic. */
  | "scripted"
  /** Headline chess: the engine plays both sides. */
  | "engine_only"
  /** Money moves: no approval without a review. */
  | "deny"
  /** Verdicts: no AI verdict, the staked panel decides. */
  | "panel";

export interface RouteStep {
  model: string;
  /** Per-attempt timeout. Local calls use 20 s; the job deadline still bounds every attempt. */
  timeoutMs?: number;
  effort?: Effort;
  /** "off" disables thinking (Haiku) or uses between_tools (Sonnet); "adaptive" leaves it on. */
  thinking?: "off" | "adaptive";
  maxTokens?: number;
  /**
   * Run this step only after an earlier step answered and asked to escalate (escalateWhen). A step
   * that merely failed (guard down, timeout) does not unlock it, so an outage cannot turn every
   * public chat line into a paid call.
   */
  onlyAfterEscalation?: boolean;
}

export interface EscalateRule {
  /** Output field to read, e.g. "verdict". */
  field: string;
  equals: string;
}

export interface JobRoute {
  steps: RouteStep[];
  /** Hard deadline for the whole job, all attempts included. */
  deadlineMs: number;
  onCap: CapPolicy;
  /** Move to the next step when the output matches (e.g. a "controversial" moderation result). */
  escalateWhen?: EscalateRule;
  /** The job moves money or settles a call; local models are refused by the config validator. */
  neverLocal?: boolean;
  /** Same-shape overrides used while judging week is on. */
  judgingWeek?: { steps: RouteStep[]; deadlineMs?: number };
}

/**
 * Partition of the monthly cap. Jobs in a group with maxShare < 1 may spend at most that share of
 * the cap, so public, cheap-to-trigger jobs can never use up what vault reviews and verdicts need.
 * The shares of the capped groups must add up to less than 1 (the rest is the protected floor).
 */
export interface BudgetsConfig {
  groups: Record<string, { jobs: JobName[]; maxShare: number }>;
  /** Paid (billed) calls one userId may cause per hour, per job. */
  perUserPaidPerHour?: Partial<Record<JobName, number>>;
  perCallerPaidPerHour?: Partial<Record<JobName, number>>;
  /** Worst-case dollar cost (the reservation) one paid call of a job may have; above it the step is capped (P4-09: 8 frames stay bounded). */
  perCallMaxUsd?: Partial<Record<JobName, number>>;
}

export interface RoutesConfig {
  version: number;
  monthlyCapUsd: number;
  budgets?: BudgetsConfig;
  judgingWeek: { start: string; end: string };
  models: Record<string, Omit<ModelSpec, "alias" | "id"> & { id?: string; idEnv?: string }>;
  jobs: Record<JobName, JobRoute>;
}

export interface ImageInput {
  mime: "image/jpeg" | "image/png" | "image/webp";
  /** Base64 bytes. */
  data: string;
}

/** What a provider is asked to do. Built by the gateway from the job's prompt and schema. */
export interface ProviderRequest {
  job: JobName;
  model: ModelSpec;
  system: string;
  /** Cache the system prompt (frozen prompts only). */
  cacheSystem: boolean;
  userText: string;
  images: ImageInput[];
  /** Wire schema (stripped of keywords providers reject); null means free text. */
  schema: Record<string, unknown> | null;
  maxTokens: number;
  effort?: Effort;
  thinking?: "off" | "adaptive";
  signal: AbortSignal;
  timeoutMs: number;
  /** Original job input, used by the dry-run stub only. */
  input: unknown;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface ProviderResult {
  /** Raw text the model produced (JSON text for structured jobs). */
  text: string;
  usage: Usage;
  /** Local models report generation speed. */
  tokensPerSecond?: number;
  stopReason?: string;
}

export interface Provider {
  readonly kind: ProviderKind;
  call(req: ProviderRequest): Promise<ProviderResult>;
}

export type AttemptOutcome =
  | "ok"
  | "escalated"
  | "timeout"
  | "error"
  | "invalid_output"
  | "refusal"
  | "capped"
  | "unconfigured";

export interface Attempt {
  model: string;
  provider: ProviderKind;
  outcome: AttemptOutcome;
  ms: number;
  costUsd: number;
  detail?: string;
}

export type RunStatus =
  /** A model answered. */
  | "ok"
  /** The cap (or every model failing) triggered the job's fallback policy. */
  | "held"
  | "template"
  | "scripted"
  | "engine_only"
  | "denied"
  | "panel"
  /** Every route failed and the job has no output to offer. */
  | "unavailable";

export interface RunResult {
  status: RunStatus;
  job: JobName;
  output: unknown;
  /** Alias of the model whose output is returned (null for a policy fallback). */
  model: string | null;
  provider: ProviderKind | null;
  capped: boolean;
  attempts: Attempt[];
  costUsd: number;
  latencyMs: number;
  dryRun: boolean;
  requestId: string;
  /** Set when the deterministic question screen (P4-09) or the chat pre-filter (P4-10) decided or shaped the answer. */
  screen?: { matches: string[]; reasons: string[] };
  /** Why a non-ok answer came back, sanitized and short: the last attempt's model, outcome and provider detail. */
  error?: string;
}

export interface LedgerEntry {
  ts: string;
  month: string;
  requestId: string;
  job: JobName;
  model: string;
  provider: ProviderKind;
  outcome: AttemptOutcome;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  /** Cost was not reported (aborted call) and the reservation was charged in full. */
  estimated: boolean;
  latencyMs: number;
  tokensPerSecond?: number;
  dryRun: boolean;
  /** A row in the file that stands for this many identical zero-cost calls of one minute (absent: 1). */
  count?: number;
}
