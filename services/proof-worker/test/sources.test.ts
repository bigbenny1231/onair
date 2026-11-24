import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseSegmentList, pickLastSegments, snapshotClip } from "../src/clip.js";
import { leafHash, toHex } from "../src/merkle.js";
import { FfmpegFrameSource, ffmpegArgs, SEGMENT_LIST } from "../src/sources/ffmpeg.js";
import { JpegSplitter } from "../src/sources/jpeg.js";
import { ffprobeDuration, jpegSize, testVideo, tmp } from "./helpers.js";

function realJpegs(n: number): Uint8Array[] {
  const dir = tmp();
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=1", "-frames:v", String(n), "-q:v", "5", join(dir, "f%02d.jpg")]);
  return Array.from({ length: n }, (_, i) => new Uint8Array(readFileSync(join(dir, `f${String(i + 1).padStart(2, "0")}.jpg`))));
}

describe("JpegSplitter", () => {
  it("splits back-to-back JPEGs byte for byte at any chunk size", () => {
    const imgs = realJpegs(4);
    const stream = Buffer.concat(imgs);
    for (const chunk of [1, 7, 333, 4096, stream.length]) {
      const sp = new JpegSplitter();
      const out: Uint8Array[] = [];
      for (let o = 0; o < stream.length; o += chunk) out.push(...sp.push(stream.subarray(o, o + chunk)));
      expect(out.length).toBe(4);
      out.forEach((img, i) => expect(Buffer.from(img).equals(Buffer.from(imgs[i]!))).toBe(true));
    }
  });

  it("drops a garbage prefix and is not fooled by FFD9 inside a segment payload", () => {
    const [img] = realJpegs(1);
    // Insert an APP1 segment whose payload contains FF D9 right after SOI.
    const payload = Buffer.from([0xff, 0xd9, 0xff, 0xd9, 0x00]);
    const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), Buffer.from([0, payload.length + 2]), payload]);
    const tricky = Buffer.concat([img!.subarray(0, 2), app1, img!.subarray(2)]);
    const sp = new JpegSplitter();
    const out = sp.push(Buffer.concat([Buffer.from("junk"), tricky, tricky]));
    expect(out.length).toBe(2);
    expect(Buffer.from(out[0]!).equals(tricky)).toBe(true);
    expect(sp.dropped).toBe(4);
  });
});

describe("ffmpeg frame source", () => {
  it("builds the grab command: one 1280-wide mjpeg every 2 s, plus 2 s clip segments", () => {
    const a = ffmpegArgs({ input: "rtmp://x/live/k", segmentsDir: "/s" });
    expect(a).toContain("fps=1/2,scale=1280:-2:flags=bicubic");
    expect(a.join(" ")).toContain("-f image2pipe pipe:1");
    expect(a.join(" ")).toContain("-f segment -segment_time 2");
    expect(ffmpegArgs({ input: "rtmp://0.0.0.0:1935/live/k", listen: true }).slice(4, 6)).toEqual(["-listen", "1"]);
    expect(ffmpegArgs({ input: "x", segmentsDir: "/s", clipMode: "encode" }).join(" ")).toContain("expr:gte(t,n_forced*2)");
  });

  it("grabs a 1280-wide JPEG every 2 s from a file, and cuts the last 12 s clip", async () => {
    const video = testVideo(16);
    const seg = tmp();
    const src = new FfmpegFrameSource({ input: video, segmentsDir: seg, timestamps: "stream", startTs: 1_000_000 });
    const frames = [];
    for await (const f of src.frames()) frames.push(f);
    // 16 s at one frame per 2 s: frames at t = 0, 2, ..., 14 (8 frames).
    expect(frames.length).toBeGreaterThanOrEqual(8);
    expect(frames.length).toBeLessThanOrEqual(9);
    expect(frames.map((f) => f.ts).slice(0, 3)).toEqual([1_000_000, 1_002_000, 1_004_000]);
    for (const f of frames) {
      expect(f.jpeg[0]).toBe(0xff);
      expect(f.jpeg[1]).toBe(0xd8);
      expect(jpegSize(f.jpeg)).toEqual({ width: 1280, height: 720 });
    }
    // Different scenes give different hashes.
    expect(new Set(frames.map((f) => toHex(leafHash(f.jpeg)))).size).toBe(frames.length);

    const list = parseSegmentList(readFileSync(join(seg, SEGMENT_LIST), "utf8"));
    expect(list.length).toBeGreaterThanOrEqual(7);
    const dest = join(tmp(), "clip.mp4");
    const clip = await snapshotClip({ segmentsDir: seg, dest, seconds: 12 });
    expect(clip).not.toBeNull();
    expect(existsSync(dest)).toBe(true);
    expect(clip!.seconds).toBeGreaterThanOrEqual(12);
    const dur = ffprobeDuration(dest);
    expect(dur).toBeGreaterThan(11);
    expect(dur).toBeLessThan(14.5);
  });

  it("fails loudly on an input ffmpeg cannot open", async () => {
    const src = new FfmpegFrameSource({ input: "/definitely/not/here.mp4" });
    await expect(async () => {
      for await (const _ of src.frames()) void _;
    }).rejects.toThrow(/ffmpeg exited/);
  });

  it("close() stops a live (realtime) read early", async () => {
    const src = new FfmpegFrameSource({ input: testVideo(16), realtime: true });
    const got: number[] = [];
    const run = (async () => {
      for await (const f of src.frames()) {
        got.push(f.ts);
        if (got.length === 1) await src.close();
      }
    })();
    await run;
    expect(got.length).toBeGreaterThanOrEqual(1);
    expect(got.length).toBeLessThan(4);
  });
});

describe("clip segment picking", () => {
  it("takes the newest segments covering the window, stopping at a recycled name", () => {
    const e = parseSegmentList("seg000.ts,0,2\nseg001.ts,2,4\nseg002.ts,4,6\nseg000.ts,6,8\nseg001.ts,8,10\nbad line\n");
    expect(e.length).toBe(5);
    expect(pickLastSegments(e, 4, 32).map((x) => x.file)).toEqual(["seg000.ts", "seg001.ts"]);
    // 12 s wanted but only 3 distinct names before a repeat: stop at the repeat.
    expect(pickLastSegments(e, 12, 32).map((x) => x.file)).toEqual(["seg002.ts", "seg000.ts", "seg001.ts"]);
  });
});
