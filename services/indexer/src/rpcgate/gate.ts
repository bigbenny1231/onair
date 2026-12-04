/**
 * The web app's devnet RPC gate (the devnet box only). Phones and the preview page send their Solana JSON-RPC here instead of to the
 * public devnet endpoint, which rate limits a busy address (a venue's Wi-Fi, a cloud browser) to the point that nothing loads. The gate
 * forwards to a private devnet RPC whose key never leaves the box, and protects that key's budget:
 *   - only the methods the app uses are forwarded (no airdrops, no heavy scans beyond the one the SDK makes);
 *   - each client address has a token bucket; the whole gate has an upstream bucket shared by every visitor;
 *   - identical reads within a short window are answered once (in-flight requests are joined, results kept for a moment).
 * Everything here is pure (no I/O) so it can be tested; main.ts does the HTTP and WebSocket work.
 */

/** HTTP JSON-RPC methods the app and its SDK call, with how long an identical answer may be reused (ms; 0 = never). */
export const HTTP_METHODS: Readonly<Record<string, number>> = {
  getAccountInfo: 800,
  getMultipleAccounts: 800,
  getBalance: 1000,
  getTokenAccountBalance: 1000,
  getTokenSupply: 2000,
  getSlot: 800,
  getBlockHeight: 800,
  getLatestBlockhash: 1000,
  getBlockTime: 60_000,
  getProgramAccounts: 3000,
  getSignatureStatuses: 0,
  getTransaction: 0,
  getMinimumBalanceForRentExemption: 60_000,
  getGenesisHash: 3_600_000,
  getVersion: 60_000,
  getHealth: 1000,
  getEpochInfo: 1000,
  isBlockhashValid: 0,
  getFeeForMessage: 0,
  getRecentPrioritizationFees: 2000,
  simulateTransaction: 0,
  sendTransaction: 0,
};
/** Methods that cost the private RPC more than a plain read: each one counts this many tokens. */
export const METHOD_WEIGHT: Readonly<Record<string, number>> = { getProgramAccounts: 5, sendTransaction: 2, simulateTransaction: 2 };
/** WebSocket subscription methods forwarded (the app watches accounts and signatures). */
export const WS_METHODS: ReadonlySet<string> = new Set([
  "accountSubscribe", "accountUnsubscribe", "signatureSubscribe", "signatureUnsubscribe", "slotSubscribe", "slotUnsubscribe",
]);

export interface GateLimits {
  /** requests per second per client address (sustained) */ perIpRps: number;
  /** burst per client address */ perIpBurst: number;
  /** upstream requests per second for the whole gate (the private RPC's budget, shared with nothing else here) */ upstreamRps: number;
  /** upstream burst */ upstreamBurst: number;
  /** open WebSockets per client address */ perIpSockets: number;
  /** subscriptions per WebSocket */ perSocketSubs: number;
  /** calls in one JSON-RPC batch */ maxBatch: number;
  /** sendTransaction per second to the private RPC for the whole gate (more go to the fallback, see forward) */ sendRps: number;
  /** sendTransaction burst */ sendBurst: number;
}
/**
 * Sized for Helius Free (about 10 requests/s per key, 1M credits a month), whose key the house runner and the indexer's coin stats share:
 * the app gets 4 requests/s. Sends get 3/s with a burst of 15 (a busy room bets at once), and a send over that budget, or one the private
 * RPC answers 429, goes to the fallback (the public RPC) instead of being refused: the app never retries a refused send.
 */
export const DEFAULT_LIMITS: GateLimits = { perIpRps: 20, perIpBurst: 80, upstreamRps: 4, upstreamBurst: 20, perIpSockets: 6, perSocketSubs: 50, maxBatch: 10, sendRps: 3, sendBurst: 15 };

const num = (v: string | undefined, d: number, min: number, max: number) => {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
};
export function limitsFromEnv(env: Record<string, string | undefined>): GateLimits {
  const d = DEFAULT_LIMITS;
  return {
    perIpRps: num(env.RPCGATE_PER_IP_RPS, d.perIpRps, 1, 500),
    perIpBurst: num(env.RPCGATE_PER_IP_BURST, d.perIpBurst, 1, 2000),
    upstreamRps: num(env.RPCGATE_UPSTREAM_RPS, d.upstreamRps, 1, 500),
    upstreamBurst: num(env.RPCGATE_UPSTREAM_BURST, d.upstreamBurst, 1, 2000),
    perIpSockets: num(env.RPCGATE_PER_IP_SOCKETS, d.perIpSockets, 1, 100),
    perSocketSubs: num(env.RPCGATE_PER_SOCKET_SUBS, d.perSocketSubs, 1, 1000),
    maxBatch: num(env.RPCGATE_MAX_BATCH, d.maxBatch, 1, 100),
    sendRps: num(env.RPCGATE_SEND_RPS, d.sendRps, 0.1, 100),
    sendBurst: num(env.RPCGATE_SEND_BURST, d.sendBurst, 1, 100),
  };
}

/** A token bucket. take() spends tokens now or says no; waitMs() says how long until n tokens are there. */
export class Bucket {
  private tokens: number;
  private at: number;
  private readonly rate: number;
  private readonly burst: number;
  private readonly now: () => number;
  constructor(rate: number, burst: number, now: () => number = Date.now) {
    this.rate = rate; this.burst = burst; this.now = now;
    this.tokens = burst; this.at = now();
  }
  private fill() { const t = this.now(); this.tokens = Math.min(this.burst, this.tokens + ((t - this.at) / 1000) * this.rate); this.at = t; }
  take(n = 1): boolean { this.fill(); if (this.tokens >= n) { this.tokens -= n; return true; } return false; }
  waitMs(n = 1): number { this.fill(); return this.tokens >= n ? 0 : Math.ceil(((n - this.tokens) / this.rate) * 1000); }
  get full(): boolean { this.fill(); return this.tokens >= this.burst; }
}

/** Per-address buckets, dropped once full again (an idle address costs no memory). */
export class AddressBuckets {
  private map = new Map<string, Bucket>();
  private readonly rate: number;
  private readonly burst: number;
  private readonly now: () => number;
  constructor(rate: number, burst: number, now: () => number = Date.now) { this.rate = rate; this.burst = burst; this.now = now; }
  take(key: string, n = 1): boolean {
    let b = this.map.get(key);
    if (!b) { b = new Bucket(this.rate, this.burst, this.now); this.map.set(key, b); }
    return b.take(n);
  }
  sweep() { for (const [k, b] of this.map) if (b.full) this.map.delete(k); }
  get size() { return this.map.size; }
}

export interface RpcCall { jsonrpc: "2.0"; id: string | number | null; method: string; params?: unknown }
export type Parsed = { ok: true; calls: RpcCall[]; batch: boolean } | { ok: false; status: number; error: string };

/** Reads a request body: one call or a batch, every method on the list, ids kept as given. */
export function parseBody(raw: string, limits: GateLimits): Parsed {
  let j: unknown;
  try { j = JSON.parse(raw); } catch { return { ok: false, status: 400, error: "body is not JSON" }; }
  const batch = Array.isArray(j);
  const items = batch ? (j as unknown[]) : [j];
  if (!items.length) return { ok: false, status: 400, error: "empty batch" };
  if (items.length > limits.maxBatch) return { ok: false, status: 413, error: `at most ${limits.maxBatch} calls in a batch` };
  const calls: RpcCall[] = [];
  for (const it of items) {
    if (!it || typeof it !== "object" || Array.isArray(it)) return { ok: false, status: 400, error: "each call must be an object" };
    const c = it as { method?: unknown; id?: unknown; params?: unknown };
    if (typeof c.method !== "string") return { ok: false, status: 400, error: "method must be a string" };
    if (!(c.method in HTTP_METHODS)) return { ok: false, status: 403, error: `${c.method.slice(0, 40)} is not available here` };
    const id = typeof c.id === "string" || typeof c.id === "number" ? c.id : null;
    if (c.params !== undefined && !Array.isArray(c.params) && typeof c.params !== "object") return { ok: false, status: 400, error: "params must be an array or object" };
    calls.push({ jsonrpc: "2.0", id, method: c.method, ...(c.params !== undefined ? { params: c.params } : {}) });
  }
  return { ok: true, calls, batch };
}

/** Tokens a set of calls costs. */
export const weight = (calls: RpcCall[]) => calls.reduce((n, c) => n + (METHOD_WEIGHT[c.method] ?? 1), 0);

/** The key under which identical reads share one answer (method and params; the id is the caller's own). Undefined: not shared. */
export function cacheKey(c: RpcCall): string | undefined {
  return (HTTP_METHODS[c.method] ?? 0) > 0 ? `${c.method}:${JSON.stringify(c.params ?? null)}` : undefined;
}

/** A JSON-RPC answer for one call: the shared upstream result with the caller's own id. */
export interface Answer { result?: unknown; error?: unknown }
export const reply = (c: RpcCall, a: Answer) => ({ jsonrpc: "2.0" as const, id: c.id, ...(a.error !== undefined ? { error: a.error } : { result: a.result }) });

/**
 * Shares identical reads: a call whose key is already in flight joins it, a fresh answer is reused for the method's window.
 * Errors are never kept. `fetch` does one upstream call.
 */
export class ReadCache {
  private done = new Map<string, { at: number; a: Answer }>();
  private flying = new Map<string, Promise<Answer>>();
  hits = 0;
  private readonly now: () => number;
  private readonly maxEntries: number;
  constructor(now: () => number = Date.now, maxEntries = 5000) { this.now = now; this.maxEntries = maxEntries; }
  async get(c: RpcCall, fetch: (c: RpcCall) => Promise<Answer>): Promise<Answer> {
    const key = cacheKey(c);
    if (!key) return fetch(c);
    const ttl = HTTP_METHODS[c.method] ?? 0;
    const hit = this.done.get(key);
    if (hit && this.now() - hit.at < ttl) { this.hits++; return hit.a; }
    const fly = this.flying.get(key);
    if (fly) { this.hits++; return fly; }
    const p = fetch(c).then((a) => {
      if (a.error === undefined) {
        if (this.done.size >= this.maxEntries) this.sweep(true);
        this.done.set(key, { at: this.now(), a });
      }
      return a;
    }).finally(() => this.flying.delete(key));
    this.flying.set(key, p);
    return p;
  }
  /** Drops expired answers (all of them when `all`). */
  sweep(all = false) {
    const t = this.now();
    for (const [k, v] of this.done) {
      const ttl = HTTP_METHODS[k.slice(0, k.indexOf(":"))] ?? 0;
      if (all || t - v.at >= ttl) this.done.delete(k);
    }
  }
  get size() { return this.done.size; }
}

/** The private RPC (or the gate's own budget) said no: HTTP 429, or no token in time. */
export class Busy extends Error {}

/** Waits at most `maxMs` for one token of a bucket. */
export async function spend(b: Bucket, maxMs: number, sleep: (ms: number) => Promise<unknown> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<boolean> {
  for (let waited = 0; !b.take(1); ) {
    const w = b.waitMs(1);
    if (waited + w > maxMs) return false;
    await sleep(w); waited += w;
  }
  return true;
}

/**
 * Waits at most `maxMs` until every bucket has a token, then takes one from each: a bucket that has one is not spent while another
 * still refuses (a send token is not lost when the shared budget then says no).
 */
export async function spendAll(bs: Bucket[], maxMs: number, sleep: (ms: number) => Promise<unknown> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<boolean> {
  for (let waited = 0; ; ) {
    const w = Math.max(...bs.map((b) => b.waitMs(1)));
    if (w === 0) { for (const b of bs) b.take(1); return true; }
    if (waited + w > maxMs) return false;
    await sleep(w); waited += w;
  }
}

export interface ForwardStats { upstream: number; upstream429: number; upstreamFailed: number; fallback: number; fallbackFailed: number; sendFallback: number; refusedBusy: number }
export interface Forwarder {
  /** the whole gate's upstream budget, and the sends' own */ up: Bucket; sends: Bucket;
  /** one call to the private RPC: Busy on HTTP 429, Error on any other failure */ primary: (c: RpcCall) => Promise<Answer>;
  /** one call to the fallback (the public RPC), when one is set */ fallback?: (c: RpcCall) => Promise<Answer>;
  stats: ForwardStats;
  sleep?: (ms: number) => Promise<unknown>;
}

/**
 * One call for the app: the private RPC within its shared budget (sends within their own as well). A read the private RPC cannot take
 * (out of budget, 429, down) goes to the fallback once, when one is set. A send goes to the fallback only when the private RPC never saw it:
 * no token in the send or shared budget, or an HTTP 429 (the app's client never retries a refused send). A send that timed out or got a
 * 5xx / garbled answer may have been accepted: handing it to the public RPC could answer "already processed" or "blockhash not found" for a
 * bet that landed, so the private RPC's error is the answer. With a fallback a send waits only briefly for its budgets; without one it
 * waits up to 3 s and is then answered busy.
 */
export async function forward(c: RpcCall, f: Forwarder): Promise<Answer> {
  const isSend = c.method === "sendTransaction";
  const sendWait = f.fallback ? 250 : 3000;
  let why: unknown;
  // a send needs a token from both budgets; neither is spent unless both have one
  if (isSend ? await spendAll([f.sends, f.up], sendWait, f.sleep) : await spend(f.up, 1500, f.sleep)) {
    f.stats.upstream++;
    try { return await f.primary(c); }
    catch (e) { if (e instanceof Busy) f.stats.upstream429++; else f.stats.upstreamFailed++; why = e; }
  } else why = new Busy();
  if (f.fallback && (!isSend || why instanceof Busy)) {
    f.stats.fallback++;
    if (isSend) f.stats.sendFallback++;
    try { return await f.fallback(c); } catch (e) { f.stats.fallbackFailed++; why = e; }
  }
  if (why instanceof Busy) f.stats.refusedBusy++;
  throw why;
}

/** The client address Caddy passes (it overwrites X-Forwarded-For), an IPv6 address reduced to its /64 like Caddy's own key. */
export function clientKey(xff: string | string[] | undefined, remote: string | undefined): string {
  const raw = String((Array.isArray(xff) ? xff[0] : xff) ?? remote ?? "").split(",")[0]!.trim().replace(/^::ffff:/, "");
  if (raw.includes(":")) return `v6/${raw.split(":").slice(0, 4).join(":")}`;
  return raw || "unknown";
}

/** A WebSocket message from the app: a subscription call on the list, else why not. */
export function checkWsMessage(raw: string): { ok: true; method: string; id: unknown } | { ok: false; error: string; id: unknown } | { ok: "ignore" } {
  let j: { method?: unknown; id?: unknown };
  try { j = JSON.parse(raw) as typeof j; } catch { return { ok: false, error: "message is not JSON", id: null }; }
  if (!j || typeof j !== "object" || Array.isArray(j)) return { ok: false, error: "send one call at a time", id: null };
  // @solana/kit keeps an idle socket open with {"method":"ping"} (no id): the gate's own pings keep both legs alive, so it is dropped.
  if (j.method === "ping" && j.id === undefined) return { ok: "ignore" };
  if (typeof j.method !== "string" || !WS_METHODS.has(j.method)) return { ok: false, error: `${String(j.method).slice(0, 40)} is not available here`, id: j.id ?? null };
  return { ok: true, method: j.method, id: j.id ?? null };
}

/** The WebSocket address of an http(s) RPC URL (same host, path and query). */
export function wsUrlOf(http: string): string {
  const u = new URL(http);
  u.protocol = u.protocol === "http:" ? "ws:" : "wss:";
  return u.toString();
}

/** An upstream URL as it may appear in a log: host only, never its path or query (the key lives there). */
export function safeHost(url: string): string {
  try { return new URL(url).host; } catch { return "(invalid url)"; }
}
