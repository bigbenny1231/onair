import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
  JOB_NAMES,
  type JobName,
  type JobRoute,
  type ModelSpec,
  type RouteStep,
  type RoutesConfig,
} from "./types.js";

export const DEFAULT_ROUTES_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "config",
  "routes.json",
);

export type Env = Record<string, string | undefined>;

export interface LoadedConfig {
  raw: RoutesConfig;
  monthlyCapUsd: number;
  models: Record<string, ModelSpec>;
  judgingWeek: { start: Date; end: Date };
  /** Job -> group name, and each group's share of the monthly cap (absent group = only the total cap). */
  groupOf: Record<string, string>;
  groupCeilingShare: Record<string, number>;
  perUserPaidPerHour: Record<string, number>;
  /** Paid calls per hour one authenticated caller (service token) may cause per job, whatever userIds it sends. */
  perCallerPaidPerHour: Record<string, number>;
  /** Per-call worst-case cost ceiling per job (absent = only the caps apply). */
  perCallMaxUsd: Record<string, number>;
  /** "auto" follows the date window; "on"/"off" force it (GATEWAY_JUDGING_WEEK). */
  judgingWeekMode: "auto" | "on" | "off";
}

export class ConfigError extends Error {}

function num(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) throw new ConfigError(`${what} must be a non-negative number`);
  return v;
}

function envNumber(env: Env, key: string): number | undefined {
  const v = env[key];
  if (v === undefined || v === "") return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new ConfigError(`${key} must be a non-negative number`);
  return n;
}

/** Parse and validate a routes config. Throws ConfigError with a precise message on any problem. */
export function parseConfig(raw: RoutesConfig, env: Env = process.env): LoadedConfig {
  if (raw.version !== 1) throw new ConfigError("routes config version must be 1");
  const cap = envNumber(env, "GATEWAY_MONTHLY_CAP_USD") ?? num(raw.monthlyCapUsd, "monthlyCapUsd");

  const models: Record<string, ModelSpec> = {};
  for (const [alias, m] of Object.entries(raw.models ?? {})) {
    if (!["anthropic", "ollama", "gemini"].includes(m.provider)) {
      throw new ConfigError(`model ${alias}: unknown provider ${String(m.provider)}`);
    }
    const fromEnv = m.idEnv ? env[m.idEnv] : undefined;
    // "none" switches a model off: its route steps are skipped and the next step answers.
    const off = fromEnv?.trim().toLowerCase() === "none";
    const id = off ? null : fromEnv && fromEnv.trim() !== "" ? fromEnv.trim() : (m.id ?? null);
    const price = { ...m.price };
    for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) num(price[k], `model ${alias} price.${k}`);
    if (m.provider === "gemini") {
      price.input = envNumber(env, "GEMINI_PRICE_INPUT_PER_M") ?? price.input;
      price.output = envNumber(env, "GEMINI_PRICE_OUTPUT_PER_M") ?? price.output;
    }
    models[alias] = { alias, provider: m.provider, id, price, vision: Boolean(m.vision) };
  }

  for (const job of JOB_NAMES) {
    const route = raw.jobs?.[job];
    if (!route) throw new ConfigError(`job ${job} has no route`);
    validateRoute(job, route, models);
  }
  for (const job of Object.keys(raw.jobs ?? {})) {
    if (!JOB_NAMES.includes(job as JobName)) throw new ConfigError(`unknown job ${job} in routes config`);
  }

  const start = new Date(raw.judgingWeek?.start);
  const end = new Date(raw.judgingWeek?.end);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
    throw new ConfigError("judgingWeek needs valid start < end timestamps");
  }
  const jw = (env.GATEWAY_JUDGING_WEEK ?? "auto").toLowerCase();
  if (!["auto", "on", "off"].includes(jw)) throw new ConfigError("GATEWAY_JUDGING_WEEK must be auto, on or off");

  const groupOf: Record<string, string> = {};
  const groupCeilingShare: Record<string, number> = {};
  let cappedShare = 0;
  for (const [g, spec] of Object.entries(raw.budgets?.groups ?? {})) {
    const share = num(spec.maxShare, `budget group ${g} maxShare`);
    if (share > 1) throw new ConfigError(`budget group ${g}: maxShare must be at most 1`);
    for (const j of spec.jobs ?? []) {
      if (!JOB_NAMES.includes(j)) throw new ConfigError(`budget group ${g}: unknown job ${String(j)}`);
      if (groupOf[j]) throw new ConfigError(`job ${j} is in two budget groups`);
      groupOf[j] = g;
    }
    if (share < 1) {
      groupCeilingShare[g] = share;
      cappedShare += share;
    }
  }
  if (cappedShare >= 1) throw new ConfigError("budget groups with a ceiling must leave part of the cap unassigned (protected floor)");
  const perUserPaidPerHour: Record<string, number> = {};
  for (const [j, n2] of Object.entries(raw.budgets?.perUserPaidPerHour ?? {})) perUserPaidPerHour[j] = num(n2, `perUserPaidPerHour.${j}`);
  const perCallerPaidPerHour: Record<string, number> = {};
  for (const [j, n2] of Object.entries(raw.budgets?.perCallerPaidPerHour ?? {})) perCallerPaidPerHour[j] = num(n2, `perCallerPaidPerHour.${j}`);

  const perCallMaxUsd: Record<string, number> = {};
  for (const [j, n2] of Object.entries(raw.budgets?.perCallMaxUsd ?? {})) perCallMaxUsd[j] = num(n2, `perCallMaxUsd.${j}`);

  return {
    raw,
    monthlyCapUsd: cap,
    groupOf,
    groupCeilingShare,
    perUserPaidPerHour,
    perCallerPaidPerHour,
    perCallMaxUsd,
    models,
    judgingWeek: { start, end },
    judgingWeekMode: jw as LoadedConfig["judgingWeekMode"],
  };
}

function validateSteps(job: string, steps: RouteStep[], models: Record<string, ModelSpec>, neverLocal: boolean) {
  if (!Array.isArray(steps) || steps.length === 0) throw new ConfigError(`job ${job}: needs at least one step`);
  for (const s of steps) {
    const m = models[s.model];
    if (!m) throw new ConfigError(`job ${job}: unknown model alias ${s.model}`);
    if (neverLocal && m.provider === "ollama") {
      throw new ConfigError(`job ${job} moves money or settles a call and may never route to a local model (${s.model})`);
    }
    if (s.timeoutMs !== undefined) num(s.timeoutMs, `job ${job} step timeoutMs`);
    if (s.maxTokens !== undefined && (!Number.isInteger(s.maxTokens) || s.maxTokens <= 0)) {
      throw new ConfigError(`job ${job}: maxTokens must be a positive integer`);
    }
    if (s.effort && !["low", "medium", "high"].includes(s.effort)) throw new ConfigError(`job ${job}: bad effort`);
    if (s.thinking && !["off", "adaptive"].includes(s.thinking)) throw new ConfigError(`job ${job}: bad thinking`);
  }
}

function validateRoute(job: JobName, route: JobRoute, models: Record<string, ModelSpec>) {
  num(route.deadlineMs, `job ${job} deadlineMs`);
  if (!["hold", "template", "scripted", "engine_only", "deny", "panel"].includes(route.onCap)) {
    throw new ConfigError(`job ${job}: unknown onCap ${String(route.onCap)}`);
  }
  // Decision 18: vault reviews, verdicts and disputes never move to a local model.
  const forcedNeverLocal = job === "vault_review" || job.startsWith("verdict_");
  const neverLocal = Boolean(route.neverLocal) || forcedNeverLocal;
  validateSteps(job, route.steps, models, neverLocal);
  if (route.judgingWeek) validateSteps(`${job} (judging week)`, route.judgingWeek.steps, models, neverLocal);
}

export function loadConfig(path: string = DEFAULT_ROUTES_PATH, env: Env = process.env): LoadedConfig {
  const text = readFileSync(path, "utf8");
  return parseConfig(JSON.parse(text) as RoutesConfig, env);
}

export function isJudgingWeek(cfg: LoadedConfig, now: Date): boolean {
  if (cfg.judgingWeekMode === "on") return true;
  if (cfg.judgingWeekMode === "off") return false;
  return now >= cfg.judgingWeek.start && now < cfg.judgingWeek.end;
}

/** The route in force for a job at a moment (judging-week overrides applied). */
export function activeRoute(cfg: LoadedConfig, job: JobName, now: Date): JobRoute {
  const route = cfg.raw.jobs[job];
  if (route.judgingWeek && isJudgingWeek(cfg, now)) {
    return { ...route, steps: route.judgingWeek.steps, deadlineMs: route.judgingWeek.deadlineMs ?? route.deadlineMs };
  }
  return route;
}
