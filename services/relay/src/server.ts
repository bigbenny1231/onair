/**
 * HTTP + WebSocket front of the relay.
 *
 * WebSocket paths:
 *   /house                 house feed fan-out (HOUSE_FEED.md protocol: hello, batch, client "sub")
 *   /chat                  room chat (hello with nonce, auth, join, msg; server msg / call / bridge / system lines)
 *   /bridge?feedKey&sessionId   Onair Bridge feeds (BRIDGE_FEED.md relay protocol)
 *   /settlers?token        accepted Bridge settles for whoever settles them on chain
 * HTTP (GET): /health, /status, /presence, /house/verdicts, /house/bundle/<call>, /house/archive/<channel>/<windowId>.json, /house/archive/digest[?day=YYYY-MM-DD], /house/archive/proof/<channel>/<windowId>.json, /bridges/<feedKey>, /settles/<subject>/leaves
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { timingSafeEqual } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import type { BridgeHub } from "./bridge.ts";
import type { CallFeed } from "./calls.ts";
import type { ChatHub } from "./chat.ts";
import { CHANNELS, type Channel, type HouseHub } from "./house.ts";
import { clientIp, parseTarget } from "./net.ts";

export interface ServerDeps {
  house: HouseHub;
  chat: ChatHub;
  bridge: BridgeHub;
  calls?: CallFeed;
  settleToken: string;
  corsOrigin: string;
  maxSocketsPerIp: number;
  log: (m: string, extra?: Record<string, unknown>) => void;
}

const LIMITS: Record<string, number> = { "/house": 4096, "/chat": 4096, "/bridge": 256 * 1024, "/settlers": 4096 };
/** New WebSocket upgrades one IP may open per minute (every path). */
const CONNECTS_PER_MIN = 120;

/**
 * Whether a browser origin may open a socket. `allowed` is RELAY_CORS_ORIGIN: "*" (any), or a comma separated list of
 * origins; empty = the relay's own host (as the browser addressed it) and loopback origins (local development).
 */
export function originAllowed(origin: string, host: string | undefined, allowed: string): boolean {
  if (allowed === "*") return true;
  const list = allowed.split(",").map((x) => x.trim()).filter(Boolean);
  if (list.includes(origin)) return true;
  if (list.length) return false;
  try {
    const u = new URL(origin);
    return u.host === host || u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  } catch {
    return false;
  }
}

function tokenOk(given: string, want: string): boolean {
  if (!want) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createRelayServer(d: ServerDeps): Server {
  const perIp = new Map<string, number>();
  const connects = new Map<string, { n: number; since: number }>();
  /** CORS for the read-only GET routes: any origin on "*", an origin that is on the list, else none (same-origin use needs none). */
  const corsHeader = (origin: string | undefined): string | undefined => {
    if (d.corsOrigin === "*") return "*";
    return origin && d.corsOrigin.split(",").map((x) => x.trim()).includes(origin) ? origin : undefined;
  };
  const wss = new Map(Object.entries(LIMITS).map(([p, max]) => [p, new WebSocketServer({ noServer: true, maxPayload: max })]));

  const server = createServer((req, res) => {
    // Never throws and never rejects: a malformed request target or a failing handler answers an error, it does not
    // take the process down (RT-D-1).
    handle(req, res).catch((e) => {
      d.log("request failed", { error: String(e) });
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end('{"error":"internal error"}');
    });
  });
  async function handle(req: IncomingMessage, res: import("node:http").ServerResponse): Promise<void> {
    const url = parseTarget(req.url);
    if (!url) {
      res.writeHead(400, { "content-type": "application/json", "cache-control": "no-store" });
      return void res.end('{"error":"bad request target"}');
    }
    const send = (code: number, body: unknown, raw = false) => {
      const allow = corsHeader(req.headers.origin);
      res.writeHead(code, { "content-type": "application/json", ...(allow ? { "access-control-allow-origin": allow } : {}), vary: "origin", "cache-control": "no-store" });
      res.end(raw ? String(body) : JSON.stringify(body));
    };
    if (req.method === "OPTIONS") {
      const allow = corsHeader(req.headers.origin);
      return void res.writeHead(204, { ...(allow ? { "access-control-allow-origin": allow } : {}), "access-control-allow-headers": "content-type" }).end();
    }
    if (req.method !== "GET") return send(405, { error: "GET only" });
    if (url.pathname === "/health") return send(200, { ok: true });
    if (url.pathname === "/status") return send(200, { house: d.house.status(), chat: { sockets: d.chat.socketCount, rooms: d.chat.presence() }, bridge: d.bridge.status(), calls: d.calls ? { posted: d.calls.posted } : null });
    if (url.pathname === "/presence") return send(200, d.chat.presence());
    if (url.pathname === "/house/verdicts") return send(200, d.house.recentVerdicts());
    const b = /^\/bridges\/([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(url.pathname);
    if (b) return send(200, d.bridge.live(b[1]!));
    const lv = /^\/settles\/([1-9A-HJ-NP-Za-km-z]{32,44})\/leaves$/.exec(url.pathname);
    if (lv) {
      const r = d.bridge.leavesOf(lv[1]!);
      return r ? send(200, r) : send(404, { error: "no evidence stored for this subject" });
    }
    // P5-08: the signed phase / checkpoint events of a window, kept for disputers (served for the retention after the verdict).
    // Daily digest of the archive (archive-digest.ts): the days with a digest, one day's leaves and root, and a window's inclusion proof. Posted on chain by the house runner.
    if (url.pathname === "/house/archive/digest") {
      const day = url.searchParams.get("day");
      if (!day) return send(200, { v: 1, days: d.house.digests.days().map((x) => { const g = d.house.digests.digest(x)!; return { day: x, count: g.count, root: g.root, complete: g.complete }; }) });
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return send(400, { error: "day must be YYYY-MM-DD" });
      const g = d.house.digests.digest(day);
      return g ? send(200, g) : send(404, { error: "no sealed window on this day" });
    }
    const ap = /^\/house\/archive\/proof\/([a-z-]{1,16})\/(\d{1,15})\.json$/.exec(url.pathname);
    if (ap) {
      const p = d.house.digests.proof(ap[1]!, Number(ap[2]));
      return p ? send(200, { v: 1, channel: ap[1], windowId: Number(ap[2]), ...p }) : send(404, { error: "window not sealed (or past the digest ledger's 60 days)" });
    }
    const ar = /^\/house\/archive\/([a-z-]{1,16})\/(\d{1,15})\.json$/.exec(url.pathname);
    if (ar) {
      if (!(CHANNELS as readonly string[]).includes(ar[1]!)) return send(404, { error: "unknown channel" });
      const a = d.house.archiveOf(ar[1] as Channel, Number(ar[2]));
      return a ? send(200, a) : send(404, { error: "no archive for this window (never seen, or past the dispute retention)" });
    }
    const m = /^\/house\/bundle\/([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(url.pathname);
    if (m) {
      const r = await d.house.bundle(m[1]!);
      return send(r.status, r.body, true);
    }
    send(404, { error: "not found" });
  }

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = parseTarget(req.url);
    const ws = url ? wss.get(url.pathname) : undefined;
    if (!url) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      return socket.destroy();
    }
    const origin = req.headers.origin;
    // Bridges and settlers are not browsers (no Origin header, or one we do not police); chat and house sockets are.
    if (!ws || (origin && url.pathname !== "/bridge" && url.pathname !== "/settlers" && !originAllowed(origin, req.headers.host, d.corsOrigin))) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      return socket.destroy();
    }
    const ip = clientIp(req);
    const nowMs = Date.now();
    const c = connects.get(ip);
    if (!c || nowMs - c.since > 60_000) connects.set(ip, { n: 1, since: nowMs });
    else if (++c.n > CONNECTS_PER_MIN) {
      socket.write("HTTP/1.1 429 Too Many Requests\r\n\r\n");
      return socket.destroy();
    }
    if (connects.size > 20_000) for (const [k, v] of connects) if (nowMs - v.since > 60_000) connects.delete(k);
    if ((perIp.get(ip) ?? 0) >= d.maxSocketsPerIp) {
      socket.write("HTTP/1.1 429 Too Many Requests\r\n\r\n");
      return socket.destroy();
    }
    ws.handleUpgrade(req, socket, head, (client) => {
      perIp.set(ip, (perIp.get(ip) ?? 0) + 1);
      client.on("close", () => {
        const n = (perIp.get(ip) ?? 1) - 1;
        if (n <= 0) perIp.delete(ip);
        else perIp.set(ip, n);
      });
      client.on("error", () => client.terminate());
      route(url, client, ip, req).catch((e) => {
        d.log("socket route failed", { error: String(e) });
        client.terminate();
      });
    });
  });

  async function route(url: URL, ws: WebSocket, ip: string, req: IncomingMessage): Promise<void> {
    switch (url.pathname) {
      case "/house": {
        const c = { channels: new Set<Channel>(CHANNELS), send: (m: string) => ws.readyState === ws.OPEN && ws.send(m), buffered: () => ws.bufferedAmount };
        const off = d.house.addClient(c);
        ws.on("message", (raw) => {
          try {
            const m = JSON.parse(String(raw)) as { type?: string; channels?: unknown };
            if (m.type === "sub" && Array.isArray(m.channels)) d.house.resubscribe(c, m.channels.filter((x): x is Channel => (CHANNELS as readonly string[]).includes(x as string)));
          } catch {
            /* ignore malformed client messages */
          }
        });
        ws.on("close", off);
        return;
      }
      case "/chat": {
        const sock = { ip, send: (m: string) => ws.readyState === ws.OPEN && ws.send(m) };
        const onMsg = d.chat.open(sock);
        ws.on("message", (raw) => void onMsg(String(raw)).catch((e) => d.log("chat error", { error: String(e) })));
        ws.on("close", () => d.chat.close(sock));
        return;
      }
      case "/bridge": {
        const pending: string[] = [];
        let pendingBytes = 0;
        let handler: ((raw: string) => void) | undefined;
        let refused = false;
        // Frames that arrive while open() still waits for the indexer are held, but only a few and only so many bytes.
        ws.on("message", (raw) => {
          if (handler) return handler(String(raw));
          if (refused) return;
          const text = String(raw);
          pendingBytes += text.length;
          if (pending.length >= 64 || pendingBytes > 512 * 1024) {
            refused = true;
            pending.length = 0;
            return ws.close(1009, "too many frames before the session was checked");
          }
          pending.push(text);
        });
        const sock = { send: (m: string) => ws.readyState === ws.OPEN && ws.send(m), close: (code: number, reason: string) => ws.close(code, reason) };
        ws.on("close", () => d.bridge.closed(sock));
        handler = await d.bridge.open(sock, url.searchParams);
        if (ws.readyState !== ws.OPEN) d.bridge.closed(sock);
        if (!handler) refused = true;
        else for (const p of pending.splice(0)) handler(p);
        return;
      }
      case "/settlers": {
        // The token comes in `Authorization: Bearer` (preferred: URLs end up in logs); `?token=` is still accepted.
        const header = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""))?.[1] ?? "";
        if (!tokenOk(header || (url.searchParams.get("token") ?? ""), d.settleToken)) {
          ws.send(JSON.stringify({ type: "error", message: "unauthorized" }));
          return ws.close(1008, "unauthorized");
        }
        const off = d.bridge.addSettler({ send: (m) => ws.readyState === ws.OPEN && ws.send(m) });
        // The settler tells us what happened on chain: {"type":"settled"|"rejected","subject",...}.
        ws.on("message", (raw) => {
          try {
            d.bridge.report(JSON.parse(String(raw)));
          } catch {
            /* ignore malformed settler messages */
          }
        });
        ws.on("close", off);
        return;
      }
    }
  }

  server.on("close", () => {
    for (const w of wss.values()) w.close();
  });
  return server;
}
