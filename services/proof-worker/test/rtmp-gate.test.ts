import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { FfmpegFrameSource } from "../src/sources/ffmpeg.js";
import { publishName } from "../src/sources/rtmpgate.js";

async function run(listenPath: string, publishPath: string, port: number, second = false) {
  const src = new FfmpegFrameSource({ input: `rtmp://127.0.0.1:${port}/live/${listenPath}`, listen: true, intervalSec: 1, timestamps: "wallclock" });
  let got = 0;
  const done = (async () => { for await (const f of src.frames()) { void f; got++; break; } })().catch(() => undefined);
  await new Promise((r) => setTimeout(r, 1000));
  const pub = (path: string) => spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-re", "-f", "lavfi", "-i", "testsrc=size=160x120:rate=10", "-t", "6", "-c:v", "flv", "-f", "flv", `rtmp://127.0.0.1:${port}/live/${path}`], { stdio: "ignore" });
  const procs = [pub(publishPath)];
  if (second) setTimeout(() => procs.push(pub(listenPath)), 1500);
  await Promise.race([done, new Promise((r) => setTimeout(r, 10_000))]);
  procs.forEach((p) => p.kill("SIGKILL"));
  await src.close();
  return got;
}

describe("RTMP gate", () => {
  it("lets the publisher with the stream key through", async () => {
    expect(await run("secretKey123", "secretKey123", 19901)).toBe(1);
  }, 30_000);
  it("drops a publisher with another key, and still serves the right one afterwards", async () => {
    expect(await run("secretKey123", "guess", 19902)).toBe(0);
    expect(await run("secretKey123", "guess", 19903, true)).toBe(1);
  }, 40_000);
  it("reads the stream name out of a publish command", () => {
    const name = "abc";
    const b = Buffer.concat([Buffer.from([2, 0, 7]), Buffer.from("publish"), Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0]), Buffer.from([5]), Buffer.from([2, 0, name.length]), Buffer.from(name)]);
    expect(publishName(b)).toBe("abc");
    expect(publishName(Buffer.from([2, 0, 7, ...Buffer.from("connect")]))).toBeNull();
  });
});
