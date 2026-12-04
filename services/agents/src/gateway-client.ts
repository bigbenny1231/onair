/**
 * Client for the Onair AI gateway (services/ai-gateway). It never throws for availability: a
 * network failure comes back as status "unavailable" so every caller fails closed (no approval,
 * no attestation, no AI verdict) instead of crashing.
 */
import { sanitizeDetail } from "./sanitize.js";

export type GatewayStatus = "ok" | "held" | "template" | "scripted" | "engine_only" | "denied" | "panel" | "unavailable";

export interface GatewayResult<T> {
  status: GatewayStatus;
  output: T | null;
  model: string | null;
  capped: boolean;
  costUsd: number;
  requestId: string | null;
  /** The gateway answered with canned dry-run stub output: never act on it with a real chain adapter. */
  dryRun?: boolean;
  error?: string;
}

/** The gateway's own /healthz as the agents read it: which keys it has, its last failed model attempt and its last ok answer. */
export interface GatewayHealth {
  providers: { anthropic: boolean; gemini: boolean };
  lastFailure: { job: string; model: string; outcome: string; detail: string; at: number } | null;
  lastOkAt: number | null;
  /** This month's AI spend against the cap (USD), by gateway job; undefined when the gateway does not report it. */
  spend?: { month: string; capUsd: number; spentUsd: number; remainingUsd: number; byJob: Record<string, { calls: number; costUsd: number }> };
}

export interface AiGateway {
  run<T>(job: string, input: unknown, opts?: { deadlineMs?: number; requestId?: string }): Promise<GatewayResult<T>>;
  /** GET /healthz of the gateway (sanitized). Undefined when the gateway cannot be reached. */
  health?(): Promise<GatewayHealth | undefined>;
  /** GET /v1/limits: the verdict frame bounds (min, max and the creator Grade M default). Undefined when the gateway cannot say. */
  limits?(): Promise<VerdictFrameLimits | undefined>;
  /** POST /v1/question_screen: the deterministic grader-phrase and injection screen (no model, free). Undefined when unreachable. */
  questionScreen?(question: string, context?: string): Promise<QuestionScreenResult | undefined>;
}

export interface VerdictFrameLimits { min: number; max: number; defaultCreatorGradeM: number }
export interface QuestionScreenResult { pass: boolean; reasons: string[]; matches?: unknown[] }

/** The limits used when the gateway cannot be asked: the values of ai-gateway's VERDICT_FRAMES. */
export const DEFAULT_FRAME_LIMITS: VerdictFrameLimits = { min: 2, max: 8, defaultCreatorGradeM: 6 };

export class HttpGatewayClient implements AiGateway {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string | null,
    /** Extra time over the job deadline before the HTTP call itself is abandoned. */
    private readonly slackMs = 2000,
    private readonly defaultTimeoutMs = 60_000,
  ) {}

  private async getJson(path: string, init?: RequestInit): Promise<any | undefined> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 5000);
    try {
      const res = await fetch(`${this.baseUrl.replace(/\/$/, "")}${path}`, {
        ...init,
        headers: { "content-type": "application/json", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
        signal: ctl.signal,
      });
      if (!res.ok) return undefined;
      return await res.json();
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  async health(): Promise<GatewayHealth | undefined> {
    const b = await this.getJson("/healthz");
    if (!b || b.ok !== true) return undefined;
    const f = b.lastFailure && typeof b.lastFailure === "object" ? b.lastFailure : null;
    return {
      providers: { anthropic: b.providers?.anthropic === true, gemini: b.providers?.gemini === true },
      lastFailure: f ? { job: sanitizeDetail(f.job, 60), model: sanitizeDetail(f.model, 60), outcome: sanitizeDetail(f.outcome, 30), detail: sanitizeDetail(f.detail), at: Number(f.at) || 0 } : null,
      lastOkAt: typeof b.lastOkAt === "number" ? b.lastOkAt : null,
      ...(spendOf(b) ? { spend: spendOf(b) } : {}),
    };
  }

  async limits(): Promise<VerdictFrameLimits | undefined> {
    const b = await this.getJson("/v1/limits");
    const v = b?.verdictFrames;
    if (!v || ![v.min, v.max, v.defaultCreatorGradeM].every((n) => Number.isInteger(n)) || v.min < 1 || v.max < v.min) return undefined;
    return { min: v.min, max: v.max, defaultCreatorGradeM: Math.min(Math.max(v.defaultCreatorGradeM, v.min), v.max) };
  }

  async questionScreen(question: string, context?: string): Promise<QuestionScreenResult | undefined> {
    const b = await this.getJson("/v1/question_screen", { method: "POST", body: JSON.stringify({ question, context }) });
    if (!b || typeof b.pass !== "boolean") return undefined;
    return { pass: b.pass, reasons: Array.isArray(b.reasons) ? b.reasons.map(String) : [], matches: b.matches };
  }

  async run<T>(job: string, input: unknown, opts: { deadlineMs?: number; requestId?: string } = {}): Promise<GatewayResult<T>> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), (opts.deadlineMs ?? this.defaultTimeoutMs) + this.slackMs);
    try {
      const res = await fetch(`${this.baseUrl.replace(/\/$/, "")}/v1/run`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) },
        body: JSON.stringify({ job, input, deadlineMs: opts.deadlineMs, requestId: opts.requestId }),
        signal: ctl.signal,
      });
      const body = (await res.json().catch(() => ({}))) as any;
      if (!res.ok) return unavailable(`gateway HTTP ${res.status}: ${String(body?.error ?? "")}`.slice(0, 200));
      return {
        status: body.status,
        output: body.output ?? null,
        model: body.model ?? null,
        capped: Boolean(body.capped),
        costUsd: Number(body.costUsd ?? 0),
        requestId: body.requestId ?? null,
        dryRun: Boolean(body.dryRun),
        // Why a non-ok answer came back (the provider's status and message, sanitized by the gateway and again here).
        ...(typeof body.error === "string" && body.error ? { error: sanitizeDetail(body.error) } : {}),
      };
    } catch (err) {
      return unavailable(err instanceof Error ? err.message : String(err));
    } finally {
      clearTimeout(timer);
    }
  }
}

export function unavailable<T>(error: string): GatewayResult<T> {
  return { status: "unavailable", output: null, model: null, capped: false, costUsd: 0, requestId: null, error };
}

/**
 * True when any of these results is dry-run stub output and the adapter writes to a real chain.
 * Callers then treat the answer as unavailable (hold, or send the call to the staked panel).
 */
export function dryRunForRealChain(chain: { writesChain?: boolean }, ...results: GatewayResult<unknown>[]): boolean {
  return chain.writesChain !== false && results.some((r) => r.dryRun === true);
}

const usd = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v * 1e4) / 1e4 : undefined);
/** The spend part of /healthz, checked field by field: job names are short identifiers, amounts finite and not negative. */
function spendOf(b: Record<string, any>): GatewayHealth["spend"] {
  const capUsd = usd(b.capUsd), spentUsd = usd(b.spentUsd), remainingUsd = usd(b.remainingUsd);
  if (capUsd === undefined || spentUsd === undefined || remainingUsd === undefined || typeof b.month !== "string" || !/^\d{4}-\d{2}$/.test(b.month)) return undefined;
  const byJob: Record<string, { calls: number; costUsd: number }> = {};
  for (const [j, v] of Object.entries(b.byJob && typeof b.byJob === "object" ? b.byJob : {})) {
    const c = usd((v as any)?.costUsd), n = (v as any)?.calls;
    if (/^[a-z_]{1,40}$/.test(j) && c !== undefined && Number.isInteger(n) && n >= 0) byJob[j] = { calls: n, costUsd: c };
  }
  return { month: b.month, capUsd, spentUsd, remainingUsd, byJob };
}
