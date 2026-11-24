/**
 * Round 2 (house-proof-r2), OFF-PROOF-BRIDGE-11: the RTMP gate authenticates before ffmpeg exists, an extra or
 * unauthenticated connection never disturbs a live ingest, and unknown pre-publish messages fail closed.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type Socket } from "node:net";
import { describe, expect, it } from "vitest";
import { FfmpegFrameSource } from "../src/sources/ffmpeg.js";
import { startRtmpGate } from "../src/sources/rtmpgate.js";

const publisher = (port: number, key: string, secs = 12): ChildProcess =>
  spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-re", "-f", "lavfi", "-i", "testsrc=size=160x120:rate=10", "-t", String(secs), "-c:v", "flv", "-f", "flv", `rtmp://127.0.0.1:${port}/live/${key}`], { stdio: "ignore" });

/** Counts frames for `ms` while `act` runs against the gate. */
async function frames(port: number, key: string, ms: number, act: (pub: () => ChildProcess) => Promise<void>): Promise<number> {
  const src = new FfmpegFrameSource({ input: `rtmp://127.0.0.1:${port}/live/${key}`, listen: true, intervalSec: 1, timestamps: "wallclock" });
  let got = 0;
  const done = (async () => { for await (const f of src.frames()) { void f; got++; } })().catch(() => undefined);
  await new Promise((r) => setTimeout(r, 500));
  const procs: ChildProcess[] = [];
  await act(() => { const p = publisher(port, key); procs.push(p); return p; });
  await new Promise((r) => setTimeout(r, ms));
  procs.forEach((p) => p.kill("SIGKILL"));
  await src.close();
  await Promise.race([done, new Promise((r) => setTimeout(r, 2000))]);
  return got;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tcp = (port: number): Promise<Socket> => new Promise((res, rej) => { const s = connect({ host: "127.0.0.1", port }, () => res(s)); s.on("error", () => undefined); s.once("error", rej); });

describe("the RTMP gate does not let a stray connection near a live ingest", () => {
  it("an attacker connecting after the legit publisher (idle, garbage, and a connect loop) never stops the frames", async () => {
    const port = 19911;
    const got = await frames(port, "secretKey123", 9000, async (pub) => {
      pub();
      await sleep(2500);
      // idle connection, a connection sending junk, an HTTP request, and a loop of 200 connects
      const idle = await tcp(port);
      const junk = await tcp(port);
      junk.write(Buffer.from("GET / HTTP/1.1\r\n\r\n"));
      for (let i = 0; i < 200; i++) { const s = await tcp(port); s.write(Buffer.from([3, 1, 2, 3])); s.destroy(); }
      await sleep(500);
      idle.destroy();
      junk.destroy();
    });
    // 9 s of publishing at 1 frame/s, minus startup: a killed ingest would stop at about 2
    expect(got).toBeGreaterThanOrEqual(6);
  }, 60_000);

  it("a second publisher with the right key while one is live is refused and the first keeps going", async () => {
    const port = 19912;
    const got = await frames(port, "secretKey123", 8000, async (pub) => {
      pub();
      await sleep(2500);
      pub();
    });
    expect(got).toBeGreaterThanOrEqual(5);
  }, 60_000);

  it("an attacker holding sockets open first (a flood) does not keep the real publisher out", async () => {
    const port = 19913;
    const held: Socket[] = [];
    const got = await frames(port, "secretKey123", 6000, async (pub) => {
      for (let i = 0; i < 120; i++) held.push(await tcp(port));
      pub();
    });
    held.forEach((s) => s.destroy());
    expect(got).toBeGreaterThanOrEqual(3);
  }, 60_000);
});

describe("media through the gate", () => {
  it("video and audio from a real encoder arrive: frames come out and the clip segments carry both streams", async () => {
    const port = 19914;
    const dir = mkdtempSync(join(tmpdir(), "gate-seg-"));
    const src = new FfmpegFrameSource({ input: `rtmp://127.0.0.1:${port}/live/key9`, listen: true, intervalSec: 1, timestamps: "wallclock", segmentsDir: dir, clipMode: "encode" });
    let got = 0;
    const done = (async () => { for await (const f of src.frames()) { void f; got++; } })().catch(() => undefined);
    await sleep(400);
    const p = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-re", "-f", "lavfi", "-i", "testsrc=size=160x120:rate=10", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "9", "-c:v", "libx264", "-g", "20", "-c:a", "aac", "-f", "flv", `rtmp://127.0.0.1:${port}/live/key9`], { stdio: "ignore" });
    await sleep(8000);
    p.kill("SIGKILL");
    await src.close();
    await Promise.race([done, sleep(2000)]);
    expect(got).toBeGreaterThanOrEqual(4);
    const seg = readdirSync(dir).filter((f) => f.endsWith(".ts")).sort()[0]!;
    const probe = execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type", "-of", "csv=p=0", join(dir, seg)]).toString();
    expect(probe).toContain("video");
    expect(probe).toContain("audio");
  }, 60_000);
});

describe("fail closed before publish", () => {
  async function gate(key = "k") {
    let published = 0;
    const rejects: string[] = [];
    const g = await startRtmpGate({ host: "127.0.0.1", port: 0, streamName: key, onReject: (w) => rejects.push(w), onPublish: () => { published++; } });
    const port = (g.server.address() as { port: number }).port;
    return { g, port, rejects, published: () => published };
  }
  /** C0+C1, read S0+S1+S2 (3073 bytes), then C2. */
  async function handshake(port: number): Promise<{ s: Socket; got: Buffer[] }> {
    const s = await tcp(port);
    const got: Buffer[] = [];
    s.on("data", (d) => got.push(d));
    s.write(Buffer.concat([Buffer.from([3]), Buffer.alloc(1536, 7)]));
    for (let i = 0; i < 100 && Buffer.concat(got).length < 3073; i++) await sleep(10);
    expect(Buffer.concat(got).length).toBeGreaterThanOrEqual(3073);
    s.write(Buffer.alloc(1536, 7));
    return { s, got };
  }
  const chunk = (type: number, payload: Buffer, csid = 3, sid = 0) => {
    const h = Buffer.alloc(12);
    h[0] = csid;
    h.writeUIntBE(payload.length, 4, 3);
    h[7] = type;
    h.writeUInt32LE(sid, 8);
    return Buffer.concat([h, payload]);
  };
  const str = (s: string) => Buffer.concat([Buffer.from([2, 0, s.length]), Buffer.from(s)]);
  const num = (n: number) => { const b = Buffer.alloc(9); b.writeDoubleBE(n, 1); return b; };

  it("AMF3 commands, media and data before publish drop the connection; nothing reaches the consumer", async () => {
    const t = await gate();
    for (const type of [17, 15, 16, 8, 9, 18, 19, 99]) {
      const { s } = await handshake(t.port);
      let closed = false;
      s.on("close", () => (closed = true));
      s.write(chunk(type, Buffer.from([1, 2, 3, 4])));
      for (let i = 0; i < 100 && !closed; i++) await sleep(10);
      expect(closed, `type ${type}`).toBe(true);
    }
    expect(t.published()).toBe(0);
    await t.g.close();
  });

  it("answers connect and createStream, refuses a wrong key, accepts the right one once", async () => {
    const t = await gate("goodkey");
    const publishMsg = (name: string) => chunk(20, Buffer.concat([str("publish"), num(4), Buffer.from([5]), str(name), str("live")]), 4, 1);
    const wrong = await handshake(t.port);
    let wrongClosed = false;
    wrong.s.on("close", () => (wrongClosed = true));
    wrong.s.write(chunk(20, Buffer.concat([str("connect"), num(1), Buffer.from([5])])));
    wrong.s.write(chunk(20, Buffer.concat([str("createStream"), num(2), Buffer.from([5])])));
    for (let i = 0; i < 50; i++) await sleep(10);
    expect(Buffer.concat(wrong.got).toString("latin1")).toContain("NetConnection.Connect.Success");
    wrong.s.write(publishMsg("guess"));
    for (let i = 0; i < 100 && !wrongClosed; i++) await sleep(10);
    expect(wrongClosed).toBe(true);
    expect(t.published()).toBe(0);
    expect(t.rejects).toContain("wrong stream name");

    const right = await handshake(t.port);
    right.s.write(chunk(20, Buffer.concat([str("connect"), num(1), Buffer.from([5])])));
    right.s.write(chunk(20, Buffer.concat([str("createStream"), num(2), Buffer.from([5])])));
    right.s.write(publishMsg("goodkey?x=1"));
    for (let i = 0; i < 100 && t.published() < 1; i++) await sleep(10);
    expect(t.published()).toBe(1);
    for (let i = 0; i < 100 && !Buffer.concat(right.got).toString("latin1").includes("NetStream.Publish.Start"); i++) await sleep(10);
    expect(Buffer.concat(right.got).toString("latin1")).toContain("NetStream.Publish.Start");
    // a second one with the right key while the first is live: dropped, the first stays up
    const second = await handshake(t.port);
    let secondClosed = false;
    let firstClosed = false;
    second.s.on("close", () => (secondClosed = true));
    right.s.on("close", () => (firstClosed = true));
    second.s.write(publishMsg("goodkey"));
    for (let i = 0; i < 100 && !secondClosed; i++) await sleep(10);
    expect(secondClosed).toBe(true);
    expect(firstClosed).toBe(false);
    expect(t.published()).toBe(1);
    right.s.destroy();
    await t.g.close();
  });
});
