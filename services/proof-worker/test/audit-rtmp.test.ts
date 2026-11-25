/**
 * Audit (verify-sdk-proof): OFF-PROOF-BRIDGE-11 (and the Studio RTMP ingest, same listener).
 * The worker binds `ffmpeg -listen 1` on rtmp://0.0.0.0:{port}/live/{streamId|streamKey}. This test runs the
 * worker's own FfmpegFrameSource in that mode and publishes to a DIFFERENT path. Correct behaviour: the publisher
 * is refused (no frames). Audited behaviour: ffmpeg accepts any path, the first publisher wins.
 */
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { FfmpegFrameSource } from "../src/sources/ffmpeg.js";

describe("RTMP listener credential", () => {
  it("does not accept a publisher that used a different stream path", async () => {
    const src = new FfmpegFrameSource({ input: "rtmp://127.0.0.1:19888/live/studio-0123456789ab", listen: true, intervalSec: 1, timestamps: "wallclock" });
    let got = 0;
    const done = (async () => { for await (const _f of src.frames()) { void _f; got++; if (got >= 1) break; } })().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 1500));
    const pub = spawn("ffmpeg", ["-hide_banner", "-loglevel", "error", "-re", "-f", "lavfi", "-i", "testsrc=size=160x120:rate=10", "-t", "6", "-c:v", "flv", "-f", "flv", "rtmp://127.0.0.1:19888/live/NOT-THE-STREAM"], { stdio: "ignore" });
    await Promise.race([done, new Promise((r) => setTimeout(r, 12_000))]);
    pub.kill("SIGKILL");
    await src.close();
    expect(got).toBe(0);
  }, 30_000);
});
