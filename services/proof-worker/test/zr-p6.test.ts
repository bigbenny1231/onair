/**
 * P6-20 (RTMP stall flood from many addresses: allow-list, protected-socket caps, 5 s hold) and P6-16 (publisher reconnect
 * within a grace keeps one FLV stream), both on the gate with hand-made RTMP clients.
 */
import { connect, type Socket } from "node:net";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { parseCidr, parseCidrList, inCidrs, netBucket, wideBucket } from "../src/sources/cidr.js";
import { startRtmpGate } from "../src/sources/rtmpgate.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A client bound to a chosen loopback address (127.x.y.z are all this machine), so the gate sees many remote addresses. */
const tcp = (port: number, from = "127.0.0.1"): Promise<Socket> => new Promise((res, rej) => { const s = connect({ host: "127.0.0.1", port, localAddress: from }, () => res(s)); s.on("error", () => undefined); s.once("error", rej); });
async function handshake(port: number, from?: string): Promise<{ s: Socket; got: Buffer[] }> {
  const s = await tcp(port, from);
  const got: Buffer[] = [];
  s.on("data", (d) => got.push(d));
  s.write(Buffer.concat([Buffer.from([3]), Buffer.alloc(1536, 7)]));
  for (let i = 0; i < 200 && Buffer.concat(got).length < 3073; i++) await sleep(5);
  s.write(Buffer.alloc(1536, 7));
  return { s, got };
}
const chunk = (type: number, payload: Buffer, csid = 3, sid = 0, ts = 0) => {
  const h = Buffer.alloc(12);
  h[0] = csid;
  h.writeUIntBE(ts, 1, 3);
  h.writeUIntBE(payload.length, 4, 3);
  h[7] = type;
  h.writeUInt32LE(sid, 8);
  return Buffer.concat([h, payload]);
};
const str = (s: string) => Buffer.concat([Buffer.from([2, 0, s.length]), Buffer.from(s)]);
const num = (n: number) => { const b = Buffer.alloc(9); b.writeDoubleBE(n, 1); return b; };
const publishMsg = (name: string) => chunk(20, Buffer.concat([str("publish"), num(4), Buffer.from([5]), str(name), str("live")]), 4, 1);
async function publishAs(port: number, key: string, from?: string) {
  const c = await handshake(port, from);
  c.s.write(chunk(20, Buffer.concat([str("connect"), num(1), Buffer.from([5])])));
  c.s.write(chunk(20, Buffer.concat([str("createStream"), num(2), Buffer.from([5])])));
  c.s.write(publishMsg(key));
  for (let i = 0; i < 200 && !Buffer.concat(c.got).toString("latin1").includes("NetStream.Publish.Start"); i++) await sleep(5);
  return c;
}
/** FLV tags of a byte stream: [type, ts]. */
function flvTags(b: Buffer): { type: number; ts: number; len: number }[] {
  const out: { type: number; ts: number; len: number }[] = [];
  let o = 13;
  while (o + 11 <= b.length) {
    const len = b.readUIntBE(o + 1, 3);
    out.push({ type: b[o]!, ts: b.readUIntBE(o + 4, 3) | (b[o + 7]! << 24), len });
    o += 11 + len + 4;
  }
  return out;
}
const collect = (flv: PassThrough) => { const parts: Buffer[] = []; let ended = false; flv.on("data", (d: Buffer) => parts.push(d)); flv.on("end", () => (ended = true)); return { bytes: () => Buffer.concat(parts), ended: () => ended }; };

describe("cidr helpers", () => {
  it("matches IPv4 and IPv6 ranges, host entries and IPv4-mapped addresses; rejects junk", () => {
    const l = parseCidrList("10.1.0.0/16, 2001:db8::/32, 192.0.2.7");
    expect(inCidrs("10.1.200.3", l)).toBe(true);
    expect(inCidrs("10.2.0.1", l)).toBe(false);
    expect(inCidrs("::ffff:10.1.2.3", l)).toBe(true);
    expect(inCidrs("2001:db8:ffff::1", l)).toBe(true);
    expect(inCidrs("2001:db9::1", l)).toBe(false);
    expect(inCidrs("192.0.2.7", l)).toBe(true); expect(inCidrs("192.0.2.8", l)).toBe(false);
    expect(() => parseCidr("10.0.0.0/40")).toThrow(); expect(() => parseCidr("nope")).toThrow();
    expect(netBucket("10.1.2.3")).toBe(netBucket("10.1.2.250")); expect(netBucket("10.1.2.3")).not.toBe(netBucket("10.1.3.3"));
    // IPv6: every /64 of one /48 is one bucket (a customer allocation), a different /48 is another; the wide bucket is the provider's /32
    expect(netBucket("2001:db8:1:1::1")).toBe(netBucket("2001:db8:1:ffff::9")); expect(netBucket("2001:db8:1::1")).not.toBe(netBucket("2001:db8:2::1"));
    expect(wideBucket("2001:db8:1::1")).toBe(wideBucket("2001:db8:ffff::1")); expect(wideBucket("10.1.2.3")).toBe(wideBucket("10.1.200.3")); expect(wideBucket("10.1.2.3")).not.toBe(wideBucket("10.2.2.3"));
  });
});

describe("P6-20 stall flood from many addresses", () => {
  it("an address outside the allow-list is closed at accept and takes no slot; an allowed one publishes", async () => {
    const rejects: string[] = []; let published = 0;
    const g = await startRtmpGate({ host: "127.0.0.1", port: 0, streamName: "k", allowCidrs: [parseCidr("127.5.0.0/16")], onReject: (w) => rejects.push(w), onPublish: () => { published++; } });
    const port = (g.server.address() as { port: number }).port;
    const bad = await tcp(port, "127.9.0.1");
    let closed = false; bad.on("close", () => (closed = true));
    for (let i = 0; i < 100 && !closed; i++) await sleep(10);
    expect(closed).toBe(true); expect(rejects).toContain("address not allowed");
    await publishAs(port, "k", "127.5.0.2");
    expect(published).toBe(1);
    await g.close();
  });

  it("many stalling networks (handshake done, nothing more) cannot lock a real encoder out: the heaviest network's oldest makes room", async () => {
    const rejects: string[] = []; let published = 0;
    const g = await startRtmpGate({ host: "127.0.0.1", port: 0, streamName: "k", maxProtected: 16, maxProtectedPerNet: 2, publishTimeoutMs: 20_000, onReject: (w) => rejects.push(w), onPublish: () => { published++; } });
    const port = (g.server.address() as { port: number }).port;
    // 20 networks x 2 stalled sockets each: at most 16 are kept
    const stallers: Socket[] = [];
    for (let n = 1; n <= 20; n++) for (let k = 0; k < 2; k++) stallers.push((await handshake(port, `127.${n}.0.${k + 1}`)).s);
    await sleep(100);
    const alive = stallers.filter((s) => !s.destroyed).length;
    expect(alive).toBeLessThanOrEqual(16);
    expect(rejects.some((r) => /stalled connections/.test(r))).toBe(true);
    // the real encoder, from yet another network, still publishes
    await publishAs(port, "k", "127.99.0.1");
    expect(published).toBe(1);
    stallers.forEach((s) => s.destroy());
    await g.close();
  });

  it("one network (/24) holds at most 2 stalled sockets; a third drops its oldest", async () => {
    const g = await startRtmpGate({ host: "127.0.0.1", port: 0, streamName: "k", maxProtectedPerNet: 2, publishTimeoutMs: 20_000, onPublish: () => undefined });
    const port = (g.server.address() as { port: number }).port;
    const a = await handshake(port, "127.7.0.1"); const b = await handshake(port, "127.7.0.2"); const c = await handshake(port, "127.7.0.3");
    await sleep(100);
    expect([a.s, b.s, c.s].filter((s) => s.destroyed).length).toBe(1);
    expect(a.s.destroyed).toBe(true);
    [a, b, c].forEach((x) => x.s.destroy());
    await g.close();
  });

  it("the pre-publish hold is 5 s by default", async () => {
    const rejects: string[] = [];
    const g = await startRtmpGate({ host: "127.0.0.1", port: 0, streamName: "k", onReject: (w) => rejects.push(w), onPublish: () => undefined });
    const port = (g.server.address() as { port: number }).port;
    const { s } = await handshake(port);
    let closed = false; s.on("close", () => (closed = true));
    await sleep(4500); expect(closed).toBe(false);
    for (let i = 0; i < 150 && !closed; i++) await sleep(10);
    expect(closed).toBe(true); expect(rejects).toContain("no publish before the timeout");
    await g.close();
  }, 15_000);
});

describe("P6-16 publisher reconnect within the grace", () => {
  it("the same key resumes the same FLV stream: one onPublish, a continuing timeline, and the stream ends after the grace", async () => {
    let flv!: PassThrough; let published = 0; let resumed = 0;
    const g = await startRtmpGate({ host: "127.0.0.1", port: 0, streamName: "k", reconnectGraceMs: 400, onPublish: (f) => { published++; flv = f; }, onResume: () => { resumed++; } });
    const port = (g.server.address() as { port: number }).port;
    let out!: ReturnType<typeof collect>;
    const a = await publishAs(port, "k");
    out = collect(flv);
    a.s.write(chunk(9, Buffer.alloc(20, 1), 6, 1, 1000)); a.s.write(chunk(9, Buffer.alloc(20, 2), 6, 1, 2000));
    await sleep(100);
    a.s.destroy(); // a drop, not an unpublish
    await sleep(150);
    expect(out.ended()).toBe(false);
    const b = await publishAs(port, "k");
    expect(published).toBe(1); expect(resumed).toBe(1);
    b.s.write(chunk(9, Buffer.alloc(20, 3), 6, 1, 0)); b.s.write(chunk(9, Buffer.alloc(20, 4), 6, 1, 500));
    await sleep(100);
    const tags = flvTags(out.bytes());
    expect(tags.map((t) => t.type)).toEqual([9, 9, 9, 9]);
    const ts = tags.map((t) => t.ts);
    expect(ts[0]).toBe(1000); expect(ts[1]).toBe(2000);
    expect(ts[2]!).toBeGreaterThan(2000); expect(ts[3]!).toBeGreaterThan(ts[2]!);
    expect(out.ended()).toBe(false);
    b.s.destroy();
    await sleep(700);
    expect(out.ended()).toBe(true);
    await g.close();
  });

  it("a deliberate unpublish ends the stream at once (no grace), and with no grace a drop ends it at once too", async () => {
    let flv!: PassThrough;
    const g = await startRtmpGate({ host: "127.0.0.1", port: 0, streamName: "k", reconnectGraceMs: 5_000, onPublish: (f) => { flv = f; } });
    const port = (g.server.address() as { port: number }).port;
    const a = await publishAs(port, "k"); const out = collect(flv);
    a.s.write(chunk(20, Buffer.concat([str("FCUnpublish"), num(5), Buffer.from([5])]), 4, 1));
    for (let i = 0; i < 100 && !out.ended(); i++) await sleep(10);
    expect(out.ended()).toBe(true);
    await g.close();
    const g2 = await startRtmpGate({ host: "127.0.0.1", port: 0, streamName: "k", onPublish: (f) => { flv = f; } });
    const p2 = (g2.server.address() as { port: number }).port;
    const b = await publishAs(p2, "k"); const out2 = collect(flv);
    b.s.destroy();
    for (let i = 0; i < 100 && !out2.ended(); i++) await sleep(10);
    expect(out2.ended()).toBe(true);
    await g2.close();
  });

  it("a second publisher while one is live is still refused", async () => {
    let published = 0; const rejects: string[] = [];
    const g = await startRtmpGate({ host: "127.0.0.1", port: 0, streamName: "k", reconnectGraceMs: 1000, onReject: (w) => rejects.push(w), onPublish: () => { published++; } });
    const port = (g.server.address() as { port: number }).port;
    const a = await publishAs(port, "k");
    const b = await handshake(port);
    b.s.write(publishMsg("k"));
    await sleep(150);
    expect(rejects).toContain("a publisher is already connected");
    expect(a.s.destroyed).toBe(false);
    a.s.destroy(); b.s.destroy();
    await g.close();
  });
});

describe("P6-16 through the real ffmpeg source", () => {
  it("a publisher that drops and comes back inside the grace keeps one run: frames continue and the segment list is one file", async () => {
    const { spawn } = await import("node:child_process");
    const { mkdtempSync, readFileSync, existsSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { FfmpegFrameSource } = await import("../src/sources/ffmpeg.js");
    const dir = mkdtempSync(join(tmpdir(), "onair-rc-"));
    const port = 20000 + Math.floor(Math.random() * 20000);
    const src = new FfmpegFrameSource({ input: `rtmp://127.0.0.1:${port}/live/rk`, listen: true, intervalSec: 1, timestamps: "wallclock", segmentsDir: dir, clipMode: "encode", reconnectGraceMs: 6_000 });
    let ended = false; let frames = 0;
    const done = (async () => { for await (const f of src.frames()) { void f; frames++; } ended = true; })().catch(() => { ended = true; });
    await sleep(500);
    const pub = (secs: number) => spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-re", "-f", "lavfi", "-i", "testsrc=size=160x120:rate=10", "-t", String(secs), "-c:v", "libx264", "-g", "20", "-f", "flv", `rtmp://127.0.0.1:${port}/live/rk`], { stdio: "ignore" });
    const a = pub(30);
    await sleep(4_000);
    a.kill("SIGKILL"); // a drop
    const before = frames;
    await sleep(1_500);
    expect(ended).toBe(false);
    const b = pub(30);
    await sleep(5_000);
    expect(ended).toBe(false);
    expect(frames).toBeGreaterThan(before);
    b.kill("SIGKILL");
    await src.close();
    await Promise.race([done, sleep(5_000)]);
    expect(existsSync(join(dir, "segments.csv"))).toBe(true);
    expect(readFileSync(join(dir, "segments.csv"), "utf8").trim().split("\n").length).toBeGreaterThanOrEqual(2);
  }, 40_000);
});
