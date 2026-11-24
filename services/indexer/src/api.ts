/**
 * REST + WebSocket push API over the indexed data, in the front end's contract shapes
 * (docs/build/INDEXER_API.md). Read-only except POST /v1/admin/meta (bearer token).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, createPublicKey, timingSafeEqual, verify as edVerify } from "node:crypto";
import { getAddressEncoder, type Address } from "@solana/kit";
import { WebSocketServer, type WebSocket } from "ws";
import type { AccountRow, Db, EventRow } from "./db.ts";
import type { Ingestor } from "./ingest.ts";
import { ipKey, isPrivatePeer as isPrivate, parseTarget } from "./net.ts";
import { Views, type Mode } from "./views.ts";

export interface ApiOptions {
  db: Db;
  ingestor?: Ingestor;
  adminToken?: string | null;
  /** Allowed CORS origin ("*" by default: the API is public, read-only data). */
  corsOrigin?: string;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  /** Mints the wallet holds a non-zero balance of (RPC getTokenAccountsByOwner); used for chat badges. */
  heldMints?: (wallet: string) => Promise<string[]>;
  /** WebSocket clients one client address may hold (default 20). */
  wsMaxPerIp?: number;
  /** Believe X-Forwarded-For from a private-network peer (the Caddy container). Default true; false = always the socket address. */
  trustProxy?: boolean;
  /** Unix seconds the process started (tests; default now): question messages signed before it are refused. */
  startedAtS?: number;
}

/** Peers on the internal network (loopback, RFC 1918, ULA): the only ones whose X-Forwarded-For is believed. */
export const isPrivatePeer = isPrivate;

/**
 * The client address of a request: the socket's, or, when the socket peer is on the internal network (Caddy), the
 * address Caddy wrote in X-Forwarded-For (it overwrites what the client sent). `internal` = a service call with no
 * header (the relay), which is not an internet client.
 */
export function clientIp(req: IncomingMessage, trustProxy = true): { ip: string; internal: boolean } {
  const peer = req.socket.remoteAddress ?? "?";
  if (trustProxy && isPrivatePeer(peer)) {
    const xff = String(req.headers["x-forwarded-for"] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    if (xff.length) return { ip: ipKey(xff[xff.length - 1]!), internal: false };
    return { ip: ipKey(peer), internal: true };
  }
  return { ip: ipKey(peer), internal: false };
}

type Handler = (p: Record<string, string>, q: URLSearchParams, req: IncomingMessage) => Promise<unknown>;

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
function addr(v: string | undefined, what: string): string {
  if (!v || !ADDR.test(v)) throw new HttpError(400, `${what} must be a base58 address`);
  return v;
}
function intParam(q: URLSearchParams, k: string, d: number, max: number): number {
  const v = q.get(k);
  if (v === null) return d;
  const x = Number(v);
  if (!Number.isInteger(x) || x < 1) throw new HttpError(400, `${k} must be a positive integer`);
  return Math.min(x, max);
}
function mode(q: URLSearchParams): Mode {
  const m = q.get("mode") ?? "play";
  if (m !== "play" && m !== "real") throw new HttpError(400, "mode must be play or real");
  return m;
}
/** Bounded memo with per-key in-flight sharing: the same key is computed at most once per `ttlMs`. */
class TtlCache<T> {
  private hits = new Map<string, { at: number; v: T }>();
  private flights = new Map<string, Promise<T>>();
  private readonly ttlMs: number;
  private readonly max: number;
  constructor(ttlMs: number, max = 2000) {
    this.ttlMs = ttlMs;
    this.max = max;
  }
  /** True when `get(key)` would be answered without new work: a fresh entry or a computation already in flight. */
  fresh(key: string): boolean {
    const hit = this.hits.get(key);
    return (!!hit && Date.now() - hit.at < this.ttlMs) || this.flights.has(key);
  }
  async get(key: string, compute: () => Promise<T>): Promise<T> {
    const hit = this.hits.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.v;
    const live = this.flights.get(key);
    if (live) return live;
    const p = compute()
      .then((v) => {
        this.hits.set(key, { at: Date.now(), v });
        if (this.hits.size > this.max) this.hits.delete(this.hits.keys().next().value!);
        return v;
      })
      .finally(() => this.flights.delete(key));
    this.flights.set(key, p);
    return p;
  }
}

/** Topics a WebSocket client may subscribe to: fixed names and `<kind>:<base58 address>`. */
const FIXED_TOPICS = new Set(["events", "vaultlog", "disputes"]);
export function validTopic(t: string): boolean {
  if (FIXED_TOPICS.has(t)) return true;
  const m = /^(call|ride|wallet):(.+)$/.exec(t);
  return !!m && ADDR.test(m[2]!);
}
const MAX_WS_CLIENTS = 2000;
/** Slots only internal services (the relay's call feed) may use, so a flood of public sockets cannot lock them out. */
const WS_INTERNAL_RESERVE = 50;
const DEFAULT_WS_PER_IP = 20;
const WS_SKIP_BYTES = 1024 * 1024;
const WS_TERMINATE_BYTES = 4 * 1024 * 1024;
const HEAVY_CONCURRENCY = 2;
const HELD_MINTS_TTL_MS = 60_000;
const HELD_MINTS_CONCURRENCY = 4;
const LEADERBOARD_TTL_MS = 5_000;

/** Sliding-window limiter: at most `max` hits per key within `windowMs`. */
class RateLimit {
  private hits = new Map<string, number[]>();
  private readonly max: number;
  private readonly windowMs: number;
  constructor(max: number, windowMs: number) {
    this.max = max;
    this.windowMs = windowMs;
  }
  take(key: string, now = Date.now()): boolean {
    const xs = (this.hits.get(key) ?? []).filter((t) => t > now - this.windowMs);
    if (xs.length >= this.max) { this.hits.set(key, xs); return false; }
    xs.push(now); this.hits.set(key, xs);
    if (this.hits.size > 5000) for (const [k, v] of this.hits) if (!v.length || v[v.length - 1]! <= now - this.windowMs) this.hits.delete(k);
    return true;
  }
}

/**
 * A creator's question metadata, signed by their wallet (POST /v1/questions). The message is JSON:
 * { domain: "onair-question-meta-v1", authority, stream, questionHash, text, template?, params?, ts } and the signature
 * is Ed25519 over its exact UTF-8 bytes (hex). The relay forwards a creator's call to their Bridge only with this metadata.
 */
export const QUESTION_META_DOMAIN = "onair-question-meta-v1";
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");
const TEMPLATE_RE = /^[A-Za-z0-9_.-]{1,64}$/;

const found = <T>(v: T | null | undefined, what: string): T => {
  if (v == null) throw new HttpError(404, `${what} not found`);
  return v;
};

async function body(req: IncomingMessage, max = 64 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw new HttpError(413, "body too large");
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "body must be JSON");
  }
}

export function createApi(o: ApiOptions): { server: Server; wss: WebSocketServer; views: Views } {
  const views = new Views(o.db);
  // Public routes that fan out to RPC or heavy SQL are memoized and bounded (OFF-INDEX-RELAY-3).
  const heldCache = new TtlCache<string[]>(HELD_MINTS_TTL_MS, 5000);
  let heldRunning = 0;
  const heldMints = async (wallet: string): Promise<string[]> => {
    if (!o.heldMints) return [];
    return heldCache.get(wallet, async () => {
      if (heldRunning >= HELD_MINTS_CONCURRENCY) throw new HttpError(503, "busy, try again shortly");
      heldRunning++;
      try {
        return await o.heldMints!(wallet);
      } finally {
        heldRunning--;
      }
    });
  };
  const leaderboardCache = new TtlCache<unknown>(LEADERBOARD_TTL_MS, 200);
  // Whole-table reads (catalog, markets, events, leaderboard): memoized briefly, rate limited per address (internal
  // callers such as the relay are exempt) and with a cap on computations in flight.
  const scanCache = new TtlCache<unknown>(2_000, 100);
  // R2 (RT-D-7): one shared 60/min bucket made a normal page (a markets call per row, catalog, leaderboard) and several users
  // behind one address hit 429. Now: every request to these routes takes a token from a generous per-address "reads" bucket
  // (flood control), but only a request that starts NEW work (cache miss) takes one from its route family's compute bucket.
  // Cache hits and joins of an in-flight computation do no work and are not charged against the compute buckets.
  const readsByIp = new RateLimit(3000, 60_000);
  const computeByIp = { scan: new RateLimit(120, 60_000), board: new RateLimit(60, 60_000), events: new RateLimit(60, 60_000) };
  let heavyRunning = 0;
  const heavyGate = (req: IncomingMessage, family: keyof typeof computeByIp, cached: boolean) => {
    const who = clientIp(req, o.trustProxy ?? true);
    if (who.internal) return;
    if (!readsByIp.take(who.ip)) throw new HttpError(429, "slow down");
    if (!cached && !computeByIp[family].take(who.ip)) throw new HttpError(429, "slow down");
  };
  const routes: [string, RegExp, string[], Handler][] = [];
  const route = (method: string, path: string, h: Handler) => {
    const keys: string[] = [];
    const re = new RegExp(`^${path.replace(/:(\w+)/g, (_m, k: string) => (keys.push(k), "([^/]+)"))}$`);
    routes.push([method, re, keys, h]);
  };

  route("GET", "/healthz", async () => ({ ok: true, stored: o.ingestor?.stored ?? null }));
  route("GET", "/v1/catalog", async (_p, _q, req) => (heavyGate(req, "scan", scanCache.fresh("catalog")), scanCache.get("catalog", () => views.catalog())));
  route("GET", "/v1/questions/:hash", async (p) => {
    if (!/^[0-9a-f]{64}$/.test(p.hash ?? "")) throw new HttpError(400, "hash must be 64 lowercase hex characters");
    return found(await views.question(p.hash!), "question");
  });
  route("GET", "/v1/badges/:addr", async (p, q) => {
    const wallet = addr(p.addr, "wallet");
    const held = await heldMints(wallet).catch(() => []);
    return views.badges(wallet, held, q.get("stream") ? addr(q.get("stream")!, "stream") : undefined);
  });
  route("GET", "/v1/streams", async () => views.streams());
  route("GET", "/v1/streams/:id", async (p) => found(await views.stream(addr(p.id, "stream")), "stream"));
  route("GET", "/v1/streams/:id/call", async (p) => found(await views.currentCall(addr(p.id, "stream")), "call"));
  route("GET", "/v1/streams/:id/calls", async (p, q) => views.callHistory(addr(p.id, "stream"), intParam(q, "limit", 50, 500)));
  route("GET", "/v1/streams/:id/ride", async (p) => found((await views.rides(addr(p.id, "stream")))[0], "ride"));
  route("GET", "/v1/streams/:id/markets", async (p) => views.markets(addr(p.id, "stream")));
  route("GET", "/v1/creators", async () => views.creators());
  route("GET", "/v1/creators/:id", async (p) => found(await views.creator(addr(p.id, "creator")), "creator"));
  route("GET", "/v1/creators/:id/bridge-calls", async (p) => views.bridgeCalls(addr(p.id, "creator")));
  route("GET", "/v1/calls/:id", async (p) => found(await views.call(addr(p.id, "call")), "call"));
  route("GET", "/v1/rides", async (_p, q) => views.rides(q.get("stream") ? addr(q.get("stream")!, "stream") : undefined));
  route("GET", "/v1/markets", async (_p, q, req) => {
    const st = q.get("stream") ? addr(q.get("stream")!, "stream") : undefined;
    heavyGate(req, "scan", scanCache.fresh(`markets:${st ?? ""}`));
    return scanCache.get(`markets:${st ?? ""}`, () => views.markets(st));
  });
  route("GET", "/v1/perps", async () => views.perps());
  route("GET", "/v1/coins", async () => views.coins());
  route("GET", "/v1/vaults", async () => views.vaults());
  route("GET", "/v1/vaults/log", async (_p, q) => views.vaultLog(q.get("vault") ? addr(q.get("vault")!, "vault") : undefined, intParam(q, "limit", 100, 1000)));
  route("GET", "/v1/proofs/:callId", async (p) => found(await views.proof(addr(p.callId, "call")), "proof"));
  route("GET", "/v1/resolvers", async () => views.resolvers());
  route("GET", "/v1/disputes", async () => views.disputes());
  route("GET", "/v1/wallets/:addr", async (p) => views.holdings(addr(p.addr, "wallet")));
  route("GET", "/v1/leaderboard", async (_p, q, req) => {
    const m = mode(q);
    const days = intParam(q, "days", 30, 365);
    const limit = intParam(q, "limit", 50, 500);
    heavyGate(req, "board", leaderboardCache.fresh(`${m}:${days}`));
    // One computation per (mode, days): the ranking is built once at full depth and every `limit` is a slice of it, so
    // varying `limit` never costs another query (RT-D-7). Distinct computations in flight are capped.
    const full = (await leaderboardCache.get(`${m}:${days}`, async () => {
      if (heavyRunning >= HEAVY_CONCURRENCY) throw new HttpError(503, "busy, try again shortly");
      heavyRunning++;
      try {
        return await views.leaderboard(m, days, 500);
      } finally {
        heavyRunning--;
      }
    })) as unknown[];
    return full.slice(0, limit);
  });
  route("GET", "/v1/events", async (_p, q, req) => {
    heavyGate(req, "events", false); // an uncached query: every request is real work
    const where: string[] = ["true"];
    const params: unknown[] = [];
    for (const k of ["program", "name", "signature"] as const) {
      const v = q.get(k);
      if (v) {
        params.push(v);
        where.push(`${k} = $${params.length}`);
      }
    }
    const since = q.get("sinceSlot");
    if (since !== null) {
      const slot = Number(since);
      if (since.trim() === "" || !Number.isSafeInteger(slot) || slot < 0) throw new HttpError(400, "sinceSlot must be a non-negative integer");
      params.push(slot);
      where.push(`slot >= $${params.length}`);
    }
    return o.db.events(where.join(" AND "), params, intParam(q, "limit", 200, 5000));
  });
  route("POST", "/v1/admin/meta", async (_p, _q, req) => {
    const token = o.adminToken;
    const auth = req.headers.authorization ?? "";
    const given = Buffer.from(auth.replace(/^Bearer /, ""));
    if (!token || given.length !== Buffer.byteLength(token) || !timingSafeEqual(given, Buffer.from(token))) throw new HttpError(401, "unauthorized");
    const b = (await body(req)) as { items?: { kind: string; id: string; data: Record<string, unknown> }[] } & { kind?: string; id?: string; data?: Record<string, unknown> };
    const items = b.items ?? [b as { kind: string; id: string; data: Record<string, unknown> }];
    for (const it of items) {
      if (!["stream", "creator", "question", "market", "perp", "coin", "resolver"].includes(it.kind)) throw new HttpError(400, `unknown meta kind ${it.kind}`);
      if (typeof it.id !== "string" || !it.id || it.id.length > 128 || !it.data || typeof it.data !== "object") throw new HttpError(400, "meta needs id and data");
      await o.db.putMeta(it.kind, it.id, it.data);
    }
    return { ok: true, count: items.length };
  });

  // Signed question metadata: bounded per real client address (before any body or signature work, so junk cannot
  // reach the crypto) and, once the signature is proven, per signing wallet. The address comes from Caddy's
  // X-Forwarded-For, believed only from a private-network peer (clientIp).
  const metaByIp = new RateLimit(30, 60_000);
  const metaByWallet = new RateLimit(12, 60_000);
  const seenSigs = new Map<string, number>();
  // The replay guard is memory only, so a message signed before this process started is refused: whatever was captured
  // before a restart can no longer be replayed after it (RT-D-15). The creator's client just signs a fresh one.
  const startedAtS = o.startedAtS ?? Math.floor(Date.now() / 1000);
  route("POST", "/v1/questions", async (_p, _q, req) => {
    if (!metaByIp.take(clientIp(req, o.trustProxy ?? true).ip)) throw new HttpError(429, "slow down");
    const b = (await body(req, 8 * 1024)) as { message?: unknown; signature?: unknown } | null;
    if (!b || typeof b.message !== "string" || typeof b.signature !== "string") throw new HttpError(400, "message and signature are required");
    if (!/^[0-9a-f]{128}$/i.test(b.signature)) throw new HttpError(400, "signature must be 64 bytes of hex");
    let m: { domain?: unknown; authority?: unknown; stream?: unknown; questionHash?: unknown; text?: unknown; template?: unknown; params?: unknown; ts?: unknown };
    try { m = JSON.parse(b.message); } catch { throw new HttpError(400, "message is not JSON"); }
    if (m.domain !== QUESTION_META_DOMAIN) throw new HttpError(400, "wrong domain");
    const authority = addr(typeof m.authority === "string" ? m.authority : undefined, "authority");
    const stream = addr(typeof m.stream === "string" ? m.stream : undefined, "stream");
    if (typeof m.ts !== "number" || Math.abs(Date.now() / 1000 - m.ts) > 300) throw new HttpError(400, "message is too old or from the future");
    if (m.ts < startedAtS) throw new HttpError(400, "message was signed before this service started; sign it again");
    if (typeof m.text !== "string" || !m.text.trim() || m.text.length > 280) throw new HttpError(400, "text must be 1 to 280 characters");
    if (typeof m.questionHash !== "string" || !/^[0-9a-f]{64}$/.test(m.questionHash)) throw new HttpError(400, "questionHash must be 64 lowercase hex characters");
    if (createHash("sha256").update(m.text, "utf8").digest("hex") !== m.questionHash) throw new HttpError(400, "questionHash is not the sha256 of text");
    if (m.template !== undefined && (typeof m.template !== "string" || !TEMPLATE_RE.test(m.template))) throw new HttpError(400, "template must be a short name");
    if (m.params !== undefined && (typeof m.params !== "object" || m.params === null || Array.isArray(m.params) || JSON.stringify(m.params).length > 1024)) throw new HttpError(400, "params must be an object under 1 KB");
    // The signature is the wallet's own (checked before anything else is read from the chain).
    let ok = false;
    try {
      const pub = Buffer.from(getAddressEncoder().encode(authority as Address));
      ok = edVerify(null, Buffer.from(b.message, "utf8"), createPublicKey({ key: Buffer.concat([SPKI_ED25519, pub]), format: "der", type: "spki" }), Buffer.from(b.signature, "hex"));
    } catch { ok = false; }
    if (!ok) throw new HttpError(401, "bad signature");
    if (!metaByWallet.take(authority)) throw new HttpError(429, "slow down");
    // A captured signed message cannot be replayed inside its 300 s window (it could revert newer params).
    const nowS = Date.now();
    for (const [k, t] of seenSigs) if (nowS - t > 330_000) seenSigs.delete(k); else break;
    if (seenSigs.has(b.signature.toLowerCase())) throw new HttpError(409, "this signed message was already received");
    // The chain decides who may speak for a stream: its authority or its operator, on a creator stream (never a house channel).
    const st = await o.db.account(stream);
    if (!st || st.name !== "Stream") throw new HttpError(404, "stream not found");
    if (st.data.is_house === true || st.data.is_house === "true") throw new HttpError(403, "house channels publish their own questions");
    if (authority !== st.data.authority && authority !== st.data.operator) throw new HttpError(403, "only the stream's authority or operator may publish its questions");
    // ...and only for a question that stream actually opened: the metadata is bound to a Call on it.
    const call = (await o.db.accountsByName("Call", "AND data->>'stream' = $2 AND data->>'question_hash' = $3", [stream, m.questionHash]))[0];
    if (!call) throw new HttpError(409, "no call on this stream asks that question yet (retry once the call is indexed)");
    // The text is bound to its hash (sha256), so it is the same whoever publishes it: stored under the hash alone.
    await o.db.putMeta("question", m.questionHash, { text: m.text });
    // Template and params are the creator's own and are stored per (stream, hash): another creator opening a call with
    // the same question hash on THEIR stream cannot overwrite them. Replaced as a whole, so a field can be unset.
    await o.db.replaceMeta("qmeta", `${stream}:${m.questionHash}`, { ...(m.template !== undefined ? { template: m.template } : {}), ...(m.params !== undefined ? { params: m.params } : {}) });
    seenSigs.set(b.signature.toLowerCase(), nowS);
    if (seenSigs.size > 5000) seenSigs.delete(seenSigs.keys().next().value!);
    return { ok: true };
  });

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    // Nothing in here may reject: an escaped error would be an unhandled rejection (RT-D-1).
    try {
      await handle(req, res);
    } catch (e) {
      o.log?.("request crashed", { error: String(e) });
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end('{"error":"internal error"}');
    }
  });
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader("access-control-allow-origin", o.corsOrigin ?? "*");
    res.setHeader("access-control-allow-headers", "content-type, authorization");
    if (req.method === "OPTIONS") return void res.writeHead(204).end();
    const url = parseTarget(req.url);
    if (!url) return void res.writeHead(400, { "content-type": "application/json" }).end('{"error":"bad request target"}');
    try {
      for (const [m, re, keys, h] of routes) {
        if (m !== req.method) continue;
        const mm = re.exec(url.pathname);
        if (!mm) continue;
        const p: Record<string, string> = {};
        try {
          keys.forEach((k, i) => (p[k] = decodeURIComponent(mm[i + 1]!)));
        } catch {
          throw new HttpError(400, "malformed percent-escape in the path");
        }
        const out = await h(p, url.searchParams, req);
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
        return;
      }
      throw new HttpError(404, "not found");
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) o.log?.("request failed", { path: url.pathname, error: String(e) });
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: status === 500 ? "internal error" : (e as Error).message }));
    }
  }

  /* ---------------- WebSocket push: /v1/ws ---------------- */
  // Client sends {"subscribe": ["call:<stream>", "ride:<stream>", "events", "vaultlog", "disputes", "wallet:<addr>"]}
  // (or "unsubscribe"); the server pushes {"topic", "data"} with the same shapes as REST.
  const wss = new WebSocketServer({ server, path: "/v1/ws", maxPayload: 16 * 1024 });
  const subs = new Map<WebSocket, Set<string>>();
  const perIpSockets = new Map<string, number>();
  wss.on("connection", (ws, req) => {
    const who = clientIp(req, o.trustProxy ?? true);
    // Public clients: capped per address and kept out of the slots reserved for internal services.
    if (!who.internal && (subs.size >= MAX_WS_CLIENTS - WS_INTERNAL_RESERVE || (perIpSockets.get(who.ip) ?? 0) >= (o.wsMaxPerIp ?? DEFAULT_WS_PER_IP))) return void ws.close(1013, "too many clients");
    if (subs.size >= MAX_WS_CLIENTS) return void ws.close(1013, "too many clients");
    if (!who.internal) perIpSockets.set(who.ip, (perIpSockets.get(who.ip) ?? 0) + 1);
    subs.set(ws, new Set());
    let tokens = 10;
    let tokensAt = Date.now();
    ws.on("message", (raw) => {
      // subscribe / unsubscribe changes: a burst of ten, then two a second
      const t = Date.now();
      tokens = Math.min(10, tokens + ((t - tokensAt) / 1000) * 2);
      tokensAt = t;
      if (tokens < 1) return;
      tokens -= 1;
      let m: { subscribe?: string[] | string; unsubscribe?: string[] | string };
      try {
        m = JSON.parse(String(raw));
      } catch {
        return sendTo(ws, JSON.stringify({ error: "messages must be JSON" }));
      }
      const set = subs.get(ws)!;
      for (const t of [m.subscribe ?? []].flat()) if (typeof t === "string" && t.length < 80 && set.size < 64 && validTopic(t)) set.add(t);
      for (const t of [m.unsubscribe ?? []].flat()) set.delete(t);
      sendTo(ws, JSON.stringify({ subscribed: [...set] }));
    });
    ws.on("close", () => {
      subs.delete(ws);
      if (!who.internal) {
        const n = (perIpSockets.get(who.ip) ?? 1) - 1;
        if (n <= 0) perIpSockets.delete(who.ip);
        else perIpSockets.set(who.ip, n);
      }
    });
  });

  // A reader that does not drain gets nothing more past 1 MB queued, and is cut off past 4 MB: server memory must not
  // grow with a stalled client (RT-D-6).
  const sendTo = (ws: WebSocket, msg: string) => {
    if (ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount > WS_TERMINATE_BYTES) return void ws.terminate();
    if (ws.bufferedAmount > WS_SKIP_BYTES) return;
    ws.send(msg);
  };
  const push = (topic: string, data: unknown) => {
    const msg = JSON.stringify({ topic, data });
    for (const [ws, set] of subs) if (set.has(topic)) sendTo(ws, msg);
  };
  const wants = (topic: string) => [...subs.values()].some((s) => s.has(topic));

  // Coalesce bursts: one recompute per topic per 150 ms.
  const pending = new Map<string, () => Promise<unknown>>();
  let timer: NodeJS.Timeout | null = null;
  const schedule = (topic: string, f: () => Promise<unknown>) => {
    if (!wants(topic)) return;
    pending.set(topic, f);
    timer ??= setTimeout(async () => {
      timer = null;
      const jobs = [...pending.entries()];
      pending.clear();
      for (const [t, g] of jobs) {
        try {
          const data = await g();
          if (data != null) push(t, data);
        } catch (e) {
          o.log?.("push failed", { topic: t, error: String(e) });
        }
      }
    }, 150);
  };

  // Call status moves with the clock (open -> closed -> watch -> resolving), so subscribed calls
  // are recomputed every second as well as on account changes.
  const ticker = setInterval(() => {
    const topics = new Set([...subs.values()].flatMap((s) => [...s]));
    for (const t of topics) if (t.startsWith("call:")) schedule(t, () => views.currentCall(t.slice(5)));
  }, 1000);
  ticker.unref();
  server.on("close", () => clearInterval(ticker));

  if (o.ingestor) {
    o.ingestor.on("account", (a: AccountRow) => {
      if (a.name === "Call") schedule(`call:${a.data.stream}`, () => views.currentCall(String(a.data.stream)));
      if (a.name === "RideRound") schedule(`ride:${a.data.stream}`, async () => (await views.rides(String(a.data.stream)))[0]);
      if (a.name === "Dispute" || a.name === "Panel") schedule("disputes", () => views.disputes());
      const owner = a.data.owner;
      if (typeof owner === "string") schedule(`wallet:${owner}`, () => views.holdings(owner));
    });
    // A transaction forked out after it was pushed: tell subscribers to retract what they showed for it.
    o.ingestor.on("dropped", (signatures: string[]) => push("events", { retract: signatures }));
    o.ingestor.on("event", (e: EventRow) => {
      push("events", e);
      if (e.program === "quorum_vaults") schedule("vaultlog", () => views.vaultLog(undefined, 20));
    });
  }

  return { server, wss, views };
}
