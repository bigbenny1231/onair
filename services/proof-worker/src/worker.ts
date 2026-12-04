import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAddress } from "@solana/kit";
import type { ChainAdapter } from "./chain/adapter.js";
import { snapshotClip } from "./clip.js";
import { silentLogger, type Logger } from "./log.js";
import { buildProof, fromHex, merkleRoot, toHex, type InclusionProof } from "./merkle.js";
import { DEFAULT_RETRY, postWithRetry, type RetryPolicy } from "./poster.js";
import type { CapturedFrame, FrameSource } from "./sources/types.js";
import type { BlobStore, CallRecord, CallStore, FrameRef } from "./store.js";

/** Plan decision 4: open 20 s, then a 30 s watch window. */
export const OPEN_MS = 20_000;
export const WATCH_MS = 30_000;
/** Plan: "LiveKit egress keeps the last 12 s for Verify clip". */
export const CLIP_SECONDS = 12;

export type SourceSpec =
  | { kind: "url"; url: string; realtime?: boolean; timestamps?: "wallclock" | "stream"; listen?: boolean; /** cap of the restart back-off, ms (default 60 s); a MediaMTX path the creator has not published yet is retried every few seconds */ retryMaxMs?: number }
  | { kind: "livekit"; room: string; identity: string; /** the creator ticked "allow screen share" in Studio (P6-21); camera only otherwise */ allowScreenShare?: boolean };

export interface StreamSpec {
  streamId: string;
  /** onair_core Creator account whose feed key signs this stream's roots (default from config). */
  creator?: string;
  source: SourceSpec;
}

export interface CallSpec {
  /** The call's subject pubkey (base58). */
  callId: string;
  streamId: string;
  /** Unix ms. lockAt defaults to openAt + 20 s, watchEndsAt to lockAt + 30 s. */
  openAt: number;
  lockAt?: number;
  watchEndsAt?: number;
  /** The caller proved the call on chain (Studio) or is the operator (bearer token). Only these get a root posted when requireVerified is set. */
  verified?: boolean;
}

export class InputError extends Error {}

const STREAM_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** Frames kept per stream so a call registered a little late still gets its first frames. */
const RECENT_MS = 120_000;

export interface WorkerOptions {
  store: BlobStore;
  calls: CallStore;
  chain: ChainAdapter;
  dataDir: string;
  makeSource(spec: StreamSpec, segmentsDir: string): FrameSource;
  logger?: Logger;
  now?: () => number;
  retry?: RetryPolicy;
  /** Wait after watchEndsAt for the last in-flight frame before closing, ms. */
  closeGraceMs?: number;
  clipSeconds?: number;
  ffmpegPath?: string;
  /** Restart a dropped live source after this many ms (doubling to 60 s). 0 = never. */
  restartMs?: number;
  /** Post a root only for calls registered with verified: true (the worker pays the rent; OFF-PROOF-BRIDGE-9). */
  requireVerified?: boolean;
  /** Open calls one stream may hold at once. */
  maxOpenCallsPerStream?: number;
  /** Frames not in any call are deleted after this many ms (default 10 min). */
  frameRetentionMs?: number;
  /**
   * Frames of a call are kept this long after its watch window ends (default 30 h: the dispute window plus 24 h), then deleted (P6-21).
   * Frames are public, so they are not kept for ever; a dispute that needs them is long over by then.
   */
  callFrameRetentionMs?: number;
  /**
   * A failed root is reposted (retryFailed) only while its watch window ended less than this many ms ago (default 1 h). An older one is
   * given up: marked permanent and logged, so a root the chain keeps refusing is not posted again every repost interval for ever.
   */
  retryMaxAgeMs?: number;
}

interface StreamState {
  spec: StreamSpec;
  source: FrameSource;
  segmentsDir: string;
  recent: FrameRef[];
  stopped: boolean;
  ended: boolean;
  frames: number;
  lastFrameAt?: number;
  error?: string;
  loop: Promise<void>;
}

/**
 * Runs streams and call windows: every frame from a stream is stored by its sha256 and appended to
 * each open call window whose [openAt, watchEndsAt] holds its timestamp; at window close the call's
 * Merkle root is built, the last 12 s clip is cut, and the root is posted with retries.
 */
export class ProofWorker {
  private readonly streams = new Map<string, StreamState>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly closing = new Map<string, Promise<CallRecord>>();
  private readonly log: Logger;
  private readonly now: () => number;

  constructor(private readonly o: WorkerOptions) {
    this.log = o.logger ?? silentLogger;
    this.now = o.now ?? Date.now;
  }

  // ------------------------------------------------------------------ streams

  startStream(spec: StreamSpec) {
    if (!STREAM_ID.test(spec.streamId)) throw new InputError("streamId must be 1-64 of [A-Za-z0-9_-]");
    if (spec.creator !== undefined && !isAddress(spec.creator)) throw new InputError("creator must be a base58 pubkey");
    const cur = this.streams.get(spec.streamId);
    if (cur && !cur.stopped && !cur.ended) throw new InputError(`stream ${spec.streamId} is already running`);
    const segmentsDir = join(this.o.dataDir, "segments", spec.streamId);
    rmSync(segmentsDir, { recursive: true, force: true });
    const st: StreamState = {
      spec,
      segmentsDir,
      source: this.o.makeSource(spec, segmentsDir),
      recent: cur?.recent ?? [],
      stopped: false,
      ended: false,
      frames: 0,
      loop: Promise.resolve(),
    };
    this.streams.set(spec.streamId, st);
    st.loop = this.run(st);
    this.log.log("info", "stream started", { streamId: spec.streamId, source: spec.source.kind });
    return this.streamInfo(spec.streamId)!;
  }

  private async run(st: StreamState) {
    let delay = this.o.restartMs ?? 2000;
    for (;;) {
      try {
        for await (const f of st.source.frames()) {
          await this.ingest(st.spec.streamId, f);
          delay = this.o.restartMs ?? 2000;
        }
        st.error = undefined;
      } catch (err) {
        st.error = err instanceof Error ? err.message : String(err);
        this.log.log("warn", "stream source failed", { streamId: st.spec.streamId, error: st.error });
      }
      const live = st.spec.source.kind === "livekit" || (st.spec.source.kind === "url" && !/^(\/|\.|file:)/.test(st.spec.source.url));
      if (st.stopped || !live || !delay) break;
      await new Promise((r) => setTimeout(r, delay));
      if (st.stopped) break;
      delay = Math.min(st.spec.source.kind === "url" && st.spec.source.retryMaxMs ? st.spec.source.retryMaxMs : 60_000, delay * 2);
      st.source = this.o.makeSource(st.spec, st.segmentsDir);
      this.log.log("info", "stream source restarted", { streamId: st.spec.streamId });
    }
    st.ended = true;
  }

  async stopStream(streamId: string) {
    const st = this.streams.get(streamId);
    if (!st) return false;
    st.stopped = true;
    await st.source.close();
    await st.loop;
    return true;
  }

  /** Resolves when a stream's source has ended (file inputs, tests). */
  async streamEnded(streamId: string) {
    await this.streams.get(streamId)?.loop;
  }

  streamInfo(streamId: string) {
    const st = this.streams.get(streamId);
    if (!st) return undefined;
    return {
      streamId,
      source: st.spec.source.kind,
      creator: st.spec.creator ?? null,
      running: !st.stopped && !st.ended,
      frames: st.frames,
      lastFrameAt: st.lastFrameAt ?? null,
      error: st.error ?? null,
    };
  }

  /** Stores one frame and adds it to every open call window on its stream. */
  async ingest(streamId: string, f: CapturedFrame): Promise<FrameRef | null> {
    const st = this.streams.get(streamId);
    if (f.jpeg.length === 64 || f.jpeg.length < 4 || f.jpeg[0] !== 0xff || f.jpeg[1] !== 0xd8) {
      this.log.log("warn", "frame dropped: not a JPEG", { streamId, bytes: f.jpeg.length });
      return null;
    }
    const hash = await this.o.store.putFrame(f.jpeg);
    const ref: FrameRef = { index: -1, ts: f.ts, hash, bytes: f.jpeg.length };
    if (st) {
      st.frames++;
      st.lastFrameAt = f.ts;
      st.recent.push(ref);
      while (st.recent.length && st.recent[0]!.ts < f.ts - RECENT_MS) st.recent.shift();
    }
    for (const rec of this.o.calls.openFor(streamId)) this.attach(rec, ref);
    return ref;
  }

  private attach(rec: CallRecord, ref: FrameRef) {
    if (ref.ts < rec.openAt || ref.ts > rec.watchEndsAt) return false;
    const last = rec.frames.at(-1);
    if (last && ref.ts < last.ts) return false; // out of order: the tree is in time order
    if (last && last.ts === ref.ts && last.hash === ref.hash) return false;
    rec.frames.push({ ...ref, index: rec.frames.length });
    this.o.calls.save(rec);
    return true;
  }

  // ------------------------------------------------------------------ calls

  /** True when this call id is already registered (the Studio does not debit a repeat). */
  hasCall(callId: string): boolean {
    return !!this.o.calls.get(callId);
  }

  openCall(spec: CallSpec): CallRecord {
    if (!isAddress(spec.callId)) throw new InputError("callId must be the call's base58 subject pubkey");
    if (!STREAM_ID.test(spec.streamId)) throw new InputError("streamId must be 1-64 of [A-Za-z0-9_-]");
    if (!Number.isSafeInteger(spec.openAt) || spec.openAt <= 0) throw new InputError("openAt must be unix ms");
    const lockAt = spec.lockAt ?? spec.openAt + OPEN_MS;
    const watchEndsAt = spec.watchEndsAt ?? lockAt + WATCH_MS;
    if (!Number.isSafeInteger(lockAt) || !Number.isSafeInteger(watchEndsAt) || lockAt < spec.openAt || watchEndsAt <= lockAt) {
      throw new InputError("need openAt <= lockAt < watchEndsAt (unix ms)");
    }
    if (watchEndsAt - spec.openAt > 10 * 60_000) throw new InputError("a call window longer than 10 minutes is not a call");
    const existing = this.o.calls.get(spec.callId);
    if (!existing && this.o.calls.openCount(spec.streamId) >= (this.o.maxOpenCallsPerStream ?? 64)) throw new InputError("this stream already has the most open calls it may");
    if (existing) {
      const same = existing.streamId === spec.streamId && existing.openAt === spec.openAt && existing.watchEndsAt === watchEndsAt;
      if (!same) throw new InputError(`call ${spec.callId} is already registered with a different window`);
      return existing;
    }
    const rec: CallRecord = { callId: spec.callId, streamId: spec.streamId, openAt: spec.openAt, lockAt, watchEndsAt, status: "open", frames: [], verified: spec.verified === true };
    const st = this.streams.get(spec.streamId);
    for (const ref of st?.recent ?? []) this.attach(rec, ref);
    this.o.calls.save(rec);
    this.schedule(rec);
    this.log.log("info", "call window opened", { callId: rec.callId, streamId: rec.streamId, openAt: rec.openAt, watchEndsAt });
    return rec;
  }

  private schedule(rec: CallRecord) {
    const at = rec.watchEndsAt + (this.o.closeGraceMs ?? 1500);
    const wait = Math.max(0, at - this.now());
    clearTimeout(this.timers.get(rec.callId));
    const t = setTimeout(() => {
      this.timers.delete(rec.callId);
      this.closeCall(rec.callId).catch((err) => this.log.log("error", "closing call failed", { callId: rec.callId, error: String(err) }));
    }, wait);
    t.unref?.();
    this.timers.set(rec.callId, t);
  }

  /** Closes the window, builds the root, cuts the clip and posts. Safe to call more than once. */
  closeCall(callId: string): Promise<CallRecord> {
    const inflight = this.closing.get(callId);
    if (inflight) return inflight;
    const p = this.doClose(callId).finally(() => this.closing.delete(callId));
    this.closing.set(callId, p);
    return p;
  }

  private async doClose(callId: string): Promise<CallRecord> {
    const rec = this.o.calls.get(callId);
    if (!rec) throw new InputError(`unknown call ${callId}`);
    clearTimeout(this.timers.get(callId));
    this.timers.delete(callId);
    if (rec.status === "posted" || rec.status === "no_frames") return rec;
    if (rec.status === "open") {
      if (!rec.frames.length) {
        rec.status = "no_frames";
        this.o.calls.save(rec);
        this.log.log("warn", "call window closed with no frames; nothing to commit", { callId });
        return rec;
      }
      rec.root = toHex(merkleRoot(rec.frames.map((f) => fromHex(f.hash))));
      rec.firstTs = Math.floor(rec.frames[0]!.ts / 1000);
      rec.lastTs = Math.floor(rec.frames.at(-1)!.ts / 1000);
      rec.status = "closed";
      this.o.calls.save(rec);
      await this.cutClip(rec);
    }
    return this.post(rec);
  }

  private async cutClip(rec: CallRecord) {
    const st = this.streams.get(rec.streamId);
    if (!st?.source.segmentsDir) return;
    const tmp = join(tmpdir(), `onair-clip-${rec.callId}-${process.pid}.mp4`);
    try {
      const clip = await snapshotClip({ segmentsDir: st.source.segmentsDir, dest: tmp, seconds: this.o.clipSeconds ?? CLIP_SECONDS, ffmpegPath: this.o.ffmpegPath });
      if (!clip) return;
      const bytes = new Uint8Array(readFileSync(tmp));
      const key = `clips/${rec.callId}.mp4`;
      await this.o.store.putObject(key, bytes, "video/mp4");
      rec.clip = { key, sha256: createHash("sha256").update(bytes).digest("hex"), seconds: clip.seconds, bytes: bytes.length };
      this.o.calls.save(rec);
    } catch (err) {
      this.log.log("warn", "clip cut failed", { callId: rec.callId, error: err instanceof Error ? err.message : String(err) });
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  private async post(rec: CallRecord): Promise<CallRecord> {
    if (!rec.root || rec.firstTs === undefined || rec.lastTs === undefined) throw new Error("call has no root to post");
    if (rec.permanent) return rec;
    if (this.o.requireVerified && !rec.verified) {
      rec.status = "failed";
      rec.permanent = true;
      rec.lastError = "call was not verified on chain; the worker only pays rent for verified calls";
      this.o.calls.save(rec);
      this.log.log("warn", "root not posted: call not verified", { callId: rec.callId });
      return rec;
    }
    rec.status = "posting";
    this.o.calls.save(rec);
    const creator = this.streams.get(rec.streamId)?.spec.creator ?? rec.creator;
    const out = await postWithRetry(
      this.o.chain,
      { subject: rec.callId, root: rec.root, frameCount: rec.frames.length, firstTs: rec.firstTs, lastTs: rec.lastTs, ...(creator ? { creator } : {}) },
      { policy: this.o.retry ?? DEFAULT_RETRY, logger: this.log, onAttempt: () => {
        rec.attempts = (rec.attempts ?? 0) + 1;
      } },
    );
    if (out.ok) {
      rec.status = "posted";
      rec.tx = out.result?.signature ?? rec.tx;
      rec.postedAt = this.now();
      rec.lastError = undefined;
      this.log.log("info", "frame root committed", { callId: rec.callId, root: rec.root, frames: rec.frames.length, result: out.result?.status, tx: rec.tx });
    } else {
      rec.status = "failed";
      rec.lastError = out.error;
      rec.permanent = out.permanent ?? false;
    }
    if (creator) rec.creator = creator;
    this.o.calls.save(rec);
    return rec;
  }

  /** On start: reschedule open windows and repost anything closed but not posted. */
  async recover() {
    for (const rec of this.o.calls.all()) {
      if (rec.status === "open") this.schedule(rec);
      else if (rec.status === "closed" || rec.status === "posting") await this.closeCall(rec.callId);
    }
    await this.retryFailed();
  }

  /** Reposts failed calls whose error was transient (idempotent on chain), up to retryMaxAgeMs after their window ended. */
  async retryFailed() {
    const maxAge = this.o.retryMaxAgeMs ?? 3_600_000;
    for (const rec of this.o.calls.all()) {
      if (rec.status !== "failed" || rec.permanent) continue;
      if (this.now() - rec.watchEndsAt > maxAge) {
        rec.permanent = true;
        rec.lastError = `${rec.lastError ?? "post failed"} (not retried: the window ended over ${Math.round(maxAge / 60_000)} min ago)`;
        this.o.calls.save(rec);
        this.log.log("warn", "frame root given up", { callId: rec.callId, attempts: rec.attempts, error: rec.lastError });
        continue;
      }
      await this.closeCall(rec.callId);
    }
  }

  // ------------------------------------------------------------------ reads

  call(callId: string) {
    return this.o.calls.get(callId);
  }

  proof(callId: string, which: { hash?: string; index?: number }): InclusionProof | null {
    const rec = this.o.calls.get(callId);
    if (!rec || !rec.frames.length || !rec.root) return null;
    const index = which.hash !== undefined ? rec.frames.findIndex((f) => f.hash === which.hash) : which.index ?? -1;
    if (index < 0 || index >= rec.frames.length) return null;
    return buildProof(rec.frames.map((f) => fromHex(f.hash)), index);
  }

  /** Deletes stored frames that no call references and that are older than the retention window. */
  async pruneFrames(): Promise<number> {
    const keep = new Set<string>();
    const callKeep = this.o.callFrameRetentionMs ?? 30 * 3_600_000;
    for (const rec of this.o.calls.all()) {
      if (callKeep > 0 && (rec.status === "posted" || rec.status === "no_frames" || rec.status === "failed") && this.now() > rec.watchEndsAt + callKeep) continue; // past the retention: the frames may go
      for (const f of rec.frames) keep.add(f.hash);
    }
    for (const st of this.streams.values()) for (const f of st.recent) if (f.ts >= this.now() - RECENT_MS) keep.add(f.hash); // a stopped stream does not pin its last frames for ever
    return this.o.store.pruneFrames ? this.o.store.pruneFrames((h) => keep.has(h), this.now() - (this.o.frameRetentionMs ?? 600_000)) : 0;
  }

  async shutdown() {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    await Promise.all([...this.streams.keys()].map((id) => this.stopStream(id)));
    await Promise.allSettled([...this.closing.values()]);
  }
}
