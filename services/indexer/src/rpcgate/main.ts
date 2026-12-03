/**
 * HTTP and WebSocket front of the app's devnet RPC gate (gate.ts). Behind Caddy at /rpc (POST JSON-RPC, and a WebSocket upgrade on the
 * same path for subscriptions) and /rpc/status (counters, no addresses). The client address comes from X-Forwarded-For, set by Caddy.
 *   RPCGATE_UPSTREAM     the private devnet RPC (https, key in its query or path). Never logged or answered; only its host is.
 *   RPCGATE_FALLBACK     optional second RPC (the public devnet endpoint) for reads when the private one is out of budget or down
 *   RPCGATE_CORS_ORIGIN  the web app's origin
 *   RPCGATE_* limits     see gate.ts limitsFromEnv
 *   PORT                 default 8797
 * The cluster is checked at start (devnet genesis hash): any other cluster stops the process, so a mainnet key can never be spent here.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import {
  AddressBuckets, Bucket, checkWsMessage, clientKey, limitsFromEnv, parseBody, ReadCache, reply, safeHost, weight, wsUrlOf,
  type Answer, type RpcCall,
} from "./gate.ts";

const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const env = process.env;
const log = (msg: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), msg, ...extra }));
const upstream = env.RPCGATE_UPSTREAM ?? "";
if (!/^https?:\/\//.test(upstream)) throw new Error("RPCGATE_UPSTREAM must be an http(s) URL");
const upstreamWs = wsUrlOf(upstream);
const fallback = /^https?:\/\//.test(env.RPCGATE_FALLBACK ?? "") && env.RPCGATE_FALLBACK !== upstream ? env.RPCGATE_FALLBACK! : "";
const limits = limitsFromEnv(env);
const origin = env.RPCGATE_CORS_ORIGIN ?? "";
const port = Number(env.PORT ?? 8797);
const perIp = new AddressBuckets(limits.perIpRps, limits.perIpBurst);
const up = new Bucket(limits.upstreamRps, limits.upstreamBurst);
const sends = new Bucket(limits.sendRps, limits.sendBurst);
const cache = new ReadCache();
const sockets = new Map<string, number>();
const stats = { requests: 0, calls: 0, upstream: 0, upstream429: 0, upstreamFailed: 0, fallback: 0, fallbackFailed: 0, refusedIp: 0, refusedBusy: 0, refusedMethod: 0, sockets: 0, socketsRefused: 0 };
let devnetChecked = false;

class Busy extends Error {}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits at most `maxMs` for one token of a bucket. */
async function spend(b: Bucket, maxMs: number): Promise<boolean> {
  for (let waited = 0; !b.take(1); ) {
    const w = b.waitMs(1);
    if (waited + w > maxMs) return false;
    await sleep(w); waited += w;
  }
  return true;
}

/** One JSON-RPC call to one RPC URL. Busy on HTTP 429; Error on any other failure. Error texts never carry the URL. */
async function post(url: string, c: RpcCall): Promise<Answer> {
  let r: Response;
  try {
    r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: c.method, params: c.params }), signal: AbortSignal.timeout(20_000) });
  } catch { throw new Error("upstream unreachable"); }
  if (r.status === 429) throw new Busy();
  if (!r.ok) throw new Error(`upstream answered ${r.status}`);
  const j = (await r.json().catch(() => undefined)) as { result?: unknown; error?: unknown } | undefined;
  if (!j || (j.result === undefined && j.error === undefined)) throw new Error("upstream answer is not JSON-RPC");
  return j.error !== undefined ? { error: j.error } : { result: j.result };
}

/**
 * One call for the app: the private RPC within its shared budget (sends within their own, tighter budget). A read the private RPC
 * cannot take (out of budget, 429, down) goes to the fallback once, when one is set. Sends never go elsewhere: a send is answered
 * busy and the app's client retries it.
 */
async function fetchUpstream(c: RpcCall): Promise<Answer> {
  const isSend = c.method === "sendTransaction";
  let why: unknown;
  if ((!isSend || (await spend(sends, 3000))) && (await spend(up, isSend ? 3000 : 1500))) {
    stats.upstream++;
    try { return await post(upstream, c); }
    catch (e) { if (e instanceof Busy) stats.upstream429++; else stats.upstreamFailed++; why = e; }
  } else why = new Busy();
  if (fallback && !isSend) {
    stats.fallback++;
    try { return await post(fallback, c); } catch (e) { stats.fallbackFailed++; why = e; }
  }
  if (why instanceof Busy) stats.refusedBusy++;
  throw why;
}

function cors(res: ServerResponse) {
  if (origin) { res.setHeader("access-control-allow-origin", origin); res.setHeader("vary", "origin"); }
}
function send(res: ServerResponse, status: number, body: unknown) {
  cors(res);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}
const rpcError = (id: RpcCall["id"], code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

async function handleRpc(req: IncomingMessage, res: ServerResponse) {
  stats.requests++;
  const ip = clientKey(req.headers["x-forwarded-for"], req.socket.remoteAddress);
  let raw = "";
  for await (const chunk of req) { raw += chunk; if (raw.length > 64 * 1024) return send(res, 413, rpcError(null, -32600, "body too large")); }
  const p = parseBody(raw, limits);
  if (!p.ok) { if (p.status === 403) stats.refusedMethod++; return send(res, p.status, rpcError(null, -32601, p.error)); }
  stats.calls += p.calls.length;
  if (!perIp.take(ip, weight(p.calls))) { stats.refusedIp++; return send(res, 429, rpcError(p.calls[0]!.id, 429, "Too many requests from this address; slow down")); }
  if (!devnetChecked) return send(res, 503, rpcError(p.calls[0]!.id, -32002, "the RPC gate is starting; try again in a few seconds"));
  const one = async (c: RpcCall) => {
    try { return { status: 200, body: reply(c, await cache.get(c, fetchUpstream)) as object }; }
    catch (e) { return e instanceof Busy ? { status: 429, body: rpcError(c.id, 429, "Too many requests; try again in a moment") } : { status: 502, body: rpcError(c.id, -32603, (e as Error).message) }; }
  };
  if (!p.batch) {
    // A busy single call answers HTTP 429, which the app's client retries with backoff; an unreachable upstream answers 502.
    const r = await one(p.calls[0]!);
    return send(res, r.status, r.body);
  }
  const all = await Promise.all(p.calls.map(one));
  return send(res, 200, all.map((r) => r.body));
}

const server = createServer(async (req, res) => {
  const path = (req.url ?? "/").split("?")[0];
  try {
    if (req.method === "GET" && path === "/healthz") return send(res, 200, { ok: true, devnetChecked });
    if (req.method === "GET" && path === "/rpc/status") return send(res, 200, { ok: true, devnetChecked, upstreamHost: safeHost(upstream), fallbackHost: fallback ? safeHost(fallback) : null, limits, cached: cache.size, cacheHits: cache.hits, addresses: perIp.size, ...stats });
    if (req.method === "OPTIONS" && path === "/rpc") {
      cors(res);
      const want = String(req.headers["access-control-request-headers"] ?? "content-type").replace(/[^A-Za-z0-9,\- ]/g, "").slice(0, 200);
      res.writeHead(204, { "access-control-allow-methods": "POST", "access-control-allow-headers": want, "access-control-max-age": "600" });
      return res.end();
    }
    if (req.method === "POST" && path === "/rpc") return await handleRpc(req, res);
    return send(res, 404, { error: "not found" });
  } catch (e) {
    log("request failed", { error: String((e as Error)?.message ?? e).slice(0, 200) });
    if (!res.headersSent) send(res, 500, rpcError(null, -32603, "internal error"));
  }
});

// Subscriptions: one upstream socket per app socket, only the listed methods, a cap per address and per socket.
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
server.on("upgrade", (req, socket, head) => {
  const path = (req.url ?? "/").split("?")[0];
  const ip = clientKey(req.headers["x-forwarded-for"], req.socket.remoteAddress);
  const reqOrigin = String(req.headers.origin ?? "");
  if (path !== "/rpc" || (origin && origin !== "*" && reqOrigin && reqOrigin !== origin)) { socket.destroy(); return; }
  if ((sockets.get(ip) ?? 0) >= limits.perIpSockets) { stats.socketsRefused++; socket.write("HTTP/1.1 429 Too Many Requests\r\nconnection: close\r\n\r\n"); socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (client) => {
    sockets.set(ip, (sockets.get(ip) ?? 0) + 1); stats.sockets++;
    let subs = 0;
    const pending: string[] = [];
    const upstreamSock = new WebSocket(upstreamWs);
    const close = () => {
      if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) client.close();
      if (upstreamSock.readyState === WebSocket.OPEN || upstreamSock.readyState === WebSocket.CONNECTING) upstreamSock.terminate();
    };
    client.on("close", () => { const n = (sockets.get(ip) ?? 1) - 1; if (n > 0) sockets.set(ip, n); else sockets.delete(ip); stats.sockets--; close(); });
    client.on("error", close);
    upstreamSock.on("error", () => { stats.upstreamFailed++; close(); });
    upstreamSock.on("close", close);
    upstreamSock.on("open", () => { for (const m of pending.splice(0)) upstreamSock.send(m); });
    upstreamSock.on("message", (data) => { if (client.readyState === WebSocket.OPEN) client.send(data.toString()); });
    client.on("message", (data) => {
      const raw = data.toString();
      const m = checkWsMessage(raw);
      if (m.ok === "ignore") return;
      if (!m.ok) { stats.refusedMethod++; client.send(JSON.stringify(rpcError(m.id as RpcCall["id"], -32601, m.error))); return; }
      if (m.method.endsWith("Subscribe")) {
        if (subs >= limits.perSocketSubs) { client.send(JSON.stringify(rpcError(m.id as RpcCall["id"], -32005, "too many subscriptions on this connection"))); return; }
        if (!perIp.take(ip, 1)) { stats.refusedIp++; client.send(JSON.stringify(rpcError(m.id as RpcCall["id"], 429, "Too many requests from this address; slow down"))); return; }
        subs++;
      } else if (subs > 0) subs--;
      if (upstreamSock.readyState === WebSocket.OPEN) upstreamSock.send(raw); else if (pending.length < 50) pending.push(raw);
    });
    // Keep idle sockets alive through Caddy and the upstream.
    const ping = setInterval(() => { if (client.readyState === WebSocket.OPEN) client.ping(); if (upstreamSock.readyState === WebSocket.OPEN) upstreamSock.ping(); }, 25_000);
    client.on("close", () => clearInterval(ping));
  });
});

// The cluster check runs in the background with backoff; until it has passed every call answers 503. Any cluster but devnet stops the process.
void (async () => {
  for (let wait = 2000; ; wait = Math.min(wait * 2, 60_000)) {
    try {
      const r = await fetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getGenesisHash" }), signal: AbortSignal.timeout(15_000) });
      const j = (await r.json()) as { result?: string };
      if (j.result && j.result !== DEVNET_GENESIS) { log("upstream is not devnet: stopping", { host: safeHost(upstream) }); process.exit(1); }
      if (j.result === DEVNET_GENESIS) { devnetChecked = true; log("devnet confirmed", { host: safeHost(upstream) }); return; }
      throw new Error(`no genesis hash (HTTP ${r.status})`);
    } catch (e) { log("cluster check failed; retrying", { host: safeHost(upstream), error: String((e as Error)?.message ?? e).slice(0, 120), inMs: wait }); }
    await sleep(wait);
  }
})();

setInterval(() => { perIp.sweep(); cache.sweep(); }, 30_000).unref();
setInterval(() => log("rpc gate", { ...stats, cacheHits: cache.hits, addresses: perIp.size }), 60_000).unref();
server.listen(port, "0.0.0.0", () => log("rpc gate listening", { port, upstreamHost: safeHost(upstream), fallbackHost: fallback ? safeHost(fallback) : null, limits }));
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => server.close(() => process.exit(0)));
