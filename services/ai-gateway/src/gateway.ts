import { randomUUID } from "node:crypto";
import { Ajv, type ValidateFunction } from "ajv";
import { activeRoute, type LoadedConfig } from "./config.js";
import { canonicalJson, sha256Hex } from "./canonical.js";
import { moderationAction, parseGuardOutput, policyFallback } from "./fallbacks.js";
import { costOf, type Ledger, type Reservation } from "./ledger.js";
import { silentLogger, type Logger } from "./log.js";
import { buildUser, SYSTEM_PROMPTS } from "./prompts.js";
import { prefilterChat, prefilterFingerprint, type Prefilter } from "./prefilter.js";
import { screenFingerprint, screenQuestion } from "./screen.js";
import { AttestError, ATTEST_DECLINE, type Attestor } from "./attest.js";
import { analysePosition, PositionError } from "./headline.js";
import { LOCAL_TIMEOUT_MS } from "./headline-local.js";
import { RefusalError } from "./providers/anthropic.js";
import { describeError, sanitizeDetail } from "./sanitize.js";
import { SCHEMAS, semanticCheck, toWireSchema } from "./schemas.js";
import {
  JOB_NAMES,
  type Attempt,
  type AttemptOutcome,
  type JobName,
  type ModelSpec,
  type Price,
  type Provider,
  type ProviderKind,
  type RunResult,
  type Usage,
} from "./types.js";

export class InputError extends Error {}
export class UnknownJobError extends Error {}

export interface GatewayDeps {
  config: LoadedConfig;
  ledger: Ledger;
  providers: Partial<Record<ProviderKind, Provider>>;
  logger?: Logger;
  now?: () => Date;
  dryRun?: boolean;
  /** P4-01: the headline-chess move attestor (absent = the attestation route is off). */
  attestor?: Attestor;
  /** Whether an API key is configured per provider (read from the environment by app.ts; never the key itself). */
  keys?: Partial<Record<"anthropic" | "gemini", boolean>>;
}

/** The last model attempt that failed (the gateway's own record, reported by GET /healthz). */
export interface ModelFailure {
  job: string;
  model: string;
  outcome: AttemptOutcome;
  detail: string;
  at: number;
}

/** Attempt outcomes that count as a model failure for /healthz. "unconfigured" (a missing key) is reported by the providers flags instead. */
const FAILED_OUTCOMES: AttemptOutcome[] = ["error", "timeout", "invalid_output", "refusal"];
/** Output fields that are only shown to viewers: cut to their schema length instead of failing the answer. */
const FLAVOUR_TEXT: Partial<Record<JobName, { field: string; max: number }>> = { headline_chess: { field: "comment", max: 80 }, coach_pick: { field: "reason", max: 90 } };

export interface RunOptions {
  requestId?: string;
  /** A caller may tighten (never extend) the job deadline. Ignored for headline_chess: its committed route deadline always applies (P4-01). */
  deadlineMs?: number;
  /** Set only by the attestor's own calls (never from HTTP): run the model job itself instead of answering from the decision log. */
  decision?: boolean;
  /**
   * Name of the authenticated caller (from its own bearer token). The per-user paid limit is keyed on it together with
   * the userId the caller vouches for, so a client cannot pick or rotate the key; a caller-wide ceiling bounds the rest.
   */
  caller?: string;
}

const IMAGE_TOKENS = 1600;

/** Worst-case dollar cost of a call before it is made: full-price prompt plus max_tokens. */
export function estimateCost(price: Price, promptChars: number, images: number, maxTokens: number): number {
  const inputTokens = Math.ceil(promptChars / 3) + images * IMAGE_TOKENS + 64;
  let input = price.input;
  let output = price.output;
  if (price.longContext && inputTokens > price.longContext.thresholdTokens) {
    input = price.longContext.input;
    output = price.longContext.output;
  }
  return (inputTokens * input + maxTokens * output) / 1_000_000;
}

function isAbort(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: string }).name ?? "";
  return name === "AbortError" || name === "APIUserAbortError" || name === "APIConnectionTimeoutError" || name === "TimeoutError";
}

export class Gateway {
  private ajv = new Ajv({ allErrors: false, strict: false });
  private inputValidators = new Map<JobName, ValidateFunction>();
  private outputValidators = new Map<JobName, ValidateFunction>();
  private wireSchemas = new Map<JobName, Record<string, unknown>>();
  private logger: Logger;
  /** userId -> times of paid calls it caused in the last hour, per job. */
  private paidByUser = new Map<string, number[]>();
  private now: () => Date;
  private lastFailure: ModelFailure | null = null;
  private lastOkAt: number | null = null;

  constructor(private readonly deps: GatewayDeps) {
    this.logger = deps.logger ?? silentLogger;
    this.now = deps.now ?? (() => new Date());
    deps.ledger.setBudgets({ groupOf: deps.config.groupOf, ceilingShare: deps.config.groupCeilingShare });
    for (const job of JOB_NAMES) {
      this.inputValidators.set(job, this.ajv.compile(SCHEMAS[job].input));
      this.outputValidators.set(job, this.ajv.compile(SCHEMAS[job].output));
      this.wireSchemas.set(job, toWireSchema(SCHEMAS[job].output));
    }
  }

  get ledger(): Ledger {
    return this.deps.ledger;
  }

  /** P4-01: the headline-move attestor, when an attestation key is configured. */
  get attestor(): Attestor | undefined {
    return this.deps.attestor;
  }

  get dryRun(): boolean {
    return Boolean(this.deps.dryRun);
  }

  get config(): LoadedConfig {
    return this.deps.config;
  }

  /** What GET /healthz reports about the model side: which keys are set, the last failed attempt and the last answer a model gave. */
  health(): { providers: Record<"anthropic" | "gemini", boolean>; lastFailure: ModelFailure | null; lastOkAt: number | null } {
    return {
      providers: { anthropic: this.deps.keys?.anthropic === true, gemini: this.deps.keys?.gemini === true },
      lastFailure: this.lastFailure,
      lastOkAt: this.lastOkAt,
    };
  }

  /**
   * Fingerprint of everything that shapes AI behaviour: routes, model ids, prompts and schemas.
   * The house runner includes it in the config root it posts before air.
   */
  /** The committed headline setup: the model ids a cloud attestation may name, and the re-derivable local model (null = not offered). */
  headline(): { modelIds: string[]; local: { model: string; manifest: string; modelId: string; part: string; timeoutMs: number } | null; mode: "local-deterministic" | "cloud" } {
    const route = this.deps.config.raw.jobs.headline_chess;
    const aliases = new Set([...route.steps, ...(route.judgingWeek?.steps ?? [])].map((s) => s.model));
    const cloud = [...aliases].map((a) => this.deps.config.models[a]?.id).filter((x): x is string => !!x).sort();
    const l = this.deps.attestor?.local ?? null;
    return {
      modelIds: l ? [l.modelId] : cloud,
      local: l ? { model: l.model, manifest: l.manifest, modelId: l.modelId, part: l.partValue(), timeoutMs: LOCAL_TIMEOUT_MS } : null,
      mode: l ? "local-deterministic" : "cloud",
    };
  }

  fingerprint(): { hash: string; models: Record<string, string | null>; prompts: Record<string, string>; screens: string; prefilter: string; attestKey: string | null; headline: ReturnType<Gateway["headline"]> & { cloudModelIds: string[] }; attestLogHead: { seq: number; h: string } | null } {
    const models = Object.fromEntries(Object.values(this.deps.config.models).map((m) => [m.alias, m.id]));
    const prompts = Object.fromEntries(JOB_NAMES.map((j) => [j, sha256Hex(SYSTEM_PROMPTS[j])]));
    const screens = screenFingerprint();
    const prefilter = prefilterFingerprint();
    // The deterministic screens (P4-09, P4-10) shape answers like a prompt does, so they are part of the hash the house commits (P4-04).
    const headline = this.headline();
    const route = this.deps.config.raw.jobs.headline_chess;
    const cloudModelIds = [...new Set([...route.steps, ...(route.judgingWeek?.steps ?? [])].map((s) => this.deps.config.models[s.model]?.id).filter((x): x is string => !!x))].sort();
    const hash = sha256Hex(canonicalJson({ jobs: this.deps.config.raw.jobs, models, prompts, schemas: SCHEMAS, screens, prefilter, perCallMaxUsd: this.deps.config.perCallMaxUsd, headline }));
    // attestKey is the public key the house pins in its own config part `gateway.attest.key`; it is reported, not part of the AI-behaviour hash.
    return { hash, models, prompts, screens, prefilter, attestKey: this.deps.attestor?.publicKeyHex ?? null, headline: { ...headline, cloudModelIds }, attestLogHead: this.deps.attestor?.head ?? null };
  }

  async run(job: string, input: unknown, opts: RunOptions = {}): Promise<RunResult> {
    if (!JOB_NAMES.includes(job as JobName)) throw new UnknownJobError(`unknown job ${job}`);
    const j = job as JobName;
    const validateIn = this.inputValidators.get(j)!;
    if (!validateIn(input)) {
      throw new InputError(`invalid input for ${j}: ${this.ajv.errorsText(validateIn.errors)}`);
    }
    const requestId = opts.requestId ?? randomUUID();
    const started = Date.now();
    const route = activeRoute(this.deps.config, j, this.now());
    if (j === "headline_chess") {
      // P4-01: the gateway derives what the model sees from the FEN itself, ignores the caller's legal list, side and deadline, and (with an
      // attestor) answers a plain call from the same once-only decision log, so a caller cannot preview the model for free.
      let pos;
      try {
        pos = analysePosition((input as any).fen, (input as any).history, (input as any).side);
      } catch (e) {
        if (e instanceof PositionError) throw new InputError(e.message);
        throw e;
      }
      input = { ...(input as object), side: pos.side, legalMoves: pos.legal, history: pos.history };
      opts = { ...opts, deadlineMs: undefined };
      if (this.deps.attestor && !opts.decision) {
        const mk = (status: RunResult["status"], output: unknown): RunResult => this.finish({ status, job: j, output, model: null, provider: null, capped: false, attempts: [], costUsd: 0, latencyMs: Date.now() - started, requestId });
        try {
          const d = await this.deps.attestor.play({ fen: pos.fen, history: pos.history });
          return d.move === ATTEST_DECLINE ? mk("engine_only", null) : mk("ok", { move: d.move, comment: "" });
        } catch (e) {
          if (e instanceof AttestError) return mk("engine_only", null);
          throw e;
        }
      }
    }
    const deadline = started + Math.min(route.deadlineMs, opts.deadlineMs ?? Number.POSITIVE_INFINITY);
    const attempts: Attempt[] = [];
    let capped = false;
    let totalCost = 0;
    let escalated: { output: unknown; model: ModelSpec } | null = null;

    // P4-09 / P4-10: deterministic screens run before any model is paid for.
    let pre: Prefilter | null = null;
    const anyInput = input as any;
    if (j === "verdict_moment" || j === "verdict_moment_second") {
      const sc = screenQuestion(String(anyInput.question ?? ""), typeof anyInput.context === "string" ? anyInput.context : undefined);
      if (!sc.pass) {
        // A question that addresses the grader is not judged by the grader: the staked panel decides.
        const fb = policyFallback(j, "panel", input);
        return this.finish({ status: fb.status, job: j, output: fb.output, model: null, provider: null, capped, attempts, costUsd: 0, latencyMs: Date.now() - started, requestId, screen: { matches: sc.matches, reasons: sc.reasons } });
      }
    } else if (j === "question_check") {
      const sc = screenQuestion(String(anyInput.question ?? ""), [anyInput.resolution, anyInput.source].filter((x) => typeof x === "string").join(" "));
      if (!sc.pass) {
        return this.finish({ status: "ok", job: j, output: { pass: false, reasons: sc.reasons, riskFlags: ["other"], rewrite: null }, model: null, provider: null, capped, attempts, costUsd: 0, latencyMs: Date.now() - started, requestId, screen: { matches: sc.matches, reasons: sc.reasons } });
      }
    } else if (j === "chat_moderation") {
      pre = prefilterChat(String(anyInput.text ?? ""));
      if (pre.verdict === "unsafe") {
        return this.finish({ status: "ok", job: j, output: decorate(j, { verdict: "unsafe", categories: pre.categories.slice(0, 9) }), model: null, provider: null, capped, attempts, costUsd: 0, latencyMs: Date.now() - started, requestId, screen: { matches: pre.categories, reasons: ["pre-filter"] } });
      }
    }
    const shape = (output: any) => (pre && pre.verdict === "controversial" && output?.verdict === "safe" ? { ...output, verdict: "controversial", categories: [...new Set([...(output.categories ?? []), ...pre.categories])].slice(0, 9) } : output);

    // Who may cause paid calls: a userId's paid escalations are bounded per hour (anonymous = shared bucket).
    // The userId is only as trustworthy as the service that sends it (the relay passes the verified wallet), so the key
    // also holds the caller's name, and a caller-wide ceiling (perCallerPaidPerHour) bounds anyone rotating ids.
    const caller = opts.caller ?? "anon-caller";
    const userKey = `${j}:${caller}:${String((input as { userId?: unknown } | null)?.userId ?? "anon").slice(0, 64)}`;
    const callerKey = `${j}:${caller}:*`;
    for (const step of route.steps) {
      const model = this.deps.config.models[step.model]!;
      if (step.onlyAfterEscalation && !escalated) {
        // The step before did not ask for a second look (it failed or is off): hold, never pay.
        attempts.push({ model: model.alias, provider: model.provider, outcome: "unconfigured", ms: 0, costUsd: 0, detail: "step only runs after an escalation" });
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        attempts.push({ model: model.alias, provider: model.provider, outcome: "timeout", ms: 0, costUsd: 0, detail: "job deadline passed" });
        break;
      }
      const provider = this.deps.providers[model.provider];
      if (!model.id || !provider) {
        attempts.push({
          model: model.alias,
          provider: model.provider,
          outcome: "unconfigured",
          ms: 0,
          costUsd: 0,
          detail: !model.id ? "no model id" : `no ${model.provider} provider (missing key)`,
        });
        continue;
      }

      const textMode = SCHEMAS[j].textOnProviders?.includes(model.provider) ?? false;
      const prompt = buildUser(j, input, model.provider);
      const system = SYSTEM_PROMPTS[j];
      const maxTokens = step.maxTokens ?? 512;
      const paid = model.price.input > 0 || model.price.output > 0;

      let reservation: Reservation | null = null;
      let reserveUsd = 0;
      if (paid) {
        const limit = this.deps.config.perUserPaidPerHour[j];
        const callerLimit = this.deps.config.perCallerPaidPerHour[j];
        if ((limit !== undefined && !this.userMayPay(userKey, limit)) || (callerLimit !== undefined && !this.userMayPay(callerKey, callerLimit))) {
          capped = true;
          attempts.push({ model: model.alias, provider: model.provider, outcome: "capped", ms: 0, costUsd: 0, detail: "per-user paid limit" });
          continue;
        }
        reserveUsd = estimateCost(model.price, system.length + prompt.userText.length, prompt.images.length, maxTokens);
        const callCap = this.deps.config.perCallMaxUsd[j];
        if (callCap !== undefined && reserveUsd > callCap) {
          // P4-09: more frames never lift the per-call ceiling.
          capped = true;
          attempts.push({ model: model.alias, provider: model.provider, outcome: "capped", ms: 0, costUsd: 0, detail: `per-call cost cap ($${callCap})` });
          continue;
        }
        reservation = this.deps.ledger.reserve(reserveUsd, j);
        if (!reservation) {
          capped = true;
          attempts.push({ model: model.alias, provider: model.provider, outcome: "capped", ms: 0, costUsd: 0 });
          continue;
        }
        if (limit !== undefined) this.noteUserPaid(userKey);
        if (callerLimit !== undefined) this.noteUserPaid(callerKey);
      }

      const timeoutMs = Math.max(1, Math.min(step.timeoutMs ?? remaining, remaining));
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new DOMException("deadline", "TimeoutError")), timeoutMs);
      const t0 = Date.now();
      let usage: Usage | null = null;
      try {
        const res = await Promise.race([
          this.deps.providers[model.provider]!.call({
            job: j,
            model,
            system,
            cacheSystem: true,
            userText: prompt.userText,
            images: prompt.images,
            schema: textMode ? null : this.wireSchemas.get(j)!,
            maxTokens,
            effort: step.effort,
            thinking: step.thinking,
            signal: controller.signal,
            timeoutMs,
            input,
          }),
          // A provider that ignores its abort signal still cannot hold the job past its deadline.
          new Promise<never>((_, reject) =>
            controller.signal.addEventListener("abort", () => reject(new DOMException("deadline", "AbortError")), { once: true }),
          ),
        ]);
        usage = res.usage;
        const ms = Date.now() - t0;
        const cost = costOf(model.price, res.usage);
        totalCost += cost;
        this.deps.ledger.record(
          {
            requestId,
            job: j,
            model: model.alias,
            provider: model.provider,
            outcome: "ok",
            ...res.usage,
            costUsd: cost,
            estimated: false,
            latencyMs: ms,
            tokensPerSecond: res.tokensPerSecond,
          },
          reservation ?? undefined,
        );
        reservation = null;

        let output: any;
        try {
          output = textMode && j === "chat_moderation" ? parseGuardOutput(res.text) : JSON.parse(res.text);
        } catch (e) {
          attempts.push({ model: model.alias, provider: model.provider, outcome: "invalid_output", ms, costUsd: cost, detail: "unparseable" });
          continue;
        }
        // Viewer-facing flavour text (a chess comment, a coach's reason) a little over its length is cut to fit, not thrown away with a good,
        // paid-for answer: the move or the card is what counts.
        const flavour = FLAVOUR_TEXT[j];
        if (flavour && output && typeof output === "object" && typeof output[flavour.field] === "string" && [...output[flavour.field]].length > flavour.max) {
          output[flavour.field] = `${[...output[flavour.field]].slice(0, flavour.max - 1).join("").trimEnd()}…`;
        }
        const validateOut = this.outputValidators.get(j)!;
        const problem = !validateOut(output) ? this.ajv.errorsText(validateOut.errors) : semanticCheck(j, input, output);
        if (problem) {
          attempts.push({ model: model.alias, provider: model.provider, outcome: "invalid_output", ms, costUsd: cost, detail: problem });
          continue;
        }
        const esc = route.escalateWhen;
        const isLast = step === route.steps[route.steps.length - 1];
        if (esc && !isLast && output?.[esc.field] === esc.equals) {
          attempts.push({ model: model.alias, provider: model.provider, outcome: "escalated", ms, costUsd: cost });
          escalated = { output, model };
          continue;
        }
        attempts.push({ model: model.alias, provider: model.provider, outcome: "ok", ms, costUsd: cost });
        return this.finish({ status: "ok", job: j, output: decorate(j, shape(output)), model: model.alias, provider: model.provider, capped, attempts, costUsd: totalCost, latencyMs: Date.now() - started, requestId });
      } catch (err) {
        const ms = Date.now() - t0;
        if (err instanceof RefusalError) {
          const u = ((err as any).usage as Usage | undefined) ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
          const cost = costOf(model.price, u);
          totalCost += cost;
          this.deps.ledger.record(
            { requestId, job: j, model: model.alias, provider: model.provider, outcome: "refusal", ...u, costUsd: cost, estimated: false, latencyMs: ms },
            reservation ?? undefined,
          );
          attempts.push({ model: model.alias, provider: model.provider, outcome: "refusal", ms, costUsd: cost, detail: "the model declined the request" });
        } else if (isAbort(err) || controller.signal.aborted) {
          // The provider may have billed work we never saw: charge the full reservation.
          if (reservation && !usage) {
            totalCost += reserveUsd;
            this.deps.ledger.record(
              {
                requestId,
                job: j,
                model: model.alias,
                provider: model.provider,
                outcome: "timeout",
                inputTokens: 0,
                outputTokens: 0,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                costUsd: reserveUsd,
                estimated: true,
                latencyMs: ms,
              },
              reservation,
            );
          } else if (!paid) {
            this.deps.ledger.record({
              requestId,
              job: j,
              model: model.alias,
              provider: model.provider,
              outcome: "timeout",
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: 0,
              estimated: false,
              latencyMs: ms,
            });
          }
          attempts.push({ model: model.alias, provider: model.provider, outcome: "timeout", ms, costUsd: reservation ? reserveUsd : 0, detail: "provider call timed out" });
        } else {
          // Request errors (HTTP 4xx/5xx, connection refused) are not billed.
          if (reservation) this.deps.ledger.release(reservation);
          attempts.push({
            model: model.alias,
            provider: model.provider,
            outcome: "error",
            ms,
            costUsd: 0,
            // The provider's own status and message (e.g. "400 invalid_request_error: ..."), sanitized: this is what an operator reads.
            detail: sanitizeDetail(describeError(err)),
          });
        }
      } finally {
        clearTimeout(timer);
      }
    }

    if (escalated && !capped) {
      // Every later step failed; keep the escalated answer (a controversial message is held).
      return this.finish({ status: "ok", job: j, output: decorate(j, shape(escalated.output)), model: escalated.model.alias, provider: escalated.model.provider, capped, attempts, costUsd: totalCost, latencyMs: Date.now() - started, requestId });
    }
    const fb = policyFallback(j, route.onCap, input);
    return this.finish({ status: fb.status, job: j, output: fb.output, model: null, provider: null, capped, attempts, costUsd: totalCost, latencyMs: Date.now() - started, requestId, ...(pre && pre.categories.length ? { screen: { matches: pre.categories, reasons: ["pre-filter"] } } : {}) });
  }

  private userMayPay(key: string, perHour: number): boolean {
    const now = Date.now();
    const list = (this.paidByUser.get(key) ?? []).filter((t) => now - t < 3_600_000);
    this.paidByUser.set(key, list);
    if (this.paidByUser.size > 20_000) {
      for (const [k, v] of this.paidByUser) if (!v.length || now - v[v.length - 1]! >= 3_600_000) this.paidByUser.delete(k);
    }
    return list.length < perHour;
  }

  private noteUserPaid(key: string) {
    const list = this.paidByUser.get(key) ?? [];
    list.push(Date.now());
    this.paidByUser.set(key, list);
  }

  private finish(r: Omit<RunResult, "dryRun">): RunResult {
    const at = this.now().getTime();
    const failed = [...r.attempts].reverse().find((a) => FAILED_OUTCOMES.includes(a.outcome));
    if (failed) this.lastFailure = { job: r.job, model: failed.model, outcome: failed.outcome, detail: sanitizeDetail(failed.detail ?? failed.outcome), at };
    if (r.status === "ok" && r.model) this.lastOkAt = at;
    // A non-ok answer says why in one line: the attempt that caused it (or the last one tried), so a held coin is explainable.
    const cause = failed ?? r.attempts[r.attempts.length - 1];
    const error = r.status !== "ok" && cause ? sanitizeDetail(`${cause.model} ${cause.outcome}${cause.detail ? `: ${cause.detail}` : ""}`) : undefined;
    const result: RunResult = { ...r, dryRun: Boolean(this.deps.dryRun), ...(error ? { error } : {}) };
    this.logger.log("info", "job", {
      requestId: r.requestId,
      job: r.job,
      status: r.status,
      model: r.model,
      capped: r.capped,
      costUsd: Number(r.costUsd.toFixed(6)),
      latencyMs: r.latencyMs,
      attempts: r.attempts.map((a) => `${a.model}:${a.outcome}:${a.ms}ms`),
      dryRun: result.dryRun,
    });
    return result;
  }
}

function decorate(job: JobName, output: any): unknown {
  if (job === "chat_moderation") return { ...output, action: moderationAction(output.verdict) };
  return output;
}
