import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { canonicalJson } from "./canonical.js";
import type { Logger } from "./log.js";
import { EventError, type Runner } from "./runner.js";
import { contentHashHex } from "./screening/swarm.js";
import type { GatewayHealth } from "./gateway-client.js";
import { sanitizeDetail } from "./sanitize.js";
import bs58 from "bs58";
import { clientIp as peerKey } from "./clientip.js";
import { corsHeaders, DailyCap, RateLimiter, ReplayGuard, TextStore, verifyMintPossession, verifyStudioRequest, type CreatorFactsReader, type MintStatusReader } from "./studio.js";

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
 *   POST /studio/screen-coin   { message, signature, mintSignature } with action "screen_coin" and payload
 *                              { mint, name, symbol, uri, description? }. The signer is the creator; `mintSignature` is the
 *                              mint keypair's own signature over the same message (it proves the creator holds the mint key).
 *                              Bond and exclusion come from onair_core, never from the request.
 *   POST /studio/text          { message, signature } with action "publish_text" and payload { text } (1 to 280 characters):
 *                              the text of a challenge title or a holder vote question, kept under its sha256.
 *   GET  /text/:hash           { text } for a stored sha256, public.
 */
export interface StudioOptions {
  /** Reads onair_core for the signer. Without it the route answers 503: screening would trust the caller. */
  creatorFacts?: CreatorFactsReader;
  origins?: string[];
  now?: () => number;
  /**
   * Reads which mint a creator may screen from the chain. Screening a mint requires that nobody else holds it: a registered
   * coin, a live attestation by another wallet or an existing token mint are refused. Without it the route still refuses a
   * mint another wallet screened through this process (in memory), but a restart forgets that.
   */
  mintStatus?: MintStatusReader;
  /** Lifetime of this process's memory of who screened which mint, seconds (the attestation lifetime). Default 86400. */
  claimTtlS?: number;
  /** Studio screenings in flight at once (each can fetch metadata and call a model). Default 8. */
  maxConcurrent?: number;
  /** The wallet-signed message must carry this as "aud" (AGENTS_STUDIO_AUDIENCE); a request signed for another deployment is refused. */
  audience?: string;
  /** Replay guard file (AGENTS_DATA_DIR/studio-replay.log): signatures survive a restart. Default memory only. */
  replayFile?: string;
  /** Where the public text store (POST /studio/text, GET /text/:hash) keeps its lines (AGENTS_DATA_DIR/texts.jsonl). Default memory only. */
  textFile?: string;
  /** Read the client address from X-Forwarded-For (set by Caddy): only the last element, and only when the TCP peer is a private address (the proxy). IPv6 clients are keyed by /64. */
  trustProxy?: boolean;
  /** Per client address: burst and seconds per refill (before any signature or RPC work). Default 10, one per 3 s. */
  ipLimit?: { burst: number; refillS: number };
  /** Per wallet: burst and seconds per refill (before the chain read). Default 3, one per 20 s. */
  authorityLimit?: { burst: number; refillS: number };
  /** Screenings one wallet may cause per UTC day. Default 20. */
  perAuthorityPerDay?: number;
  /** The gateway's health for GET /studio/ai-status (main.ts passes HttpGatewayClient.health). Without it the route reports the gateway down. */
  aiStatus?: () => Promise<GatewayHealth | undefined>;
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
  const guard = new ReplayGuard(300, 100_000, studio.replayFile);
  const texts = new TextStore({ file: studio.textFile });
  const textBucket = new RateLimiter(10, 6);
  const claims = new Map<string, { creator: string; until: number }>();
  const claimTtlMs = (studio.claimTtlS ?? 86_400) * 1000;
  const maxConcurrent = studio.maxConcurrent ?? 8;
  let inFlight = 0;
  const now = studio.now ?? (() => Date.now());
  const ipBucket = new RateLimiter(studio.ipLimit?.burst ?? 10, studio.ipLimit?.refillS ?? 3);
  // POST /studio/screen-coin has its own per-address bucket: a creator who polls GET /text/:hash or the screening reads (or a venue behind one NAT address)
  // must never spend the tokens a coin launch needs, and the other way round.
  const screenBucket = new RateLimiter(studio.ipLimit?.burst ?? 10, studio.ipLimit?.refillS ?? 3);
  const authBucket = new RateLimiter(studio.authorityLimit?.burst ?? 3, studio.authorityLimit?.refillS ?? 20);
  const daily = new DailyCap(studio.perAuthorityPerDay ?? 20);
  // ai-status has its own bucket so a page polling it never spends the tokens a creator's screen-coin or text request needs (one NAT address
  // can hold a whole venue), and the gateway's /healthz is read at most every 10 s.
  const statusBucket = new RateLimiter(30, 1);
  let statusCache: { at: number; body: unknown } | null = null;
  const clientIp = (req: IncomingMessage) => peerKey(req.socket.remoteAddress, req.headers["x-forwarded-for"], studio.trustProxy ?? false);
  return createServer(async (req, res) => {
    const cors = corsHeaders(req.headers.origin, studio.origins ?? []);
    try {
      const url = new URL(req.url ?? "/", "http://agents");
      if (req.method === "GET" && url.pathname === "/healthz") return send(res, 200, { ok: true });
      const tm = /^\/text\/([0-9a-f]{64})$/.exec(url.pathname);
      if (tm) {
        if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
        if (req.method !== "GET") return send(res, 405, { error: "method not allowed" }, cors);
        const w = ipBucket.take(clientIp(req), now());
        if (w) return send(res, 429, { error: "too many requests" }, { ...cors, "retry-after": String(w), "cache-control": "no-store" });
        const t = texts.get(tm[1]!);
        // Content-addressed (the name is the sha256 of the text): a FOUND text may be cached for good, and only that. A 404 (a hash fetched before its publish
        // completed) must never be cached, so the immutable header is set here on the 200 and not on the whole route at the edge (deploy/Caddyfile).
        return t === undefined ? send(res, 404, { error: "no such text" }, { ...cors, "cache-control": "no-store" }) : send(res, 200, { text: t }, { ...cors, "cache-control": "public, max-age=31536000, immutable" });
      }
      if (url.pathname === "/studio/text") {
        if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
        if (req.method !== "POST") return send(res, 405, { error: "method not allowed" }, cors);
        const w = ipBucket.take(clientIp(req), now());
        if (w) return send(res, 429, { error: "too many requests" }, { ...cors, "retry-after": String(w) });
        const r = verifyStudioRequest<{ text?: unknown }>(await body(req, 4 * 1024), "publish_text", Math.floor(now() / 1000), guard, 300, studio.audience);
        const wa = textBucket.take(r.authority, now());
        if (wa) return send(res, 429, { error: "this wallet is publishing too fast" }, { ...cors, "retry-after": String(wa) });
        const text = r.payload.text;
        if (typeof text !== "string" || !text.trim() || text.length > 280) throw new EventError("text must be 1 to 280 characters");
        const out = texts.put(text);
        if (!out.stored) return send(res, 503, { error: "the text store is full" }, cors);
        return send(res, 200, { hash: out.hash }, cors);
      }
      if (url.pathname === "/studio/screen-coin") {
        if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
        if (req.method !== "POST") return send(res, 405, { error: "method not allowed" }, cors);
        if (!studio.creatorFacts) return send(res, 503, { error: "screening needs chain reads (AGENTS_CHAIN=solana)" }, cors);
        // Cheapest checks first: a client address that floods is refused before any signature or RPC work.
        const waitIp = screenBucket.take(clientIp(req), now());
        if (waitIp) return send(res, 429, { error: "too many requests" }, { ...cors, "retry-after": String(waitIp) });
        const rawBody = (await body(req, 16 * 1024)) as { message?: unknown; mintSignature?: unknown };
        // RT-C-4: the mint keypair signs the same message, so a wallet cannot screen (and claim) a mint address it does not hold the key of.
        // Checked before the wallet's signature is spent (a missing proof leaves the signed message reusable).
        try {
          const m = typeof rawBody.message === "string" ? (JSON.parse(rawBody.message) as { payload?: { mint?: unknown } }) : undefined;
          if (m && typeof m.payload?.mint === "string") verifyMintPossession(String(rawBody.message), rawBody.mintSignature, m.payload.mint);
        } catch (e) { if (e instanceof EventError) throw e; /* not JSON: verifyStudioRequest says so */ }
        const r = verifyStudioRequest<{ mint?: unknown; name?: unknown; symbol?: unknown; uri?: unknown; description?: unknown }>(rawBody, "screen_coin", Math.floor(now() / 1000), guard, 300, studio.audience);
        const p = r.payload;
        if (typeof p.mint !== "string" || typeof p.name !== "string" || typeof p.symbol !== "string" || typeof p.uri !== "string") throw new EventError("mint, name, symbol and uri are required");

        if (p.name.length > 32 || p.symbol.length > 10 || p.uri.length > 200) throw new EventError("name, symbol or uri too long");
        // The signature is valid, so the wallet is known: bound what one wallet can cost (chain reads, models).
        const waitAuth = authBucket.take(r.authority, now());
        if (waitAuth) return send(res, 429, { error: "this wallet is screening too fast" }, { ...cors, "retry-after": String(waitAuth) });
        if (!isPubkey(p.mint)) throw new EventError("mint must be a base58 public key");
        if (!daily.take(r.authority, now())) return send(res, 429, { error: "daily screening limit reached for this wallet" }, cors);
        if (inFlight >= maxConcurrent) return send(res, 503, { error: "the screener is busy; retry in a moment" }, { ...cors, "retry-after": "5" });
        // A mint belongs to the first wallet that screens it: another wallet cannot overwrite that attestation or reserve its ticker.
        const nowMs = now();
        if (claims.size > 50_000) for (const [m, c] of claims) if (c.until <= nowMs) claims.delete(m);
        const live = (m: string) => { const c = claims.get(m); return c && c.until > nowMs ? c : undefined; };
        const mine = (m: string) => live(m)?.creator === r.authority;
        const claimedBy = (m: string) => { const c = live(m); return c !== undefined && c.creator !== r.authority; };
        if (claimedBy(p.mint)) return send(res, 409, { error: "this mint is already being screened by another wallet" }, cors);
        let tookClaim = false;
        inFlight++;
        try {
          const facts = await studio.creatorFacts(r.authority);
          // Only a wallet that can be attested (bonded, not excluded) takes or reads anything about the mint; the others get an
          // answer without any chain or network work. The claim is taken in the same synchronous step as its check, so two
          // concurrent requests for one mint cannot both pass.
          if (facts.bonded && !facts.excluded) {
            if (claimedBy(p.mint)) return send(res, 409, { error: "this mint is already being screened by another wallet" }, cors);
            if (!mine(p.mint)) { claims.set(p.mint, { creator: r.authority, until: nowMs + claimTtlMs }); tookClaim = true; }
          }
          // The chain is the record of ownership (it outlives this process): a registered coin, a live attestation by another
          // wallet or an existing token mint all mean the mint is not this wallet's to screen.
          if (studio.mintStatus && facts.bonded && !facts.excluded) {
            const st = await studio.mintStatus(p.mint);
            const other = st.coinCreator !== null ? true : st.screening && st.screening.creator !== r.authority && (st.screening.used || st.screening.expiresAtS * 1000 > nowMs);
            if (st.exists || other) {
              if (tookClaim) claims.delete(p.mint);
              return send(res, 409, { error: st.coinCreator !== null ? "this mint is already registered as a coin" : st.exists ? "a token already exists at this mint address" : "this mint is already screened by another wallet" }, cors);
            }
          }
          const out = await runner.handle({ type: "coin_created", coin: { mint: p.mint, name: p.name, symbol: p.symbol, uri: p.uri, description: typeof p.description === "string" ? p.description.slice(0, 500) : undefined, creator: r.authority, creatorBonded: facts.bonded, creatorExcluded: facts.excluded } });
          const sr = out as { status?: string; model?: { reasons?: string[] } | null; heldReason?: string };
          // A held screening (the model could not answer, the chain was slow) judged nothing: it does not use up the wallet's daily allowance.
          if (sr.status === "held") daily.refund(r.authority, now());
          return send(res, 200, { ...(out as object), reasons: sr.model?.reasons ?? [], heldReason: sr.heldReason ?? null, signer: runner.signers().screening }, cors);
        } catch (e) {
          if (tookClaim) claims.delete(p.mint);
          throw e;
        } finally {
          inFlight--;
        }
      }
      // Whether the AI side can answer, for the coin page and the deploy smoke check: the gateway's own health, sanitized. Public, rate limited.
      if (url.pathname === "/studio/ai-status") {
        if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
        if (req.method !== "GET") return send(res, 405, { error: "method not allowed" }, cors);
        const w = statusBucket.take(clientIp(req), now());
        if (w) return send(res, 429, { error: "too many requests" }, { ...cors, "retry-after": String(w), "cache-control": "no-store" });
        if (!statusCache || now() - statusCache.at >= 10_000) {
          const h = studio.aiStatus ? await studio.aiStatus() : undefined;
          // The detail is public: sanitized again here (shorter cap), whatever the client returned.
          const lf = h?.lastFailure ? { ...h.lastFailure, detail: sanitizeDetail(h.lastFailure.detail, 120) } : null;
          statusCache = { at: now(), body: { gateway: h ? "up" : "down", anthropicKey: h?.providers.anthropic === true, lastFailure: lf, lastOkAt: h?.lastOkAt ?? null, ...(h?.spend ? { spend: h.spend } : {}) } };
        }
        return send(res, 200, statusCache.body, { ...cors, "cache-control": "no-store" });
      }
      // What a screening bound (RT-C-11): the result hash behind the attestation's rationale, the digests of the metadata and image the
      // screener judged, and (?recheck=1) whether the URI still serves those bytes. Public and read-only.
      const sm = /^\/studio\/screening\/([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(url.pathname);
      if (sm) {
        if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
        if (req.method !== "GET") return send(res, 405, { error: "method not allowed" }, cors);
        const w = ipBucket.take(clientIp(req), now());
        if (w) return send(res, 429, { error: "too many requests" }, { ...cors, "retry-after": String(w) });
        const rec = runner.swarm.resultFor(sm[1]!);
        if (!rec) return send(res, 404, { error: "no screening for this mint on this service" }, cors);
        let recheck: unknown;
        if (url.searchParams.get("recheck") === "1") {
          if (inFlight >= maxConcurrent) return send(res, 503, { error: "the screener is busy; retry in a moment" }, { ...cors, "retry-after": "5" });
          inFlight++;
          try { recheck = await runner.swarm.recheckMetadata(sm[1]!); } finally { inFlight--; }
        }
        return send(res, 200, { mint: rec.mint, status: rec.status, resultHash: rec.resultHash, uri: rec.uri ?? null, bound: rec.bound ?? null, contentHash: rec.contentHash ?? (rec.bound ? contentHashHex(rec.bound) : null), checks: rec.checks, tx: rec.tx ?? null, ...(recheck ? { recheck } : {}) }, cors);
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
