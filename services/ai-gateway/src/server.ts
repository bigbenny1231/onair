import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { Gateway, InputError, UnknownJobError } from "./gateway.js";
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
 *   GET  /v1/fingerprint  hash of routes, model ids, prompts and schemas
 *   GET  /healthz
 */
export function createGatewayServer(opts: ServerOptions): Server {
  const max = opts.maxBodyBytes ?? 12 * 1024 * 1024;
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://gateway");
      if (req.method === "GET" && url.pathname === "/healthz") {
        const u = opts.gateway.ledger.summary();
        return send(res, 200, { ok: true, dryRun: opts.gateway.dryRun, month: u.month, remainingUsd: u.remainingUsd });
      }
      const caller = callerFor(req, opts.token, opts.callers ?? []);
      if (!caller) return send(res, 401, { error: "unauthorized" });
      const mayRun = (job: string) => caller.jobs.includes("*") || caller.jobs.includes(job);
      if (!caller.jobs.includes("*") && req.method === "GET") return send(res, 403, { error: "this token may only run its jobs" });
      if (req.method === "GET" && url.pathname === "/v1/usage") return send(res, 200, opts.gateway.ledger.summary());
      if (req.method === "GET" && url.pathname === "/v1/fingerprint") return send(res, 200, opts.gateway.fingerprint());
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
