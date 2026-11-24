import { spawn, type ChildProcessByStdio } from "node:child_process";
import { mkdirSync } from "node:fs";
import type { Readable } from "node:stream";
import { JpegSplitter } from "./jpeg.js";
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

  async *frames(): AsyncIterable<CapturedFrame> {
    if (this.proc) throw new Error("frames() can only be iterated once");
    if (this.closed) return;
    if (this.segmentsDir) mkdirSync(this.segmentsDir, { recursive: true });
    const now = this.o.now ?? Date.now;
    const intervalMs = (this.o.intervalSec ?? 2) * 1000;
    const startTs = this.o.startTs ?? now();
    const proc = spawn(this.o.ffmpegPath ?? "ffmpeg", ffmpegArgs(this.o), { stdio: ["ignore", "pipe", "pipe"] });
    this.proc = proc;

    const queue: CapturedFrame[] = [];
    let done = false;
    let failure: Error | null = null;
    let wake: (() => void) | null = null;
    const notify = () => {
      const w = wake;
      wake = null;
      w?.();
    };
    let stderr = "";
    let index = 0;
    const splitter = new JpegSplitter();

    proc.stdout.on("data", (chunk: Buffer) => {
      try {
        for (const jpeg of splitter.push(chunk)) {
          const ts = this.o.timestamps === "stream" ? startTs + index * intervalMs : now();
          index++;
          queue.push({ ts, jpeg });
        }
      } catch (err) {
        failure = err instanceof Error ? err : new Error(String(err));
        proc.kill("SIGKILL");
      }
      notify();
    });
    proc.stderr.on("data", (c: Buffer) => {
      stderr = (stderr + c.toString("utf8")).slice(-4000);
    });
    proc.on("error", (err) => {
      failure = err;
      done = true;
      notify();
    });
    proc.on("close", (code, signal) => {
      if (!failure && !this.closed && code !== 0) {
        failure = new Error(`ffmpeg exited with ${code ?? signal}: ${stderr.trim().split("\n").slice(-3).join(" | ")}`);
      }
      done = true;
      notify();
    });

    try {
      for (;;) {
        if (queue.length) {
          yield queue.shift()!;
          continue;
        }
        if (failure) throw failure;
        if (done) return;
        await new Promise<void>((r) => (wake = r));
      }
    } finally {
      if (!done) proc.kill("SIGTERM");
    }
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
