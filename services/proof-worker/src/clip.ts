import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SEGMENT_LIST } from "./sources/ffmpeg.js";

export interface SegmentEntry {
  file: string;
  start: number;
  end: number;
}

/** ffmpeg's csv segment list: one "name,start,end" line per finished segment. */
export function parseSegmentList(text: string): SegmentEntry[] {
  const out: SegmentEntry[] = [];
  for (const line of text.split("\n")) {
    const [file, s, e] = line.trim().split(",");
    if (!file || s === undefined || e === undefined) continue;
    const start = Number(s);
    const end = Number(e);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    out.push({ file, start, end });
  }
  return out;
}

/** The newest finished segments that together cover at least `seconds` (oldest first). */
export function pickLastSegments(entries: SegmentEntry[], seconds: number, wrap: number): SegmentEntry[] {
  const picked: SegmentEntry[] = [];
  const names = new Set<string>();
  let total = 0;
  for (let i = entries.length - 1; i >= 0 && total < seconds; i--) {
    const e = entries[i]!;
    // A name seen again is an older use of a recycled file: stop before it.
    if (names.has(e.file) || picked.length >= wrap - 1) break;
    names.add(e.file);
    picked.unshift(e);
    total += e.end - e.start;
  }
  return picked;
}

function run(ffmpeg: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (c: Buffer) => (err = (err + c.toString()).slice(-2000)));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg clip failed (${code}): ${err.trim()}`))));
  });
}

export interface ClipResult {
  path: string;
  seconds: number;
  segments: number;
}

/**
 * The rolling Verify clip: ffmpeg keeps writing 2 s segments next to the frame grab; at a call's
 * window close the newest 12 s are copied out (so ffmpeg can keep recycling names) and joined into
 * one MP4 without re-encoding.
 */
export async function snapshotClip(opts: {
  segmentsDir: string;
  dest: string;
  seconds?: number;
  wrap?: number;
  ffmpegPath?: string;
}): Promise<ClipResult | null> {
  const listPath = join(opts.segmentsDir, SEGMENT_LIST);
  if (!existsSync(listPath)) return null;
  const picked = pickLastSegments(parseSegmentList(readFileSync(listPath, "utf8")), opts.seconds ?? 12, opts.wrap ?? 32);
  if (!picked.length) return null;
  const work = mkdtempSync(join(tmpdir(), "onair-clip-"));
  try {
    const lines: string[] = [];
    picked.forEach((e, i) => {
      const local = join(work, `${i}.ts`);
      copyFileSync(join(opts.segmentsDir, e.file), local);
      lines.push(`file '${local}'`);
    });
    writeFileSync(join(work, "list.txt"), lines.join("\n") + "\n");
    mkdirSync(join(opts.dest, ".."), { recursive: true });
    const tmpOut = join(work, "clip.mp4");
    await run(opts.ffmpegPath ?? "ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
      "-f", "concat", "-safe", "0", "-i", join(work, "list.txt"),
      "-c", "copy", "-movflags", "+faststart", tmpOut,
    ]);
    copyFileSync(tmpOut, opts.dest);
    const seconds = picked.reduce((s, e) => s + (e.end - e.start), 0);
    return { path: opts.dest, seconds: Math.round(seconds * 1000) / 1000, segments: picked.length };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
