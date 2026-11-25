/**
 * HTTP + WebSocket feed. Viewers' browsers draw the house channels from this feed; nothing here is
 * trusted by them beyond the Ed25519 signatures (checkpoints, verdicts, bundles).
 *
 * HTTP:  GET /health  GET /status  GET /feed-key  GET /bundles/<channel>/<windowId>.json  GET /voids/<channel>/<windowId>.json
 *        GET /voids  GET /voids/<channel>   the public list of voided windows (post-lock voids are faults), newest first
 *        GET /packs/<packId>.json
 * WS:    server -> { type: "hello", ... } once, then { type: "batch", t, events: [...] } every 100 ms
 *        client -> { type: "sub", channels: ["botball", ...] } to filter (default: all)
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isIPv6, type AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { CHANNELS, type ChannelName } from "@onair/house-sim";
import type { FeedEvent } from "./channel.ts";
import type { DiskStore } from "./infra.ts";

/** True for loopback, RFC 1918, link-local and unique-local peers (the proxy hop), including IPv4-mapped IPv6 forms. */
export function isPrivatePeer(addr: string): boolean {
  const a = addr.toLowerCase().replace(/^::ffff:/, "");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(a)) {
    const [o1, o2] = a.split(".").map(Number) as [number, number];
    return o1 === 10 || o1 === 127 || (o1 === 172 && o2 >= 16 && o2 <= 31) || (o1 === 192 && o2 === 168) || (o1 === 169 && o2 === 254);
  }
  return a === "::1" || a.startsWith("fc") || a.startsWith("fd") || a.startsWith("fe80:");
}

/** Rate-limit key: IPv4 as is, IPv6 collapsed to its /64 (one subscriber can mint 2^64 addresses). */
export function limitKey(ip: string): string {
  const a = ip.replace(/^::ffff:/i, "").replace(/%.*$/, "");
  if (!isIPv6(a)) return a;
  const [head, tail = ""] = a.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = a.includes("::") ? [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return `${groups.slice(0, 4).map((g) => (g || "0").replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/** Parses a request target without throwing: only origin-form targets ("/x", never "//x") are served. */
export function parseTarget(raw: string | undefined): URL | null {
  if (!raw || raw[0] !== "/" || raw[1] === "/") return null;
  try {
    return new URL(raw, "http://x");
  } catch {
    return null;
  }
}

/**
 * RT-D-1: a request-scoped error must never take the process (and the open window's in-memory secret) down. Log and keep serving.
 * Real sim failures still stop the runner through HouseChannel.fatal and the runner's own exit path.
 */
export function installProcessGuards(log: (m: string) => void, proc: Pick<NodeJS.Process, "on"> = process): void {
  proc.on("uncaughtException", (e: unknown) => log(`uncaughtException (kept serving): ${e instanceof Error ? e.stack ?? e.message : String(e)}`));
  proc.on("unhandledRejection", (e: unknown) => log(`unhandledRejection (kept serving): ${e instanceof Error ? e.stack ?? e.message : String(e)}`));
}

export interface FeedServerDeps {
  store: DiskStore;
  hello: () => Record<string, unknown>;
  status: () => Record<string, unknown>;
  log: (m: string) => void;
}

interface Client {
  ws: WebSocket;
  channels: Set<ChannelName>;
}

export class FeedServer {
  private http: Server;
  private wss: WebSocketServer;
  private clients = new Set<Client>();
  private queue: FeedEvent[] = [];
  private timer: NodeJS.Timeout | null = null;
  private deps: FeedServerDeps;
  /** Extra batched content added at flush time (Botball frames). */
  framesSource: (() => FeedEvent[]) | null = null;
  /** Connection caps (finding 12): a flood of sockets must not take the feed (and the sim loop sharing this process) down. */
  readonly maxClients: number;
  readonly maxPerIp: number;
  private perIp = new Map<string, number>();

  constructor(deps: FeedServerDeps, limits: { maxClients?: number; maxPerIp?: number } = {}) {
    this.deps = deps;
    this.maxClients = limits.maxClients ?? 2000;
    this.maxPerIp = limits.maxPerIp ?? 20;
    this.http = createServer((req, res) => {
      try {
        this.route(req, res);
      } catch (e) {
        this.deps.log(`request failed: ${e instanceof Error ? e.message : String(e)}`);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      }
    });
    this.http.on("clientError", (_e, sock) => sock.destroy());
    this.wss = new WebSocketServer({ server: this.http, path: "/feed", maxPayload: 4096 });
    this.wss.on("connection", (ws, req) => this.onConnection(ws, req));
  }

  listen(port: number, host = "0.0.0.0"): Promise<number> {
    return new Promise((resolve) => {
      this.http.listen(port, host, () => {
        this.timer = setInterval(() => this.flush(), 100);
        resolve((this.http.address() as AddressInfo).port);
      });
    });
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    for (const c of this.clients) c.ws.terminate();
    await new Promise<void>((r) => this.wss.close(() => r()));
    await new Promise<void>((r) => this.http.close(() => r()));
  }

  publish(e: FeedEvent): void {
    this.queue.push(e);
    if (this.queue.length > 5000) this.queue.splice(0, this.queue.length - 5000);
  }

  flush(): void {
    const events = this.queue;
    this.queue = [];
    if (this.framesSource) events.push(...this.framesSource());
    if (!events.length || !this.clients.size) return;
    const t = Date.now();
    const cache = new Map<string, string>();
    for (const c of this.clients) {
      if (c.ws.readyState !== c.ws.OPEN) continue;
      // Slow consumer: skip a batch rather than buffer without bound.
      if (c.ws.bufferedAmount > 1_000_000) continue;
      const key = [...c.channels].sort().join(",");
      let msg = cache.get(key);
      if (msg === undefined) {
        const mine = events.filter((e) => c.channels.has(e.channel));
        msg = mine.length ? JSON.stringify({ type: "batch", t, events: mine }) : "";
        cache.set(key, msg);
      }
      if (msg) c.ws.send(msg);
    }
  }

  /** Caddy puts the viewer's address in X-Forwarded-For; this port is only reachable through it (internal network). */
  private ipOf(req: IncomingMessage): string {
    // The LAST entry is the one the proxy appended (the first can be client-supplied when a proxy appends rather than replaces).
    // X-Forwarded-For is believed only when the TCP peer is itself private (the proxy); a direct client cannot pick its own key.
    const peer = req.socket.remoteAddress ?? "?";
    if (!isPrivatePeer(peer)) return limitKey(peer);
    const xff = req.headers["x-forwarded-for"];
    const parts = (Array.isArray(xff) ? xff.join(",") : xff)?.split(",").map((x) => x.trim()).filter(Boolean) ?? [];
    return limitKey(parts.at(-1) || peer);
  }

  private onConnection(ws: WebSocket, req: IncomingMessage): void {
    const ip = this.ipOf(req);
    const n = this.perIp.get(ip) ?? 0;
    if (this.clients.size >= this.maxClients || n >= this.maxPerIp) {
      ws.close(1013, "too many connections");
      return;
    }
    this.perIp.set(ip, n + 1);
    const client: Client = { ws, channels: new Set(CHANNELS) };
    this.clients.add(client);
    let released = false;
    const release = () => {
      this.clients.delete(client);
      if (released) return;
      released = true;
      const left = (this.perIp.get(ip) ?? 1) - 1;
      if (left <= 0) this.perIp.delete(ip);
      else this.perIp.set(ip, left);
    };
    ws.send(JSON.stringify({ type: "hello", ...this.deps.hello() }));
    ws.on("message", (data) => {
      try {
        const m = JSON.parse(String(data)) as { type?: string; channels?: unknown };
        if (m.type === "sub" && Array.isArray(m.channels)) {
          client.channels = new Set(m.channels.filter((c): c is ChannelName => (CHANNELS as readonly string[]).includes(c as string)));
        }
      } catch {
        // ignore malformed client messages
      }
    });
    ws.on("close", release);
    ws.on("error", release);
  }

  private route(req: IncomingMessage, res: ServerResponse): void {
    const url = parseTarget(req.url);
    if (!url) {
      res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "bad request target" }));
      return;
    }
    const send = (code: number, body: string, type = "application/json") => {
      res.writeHead(code, { "content-type": type, "access-control-allow-origin": "*", "cache-control": code === 200 && url.pathname.startsWith("/bundles/") ? "public, max-age=31536000, immutable" : "no-store" });
      res.end(body);
    };
    if (req.method !== "GET") return send(405, JSON.stringify({ error: "GET only" }));
    if (url.pathname === "/health") return send(200, JSON.stringify({ ok: true }));
    if (url.pathname === "/status") return send(200, JSON.stringify(this.deps.status()));
    if (url.pathname === "/feed-key") return send(200, JSON.stringify(this.deps.hello()));
    let m = /^\/bundles\/(botball|engine-room|hilo)\/(\d{1,15})\.json$/.exec(url.pathname);
    if (m) {
      // Async read: a flood of bundle requests must not block the tick loop on this thread.
      void this.deps.store.readBundleAsync(m[1] as ChannelName, Number(m[2])).then(
        (body) => (body ? send(200, body) : send(404, JSON.stringify({ error: "no such bundle" }))),
        () => send(500, JSON.stringify({ error: "read failed" })),
      );
      return;
    }
    // P4-05: the list of voids. Summaries only; the full record (secret, bind, beacon) is at /voids/<channel>/<windowId>.json.
    m = /^\/voids(?:\/(botball|engine-room|hilo))?$/.exec(url.pathname);
    if (m) {
      const channels = m[1] ? [m[1]] : [...CHANNELS];
      const out: { channel: string; windowId: number; at: number; kind: string; reason: string }[] = [];
      try {
        for (const ch of channels) {
          const ids = this.deps.store.list(`voids/${ch}`).map((f) => /^(\d{1,15})\.json$/.exec(f)?.[1]).filter((x): x is string => !!x).map(Number).sort((a, b) => b - a).slice(0, 100);
          for (const id of ids) {
            const rec = this.deps.store.readJson<{ at?: number; kind?: string; reason?: string } | null>(`voids/${ch}/${id}.json`);
            if (rec) out.push({ channel: ch, windowId: id, at: rec.at ?? 0, kind: rec.kind ?? "pre_lock", reason: rec.reason ?? "" });
          }
        }
      } catch {
        return send(500, JSON.stringify({ error: "read failed" }));
      }
      out.sort((a, b) => b.at - a.at);
      return send(200, JSON.stringify({ voids: out.slice(0, 200), postLock: out.filter((v) => v.kind === "post_lock").length }));
    }
    // RT-C-13: the public void record (secret, bind, beacon) anyone can replay. Channel and id are fixed-shape, so no path can leave voids/.
    m = /^\/voids\/(botball|engine-room|hilo)\/(\d{1,15})\.json$/.exec(url.pathname);
    if (m) {
      let rec: unknown = null;
      try {
        rec = this.deps.store.readJson<unknown>(`voids/${m[1]}/${Number(m[2])}.json`);
      } catch {
        return send(500, JSON.stringify({ error: "read failed" }));
      }
      return rec ? send(200, JSON.stringify(rec)) : send(404, JSON.stringify({ error: "no such void record" }));
    }
    m = /^\/packs\/([A-Za-z0-9_-]{1,80})\.json$/.exec(url.pathname);
    if (m) {
      const pack = this.deps.store.readJson<unknown>(`packs/${m[1]}.json`);
      return pack ? send(200, JSON.stringify(pack)) : send(404, JSON.stringify({ error: "no such pack" }));
    }
    send(404, JSON.stringify({ error: "not found" }));
  }
}
