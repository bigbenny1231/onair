/**
 * HTTP + WebSocket front of the relay.
 *
 * WebSocket paths:
 *   /house                 house feed fan-out (HOUSE_FEED.md protocol: hello, batch, client "sub")
 *   /chat                  room chat (hello with nonce, auth, join, msg; server msg / call / bridge / system lines)
 *   /bridge?feedKey&sessionId   Onair Bridge feeds (BRIDGE_FEED.md relay protocol)
 *   /settlers?token        accepted Bridge settles for whoever settles them on chain
 * HTTP (GET): /health, /status, /presence, /house/verdicts, /house/bundle/<call>, /bridges/<feedKey>
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { timingSafeEqual } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import type { BridgeHub } from "./bridge.ts";
import type { CallFeed } from "./calls.ts";
import type { ChatHub } from "./chat.ts";
import { CHANNELS, type Channel, type HouseHub } from "./house.ts";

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

const LIMITS: Record<string, number> = { "/house": 4096, "/chat": 4096, "/bridge": 256 * 1024, "/settlers": 1024 };

function tokenOk(given: string, want: string): boolean {
  if (!want) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createRelayServer(d: ServerDeps): Server {
  const perIp = new Map<string, number>();
  const wss = new Map(Object.entries(LIMITS).map(([p, max]) => [p, new WebSocketServer({ noServer: true, maxPayload: max })]));

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://relay");
    const send = (code: number, body: unknown, raw = false) => {
      res.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": d.corsOrigin, "cache-control": "no-store" });
      res.end(raw ? String(body) : JSON.stringify(body));
    };
    if (req.method === "OPTIONS") return void res.writeHead(204, { "access-control-allow-origin": d.corsOrigin, "access-control-allow-headers": "content-type" }).end();
    if (req.method !== "GET") return send(405, { error: "GET only" });
    if (url.pathname === "/health") return send(200, { ok: true });
    if (url.pathname === "/status") return send(200, { house: d.house.status(), chat: { sockets: d.chat.socketCount, rooms: d.chat.presence() }, bridge: d.bridge.status(), calls: d.calls ? { posted: d.calls.posted } : null });
    if (url.pathname === "/presence") return send(200, d.chat.presence());
    if (url.pathname === "/house/verdicts") return send(200, d.house.recentVerdicts());
    const b = /^\/bridges\/([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(url.pathname);
    if (b) return send(200, d.bridge.live(b[1]!));
    const m = /^\/house\/bundle\/([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(url.pathname);
    if (m) {
      const r = await d.house.bundle(m[1]!);
      return send(r.status, r.body, true);
    }
    send(404, { error: "not found" });
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? "/", "http://relay");
    const ws = wss.get(url.pathname);
    const origin = req.headers.origin;
    if (!ws || (origin && d.corsOrigin !== "*" && origin !== d.corsOrigin && url.pathname !== "/bridge" && url.pathname !== "/settlers")) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      return socket.destroy();
    }
    const ip = String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "").split(",")[0]!.trim();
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
      void route(url, client, ip);
    });
  });

  async function route(url: URL, ws: WebSocket, ip: string): Promise<void> {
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
        let handler: ((raw: string) => void) | undefined;
        let refused = false;
        ws.on("message", (raw) => (handler ? handler(String(raw)) : refused ? undefined : pending.push(String(raw))));
        const sock = { send: (m: string) => ws.readyState === ws.OPEN && ws.send(m), close: (code: number, reason: string) => ws.close(code, reason) };
        ws.on("close", () => d.bridge.closed(sock));
        handler = await d.bridge.open(sock, url.searchParams);
        if (ws.readyState !== ws.OPEN) d.bridge.closed(sock);
        if (!handler) refused = true;
        else for (const p of pending.splice(0)) handler(p);
        return;
      }
      case "/settlers": {
        if (!tokenOk(url.searchParams.get("token") ?? "", d.settleToken)) {
          ws.send(JSON.stringify({ type: "error", message: "unauthorized" }));
          return ws.close(1008, "unauthorized");
        }
        const off = d.bridge.addSettler({ send: (m) => ws.readyState === ws.OPEN && ws.send(m) });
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
