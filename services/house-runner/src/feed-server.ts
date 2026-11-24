/**
 * HTTP + WebSocket feed. Viewers' browsers draw the house channels from this feed; nothing here is
 * trusted by them beyond the Ed25519 signatures (checkpoints, verdicts, bundles).
 *
 * HTTP:  GET /health  GET /status  GET /feed-key  GET /bundles/<channel>/<windowId>.json  GET /packs/<packId>.json
 * WS:    server -> { type: "hello", ... } once, then { type: "batch", t, events: [...] } every 100 ms
 *        client -> { type: "sub", channels: ["botball", ...] } to filter (default: all)
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { CHANNELS, type ChannelName } from "@onair/house-sim";
import type { FeedEvent } from "./channel.ts";
import type { DiskStore } from "./infra.ts";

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
    this.http = createServer((req, res) => this.route(req, res));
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
    const xff = req.headers["x-forwarded-for"];
    const parts = (Array.isArray(xff) ? xff.join(",") : xff)?.split(",").map((x) => x.trim()).filter(Boolean) ?? [];
    return parts.at(-1) || req.socket.remoteAddress || "?";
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
    const url = new URL(req.url ?? "/", "http://x");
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
    m = /^\/packs\/([A-Za-z0-9_-]{1,80})\.json$/.exec(url.pathname);
    if (m) {
      const pack = this.deps.store.readJson<unknown>(`packs/${m[1]}.json`);
      return pack ? send(200, JSON.stringify(pack)) : send(404, JSON.stringify({ error: "no such pack" }));
    }
    send(404, JSON.stringify({ error: "not found" }));
  }
}
