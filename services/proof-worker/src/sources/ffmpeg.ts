import { spawn, type ChildProcessByStdio } from "node:child_process";
import { mkdirSync } from "node:fs";
import type { Readable } from "node:stream";
import { JpegSplitter } from "./jpeg.js";
import { AsyncQueue } from "./queue.js";
import type { CapturedFrame, FrameSource } from "./types.js";

export interface FfmpegSourceOptions {
  /** Anything ffmpeg can open: rtmp://, srt://, https://...m3u8, a local file. */
  input: string;
  ffmpegPath?: string;
  /** Seconds between frames (plan: 2). */
  intervalSec?: number;
  /** Output width in pixels; height keeps the aspect ratio (plan: 1280). */
  width?: number;
  /** mjpeg quality, 2 (best) to 31. */
  quality?: number;
  /** Extra args placed before -i (for example ["-f", "lavfi"] or RTMP options). */
  inputArgs?: string[];
  /** Read the input at its native rate (-re), for files that stand in for a live stream. */
  realtime?: boolean;
  /** Wait for a publisher (-listen 1), used for RTMP pushed by LiveKit egress. */
  listen?: boolean;
  /**
   * "wallclock" stamps each frame when it arrives (live inputs). "stream" stamps frame i at
   * startTs + i * interval (files read faster than real time).
   */
  timestamps?: "wallclock" | "stream";
  startTs?: number;
  /** If set, ffmpeg also writes rolling 2 s MPEG-TS segments here for the Verify clip. */
  segmentsDir?: string;
  /** "copy" keeps the incoming codec (cheap; cut points land on keyframes), "encode" re-encodes H.264 with a keyframe every 2 s. */
  clipMode?: "copy" | "encode";
  /** Segment files kept before ffmpeg reuses a name (32 x 2 s = 64 s of history). */
  segmentWrap?: number;
  now?: () => number;
}

export const SEGMENT_SECONDS = 2;
export const SEGMENT_LIST = "segments.csv";

export function ffmpegArgs(o: FfmpegSourceOptions): string[] {
  const interval = o.intervalSec ?? 2;
  const width = o.width ?? 1280;
  const args = ["-hide_banner", "-loglevel", "error", "-nostdin"];
  if (o.realtime) args.push("-re");
  if (o.listen) args.push("-listen", "1");
  args.push(...(o.inputArgs ?? []), "-i", o.input);
  args.push(
    "-map", "0:v:0",
    "-vf", `fps=1/${interval},scale=${width}:-2:flags=bicubic`,
    "-pix_fmt", "yuvj420p",
    "-c:v", "mjpeg",
    "-q:v", String(o.quality ?? 4),
    "-f", "image2pipe",
    "pipe:1",
  );
  if (o.segmentsDir) {
    args.push("-map", "0:v:0", "-map", "0:a?");
    if ((o.clipMode ?? "copy") === "copy") args.push("-c", "copy");
    else
      args.push(
        "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", "-pix_fmt", "yuv420p",
        "-force_key_frames", `expr:gte(t,n_forced*${SEGMENT_SECONDS})`,
        "-c:a", "aac", "-b:a", "96k",
      );
    args.push(
      "-f", "segment",
      "-segment_time", String(SEGMENT_SECONDS),
      "-segment_format", "mpegts",
      "-segment_list", `${o.segmentsDir}/${SEGMENT_LIST}`,
      "-segment_list_type", "csv",
      "-segment_wrap", String(o.segmentWrap ?? 32),
      "-reset_timestamps", "1",
      `${o.segmentsDir}/seg%03d.ts`,
    );
  }
  return args;
}

/** Frames (and optional clip segments) from one ffmpeg process. */
export class FfmpegFrameSource implements FrameSource {
  readonly kind = "ffmpeg";
  readonly segmentsDir?: string;
  private proc?: ChildProcessByStdio<null, Readable, Readable>;
  private closed = false;

  constructor(private readonly o: FfmpegSourceOptions) {
    this.segmentsDir = o.segmentsDir;
  }

  /** Starts ffmpeg at once (a listener is then ready for its publisher) and hands out its frames. */
  frames(): AsyncIterable<CapturedFrame> {
    if (this.proc) throw new Error("frames() can only be called once");
    const queue = new AsyncQueue<CapturedFrame>(() => {
      const p = this.proc;
      if (p && p.exitCode === null && p.signalCode === null) p.kill("SIGTERM");
    });
    if (this.closed) {
      queue.end();
      return queue;
    }
    if (this.segmentsDir) mkdirSync(this.segmentsDir, { recursive: true });
    const now = this.o.now ?? Date.now;
    const intervalMs = (this.o.intervalSec ?? 2) * 1000;
    const startTs = this.o.startTs ?? now();
    const proc = spawn(this.o.ffmpegPath ?? "ffmpeg", ffmpegArgs(this.o), { stdio: ["ignore", "pipe", "pipe"] });
    this.proc = proc;
    let stderr = "";
    let index = 0;
    let failed = false;
    const splitter = new JpegSplitter();

    proc.stdout.on("data", (chunk: Buffer) => {
      try {
        for (const jpeg of splitter.push(chunk)) {
          const ts = this.o.timestamps === "stream" ? startTs + index * intervalMs : now();
          index++;
          queue.push({ ts, jpeg });
        }
      } catch (err) {
        failed = true;
        queue.fail(err);
        proc.kill("SIGKILL");
      }
    });
    proc.stderr.on("data", (c: Buffer) => {
      stderr = (stderr + c.toString("utf8")).slice(-4000);
    });
    proc.on("error", (err) => {
      failed = true;
      queue.fail(err);
    });
    proc.on("close", (code, signal) => {
      if (!failed && !this.closed && code !== 0) {
        queue.fail(new Error(`ffmpeg exited with ${code ?? signal}: ${stderr.trim().split("\n").slice(-3).join(" | ")}`));
      }
      queue.end();
    });
    return queue;
  }

  async close(): Promise<void> {
    this.closed = true;
    const p = this.proc;
    if (!p || p.exitCode !== null || p.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => p.kill("SIGKILL"), 3000);
      p.once("close", () => {
        clearTimeout(t);
        resolve();
      });
      // SIGINT lets ffmpeg finish the open segment and the segment list cleanly.
      p.kill("SIGINT");
    });
  }
}
