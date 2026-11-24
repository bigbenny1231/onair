import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { canonicalJson } from "./canonical.js";
import type { Logger } from "./log.js";
import { EventError, type Runner } from "./runner.js";
import bs58 from "bs58";
import { corsHeaders, DailyCap, RateLimiter, ReplayGuard, verifyStudioRequest, type CreatorFactsReader } from "./studio.js";

function send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) {
  // canonicalJson writes bigint amounts as decimal strings.
  const text = canonicalJson(body ?? null);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), ...extra });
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
 *
 * Public Studio route (wallet-signed, see studio.ts; no bearer token, CORS from AGENTS_STUDIO_ORIGINS):
 *   POST /studio/screen-coin   { message, signature } with action "screen_coin" and payload
 *                              { mint, name, symbol, uri, description? }. The signer is the creator.
 *                              Bond and exclusion come from onair_core, never from the request.
 */
export interface StudioOptions {
  /** Reads onair_core for the signer. Without it the route answers 503: screening would trust the caller. */
  creatorFacts?: CreatorFactsReader;
  origins?: string[];
  now?: () => number;
  /** Read the client address from X-Forwarded-For (set by Caddy). Only on when the port is reachable through the proxy alone. */
  trustProxy?: boolean;
  /** Per client address: burst and seconds per refill (before any signature or RPC work). Default 10, one per 3 s. */
  ipLimit?: { burst: number; refillS: number };
  /** Per wallet: burst and seconds per refill (before the chain read). Default 3, one per 20 s. */
  authorityLimit?: { burst: number; refillS: number };
  /** Screenings one wallet may cause per UTC day. Default 20. */
  perAuthorityPerDay?: number;
}

function isPubkey(s: unknown): boolean {
  if (typeof s !== "string" || s.length < 32 || s.length > 44) return false;
  try {
    return bs58.decode(s).length === 32;
  } catch {
    return false;
  }
}

export function createAgentsServer(runner: Runner, token: string | null, logger?: Logger, studio: StudioOptions = {}): Server {
  const guard = new ReplayGuard();
  const now = studio.now ?? (() => Date.now());
  const ipBucket = new RateLimiter(studio.ipLimit?.burst ?? 10, studio.ipLimit?.refillS ?? 3);
  const authBucket = new RateLimiter(studio.authorityLimit?.burst ?? 3, studio.authorityLimit?.refillS ?? 20);
  const daily = new DailyCap(studio.perAuthorityPerDay ?? 20);
  const clientIp = (req: IncomingMessage) => {
    if (studio.trustProxy) {
      const xff = String(req.headers["x-forwarded-for"] ?? "").split(",").pop()?.trim();
      if (xff) return xff;
    }
    return req.socket.remoteAddress ?? "unknown";
  };
  return createServer(async (req, res) => {
    const cors = corsHeaders(req.headers.origin, studio.origins ?? []);
    try {
      const url = new URL(req.url ?? "/", "http://agents");
      if (req.method === "GET" && url.pathname === "/healthz") return send(res, 200, { ok: true });
      if (url.pathname === "/studio/screen-coin") {
        if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
        if (req.method !== "POST") return send(res, 405, { error: "method not allowed" }, cors);
        if (!studio.creatorFacts) return send(res, 503, { error: "screening needs chain reads (AGENTS_CHAIN=solana)" }, cors);
        // Cheapest checks first: a client address that floods is refused before any signature or RPC work.
        const waitIp = ipBucket.take(clientIp(req), now());
        if (waitIp) return send(res, 429, { error: "too many requests" }, { ...cors, "retry-after": String(waitIp) });
        const r = verifyStudioRequest<{ mint?: unknown; name?: unknown; symbol?: unknown; uri?: unknown; description?: unknown }>(await body(req, 16 * 1024), "screen_coin", Math.floor(now() / 1000), guard);
        const p = r.payload;
        if (typeof p.mint !== "string" || typeof p.name !== "string" || typeof p.symbol !== "string" || typeof p.uri !== "string") throw new EventError("mint, name, symbol and uri are required");
        if (p.name.length > 32 || p.symbol.length > 10 || p.uri.length > 200) throw new EventError("name, symbol or uri too long");
        // The signature is valid, so the wallet is known: bound what one wallet can cost (chain reads, models).
        const waitAuth = authBucket.take(r.authority, now());
        if (waitAuth) return send(res, 429, { error: "this wallet is screening too fast" }, { ...cors, "retry-after": String(waitAuth) });
        if (!isPubkey(p.mint)) throw new EventError("mint must be a base58 public key");
        if (!daily.take(r.authority, now())) return send(res, 429, { error: "daily screening limit reached for this wallet" }, cors);
        const facts = await studio.creatorFacts(r.authority);
        const out = await runner.handle({ type: "coin_created", coin: { mint: p.mint, name: p.name, symbol: p.symbol, uri: p.uri, description: typeof p.description === "string" ? p.description.slice(0, 500) : undefined, creator: r.authority, creatorBonded: facts.bonded, creatorExcluded: facts.excluded } });
        const sr = out as { model?: { reasons?: string[] } | null };
        return send(res, 200, { ...(out as object), reasons: sr.model?.reasons ?? [], signer: runner.signers().screening }, cors);
      }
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
      if (err instanceof EventError) return send(res, 400, { error: err.message }, cors);
      logger?.log("error", "agents request failed", { error: err instanceof Error ? err.message : String(err) });
      return send(res, 500, { error: "internal error" }, cors);
    }
  });
}
