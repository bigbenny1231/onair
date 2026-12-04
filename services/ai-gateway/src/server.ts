import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { AttestError } from "./attest.js";
import { Gateway, InputError, UnknownJobError } from "./gateway.js";
import { VERDICT_FRAMES } from "./schemas.js";
import { screenQuestion } from "./screen.js";
import type { Logger } from "./log.js";

export interface ServerOptions {
  gateway: Gateway;
  /** Shared bearer token for internal callers (GATEWAY_TOKEN). Null disables auth (tests, localhost). */
  token: string | null;
  logger?: Logger;
  maxBodyBytes?: number;
  /** Extra callers with their own token and the jobs they may run ("*" = all). GATEWAY_TOKEN stays full access. */
  callers?: { name: string; token: string; jobs: string[] }[];
}

/** Parse GATEWAY_CALLER_TOKENS: "name:token:job1|job2,name2:token2:*". */
export function parseCallerTokens(v: string | undefined): { name: string; token: string; jobs: string[] }[] {
  return (v ?? "").split(",").map((s) => s.trim()).filter(Boolean).map((entry) => {
    const [name, token, jobs] = entry.split(":");
    if (!name || !token || token.length < 16 || !jobs) throw new Error("GATEWAY_CALLER_TOKENS entries are name:token(16+ chars):job1|job2");
    return { name, token, jobs: jobs.split("|") };
  });
}

function callerFor(req: IncomingMessage, token: string | null, callers: { name: string; token: string; jobs: string[] }[]): { name: string; jobs: string[] } | null {
  if (!token && !callers.length) return { name: "open", jobs: ["*"] };
  if (authorized(req, token)) return { name: "admin", jobs: ["*"] };
  for (const c of callers) if (authorized(req, c.token)) return c;
  return null;
}

function send(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function authorized(req: IncomingMessage, token: string | null): boolean {
  if (!token) return true;
  const header = req.headers.authorization ?? "";
  const given = Buffer.from(header.startsWith("Bearer ") ? header.slice(7) : "");
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

async function readBody(req: IncomingMessage, max: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new InputError("body too large");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new InputError("body is not JSON");
  }
}

/**
 * HTTP API (internal network only; Caddy never exposes it):
 *   POST /v1/run          {job, input, requestId?, deadlineMs?} -> RunResult
 *   GET  /v1/usage        month spend, cap, remaining, per job and model
 *   GET  /v1/fingerprint  hash of routes, model ids, prompts, schemas and deterministic screens, plus the attestation public key
 *   GET  /v1/limits       verdict frame limits (min, max, creator Grade M default)
 *   POST /v1/question_screen        {question, context?} -> {pass, reasons, matches}   deterministic grader-phrase / injection screen (no model, free)
 *   POST /v1/attest/headline_move   {configRoot, windowId, ply, fen, history, side?, mode?} -> {attestation, key, proof}
 *                                   gateway-signed single-shot model move, decided once per (position, game) in a hash-chained log. The legal
 *                                   moves come from the FEN, the deadline is the committed one (request legalMoves/deadlineMs are ignored); a
 *                                   timeout, cap or outage answers 503 and signs nothing. mode "local" = the re-derivable local model.
 *   GET  /healthz         ok, providers (key configured per provider), lastFailure {job, model, outcome, detail, at} | null, lastOkAt | null
 */
export function createGatewayServer(opts: ServerOptions): Server {
  const max = opts.maxBodyBytes ?? 12 * 1024 * 1024;
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://gateway");
      if (req.method === "GET" && url.pathname === "/healthz") {
        // Internal only (Caddy never proxies the gateway). Reports which keys are set, the last failed model attempt (sanitized) and the last ok answer.
        const u = opts.gateway.ledger.summary();
        // The month's spend against the cap, by job (totals only, no inputs): read by the agents' public /studio/ai-status.
        const byJob = Object.fromEntries(Object.entries(u.byJob).map(([j, v]) => [j, { calls: v.calls, costUsd: v.costUsd }]));
        return send(res, 200, { ok: true, dryRun: opts.gateway.dryRun, month: u.month, capUsd: u.capUsd, spentUsd: u.spentUsd, remainingUsd: u.remainingUsd, byJob, ...opts.gateway.health() });
      }
      const caller = callerFor(req, opts.token, opts.callers ?? []);
      if (!caller) return send(res, 401, { error: "unauthorized" });
      const mayRun = (job: string) => caller.jobs.includes("*") || caller.jobs.includes(job);
      // The fingerprint (hashes and the attestation PUBLIC key) and the limits are not secret: every authenticated caller may read them (the house
      // runner pins the fingerprint with its own restricted token). Usage stays admin-only.
      if (req.method === "GET" && url.pathname === "/v1/fingerprint") return send(res, 200, opts.gateway.fingerprint());
      if (req.method === "GET" && url.pathname === "/v1/limits") return send(res, 200, { verdictFrames: VERDICT_FRAMES });
      if (!caller.jobs.includes("*") && req.method === "GET") return send(res, 403, { error: "this token may only run its jobs" });
      if (req.method === "GET" && url.pathname === "/v1/usage") return send(res, 200, opts.gateway.ledger.summary());
      if (req.method === "POST" && url.pathname === "/v1/question_screen") {
        if (!mayRun("question_screen") && !mayRun("question_check") && !mayRun("verdict_moment")) return send(res, 403, { error: "this token may not run that job" });
        const body = (await readBody(req, max)) as { question?: unknown; context?: unknown };
        if (typeof body.question !== "string" || body.question.length < 1 || body.question.length > 2000) throw new InputError("question is required (1 to 2000 characters)");
        if (body.context !== undefined && (typeof body.context !== "string" || body.context.length > 4000)) throw new InputError("context must be a string of at most 4000 characters");
        return send(res, 200, screenQuestion(body.question, body.context as string | undefined));
      }
      if (req.method === "POST" && url.pathname === "/v1/attest/headline_move") {
        if (!mayRun("headline_chess")) return send(res, 403, { error: "this token may not run that job" });
        const attestor = opts.gateway.attestor;
        if (!attestor) return send(res, 503, { error: "move attestation is not configured (GATEWAY_ATTEST_KEY_FILE)" });
        // The body's legalMoves and deadlineMs (older callers still send them) are ignored: the gateway derives the legal moves from the FEN
        // and applies its own committed deadline (P4-01).
        const body = (await readBody(req, max)) as Record<string, unknown>;
        try {
          const { proof, ...attestation } = await attestor.attest(body as never);
          return send(res, 200, { attestation, key: attestor.publicKeyHex, proof });
        } catch (e) {
          if (e instanceof AttestError) return send(res, e.status, { error: e.message });
          throw e;
        }
      }
      if (req.method === "POST" && url.pathname === "/v1/run") {
        const body = (await readBody(req, max)) as { job?: string; input?: unknown; requestId?: string; deadlineMs?: number };
        if (typeof body.job !== "string") return send(res, 400, { error: "job is required" });
        if (!mayRun(body.job)) return send(res, 403, { error: "this token may not run that job" });
        const requestId = typeof body.requestId === "string" ? body.requestId.slice(0, 64) : undefined;
        const deadlineMs = typeof body.deadlineMs === "number" && body.deadlineMs > 0 ? body.deadlineMs : undefined;
        const result = await opts.gateway.run(body.job, body.input, { requestId, deadlineMs, caller: caller.name });
        return send(res, 200, result);
      }
      return send(res, 404, { error: "not found" });
    } catch (err) {
      if (err instanceof InputError) return send(res, 400, { error: err.message });
      if (err instanceof UnknownJobError) return send(res, 404, { error: err.message });
      opts.logger?.log("error", "request failed", { error: err instanceof Error ? err.message : String(err) });
      return send(res, 500, { error: "internal error" });
    }
  });
}
