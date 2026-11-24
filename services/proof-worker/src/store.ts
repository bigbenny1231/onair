import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { leafHash, toHex } from "./merkle.js";

/**
 * Content-addressed storage for frame JPEGs and clips. The key of a frame is the hex sha256 of its
 * exact bytes, the same value that becomes its Merkle leaf, so a reader can always re-hash what it
 * fetched. LocalDiskBlobStore is the default; an S3-compatible store (Hetzner Object Storage,
 * Cloudflare R2, MinIO) implements the same interface later without touching callers.
 */
export interface BlobStore {
  readonly kind: string;
  /** Stores bytes under their sha256 and gives back the hex hash. Idempotent. */
  putFrame(bytes: Uint8Array): Promise<string>;
  getFrame(hash: string): Promise<Uint8Array | null>;
  hasFrame(hash: string): Promise<boolean>;
  /** Stores a named object (clips). */
  putObject(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  getObject(key: string): Promise<Uint8Array | null>;
  /** Deletes frames for which keep(hash) is false and that were stored before `olderThanMs` (unix ms). Returns how many. */
  pruneFrames?(keep: (hash: string) => boolean, olderThanMs: number): Promise<number>;
  /** A local path for an object if the store has one (lets the HTTP server stream files). */
  localPath?(key: string): string | null;
}

const HASH = /^[0-9a-f]{64}$/;
const KEY = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

function atomicWrite(path: string, bytes: Uint8Array) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  writeFileSync(tmp, bytes);
  renameSync(tmp, path);
}

export class LocalDiskBlobStore implements BlobStore {
  readonly kind = "local";
  constructor(readonly root: string) {
    mkdirSync(join(root, "frames"), { recursive: true });
    mkdirSync(join(root, "objects"), { recursive: true });
  }

  private framePath(hash: string) {
    if (!HASH.test(hash)) throw new Error("frame hash must be 64 lower-case hex characters");
    return join(this.root, "frames", hash.slice(0, 2), `${hash}.jpg`);
  }

  private objectPath(key: string) {
    if (!KEY.test(key) || key.split("/").some((p) => p === "." || p === "..")) throw new Error("bad object key");
    return join(this.root, "objects", key);
  }

  async putFrame(bytes: Uint8Array): Promise<string> {
    const hash = toHex(leafHash(bytes));
    const p = this.framePath(hash);
    if (!existsSync(p)) atomicWrite(p, bytes);
    return hash;
  }

  async getFrame(hash: string): Promise<Uint8Array | null> {
    if (!HASH.test(hash)) return null;
    const p = this.framePath(hash);
    if (!existsSync(p)) return null;
    const bytes = new Uint8Array(readFileSync(p));
    // Never serve bytes that no longer match their name.
    if (toHex(leafHash(bytes)) !== hash) throw new Error(`stored frame ${hash} is corrupt`);
    return bytes;
  }

  async hasFrame(hash: string): Promise<boolean> {
    return HASH.test(hash) && existsSync(this.framePath(hash));
  }

  async pruneFrames(keep: (hash: string) => boolean, olderThanMs: number): Promise<number> {
    let n = 0;
    const base = join(this.root, "frames");
    for (const d of readdirSync(base)) {
      const dir = join(base, d);
      let files: string[];
      try { files = readdirSync(dir); } catch { continue; }
      for (const f of files) {
        const m = /^([0-9a-f]{64})\.jpg$/.exec(f);
        if (!m) continue;
        const p = join(dir, f);
        try {
          if (statSync(p).mtimeMs < olderThanMs && !keep(m[1]!)) { rmSync(p); n++; }
        } catch { /* gone already */ }
      }
    }
    return n;
  }

  async putObject(key: string, bytes: Uint8Array): Promise<void> {
    atomicWrite(this.objectPath(key), bytes);
  }

  async getObject(key: string): Promise<Uint8Array | null> {
    const p = this.objectPath(key);
    return existsSync(p) ? new Uint8Array(readFileSync(p)) : null;
  }

  localPath(key: string): string | null {
    const p = this.objectPath(key);
    return existsSync(p) && statSync(p).isFile() ? p : null;
  }
}

// ---------------------------------------------------------------- call manifests

export type CallStatus = "open" | "closed" | "posting" | "posted" | "failed" | "no_frames";

export interface FrameRef {
  /** Position in the call's tree. */
  index: number;
  /** Unix ms. */
  ts: number;
  hash: string;
  bytes: number;
}

export interface CallRecord {
  callId: string;
  streamId: string;
  /** Unix ms. */
  openAt: number;
  lockAt: number;
  watchEndsAt: number;
  status: CallStatus;
  frames: FrameRef[];
  root?: string;
  /** Unix seconds, as committed on chain. */
  firstTs?: number;
  lastTs?: number;
  tx?: string;
  postedAt?: number;
  attempts?: number;
  lastError?: string;
  /** The last failure cannot be fixed by a retry (different root on chain, missing feed key). */
  permanent?: boolean;
  /** Creator account that signed (or will sign) this call's root. */
  creator?: string;
  /** Registered by the operator or proven on chain (Studio); see WorkerOptions.requireVerified. */
  verified?: boolean;
  clip?: { key: string; sha256: string; seconds: number; bytes: number };
}

/** One JSON file per call under <dir>/calls, rewritten atomically on every change. */
export class CallStore {
  private readonly dir: string;
  private cache = new Map<string, CallRecord>();

  constructor(root: string) {
    this.dir = join(root, "calls");
    mkdirSync(this.dir, { recursive: true });
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith(".json")) continue;
      try {
        const rec = JSON.parse(readFileSync(join(this.dir, f), "utf8")) as CallRecord;
        this.cache.set(rec.callId, rec);
        this.index(rec);
      } catch {
        // A half-written file cannot exist (atomic rename); anything else unreadable is skipped.
      }
    }
  }

  private readonly open = new Map<string, Set<string>>();

  private index(rec: CallRecord) {
    let set = this.open.get(rec.streamId);
    if (rec.status === "open") {
      if (!set) this.open.set(rec.streamId, (set = new Set()));
      set.add(rec.callId);
    } else if (set) {
      set.delete(rec.callId);
      if (!set.size) this.open.delete(rec.streamId);
    }
  }

  /** Open calls of one stream (the per-frame loop uses this instead of scanning every call). */
  openFor(streamId: string): CallRecord[] {
    return [...(this.open.get(streamId) ?? [])].map((id) => this.cache.get(id)!).filter((r) => r?.status === "open");
  }

  openCount(streamId: string): number {
    return this.open.get(streamId)?.size ?? 0;
  }

  get(callId: string): CallRecord | undefined {
    return this.cache.get(callId);
  }

  all(): CallRecord[] {
    return [...this.cache.values()];
  }

  save(rec: CallRecord) {
    this.cache.set(rec.callId, rec);
    this.index(rec);
    atomicWrite(join(this.dir, `${rec.callId}.json`), Buffer.from(JSON.stringify(rec, null, 1)));
  }
}
