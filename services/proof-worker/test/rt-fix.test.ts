import net from "node:net";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { clientIp, ipKey, isPrivatePeer, RateLimiter } from "../src/clientip.js";
import { startRtmpGate } from "../src/sources/rtmpgate.js";
import { createProofServer } from "../src/server.js";
import { rtmpIngress, StudioSessions } from "../src/studio.js";
import { address } from "@solana/kit";

const open = (port: number, local: string) => new Promise<net.Socket>((res, rej) => { const s = net.connect({ host: "127.0.0.1", port, localAddress: local }); s.once("connect", () => res(s)); s.once("error", rej); });

describe("RT-D-8 the RTMP gate never evicts a handshaking encoder to make room for a flood", () => {
  it("a legit socket past C0/C1 survives 70 idle sockets from 5 addresses", async () => {
    const port = 19557;
    const gate = await startRtmpGate({ host: "127.0.0.1", port, streamName: "secretkey", onPublish: () => {} });
    const legit = await open(port, "127.0.0.2");
    let legitClosed = false;
    legit.on("close", () => (legitClosed = true)); legit.on("error", () => {}); legit.resume();
    legit.write(Buffer.concat([Buffer.from([3]), Buffer.alloc(1536)]));
    await new Promise((r) => setTimeout(r, 100));
    const flood: net.Socket[] = [];
    for (let round = 0; round < 14; round++)
      for (const ip of ["127.0.0.3", "127.0.0.4", "127.0.0.5", "127.0.0.6", "127.0.0.7"]) { const s = await open(port, ip); s.on("error", () => {}); flood.push(s); }
    await new Promise((r) => setTimeout(r, 300));
    expect(legitClosed).toBe(false);
    for (const s of flood) s.destroy(); legit.destroy();
    await gate.close();
  }, 30_000);

  it("a quiet address's idle socket is not evicted by a heavier address; the heavy address pays", async () => {
    const port = 19558;
    const gate = await startRtmpGate({ host: "127.0.0.1", port, streamName: "k", maxPreAuth: 8, maxPreAuthPerIp: 8, onPublish: () => {} });
    const quiet = await open(port, "127.0.0.2");
    let quietClosed = false; quiet.on("close", () => (quietClosed = true)); quiet.on("error", () => {});
    const heavy: net.Socket[] = [];
    for (let i = 0; i < 20; i++) { const s = await open(port, "127.0.0.3"); s.on("error", () => {}); heavy.push(s); }
    await new Promise((r) => setTimeout(r, 200));
    expect(quietClosed).toBe(false);
    expect(heavy.filter((s) => s.destroyed).length).toBeGreaterThanOrEqual(12);
    for (const s of heavy) s.destroy(); quiet.destroy();
    await gate.close();
  });

  it("drops a socket that never handshakes within the short handshake timeout", async () => {
    const port = 19559;
    const gate = await startRtmpGate({ host: "127.0.0.1", port, streamName: "k", handshakeTimeoutMs: 150, onPublish: () => {} });
    const s = await open(port, "127.0.0.2");
    let closed = false; s.on("close", () => (closed = true)); s.on("error", () => {}); s.resume();
    await new Promise((r) => setTimeout(r, 500));
    expect(closed).toBe(true);
    await gate.close();
  });
});

describe("client address rule", () => {
  it("reads X-Forwarded-For only from private peers, last element only, and keys IPv6 by /64", () => {
    expect(isPrivatePeer("10.0.0.2")).toBe(true);
    expect(isPrivatePeer("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivatePeer("8.8.8.8")).toBe(false);
    expect(clientIp("172.18.0.2", "6.6.6.6, 203.0.113.9", true)).toBe("203.0.113.9");
    // a public peer cannot choose its own key
    expect(clientIp("198.51.100.7", "1.2.3.4", true)).toBe("198.51.100.7");
    // trust off: the peer is the key
    expect(clientIp("172.18.0.2", "203.0.113.9", false)).toBe("172.18.0.2");
    // garbage in the last element falls back to the peer
    expect(clientIp("172.18.0.2", "1.1.1.1, not-an-ip", true)).toBe("172.18.0.2");
    expect(ipKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd")).toBe(ipKey("2001:db8:1:2::1"));
    expect(ipKey("2001:db8:1:3::1")).not.toBe(ipKey("2001:db8:1:2::1"));
    expect(clientIp("172.18.0.2", "2001:db8:1:2:1:2:3:4, 2001:db8:1:2:9:9:9:9", true)).toBe(ipKey("2001:db8:1:2::"));
  });
  it("token bucket refuses after the burst", () => {
    const b = new RateLimiter(2, 10);
    expect([b.take("a", 0), b.take("a", 0), b.take("a", 0) > 0, b.take("b", 0)]).toEqual([0, 0, true, 0]);
  });
});

describe("Studio POSTs are rate limited per client address", () => {
  it("answers 429 after the burst from one address and still serves another (/64 shares a bucket)", async () => {
    const sessions = new StudioSessions({
      ingress: rtmpIngress({ listenUrl: "rtmp://127.0.0.1:{port}/live/{streamKey}", publicUrl: "rtmp://x:{port}/live", portBase: 40100, ports: 1 }),
      worker: { startStream: () => ({}), stopStream: async () => true, streamInfo: () => undefined, openCall: (c: unknown) => c } as never,
      feedKeys: [], coreProgram: address("2Qaiipx7zMp6PtsHoX3FveyMxG8akRER1639GgUpeneo"),
    });
    const server = createProofServer({} as never, {} as never, "tok", undefined, { studio: sessions, trustProxy: true, studioIpLimit: { burst: 3, refillS: 1000 }, now: () => 1_000_000 });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (xff: string) => fetch(`${base}/studio/calls`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": xff }, body: "{}" });
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await post("203.0.113.9")).status);
    expect(codes.slice(0, 3).every((c) => c !== 429)).toBe(true);
    expect(codes.slice(3)).toEqual([429, 429]);
    // a client-supplied earlier element does not buy a new bucket
    expect((await post("9.9.9.9, 203.0.113.9")).status).toBe(429);
    // another address is unaffected
    expect((await post("203.0.113.10")).status).not.toBe(429);
    // IPv6: two addresses in one /64 share the bucket
    for (let i = 0; i < 3; i++) await post(`2001:db8:5:5::${i + 1}`);
    expect((await post("2001:db8:5:5:ffff::9")).status).toBe(429);
    server.close();
  });
});
