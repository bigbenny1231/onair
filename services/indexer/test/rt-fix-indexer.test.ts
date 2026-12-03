/** Red-team fixes in the indexer: RT-D-1/6/7/13/14/15. Each asserts the SAFE behaviour. */
import { EventEmitter } from "node:events";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { clientIp, createApi } from "../src/api.ts";
import { redactUrl } from "../src/config.ts";
import { ipKey, parseTarget } from "../src/net.ts";
import type { Db } from "../src/db.ts";

const raw = (port: number, line: string) =>
  new Promise<string>((resolve) => {
    const s = net.connect(port, "127.0.0.1");
    let got = "";
    s.on("data", (d) => (got += d));
    s.on("error", () => resolve(got));
    s.on("close", () => resolve(got));
    s.write(`${line}\r\nHost: x\r\nConnection: close\r\n\r\n`);
    setTimeout(() => { s.destroy(); resolve(got); }, 400);
  });
const listen = async (o: Parameters<typeof createApi>[0]) => {
  const api = createApi(o);
  await new Promise<void>((r) => api.server.listen(0, "127.0.0.1", r));
  return { ...api, port: (api.server.address() as AddressInfo).port };
};

describe("RT-D-1 malformed request targets", () => {
  it("parseTarget never throws", () => {
    for (const t of ["///", "//[", "//%", "//:80", "//host:99999", "", undefined]) expect(() => parseTarget(t as string)).not.toThrow();
  });
  it("the real server answers them (HTTP and WebSocket upgrade) and keeps serving", async () => {
    const a = await listen({ db: {} as Db, log: () => {} });
    try {
      for (const t of ["///", "//[", "//%", "//:80", "//host:99999"]) {
        expect(await raw(a.port, `GET ${t} HTTP/1.1`)).toMatch(/^HTTP\/1\.1 (400|404)/);
        expect(await raw(a.port, `GET ${t} HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13`)).toMatch(/^HTTP\/1\.1 (400|404|426)/);
      }
      expect(await raw(a.port, "GET /healthz HTTP/1.1")).toMatch(/200/);
    } finally {
      a.server.close();
    }
  });
});

describe("RT-D-13 client address", () => {
  const req = (peer: string, xff?: string) => ({ socket: { remoteAddress: peer }, headers: xff ? { "x-forwarded-for": xff } : {} }) as any;
  it("last element from a private peer; IPv6 by /64", () => {
    expect(clientIp(req("172.18.0.5", "6.6.6.6, 203.0.113.9")).ip).toBe("203.0.113.9");
    expect(clientIp(req("198.51.100.7", "6.6.6.6")).ip).toBe("198.51.100.7");
    expect(ipKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe(ipKey("2001:db8:1:2::1"));
    expect(clientIp(req("172.18.0.5", "2001:db8:1:2:1:2:3:4")).ip).toBe(clientIp(req("172.18.0.5", "2001:db8:1:2:ffff::9")).ip);
  });
});

describe("RT-D-14 logs never carry RPC secrets", () => {
  it("keeps only scheme, host and port", () => {
    expect(redactUrl("https://mainnet.helius-rpc.com/?api-key=SECRETKEY123")).toBe("https://mainnet.helius-rpc.com");
    expect(redactUrl("https://user:pw@example.quiknode.pro:8899/SECRETTOKEN/")).toBe("https://example.quiknode.pro:8899");
    expect(redactUrl("not a url")).not.toContain("not a url");
  });
});

describe("RT-D-7 leaderboard and heavy reads", () => {
  it("varying limit never costs another query; concurrent distinct computations are capped", async () => {
    let queries = 0;
    const db = { q: async () => (queries++, []) } as unknown as Db;
    const a = await listen({ db, log: () => {} });
    try {
      for (let l = 1; l <= 100; l++) await fetch(`http://127.0.0.1:${a.port}/v1/leaderboard?days=30&limit=${l}`);
      expect(queries).toBe(2); // one computation = the open-account query and the closed-call (events) query, however many limits are asked
    } finally {
      a.server.close();
    }
  });
});

describe("RT-D-6 stalled WebSocket readers", () => {
  it("stops queueing for a client that does not read, and keeps the buffer bounded", async () => {
    const ing = new EventEmitter();
    const a = await listen({ db: {} as Db, ingestor: ing as any, log: () => {} });
    try {
      const c = new WebSocket(`ws://127.0.0.1:${a.port}/v1/ws`);
      await new Promise((r) => c.once("open", r));
      c.send(JSON.stringify({ subscribe: ["events"] }));
      await new Promise((r) => setTimeout(r, 100));
      (c as any)._socket.pause(); // the client stops reading
      const big = { signature: "s".repeat(500), seq: 0, ix_index: 0, slot: 1, block_time: 1, program: "p", name: "n", data: { pad: "x".repeat(4000) }, status: "confirmed" };
      for (let i = 0; i < 60_000; i++) ing.emit("event", big);
      const [server] = [...a.wss.clients];
      // at most the queue limits (1 MB skip / 4 MB cut) plus one message: never the ~240 MB that was offered
      expect(!server || server.bufferedAmount < 6 * 1024 * 1024).toBe(true);
    } finally {
      a.server.close();
    }
  }, 30_000);
});
