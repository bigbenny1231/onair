/**
 * REST + WebSocket push API over the indexed data, in the front end's contract shapes
 * (docs/build/INDEXER_API.md). Read-only except POST /v1/admin/meta (bearer token).
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify as edVerify } from "node:crypto";
import { getAddressEncoder, getBase58Encoder, type Address } from "@solana/kit";
import { WebSocketServer, type WebSocket } from "ws";
import type { AccountRow, Db, EventRow } from "./db.ts";
import type { Ingestor } from "./ingest.ts";
import { ipKey, isPrivatePeer as isPrivate, parseTarget } from "./net.ts";
import { parseFeedEvent } from "./feed-score.ts";
import { CREATOR_META_KINDS, MetaError, UNIQUE_FIELDS, creatorMetaMessage, normalizeMeta, type CreatorMetaKind } from "./creator-meta.ts";
import { FEED_VALUE_KIND, Views, coinSymbol, type Mode } from "./views.ts";
import { COIN_META_FILE, coinMetaJson, coinSvg, parseScreened, type ScreenedCoin } from "./coin-meta.ts";

export interface ApiOptions {
  db: Db;
  ingestor?: Ingestor;
  adminToken?: string | null;
  /**
   * Bearer token for the internal routes (INDEXER_INTERNAL_TOKEN, P5-10): /v1/admin/* (the admin token also works there) and
   * the agents' scan routes (/v1/vault-state, /v1/perps?compact=1, /v1/markets?open=1, /v1/events?kind=...). Unset: those scan
   * routes answer 401 to everyone (fail closed).
   */
  internalToken?: string | null;
  /** Aggregate computations that may run at once across all routes (default 4); more answer 503. */
  scanConcurrency?: number;
  /** Accrued partner fees of DBC pools, for GET /v1/events?kind=fee_sweeps (RPC; bounded and cached here). */
  poolFees?: (pools: string[]) => Promise<Map<string, { baseFee: string; quoteFee: string }>>;
  /** Streams one wallet may follow (default 200). */
  maxFollows?: number
  /**
   * A wallet's follow list is private by default: it is read with a short-lived session token the wallet obtained with ONE signature (POST /v1/follows/session),
   * and so is the follows:<wallet> push topic. `true` brings the old public GET /v1/follows/:wallet back (INDEXER_FOLLOWS_PUBLIC=true).
   */
  followsPublic?: boolean;
  /** Lifetime of a follows session token in seconds (default 7200, at most 86400). */
  followSessionTtlS?: number;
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
  /** Per-address, per-minute budgets of the compute buckets (cache misses only) and the flood gate; env INDEXER_RL_SCAN / _BOARD / _EVENTS / _READS. */
  limits?: { scan?: number; board?: number; events?: number; reads?: number };
  /** POST /v1/creator-meta: reads the on-chain owner of a stream / coin / creator (tests inject a fake; default reads the indexed accounts). */
  creatorMetaPerMin?: number;
  /**
   * Public base of GET /v1/coin-meta (COIN_META_PUBLIC_BASE, e.g. https://<box>/api/v1/coin-meta): the metadata JSON's image points at `${base}/<mint>.svg`.
   * Unset: derived from the request (https and /api in front when Caddy forwarded it).
   */
  coinMetaBase?: string;
  /**
   * The coin screener's results (SCREENING_RESULTS_URL, e.g. http://agents:8788/studio/screening): GET <url>/<mint> answers the screening whose
   * bound.description is sha256 of the description the screener judged. GET /v1/coin-meta serves a creator's pitch only when it matches that digest.
   * Unset (or the screener unreachable): no description is served.
   */
  screeningResultsUrl?: string;
  /** Tests inject the screener read (default: fetch screeningResultsUrl). null = no passed screening for this mint. */
  screenedCoin?: (mint: string) => Promise<ScreenedCoin | null>;
}

/** A route answer that is not JSON (the coin image): sent as is with its own content type. */
class RawBody {
  readonly contentType: string;
  readonly body: string;
  readonly cacheControl: string;
  constructor(contentType: string, body: string, cacheControl: string) {
    this.contentType = contentType;
    this.body = body;
    this.cacheControl = cacheControl;
  }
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
/**
 * Bounded memo with per-key in-flight sharing: the same key is computed at most once per `ttlMs`. Segmented LRU (P5-19): a
 * new key sits in a probation segment and is promoted to the protected one by a second hit, so a flood of one-shot keys only
 * evicts other one-shot keys and never the hot entries a normal page keeps asking for.
 */
export class TtlCache<T> {
  private probation = new Map<string, { at: number; v: T }>();
  private protectedSeg = new Map<string, { at: number; v: T }>();
  private flights = new Map<string, Promise<T>>();
  private readonly ttlMs: number;
  private readonly max: number;
  private readonly protectedMax: number;
  constructor(ttlMs: number, max = 2000) {
    this.ttlMs = ttlMs;
    this.max = max;
    this.protectedMax = Math.max(1, Math.floor(max * 0.8));
  }
  get size(): number {
    return this.probation.size + this.protectedSeg.size;
  }
  private peek(key: string): { at: number; v: T } | undefined {
    const hit = this.protectedSeg.get(key) ?? this.probation.get(key);
    return hit && Date.now() - hit.at < this.ttlMs ? hit : undefined;
  }
  /** True when `get(key)` would be answered without new work: a fresh entry or a computation already in flight. */
  fresh(key: string): boolean {
    return !!this.peek(key) || this.flights.has(key);
  }
  /** A hit refreshes recency; a probation hit is promoted (the protected segment demotes its least recent into probation). */
  private touch(key: string): void {
    const prot = this.protectedSeg.get(key);
    if (prot) {
      this.protectedSeg.delete(key);
      this.protectedSeg.set(key, prot);
      return;
    }
    const pro = this.probation.get(key);
    if (!pro) return;
    this.probation.delete(key);
    this.protectedSeg.set(key, pro);
    if (this.protectedSeg.size > this.protectedMax) {
      const k = this.protectedSeg.keys().next().value!;
      this.probation.set(k, this.protectedSeg.get(k)!);
      this.protectedSeg.delete(k);
    }
  }
  private evict(): void {
    while (this.size > this.max) {
      const k = this.probation.size ? this.probation.keys().next().value! : this.protectedSeg.keys().next().value!;
      if (this.probation.size) this.probation.delete(k);
      else this.protectedSeg.delete(k);
    }
  }
  async get(key: string, compute: () => Promise<T>): Promise<T> {
    const hit = this.peek(key);
    if (hit) {
      this.touch(key);
      return hit.v;
    }
    const live = this.flights.get(key);
    if (live) return live;
    const p = compute()
      .then((v) => {
        this.protectedSeg.delete(key);
        this.probation.delete(key);
        this.probation.set(key, { at: Date.now(), v });
        this.evict();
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
  // live:<stream> pings when a stream goes live (P5-15); follows:<wallet> pings for every stream that wallet follows.
  const m = /^(call|ride|wallet|live|follows):(.+)$/.exec(t);
  return !!m && ADDR.test(m[2]!);
}
const MAX_WS_CLIENTS = 2000;
/** Slots only internal services (the relay's call feed) may use, so a flood of public sockets cannot lock them out. */
const WS_INTERNAL_RESERVE = 50;
const DEFAULT_WS_PER_IP = 20;
const WS_SKIP_BYTES = 1024 * 1024;
const WS_TERMINATE_BYTES = 4 * 1024 * 1024;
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
export const FOLLOW_DOMAIN = "onair-follow-v1";
export const FOLLOW_SESSION_DOMAIN = "onair-follows-session-v1";
export const PACK_BACKUP_DOMAIN = "onair-pack-backup-v1";
const n0 = (v: unknown) => Number(v ?? 0);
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
  // A venue puts dozens of phones behind one address: a phone polls /v1/events every 4 s and the catalog, markets and leaderboard
  // on every screen, so the old 120 / 60 per minute per address ran dry at about eight phones. Misses are cheap now (2 s cache).
  const readsByIp = new RateLimit(o.limits?.reads ?? 3000, 60_000);
  const computeByIp = { scan: new RateLimit(o.limits?.scan ?? 1200, 60_000), board: new RateLimit(o.limits?.board ?? 300, 60_000), events: new RateLimit(o.limits?.events ?? 600, 60_000) };
  const eventsCache = new TtlCache<unknown>(2_000, 200);
  /** Aggregate computations in flight across ALL routes (P5-19): past the cap a miss answers 503 instead of queueing more SQL. */
  let scanRunning = 0;
  const scanCap = o.scanConcurrency ?? 4;
  const withScanSlot = async <T,>(compute: () => Promise<T>): Promise<T> => {
    if (scanRunning >= scanCap) throw new HttpError(503, "busy, try again shortly");
    scanRunning++;
    try {
      return await compute();
    } finally {
      scanRunning--;
    }
  };
  /** The one way an aggregate route computes: per-address reads gate, cache with in-flight sharing, per-address compute bucket on a miss, global cap. */
  const scan = async <T,>(req: IncomingMessage, family: keyof typeof computeByIp, key: string, compute: () => Promise<T>, cache: TtlCache<unknown> = scanCache): Promise<T> => {
    heavyGate(req, family, cache.fresh(key));
    return (await cache.get(key, () => withScanSlot(compute))) as T;
  };
  /** Streams that exist in the indexed set, refreshed at most every 5 s with one shared query: an unknown stream is answered from memory. */
  let knownAt = 0;
  let known = new Set<string>();
  let knownFlight: Promise<void> | null = null;
  const streamKnown = async (id: string): Promise<boolean> => {
    if (Date.now() - knownAt >= 5000) {
      knownFlight ??= views.streamIds().then((ids) => { known = new Set(ids); knownAt = Date.now(); }).finally(() => { knownFlight = null; });
      await knownFlight;
    }
    return known.has(id);
  };
  const heavyGate = (req: IncomingMessage, family: keyof typeof computeByIp, cached: boolean) => {
    const who = clientIp(req, o.trustProxy ?? true);
    if (who.internal) return;
    if (!readsByIp.take(who.ip)) throw new HttpError(429, "slow down");
    if (!cached && !computeByIp[family].take(who.ip)) throw new HttpError(429, "slow down");
  };
  const bearer = (req: IncomingMessage) => /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""))?.[1] ?? "";
  const sameToken = (given: string, want?: string | null) => !!want && !!given && Buffer.byteLength(given) === Buffer.byteLength(want) && timingSafeEqual(Buffer.from(given), Buffer.from(want));
  /** P5-10: the agents' scan routes and the admin routes are not public. No token configured: nobody gets in. */
  const internalOnly = (req: IncomingMessage) => {
    if (!sameToken(bearer(req), o.internalToken)) throw new HttpError(401, "unauthorized");
  };
  const routes: [string, RegExp, string[], Handler][] = [];
  const route = (method: string, path: string, h: Handler) => {
    const keys: string[] = [];
    const re = new RegExp(`^${path.replace(/:(\w+)/g, (_m, k: string) => (keys.push(k), "([^/]+)"))}$`);
    routes.push([method, re, keys, h]);
  };

  route("GET", "/healthz", async () => {
    // The ingester's own health: a process that is up but ingests nothing (RPC refusing, websockets down for two minutes) answers 503.
    const h = o.ingestor?.health?.();
    if (h && !h.ok) throw new HttpError(503, `ingest stalled ${Math.round(h.stalledMs / 1000)}s${h.watchersDown.length ? ` (down: ${h.watchersDown.join(", ")})` : ""}${h.lastError ? `: ${h.lastError}` : ""}`);
    return { ok: true, stored: o.ingestor?.stored ?? null, ...(h ? { ready: h.ready, stalledMs: h.stalledMs, retryQueue: h.retryQueue, ws: h.ws } : {}) };
  });
  route("GET", "/v1/catalog", async (_p, _q, req) => scan(req, "scan", "catalog", () => views.catalog()));
  route("GET", "/v1/questions/:hash", async (p) => {
    if (!/^[0-9a-f]{64}$/.test(p.hash ?? "")) throw new HttpError(400, "hash must be 64 lowercase hex characters");
    return found(await views.question(p.hash!), "question");
  });
  route("GET", "/v1/badges/:addr", async (p, q) => {
    const wallet = addr(p.addr, "wallet");
    const held = await heldMints(wallet).catch(() => []);
    return views.badges(wallet, held, q.get("stream") ? addr(q.get("stream")!, "stream") : undefined);
  });
  route("GET", "/v1/streams", async (_p, _q, req) => scan(req, "scan", "streams", () => views.streams()));
  route("GET", "/v1/streams/:id", async (p) => found(await views.stream(addr(p.id, "stream")), "stream"));
  // P5-19: the per-stream point routes share one short-lived cache entry per (stream, limit), and a stream the indexer does not know is
  // answered from memory: every client polling a stream costs one query per entry per TTL, not one per request.
  route("GET", "/v1/streams/:id/call", async (p, _q, req) => { const st = addr(p.id, "stream"); return found(await scan(req, "scan", `s-call:${st}`, () => views.currentCall(st)), "call"); });
  route("GET", "/v1/streams/:id/calls", async (p, q, req) => { const st = addr(p.id, "stream"); const lim = intParam(q, "limit", 50, 500); return scan(req, "scan", `s-calls:${st}:${lim}`, () => views.callHistory(st, lim)); });
  route("GET", "/v1/streams/:id/ride", async (p, _q, req) => { const st = addr(p.id, "stream"); return found(await scan(req, "scan", `s-ride:${st}`, async () => (await views.rides(st))[0] ?? null), "ride"); });
  // Commitments of one creator (a Creator PDA) by kind and time: the web's verify() reads the house's open-anchor commitment of a call here
  // (the one CONFIG_ROOT commit between open_call and lock_call), then checks the account on chain itself.
  route("GET", "/v1/commitments", async (_p, q, req) => {
    const creator = addr(q.get("creator") ?? "", "creator");
    const kind = intParam(q, "kind", 1, 255);
    const from = intParam(q, "from", 0, 4_000_000_000), to = intParam(q, "to", 4_000_000_000, 4_000_000_000);
    return scan(req, "scan", `commitments:${creator}:${kind}:${from}:${to}`, async () =>
      (await o.db.accountsByName("Commitment", "AND data->>'creator' = $2 AND (data->>'kind')::int = $3 AND (data->>'committed_at')::bigint BETWEEN $4 AND $5 ORDER BY (data->>'committed_at')::bigint LIMIT 20", [creator, kind, from, to]))
        .map((r) => ({ address: r.address, subject: String(r.data.subject), hash: String(r.data.hash), committedAt: Number(r.data.committed_at) })));
  });
  // Markets of one stream: the same cache entry as /v1/markets?stream=<id>. A stream that is not in the indexed set is an
  // empty list from memory, never a cache entry or a query (random keys cannot evict the hot ones or cost SQL).
  const marketsOf = async (req: IncomingMessage, st: string | undefined): Promise<unknown> => {
    if (st && !(await streamKnown(st))) {
      heavyGate(req, "scan", true);
      return [];
    }
    return scan(req, "scan", `markets:${st ?? ""}`, () => views.markets(st));
  };
  // The creator fees of one stream's calls settled since a time (unix ms; at most a year back): Studio's 30-day earnings. One cache entry per
  // (stream, minute of `since`); a stream the indexer does not know is a 404 from memory, without a query (not a zero that reads as known).
  route("GET", "/v1/streams/:id/creator-fees", async (p, q, req) => {
    const st = addr(p.id, "stream");
    const raw = q.get("since");
    const sinceMs = raw === null ? Date.now() - 30 * 86_400_000 : Number(raw);
    if (raw !== null && (raw.trim() === "" || !Number.isSafeInteger(sinceMs) || sinceMs < 0)) throw new HttpError(400, "since must be unix milliseconds");
    const since = Math.max(sinceMs, Date.now() - 366 * 86_400_000);
    const minute = Math.floor(since / 60_000) * 60_000;
    if (!(await streamKnown(st))) { heavyGate(req, "scan", true); throw new HttpError(404, "no such stream"); }
    return scan(req, "scan", `s-fees:${st}:${minute}`, () => views.creatorFees(st, minute));
  });
  route("GET", "/v1/streams/:id/markets", async (p, _q, req) => marketsOf(req, addr(p.id, "stream")));
  route("GET", "/v1/creators", async (_p, _q, req) => scan(req, "scan", "creators", () => views.creators()));
  route("GET", "/v1/creators/:id", async (p) => found(await views.creator(addr(p.id, "creator")), "creator"));
  route("GET", "/v1/creators/:id/bridge-calls", async (p) => views.bridgeCalls(addr(p.id, "creator")));
  route("GET", "/v1/calls/:id", async (p) => found(await views.call(addr(p.id, "call")), "call"));
  route("GET", "/v1/rides", async (_p, q, req) => {
    const st = q.get("stream") ? addr(q.get("stream")!, "stream") : undefined;
    if (st && !(await streamKnown(st))) return (heavyGate(req, "scan", true), []);
    return scan(req, "scan", `rides:${st ?? ""}`, () => views.rides(st));
  });
  route("GET", "/v1/markets", async (_p, q, req) => {
    // ?open=1: the agents' compact view (internal token): open markets and any with liquidity still lent out.
    if (q.get("open") === "1") {
      internalOnly(req);
      return scan(req, "scan", "markets-compact", () => views.marketsCompact());
    }
    return marketsOf(req, q.get("stream") ? addr(q.get("stream")!, "stream") : undefined);
  });
  route("GET", "/v1/perps", async (_p, q, req) => {
    if (q.get("compact") === "1") {
      internalOnly(req);
      return scan(req, "scan", "perps-compact", () => views.perpsCompact());
    }
    return scan(req, "scan", "perps", () => views.perps());
  });
  route("GET", "/v1/vault-state", async (_p, _q, req) => {
    internalOnly(req);
    return scan(req, "scan", "vault-state", () => views.vaultState());
  });
  route("GET", "/v1/coins", async (_p, _q, req) => scan(req, "scan", "coins", () => views.coins()));
  route("GET", "/v1/vaults", async (_p, _q, req) => scan(req, "scan", "vaults", () => views.vaults()));
  route("GET", "/v1/vaults/log", async (_p, q) => views.vaultLog(q.get("vault") ? addr(q.get("vault")!, "vault") : undefined, intParam(q, "limit", 100, 1000)));
  route("GET", "/v1/proofs/:callId", async (p) => found(await views.proof(addr(p.callId, "call")), "proof"));
  route("GET", "/v1/resolvers", async (_p, _q, req) => scan(req, "scan", "resolvers", () => views.resolvers()));
  route("GET", "/v1/disputes", async (_p, _q, req) => scan(req, "scan", "disputes", () => views.disputes()));
  route("GET", "/v1/wallets/:addr", async (p) => views.holdings(addr(p.addr, "wallet")));
  route("GET", "/v1/leaderboard", async (_p, q, req) => {
    const m = mode(q);
    const days = intParam(q, "days", 30, 365);
    const limit = intParam(q, "limit", 50, 500);
    heavyGate(req, "board", leaderboardCache.fresh(`${m}:${days}`));
    // One computation per (mode, days): the ranking is built once at full depth and every `limit` is a slice of it, so
    // varying `limit` never costs another query (RT-D-7). Distinct computations in flight are capped.
    const full = (await leaderboardCache.get(`${m}:${days}`, () => withScanSlot(() => views.leaderboard(m, days, 500)))) as unknown[];
    return full.slice(0, limit);
  });
  route("GET", "/v1/events", async (_p, q, req) => {
    // ?kind=...: the agents' feeds (internal token), cached like the other scans.
    const kind = q.get("kind");
    if (kind !== null) {
      internalOnly(req);
      const since = Number(q.get("sinceSlot") ?? 0);
      if (!Number.isSafeInteger(since) || since < 0) throw new HttpError(400, "sinceSlot must be a non-negative integer");
      const limit = intParam(q, "limit", 100, 1000);
      if (kind === "feed_checks") return scan(req, "events", `feed_checks:${since}:${limit}`, () => views.feedChecks(since, limit));
      if (kind === "milestones") return scan(req, "events", "milestones", () => views.milestones());
      if (kind === "fee_sweeps") {
        return scan(req, "events", "fee_sweeps", async () => {
          const coins = await views.coinPools();
          const fees = (await o.poolFees?.(coins.map((c) => String(c.pool)).filter(Boolean)).catch(() => undefined)) ?? new Map();
          return coins.map((c) => {
            const f = fees.get(String(c.pool));
            return { ...c, accrued: f ? f.quoteFee : null, baseFee: f?.baseFee ?? null, quoteFee: f?.quoteFee ?? null };
          });
        });
      }
      throw new HttpError(400, "kind must be feed_checks, milestones or fee_sweeps");
    }
    const evKey = `ev:${q.toString()}`;
    heavyGate(req, "events", eventsCache.fresh(evKey)); // answered from a 2 s cache with in-flight sharing; only a miss is real work
    return (await eventsCache.get(evKey, () => withScanSlot(() => plainEvents(q)))) as EventRow[];
  });
  const plainEvents = async (q: URLSearchParams): Promise<EventRow[]> => {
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
  };
  // The creator's signed scoreboard for a Grade F call (Grade F cross-check feed). Internal token only (the relay posts it when it
  // accepts a Bridge settle). The scoreboard is parsed out of the signed event message here and verified against the key that signed
  // the on-chain settle when it is served (GET /v1/events?kind=feed_checks, GET /v1/proofs/:id), so this route never has to be trusted
  // for the numbers. First write wins: the value at verdict time is not replaced by a later event.
  route("POST", "/v1/feed-values", async (_p, _q, req) => {
    internalOnly(req);
    const b = (await body(req, 16 * 1024)) as { subject?: unknown; message?: unknown; signature?: unknown } | null;
    if (!b || typeof b.subject !== "string" || typeof b.message !== "string" || typeof b.signature !== "string") throw new HttpError(400, "subject, message and signature are required");
    const subject = addr(b.subject, "subject");
    if (!/^[0-9a-f]{128}$/i.test(b.signature)) throw new HttpError(400, "signature must be 64 bytes of hex");
    if (!parseFeedEvent(b.message)) throw new HttpError(400, "message is not a score-bearing Bridge event");
    const call = await o.db.account(subject);
    if (!call || call.name !== "Call") throw new HttpError(404, "no such call");
    const held = (await o.db.meta(FEED_VALUE_KIND, [subject])).get(subject);
    if (held) return { ok: true, stored: false, same: held.message === b.message.toLowerCase() };
    await o.db.putMeta(FEED_VALUE_KIND, subject, { message: b.message.toLowerCase(), signature: b.signature.toLowerCase(), recordedAt: Math.floor(Date.now() / 1000) });
    return { ok: true, stored: true, same: true };
  });
  route("POST", "/v1/admin/meta", async (_p, _q, req) => {
    // The admin token (kept) or the internal token (P5-10) opens the admin routes.
    if (!sameToken(bearer(req), o.adminToken) && !sameToken(bearer(req), o.internalToken)) throw new HttpError(401, "unauthorized");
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
  // P5 judge: with the replay set persisted (Db.recordSignedSeen) a restart no longer invalidates messages signed before it; only a db
  // without persistence (tests, fakes) keeps the "signed before this process started" refusal.
  const startedAtS = o.startedAtS ?? Math.floor(Date.now() / 1000);
  const persisted = typeof o.db.recordSignedSeen === "function";
  const refuseBeforeStart = (ts: number) => { if (!persisted && ts < startedAtS) throw new HttpError(400, "message was signed before this service started; sign it again"); };
  const signedSeen = new Map<string, number>();
  const signedReady = persisted ? o.db.recentSignedSeen().then((xs) => { for (const x of xs) signedSeen.set(x, Date.now()); }).catch((e) => o.log?.("could not load the signed-message replay set", { error: String(e) })) : Promise.resolve();
  const rememberSigned = (sig: string) => { if (persisted) void o.db.recordSignedSeen(sig).catch((e) => o.log?.("could not persist a signed-message signature", { error: String(e) })); };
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
    refuseBeforeStart(m.ts);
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
    if (seenSigs.has(b.signature.toLowerCase()) || signedSeen.has(b.signature.toLowerCase())) throw new HttpError(409, "this signed message was already received");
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
    rememberSigned(b.signature.toLowerCase());
    if (seenSigs.size > 5000) seenSigs.delete(seenSigs.keys().next().value!);
    return { ok: true };
  });

  /* ---------------- Show Coin metadata (GET /v1/coin-meta/<mint>.json | .svg) ---------------- */

  // The uri a Studio coin is registered with: Metaplex-style JSON built from the indexed Coin and its creator-published meta, and a plain
  // SVG image (the symbol on the coin's colour). Public reads: the per-address read gate applies, and a short cache keeps a wallet storm off Postgres.
  const coinMetaCache = new TtlCache<unknown>(30_000, 500);
  const coinMetaBase = (req: IncomingMessage): string => {
    if (o.coinMetaBase) return o.coinMetaBase.replace(/\/+$/, "");
    const host = String(req.headers.host ?? "");
    if (!/^[A-Za-z0-9.-]{1,253}(:\d{1,5})?$/.test(host)) return "/v1/coin-meta";
    const viaProxy = isPrivatePeer(req.socket.remoteAddress ?? "") && req.headers["x-forwarded-proto"] !== undefined;
    return viaProxy ? `https://${host}/api/v1/coin-meta` : `http://${host}/v1/coin-meta`;
  };
  // The screener's digest of what it judged, per mint: a found or absent screening is kept for 10 minutes, a failed read is not kept (and serves no description).
  const screenedCache = new TtlCache<ScreenedCoin | null>(600_000, 2000);
  const screeningBase = o.screeningResultsUrl && /^https?:\/\/[^\s"'<>]+$/.test(o.screeningResultsUrl) ? o.screeningResultsUrl.replace(/\/+$/, "") : "";
  const readScreened = async (mint: string): Promise<ScreenedCoin | null> => {
    if (o.screenedCoin) return o.screenedCoin(mint);
    if (!screeningBase) return null;
    const r = await fetch(`${screeningBase}/${mint}`, { signal: AbortSignal.timeout(4000), redirect: "error" });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`screening read answered ${r.status}`);
    return parseScreened(await r.json(), mint);
  };
  const screenedFor = async (mint: string): Promise<ScreenedCoin | null> => {
    if (!o.screenedCoin && !screeningBase) return null;
    try {
      return await screenedCache.get(mint, () => readScreened(mint));
    } catch (e) {
      o.log?.("coin-meta: the screener's result could not be read; no description served", { mint, error: e instanceof Error ? e.message : String(e) });
      return null;
    }
  };
  route("GET", "/v1/coin-meta/:file", async (p, _q, req) => {
    const m = COIN_META_FILE.exec(p.file ?? "");
    if (!m) throw new HttpError(404, "not found (use /v1/coin-meta/<mint>.json or .svg)");
    const [, mint, ext] = m as unknown as [string, string, "json" | "svg"];
    const input = await scan(req, "scan", `coin-meta:${mint}`, async () => {
      const coin = (await o.db.accountsByName("Coin", "AND data->>'base_mint' = $2", [mint]))[0];
      if (!coin) return null;
      return { mint, chainSymbol: coinSymbol(coin.data), metaHash: typeof coin.data.meta_hash === "string" ? coin.data.meta_hash : undefined, meta: (await o.db.meta("coin", [mint])).get(mint) ?? undefined };
    }, coinMetaCache);
    if (!input) throw new HttpError(404, "coin not found");
    if (ext === "svg") return new RawBody("image/svg+xml", coinSvg(input), "public, max-age=300");
    // Only screened text (coin-meta.ts): the name when meta_hash proves it for the uri this document is served at (or the screened uri), the pitch
    // when it matches the screener's digest.
    const base = coinMetaBase(req);
    const screened = await screenedFor(mint);
    const uris = [`${base}/${mint}.json`, ...(screened?.uri ? [screened.uri] : [])];
    return new RawBody("application/json", JSON.stringify(coinMetaJson(input, `${base}/${mint}.svg`, uris, screened)), "public, max-age=60");
  });

  /* ---------------- creator meta (POST /v1/creator-meta) ---------------- */

  // A creator names their own stream, Show Coin and profile. Signed by the wallet that owns the account on chain; the chain, not
  // the body, says who that is. First claim wins for a slug, symbol or handle. Writes the same offchain_meta rows the admin path
  // writes, so the catalog and the views list it.
  const creatorMetaByIp = new RateLimit(o.creatorMetaPerMin ?? 600, 60_000);
  const creatorMetaByWallet = new RateLimit(20, 60_000);
  const metaSigSeen = new Map<string, number>();
  route("POST", "/v1/creator-meta", async (_p, _q, req) => {
    if (!creatorMetaByIp.take(clientIp(req, o.trustProxy ?? true).ip)) throw new HttpError(429, "slow down");
    const b = (await body(req, 8 * 1024)) as { kind?: unknown; address?: unknown; authority?: unknown; meta?: unknown; ts?: unknown; sig?: unknown } | null;
    if (!b || typeof b !== "object") throw new HttpError(400, "body must be an object");
    if (typeof b.kind !== "string" || !(CREATOR_META_KINDS as readonly string[]).includes(b.kind)) throw new HttpError(400, "kind must be stream, coin or creator");
    const kind = b.kind as CreatorMetaKind;
    const address = addr(typeof b.address === "string" ? b.address : undefined, "address");
    const authority = addr(typeof b.authority === "string" ? b.authority : undefined, "authority");
    if (typeof b.ts !== "number" || !Number.isFinite(b.ts) || Math.abs(Date.now() / 1000 - b.ts) > 300) throw new HttpError(400, "message is too old or from the future");
    if (typeof b.sig !== "string" || b.sig.length < 80 || b.sig.length > 90) throw new HttpError(400, "sig must be a base58 signature");
    let sigBytes: Uint8Array;
    try { sigBytes = Uint8Array.from(getBase58Encoder().encode(b.sig)); } catch { throw new HttpError(400, "sig must be a base58 signature"); }
    if (sigBytes.length !== 64) throw new HttpError(400, "sig must be 64 bytes");
    const message = creatorMetaMessage(kind, address, b.meta, b.ts);
    let ok = false;
    try {
      const pub = Buffer.from(getAddressEncoder().encode(authority as Address));
      ok = edVerify(null, Buffer.from(message, "utf8"), createPublicKey({ key: Buffer.concat([SPKI_ED25519, pub]), format: "der", type: "spki" }), Buffer.from(sigBytes));
    } catch { ok = false; }
    if (!ok) throw new HttpError(401, "bad signature");
    let doc: Record<string, string>;
    try { doc = normalizeMeta(kind, b.meta); } catch (e) { if (e instanceof MetaError) throw new HttpError(400, e.message); throw e; }
    if (!creatorMetaByWallet.take(authority)) throw new HttpError(429, "slow down");
    // The same signed message again changes nothing (a retry after a lost answer is fine; an old one cannot revert a newer update).
    const sigKey = b.sig;
    if (metaSigSeen.has(sigKey)) return { ok: true, stored: false };
    // The chain decides who may speak for the account.
    let id = address;
    let creatorOf = "";
    let exempt: ((holder: string) => Promise<boolean>) | undefined;
    if (kind === "stream") {
      const st = await o.db.account(address);
      if (!st || st.name !== "Stream") throw new HttpError(404, "stream not found");
      if (st.data.is_house === true || st.data.is_house === "true") throw new HttpError(403, "house channels are named by the operator");
      if (authority !== st.data.authority && authority !== st.data.operator) throw new HttpError(403, "only the stream's authority or operator may name it");
      creatorOf = String(st.data.creator);
      // A "me-" slug belongs to the creator whose handle it spells: it must be "me-" + the handle this authority's profile already holds, so the
      // profile is published first and nobody can squat another creator's me-<handle> before they arrive.
      if (typeof doc.slug === "string" && doc.slug.startsWith("me-")) {
        const handle = (await o.db.meta("creator", [creatorOf])).get(creatorOf)?.handle;
        if (typeof handle !== "string" || doc.slug !== `me-${handle}`) throw new HttpError(403, "a me- slug must be me- plus your own handle (publish your profile first)");
      }
      // One creator's play and real stream share a slug (the catalog pairs them); nobody else may take it.
      exempt = async (holder) => { const h = await o.db.account(holder); return !!h && h.name === "Stream" && String(h.data.creator) === creatorOf && String(h.data.mode) !== String(st.data.mode); };
    } else if (kind === "coin") {
      const byMint = (await o.db.accountsByName("Coin", "AND data->>'base_mint' = $2", [address]))[0];
      const coin = byMint ?? ((await o.db.account(address))?.name === "Coin" ? await o.db.account(address) : null);
      if (!coin) throw new HttpError(404, "coin not found");
      if (authority !== coin.data.creator) throw new HttpError(403, "only the coin's creator may name it");
      id = String(coin.data.base_mint);
      exempt = async (holder) => { const h = (await o.db.accountsByName("Coin", "AND data->>'base_mint' = $2", [holder]))[0]; return !!h && String(h.data.creator) === authority && String(h.data.mode) !== String(coin.data.mode); };
    } else {
      const cr = await o.db.account(address);
      if (!cr || cr.name !== "Creator") throw new HttpError(404, "creator profile not found");
      if (authority !== cr.data.authority) throw new HttpError(403, "only the profile's own wallet may name it");
    }
    const res = await o.db.claimMeta(kind, id, doc, UNIQUE_FIELDS[kind], exempt);
    if (!res.ok) throw new HttpError(409, `that ${res.field} is already taken`);
    metaSigSeen.set(sigKey, Date.now());
    for (const [k, t] of metaSigSeen) if (Date.now() - t > 330_000 || metaSigSeen.size > 5000) metaSigSeen.delete(k); else break;
    return { ok: true, stored: true, kind, id, meta: doc };
  });

  /* ---------------- wallet-signed writes: follows (P5-15) and pack backups (P5-07) ---------------- */

  // Same scheme as POST /v1/questions: a JSON message `{ domain, wallet, ..., ts }` signed (Ed25519, hex) by the wallet, fresh
  // within 300 s, not signed before this process started, and never accepted twice.
  const edOk = (wallet: string, message: string, sigHex: string): boolean => {
    try {
      const pub = Buffer.from(getAddressEncoder().encode(wallet as Address));
      return edVerify(null, Buffer.from(message, "utf8"), createPublicKey({ key: Buffer.concat([SPKI_ED25519, pub]), format: "der", type: "spki" }), Buffer.from(sigHex, "hex"));
    } catch {
      return false;
    }
  };
  /** `check` runs on the verified message BEFORE the signature is marked as used, so a message refused for what it says can still be used where it fits. */
  const readSigned = (b: { message?: unknown; signature?: unknown } | null, domain: string, check?: (m: Record<string, unknown>) => void): { m: Record<string, unknown>; wallet: string; sig: string } => {
    if (!b || typeof b.message !== "string" || typeof b.signature !== "string") throw new HttpError(400, "message and signature are required");
    if (b.message.length > 2048) throw new HttpError(400, "message is too long");
    if (!/^[0-9a-f]{128}$/i.test(b.signature)) throw new HttpError(400, "signature must be 64 bytes of hex");
    let m: Record<string, unknown>;
    try { m = JSON.parse(b.message) as Record<string, unknown>; } catch { throw new HttpError(400, "message is not JSON"); }
    if (!m || typeof m !== "object" || m.domain !== domain) throw new HttpError(400, "wrong domain");
    const wallet = addr(typeof m.wallet === "string" ? m.wallet : undefined, "wallet");
    if (typeof m.ts !== "number" || Math.abs(Date.now() / 1000 - m.ts) > 300) throw new HttpError(400, "message is too old or from the future");
    refuseBeforeStart(m.ts);
    if (!edOk(wallet, b.message, b.signature)) throw new HttpError(401, "bad signature");
    check?.(m);
    const sig = b.signature.toLowerCase();
    const nowMs = Date.now();
    for (const [k, t] of signedSeen) if (nowMs - t > 330_000) signedSeen.delete(k); else break;
    if (signedSeen.has(sig)) throw new HttpError(409, "this signed message was already received");
    signedSeen.set(sig, nowMs);
    rememberSigned(sig);
    if (signedSeen.size > 10_000) signedSeen.delete(signedSeen.keys().next().value!);
    return { m, wallet, sig };
  };

  const followByIp = new RateLimit(60, 60_000);
  const followByWallet = new RateLimit(30, 60_000);
  const maxFollows = o.maxFollows ?? 200;
  const followRoute = (method: "POST" | "DELETE") => async (_p: Record<string, string>, _q: URLSearchParams, req: IncomingMessage) => {
    if (!followByIp.take(clientIp(req, o.trustProxy ?? true).ip)) throw new HttpError(429, "slow down");
    const action = method === "POST" ? "follow" : "unfollow";
    // The method and the signed action must agree: a signed "follow" cannot be replayed as an unfollow (or the other way).
    const { m, wallet } = readSigned((await body(req, 4 * 1024)) as { message?: unknown; signature?: unknown } | null, FOLLOW_DOMAIN, (x) => {
      if (x.action !== action) throw new HttpError(400, `this route takes action "${action}"`);
    });
    const stream = addr(typeof m.stream === "string" ? m.stream : undefined, "stream");
    if (!followByWallet.take(wallet)) throw new HttpError(429, "slow down");
    if (!(await streamKnown(stream))) throw new HttpError(404, "stream not found");
    if (method === "POST") {
      if (!(await o.db.addFollow(wallet, stream, maxFollows))) throw new HttpError(409, `a wallet may follow at most ${maxFollows} streams`);
      return { ok: true, following: true, session: issueSession(wallet) };
    }
    await o.db.removeFollow(wallet, stream);
    return { ok: true, following: false, session: issueSession(wallet) };
  };
  route("POST", "/v1/follows", followRoute("POST"));
  route("DELETE", "/v1/follows", followRoute("DELETE"));
  // ---- private reads: one wallet signature per session buys a short-lived bearer token ----
  // POST /v1/follows/session {message, signature}: message { domain: "onair-follows-session-v1", wallet, ts, nonce } signed by the wallet. The answer is a random token (kept
  // here only as its sha256, in memory: a restart asks the wallet again), valid `followSessionTtlS`, that reads THIS wallet's follow list (GET /v1/follows/me) and
  // opens the follows:<wallet> push topic. A follow / unfollow (which the wallet signs anyway) answers with a fresh token too, so the app rarely has to ask.
  const sessionTtlS = Math.min(86_400, Math.max(60, o.followSessionTtlS ?? 7200));
  const sessions = new Map<string, { wallet: string; exp: number }>(); // sha256(token) -> session
  const perWallet = new Map<string, string[]>();
  const MAX_SESSIONS_PER_WALLET = 8;
  const MAX_SESSIONS = 20_000;
  const hashTok = (t: string) => createHash("sha256").update(t).digest("hex");
  const issueSession = (wallet: string) => {
    const nowS = Math.floor(Date.now() / 1000);
    const token = randomBytes(32).toString("hex");
    const h = hashTok(token);
    sessions.set(h, { wallet, exp: nowS + sessionTtlS });
    const mine = (perWallet.get(wallet) ?? []).filter((x) => sessions.has(x));
    mine.push(h);
    while (mine.length > MAX_SESSIONS_PER_WALLET) sessions.delete(mine.shift()!);
    perWallet.set(wallet, mine);
    if (sessions.size > MAX_SESSIONS) for (const [k, v] of sessions) { if (v.exp <= nowS || sessions.size > MAX_SESSIONS) sessions.delete(k); else break; }
    if (perWallet.size > MAX_SESSIONS) sweepSessions();
    return { token, expiresAt: nowS + sessionTtlS };
  };
  /** Drops expired sessions and forgets a wallet that has none left (the per-wallet list used to outlive its sessions for good). */
  const sweepSessions = () => {
    const nowS = Math.floor(Date.now() / 1000);
    for (const [k, v] of sessions) if (v.exp <= nowS) sessions.delete(k);
    for (const [w, list] of perWallet) {
      const live = list.filter((x) => sessions.has(x));
      if (live.length) perWallet.set(w, live); else perWallet.delete(w);
    }
  };
  const sessionSweeper = setInterval(sweepSessions, 60_000);
  sessionSweeper.unref();
  /** The wallet a follows token belongs to, or null (unknown, expired). */
  const sessionWallet = (token: string): string | null => {
    if (!/^[0-9a-f]{64}$/.test(token)) return null;
    const h = hashTok(token);
    const s = sessions.get(h);
    if (!s) return null;
    if (s.exp <= Math.floor(Date.now() / 1000)) { sessions.delete(h); return null; }
    return s.wallet;
  };
  const sessionByIp = new RateLimit(30, 60_000);
  route("POST", "/v1/follows/session", async (_p, _q, req) => {
    if (!sessionByIp.take(clientIp(req, o.trustProxy ?? true).ip)) throw new HttpError(429, "slow down");
    const { wallet } = readSigned((await body(req, 4 * 1024)) as { message?: unknown; signature?: unknown } | null, FOLLOW_SESSION_DOMAIN);
    if (!followByWallet.take(wallet)) throw new HttpError(429, "slow down");
    return issueSession(wallet);
  });
  const readFollows = async (wallet: string, req: IncomingMessage) => {
    heavyGate(req, "scan", true);
    return (await o.db.followsOf(wallet)).map((f) => ({ stream: f.stream, since: f.since }));
  };
  // Your own list: the bearer token names the wallet, nothing else is asked. Never cached by anyone else.
  route("GET", "/v1/follows/me", async (_p, _q, req) => {
    const wallet = sessionWallet(bearer(req));
    if (!wallet) throw new HttpError(401, "sign in to read your follows (POST /v1/follows/session)");
    return readFollows(wallet, req);
  });
  route("GET", "/v1/follows/:wallet", async (p, _q, req) => {
    const wallet = addr(p.wallet, "wallet");
    // Private unless INDEXER_FOLLOWS_PUBLIC: only the wallet's own session token reads its list.
    if (!o.followsPublic && sessionWallet(bearer(req)) !== wallet) throw new HttpError(401, "this follow list is private: read it with your session token (GET /v1/follows/me)");
    return readFollows(wallet, req);
  });

  // Encrypted pack backups: the browser derives a key from a wallet signature and stores ONLY ciphertext here, so losing
  // localStorage does not lose the answers. The owner is the creator that FIRST committed that hash (a later copy of the
  // hash by another creator does not make them the owner).
  // 96 KB of ciphertext: a sealed pack carries each question text, its template params and every opened call (callId + tx), roughly 450 B a
  // question, so 8 KB stopped a backup at about 20 questions. Still bounded per commitment (which costs rent on chain), per wallet and per address.
  const PACK_MAX_BYTES = 96 * 1024;
  const packPutByIp = new RateLimit(20, 60_000);
  const packPutByWallet = new RateLimit(10, 60_000);
  const packGetByIp = new RateLimit(120, 60_000);
  const commitmentParam = (v: string | undefined) => {
    if (!v || !/^[0-9a-f]{64}$/.test(v)) throw new HttpError(400, "commitment must be 64 lowercase hex characters");
    return v;
  };
  route("PUT", "/v1/pack-backups/:commitment", async (p, _q, req) => {
    if (!packPutByIp.take(clientIp(req, o.trustProxy ?? true).ip)) throw new HttpError(429, "slow down");
    const commitment = commitmentParam(p.commitment);
    const b = (await body(req, 160 * 1024)) as { message?: unknown; signature?: unknown; ciphertext?: unknown } | null;
    if (!b || typeof b.ciphertext !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(b.ciphertext) || b.ciphertext.length % 4 !== 0) throw new HttpError(400, "ciphertext must be base64");
    const bytes = Buffer.from(b.ciphertext, "base64");
    if (bytes.length === 0 || bytes.length > PACK_MAX_BYTES) throw new HttpError(413, `ciphertext must be 1 to ${PACK_MAX_BYTES} bytes`);
    const { m, wallet } = readSigned(b, PACK_BACKUP_DOMAIN, (x) => {
      if (x.commitment !== commitment) throw new HttpError(400, "the signed commitment does not match the path");
      if (x.ciphertextSha256 !== createHash("sha256").update(bytes).digest("hex")) throw new HttpError(400, "ciphertextSha256 does not match the ciphertext");
    });
    if (!packPutByWallet.take(wallet)) throw new HttpError(429, "slow down");
    // Who owns this commitment: the creator that committed this hash first.
    const rows = (await o.db.accountsByName("Commitment", "AND data->>'hash' = $2", [commitment])).sort((x, y) => n0(x.data.committed_at) - n0(y.data.committed_at) || x.address.localeCompare(y.address));
    const first = rows[0];
    if (!first) throw new HttpError(404, "no commitment with this hash is on chain");
    const creator = await o.db.account(String(first.data.creator));
    if (!creator || creator.data.authority !== wallet) throw new HttpError(403, "only the creator that made this commitment may store its backup");
    // Replace semantics, and never backwards: an older (replayed or stale) signed message cannot put an older ciphertext back.
    const stored = (await o.db.meta("pack_backup", [commitment])).get(commitment);
    if (stored && typeof stored.ts === "number" && (m.ts as number) <= stored.ts) throw new HttpError(409, "a newer backup is already stored");
    await o.db.replaceMeta("pack_backup", commitment, { ciphertext: b.ciphertext, wallet, ts: m.ts as number, size: bytes.length });
    return { ok: true, size: bytes.length };
  });
  route("GET", "/v1/pack-backups/:commitment", async (p, _q, req) => {
    if (!packGetByIp.take(clientIp(req, o.trustProxy ?? true).ip)) throw new HttpError(429, "slow down");
    const commitment = commitmentParam(p.commitment);
    // Final integration (P6-05): the ciphertext is only for the wallet that stored it. Before, anyone could read it, and a page that got the owner to sign
    // the pack key message could decrypt it; now it needs the owner's session token (POST /v1/follows/session) as well. Asked before the lookup, so
    // an unauthenticated caller cannot tell which commitments have a backup.
    const me = sessionWallet(bearer(req));
    if (!me) throw new HttpError(401, "sign in to read your pack backup (POST /v1/follows/session)");
    const d = (await o.db.meta("pack_backup", [commitment])).get(commitment);
    if (!d) throw new HttpError(404, "no backup for this commitment");
    if (d.wallet !== me) throw new HttpError(403, "this backup belongs to another wallet");
    return { commitment, ciphertext: d.ciphertext, wallet: d.wallet, ts: d.ts };
  });

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    // Nothing in here may reject: an escaped error would be an unhandled rejection (RT-D-1).
    try {
      await signedReady; // the persisted replay set is loaded before the first request is served
      await handle(req, res);
    } catch (e) {
      o.log?.("request crashed", { error: String(e) });
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end('{"error":"internal error"}');
    }
  });
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader("access-control-allow-origin", o.corsOrigin ?? "*");
    res.setHeader("access-control-allow-methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.setHeader("access-control-allow-headers", "content-type, authorization");
    if (req.method === "OPTIONS") return void res.writeHead(204).end();
    const url = parseTarget(req.url);
    if (!url) return void res.writeHead(400, { "content-type": "application/json" }).end('{"error":"bad request target"}');
    // a follow list and the session tokens are one wallet's: never stored by a cache in between
    // (and so is a pack backup: ciphertext served only to its owner's session)
    if (url.pathname.startsWith("/v1/follows") || url.pathname.startsWith("/v1/pack-backups")) res.setHeader("cache-control", "private, no-store");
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
        if (out instanceof RawBody) return void res.writeHead(200, { "content-type": out.contentType, "cache-control": out.cacheControl, "x-content-type-options": "nosniff", ...(out.contentType.startsWith("image/svg") ? { "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" } : {}) }).end(out.body);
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
  /** For a private follows:<wallet> topic, the hash of the session token that authorised it: the subscription ends with that session. */
  const wsAuth = new Map<WebSocket, Map<string, string>>();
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
      let m: { subscribe?: string[] | string; unsubscribe?: string[] | string; token?: string };
      try {
        m = JSON.parse(String(raw));
      } catch {
        return sendTo(ws, JSON.stringify({ error: "messages must be JSON" }));
      }
      const set = subs.get(ws)!;
      const sessionOf = typeof m.token === "string" ? sessionWallet(m.token) : null;
      for (const t of [m.subscribe ?? []].flat()) {
        if (typeof t !== "string" || t.length >= 80 || set.size >= 64 || !validTopic(t)) continue;
        // follows:<wallet> says which streams that wallet follows: with private follows only that wallet's session may listen
        if (!o.followsPublic && t.startsWith("follows:") && sessionOf !== t.slice("follows:".length)) continue;
        if (!o.followsPublic && t.startsWith("follows:") && typeof m.token === "string") {
          const a = wsAuth.get(ws) ?? new Map<string, string>();
          a.set(t, hashTok(m.token));
          wsAuth.set(ws, a);
        }
        set.add(t);
      }
      for (const t of [m.unsubscribe ?? []].flat()) { set.delete(t); wsAuth.get(ws)?.delete(t as string); }
      sendTo(ws, JSON.stringify({ subscribed: [...set] }));
    });
    ws.on("close", () => {
      subs.delete(ws);
      wsAuth.delete(ws);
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
    const nowS = Math.floor(Date.now() / 1000);
    for (const [ws, set] of subs) {
      if (!set.has(topic)) continue;
      // a private follows topic is pushed only while the session that opened it is alive: past its expiry the subscription is dropped (the app signs again)
      if (!o.followsPublic && topic.startsWith("follows:")) {
        const h = wsAuth.get(ws)?.get(topic);
        const s = h ? sessions.get(h) : undefined;
        if (!s || s.exp <= nowS || s.wallet !== topic.slice("follows:".length)) {
          set.delete(topic);
          wsAuth.get(ws)?.delete(topic);
          sendTo(ws, JSON.stringify({ subscribed: [...set], dropped: [topic], reason: "session expired" }));
          continue;
        }
      }
      sendTo(ws, msg);
    }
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
  server.on("close", () => { clearInterval(ticker); clearInterval(sessionSweeper); });

  // P5-15: a stream "goes live" when it opens a call after LIVE_GAP_MS without one. Pings go to live:<stream> and, for every wallet
  // that follows the stream, to follows:<wallet>. Only calls opened in the last two minutes count (a backfill pings nobody).
  const LIVE_GAP_MS = 10 * 60_000;
  const lastCallAt = new Map<string, number>();
  const pingLive = (a: AccountRow) => {
    const stream = String(a.data.stream);
    const openedMs = Number(a.data.opened_at ?? 0) * 1000;
    const nowMs = Date.now();
    if (Number(a.data.phase) !== 0 || nowMs - openedMs > 120_000) return;
    const prev = lastCallAt.get(stream);
    lastCallAt.set(stream, nowMs);
    if (lastCallAt.size > 5000) lastCallAt.delete(lastCallAt.keys().next().value!);
    if (prev !== undefined && nowMs - prev < LIVE_GAP_MS) return;
    const ping = { type: "live", stream, call: a.address, at: nowMs };
    push(`live:${stream}`, ping);
    if ([...subs.values()].some((set) => [...set].some((t) => t.startsWith("follows:")))) {
      o.db.followersOf(stream).then((ws) => { for (const w of ws) if (wants(`follows:${w}`)) push(`follows:${w}`, ping); }).catch((e) => o.log?.("follow ping failed", { error: String(e) }));
    }
  };

  if (o.ingestor) {
    o.ingestor.on("account", (a: AccountRow) => {
      if (a.name === "Call") pingLive(a);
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
