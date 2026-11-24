import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CapturedFrame, FrameSource } from "../src/sources/types.js";

export const tmp = (prefix = "pw-") => mkdtempSync(join(tmpdir(), prefix));

/**
 * A synthetic H.264 + AAC test stream made with ffmpeg testsrc: 25 fps, a keyframe every 2 s
 * (like OBS's recommended setting), so copy-mode clip segments cut cleanly. Cached per process.
 */
let cached: string | null = null;
export function testVideo(seconds = 16): string {
  if (cached && existsSync(cached)) return cached;
  const dir = join(tmpdir(), "onair-proof-worker-fixtures");
  mkdirSync(dir, { recursive: true });
  const out = join(dir, `testsrc-${seconds}s.mp4`);
  if (!existsSync(out)) {
    execFileSync("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", `testsrc=size=854x480:rate=25:duration=${seconds}`,
      "-f", "lavfi", "-i", `sine=frequency=440:duration=${seconds}`,
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "50", "-keyint_min", "50", "-sc_threshold", "0",
      "-c:a", "aac", "-shortest", out,
    ]);
  }
  cached = out;
  return out;
}

export function ffprobeDuration(path: string): number {
  const r = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path], { encoding: "utf8" });
  return Number(r.stdout.trim());
}

/** Width and height from a JPEG's SOF0/SOF2 segment. */
export function jpegSize(b: Uint8Array): { width: number; height: number } {
  const buf = Buffer.from(b);
  let p = 2;
  while (p < buf.length) {
    const m = buf[p + 1]!;
    const len = buf.readUInt16BE(p + 2);
    if (m === 0xc0 || m === 0xc2) return { height: buf.readUInt16BE(p + 5), width: buf.readUInt16BE(p + 7) };
    p += 2 + len;
  }
  throw new Error("no SOF segment");
}

/** A tiny valid-looking JPEG body (only SOI/EOI framing matters to the worker). */
export function fakeJpeg(tag: string, size = 300): Uint8Array {
  const b = Buffer.alloc(size, 0x11);
  b[0] = 0xff;
  b[1] = 0xd8;
  b.write(tag, 2);
  b[size - 2] = 0xff;
  b[size - 1] = 0xd9;
  return new Uint8Array(b);
}

/** FrameSource driven by the test: push frames, end or fail it. */
export class FakeSource implements FrameSource {
  readonly kind = "fake";
  private queue: CapturedFrame[] = [];
  private wake: (() => void) | null = null;
  private ended = false;
  private error: Error | null = null;
  closed = false;

  constructor(readonly segmentsDir?: string) {}

  push(f: CapturedFrame) {
    this.queue.push(f);
    this.wake?.();
  }
  end() {
    this.ended = true;
    this.wake?.();
  }
  fail(err: Error) {
    this.error = err;
    this.wake?.();
  }

  async *frames(): AsyncIterable<CapturedFrame> {
    for (;;) {
      if (this.queue.length) {
        yield this.queue.shift()!;
        continue;
      }
      if (this.error) throw this.error;
      if (this.ended || this.closed) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }

  async close() {
    this.closed = true;
    this.wake?.();
  }
}

/** Waits until fn() is truthy (polling), or throws after ms. */
export async function until<T>(fn: () => T | Promise<T>, ms = 10_000, step = 20): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, step));
  }
}

/** A base58 pubkey for a call subject, deterministic per label. */
export async function subject(label: string): Promise<string> {
  const { getAddressDecoder } = await import("@solana/kit");
  const { createHash } = await import("node:crypto");
  return getAddressDecoder().decode(createHash("sha256").update(`subject/${label}`).digest());
}
