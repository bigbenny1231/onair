import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { canonicalJson } from "./canonical.js";
import type { Logger } from "./log.js";
import { EventError, type Runner } from "./runner.js";

function send(res: ServerResponse, status: number, body: unknown) {
  // canonicalJson writes bigint amounts as decimal strings.
  const text = canonicalJson(body ?? null);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function authorized(req: IncomingMessage, token: string | null) {
  if (!token) return true;
  const h = req.headers.authorization ?? "";
  const given = Buffer.from(h.startsWith("Bearer ") ? h.slice(7) : "");
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

async function body(req: IncomingMessage, max = 16 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > max) throw new EventError("body too large");
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new EventError("body is not JSON");
  }
}

/**
 * Internal HTTP API for the indexer and the house runner:
 *   POST /events                               one event (see Runner.handle)
 *   GET  /host/:packId/:questionId/:outcome    pre-written host line (never waits)
 *   GET  /log?limit=                           vault decisions with rationale hashes
 *   GET  /signers                              each role's public key
 *   GET  /healthz
 */
export function createAgentsServer(runner: Runner, token: string | null, logger?: Logger): Server {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://agents");
      if (req.method === "GET" && url.pathname === "/healthz") return send(res, 200, { ok: true });
      if (!authorized(req, token)) return send(res, 401, { error: "unauthorized" });
      if (req.method === "POST" && url.pathname === "/events") return send(res, 200, await runner.handle(await body(req)));
      if (req.method === "GET" && url.pathname === "/log") {
        const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit") ?? 100) || 100));
        return send(res, 200, runner.vaultLog(limit));
      }
      if (req.method === "GET" && url.pathname === "/signers") return send(res, 200, runner.signers());
      const m = /^\/host\/([^/]+)\/([^/]+)\/(higher|lower|intro)$/.exec(url.pathname);
      if (req.method === "GET" && m) {
        const [, packId, qid, which] = m.map(decodeURIComponent) as [string, string, string, string];
        const line = which === "intro" ? runner.host.introFor(packId, qid) : runner.host.lineFor(packId, qid, which as "higher" | "lower");
        return send(res, 200, line);
      }
      return send(res, 404, { error: "not found" });
    } catch (err) {
      if (err instanceof EventError) return send(res, 400, { error: err.message });
      logger?.log("error", "agents request failed", { error: err instanceof Error ? err.message : String(err) });
      return send(res, 500, { error: "internal error" });
    }
  });
}
