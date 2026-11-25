/**
 * Durable record of Bridge (Grade F) settles. A settle frame the relay has verified is written here BEFORE anything
 * else happens to it, stays `pending` until the settler reports the verdict on chain (or refuses it for good), and is
 * only then acknowledged to the Bridge. A relay restart reloads the file, so nothing a Bridge has handed over is lost
 * between "accepted" and "on chain". Finished entries are kept (bounded) so a Bridge that resends an acknowledged
 * settle is answered at once and never settled twice.
 *
 * Entries are keyed by (feedKey, subject), never by subject alone: one creator's settle (or its refusal) can never
 * answer for another creator's settle of the same subject (settle poisoning).
 *
 * Persistence is an append-only JSON-lines log ({op:"add"} / {op:"fin"}), so a change costs one small write instead of
 * rewriting everything; the log is compacted (atomic temp file + rename) at start and whenever it has grown to several
 * times the live data. A legacy single-JSON-array file is read and converted. With no path the store is memory only.
 *
 * Bounded by count and by bytes: a newcomer is REFUSED when the queue (global or per feed key) is full; an unrelated
 * pending settle is never evicted or finished as rejected to make room.
 */
import { appendFileSync, closeSync, existsSync, readFileSync, mkdirSync, openSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SettleFrame } from "@onair/bridge/src/protocol.ts";

export interface SettleDelivery { creator: string; feedKey: string; sessionId: string; frame: SettleFrame; at: number; /** hex of each evidence-leaf event message, in `leaves` order (taken from the checked session, not from the frame) */ leafMessages?: string[];
  /** The creator's latest signed scoreboard event before this settle (message and Bridge signature, hex), for the Grade F cross-check feed (feed-value.ts) */
  feed?: { message: string; signature: string } }

export type SettleState = "pending" | "settled" | "rejected";
export interface SettleEntry { delivery: SettleDelivery; state: SettleState; signature?: string; reason?: string; doneAt?: number; sentAt?: number }
export type AddRefusal = "queue_full" | "feed_key_full" | "too_large" | "bytes_full";

export interface StoreLimits {
  /** Unfinished settles in total / per feed key. */
  maxPending: number;
  maxPendingPerKey: number;
  /** Finished settles kept (oldest dropped first) by count and by bytes of what they hold. */
  maxDone: number;
  maxDoneBytes: number;
  /** One settle's size (frame + published leaf messages). */
  maxEntryBytes: number;
  /** Bytes held by unfinished settles in total / per feed key (RT-D-3: count limits alone allowed ~100 MB per key). */
  maxPendingBytes: number;
  maxPendingBytesPerKey: number;
  /**
   * Fair share (RT-C-9): once the queue is `softFraction` full, a feed key that already holds `fairShare` unfinished
   * settles is refused, so keys that hold little can still get in. Only the hard `maxPending` ever blocks everybody.
   */
  fairShare: number;
  softFraction: number;
  /** R2 (RT-C-9): the same fair share for bytes. Once pending bytes pass `softFraction` of the cap, a key holding this many bytes is refused. */
  fairShareBytes: number;
}
export const DEFAULT_LIMITS: StoreLimits = { maxPending: 5000, maxPendingPerKey: 50, maxDone: 5000, maxDoneBytes: 64 * 1024 * 1024, maxEntryBytes: 2 * 1024 * 1024, maxPendingBytes: 64 * 1024 * 1024, maxPendingBytesPerKey: 8 * 1024 * 1024, fairShare: 5, softFraction: 0.8, fairShareBytes: 1024 * 1024 };

export const settleKey = (feedKey: string, subject: string): string => `${feedKey}:${subject}`;
const sizeOf = (e: SettleEntry): number => 400 + (e.delivery.leafMessages?.reduce((n, h) => n + h.length, 0) ?? 0) + e.delivery.frame.leaves.length * 8;

type LogRow = { op: "add"; e: SettleEntry } | { op: "fin"; k: string; state: "settled" | "rejected"; signature?: string; reason?: string; doneAt: number };

export class SettleStore {
  private readonly entries = new Map<string, SettleEntry>();
  private readonly path: string | undefined;
  private readonly lim: StoreLimits;
  private dirty = false;
  private logRows = 0;
  private pendingCount = 0;
  private perKey = new Map<string, number>();
  private pendingBytes = 0;
  private perKeyBytes = new Map<string, number>();
  private doneBytes = 0;

  constructor(path?: string, limits: Partial<StoreLimits> = {}) {
    this.path = path || undefined;
    this.lim = { ...DEFAULT_LIMITS, ...limits };
    if (this.path && existsSync(this.path)) this.load(this.path);
  }

  /** Reads the log line by line in chunks: the file is never held as one string (it may be far larger than a string can be). */
  private forEachLine(path: string, f: (line: string) => void): void {
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.allocUnsafe(1024 * 1024);
      let carry = Buffer.alloc(0);
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, null);
        if (n <= 0) break;
        let chunk = Buffer.concat([carry, buf.subarray(0, n)]);
        let nl: number;
        while ((nl = chunk.indexOf(10)) >= 0) {
          if (nl > 0) f(chunk.subarray(0, nl).toString("utf8"));
          chunk = chunk.subarray(nl + 1);
        }
        carry = Buffer.from(chunk);
        if (carry.length > 16 * 1024 * 1024) carry = Buffer.alloc(0); // one absurd line: skip it
      }
      if (carry.length) f(carry.toString("utf8"));
    } finally {
      closeSync(fd);
    }
  }

  private load(path: string): void {
    try {
      const fd = openSync(path, "r");
      const head = Buffer.alloc(64);
      const got = readSync(fd, head, 0, 64, 0);
      closeSync(fd);
      if (head.subarray(0, got).toString("utf8").trimStart().startsWith("[")) {
        // legacy format: one JSON array of entries (keyed by subject alone; the feed key is in the delivery)
        if (statSync(path).size > 64 * 1024 * 1024) throw new Error("legacy settle file too large");
        for (const r of JSON.parse(readFileSync(path, "utf8")) as SettleEntry[]) if (r?.delivery?.frame?.subject && r.delivery.feedKey) this.put(r);
      } else {
        this.forEachLine(path, (line) => {
          let row: LogRow;
          try {
            row = JSON.parse(line) as LogRow;
          } catch {
            return; // a torn last line after a crash: everything before it is intact
          }
          if (row.op === "add" && row.e?.delivery?.frame?.subject && row.e.delivery.feedKey) this.put(row.e);
          else if (row.op === "fin") this.applyFinish(row.k, row.state, { signature: row.signature, reason: row.reason }, row.doneAt);
        });
      }
    } catch {
      // A damaged file must not stop the relay; keep it aside so nothing is silently overwritten.
      try {
        renameSync(path, `${path}.corrupt-${Date.now()}`);
      } catch {
        /* best effort */
      }
      this.entries.clear();
      this.pendingCount = 0;
      this.perKey.clear();
      this.pendingBytes = 0;
      this.perKeyBytes.clear();
      this.doneBytes = 0;
      return;
    }
    this.prune();
    try {
      this.compact();
    } catch {
      /* a failed compaction at start leaves the old file in place */
    }
  }

  /** Inserts a loaded or new entry and its counters. */
  private put(e: SettleEntry): void {
    const k = settleKey(e.delivery.feedKey, e.delivery.frame.subject);
    if (this.entries.has(k)) return;
    // A log written before the byte caps existed may hold more than fits in memory: what does not fit is not loaded
    // (its Bridge still has it and resends), so a restart can never be a crash loop.
    if (e.state === "pending" && (this.pendingBytes + sizeOf(e) > this.lim.maxPendingBytes || (this.perKeyBytes.get(e.delivery.feedKey) ?? 0) + sizeOf(e) > this.lim.maxPendingBytesPerKey)) return;
    this.entries.set(k, e);
    if (e.state === "pending") this.countPending(e.delivery.feedKey, 1, sizeOf(e));
    else this.doneBytes += sizeOf(e);
  }

  private countPending(feedKey: string, d: 1 | -1, bytes: number): void {
    this.pendingCount += d;
    this.pendingBytes += d * bytes;
    const n = (this.perKey.get(feedKey) ?? 0) + d;
    if (n <= 0) this.perKey.delete(feedKey);
    else this.perKey.set(feedKey, n);
    const b = (this.perKeyBytes.get(feedKey) ?? 0) + d * bytes;
    if (b <= 0) this.perKeyBytes.delete(feedKey);
    else this.perKeyBytes.set(feedKey, b);
  }

  get(subject: string, feedKey: string): SettleEntry | undefined {
    return this.entries.get(settleKey(feedKey, subject));
  }

  /** Adds a verified settle as pending (a repeat of a known (feedKey, subject) is not added again). */
  add(d: SettleDelivery): { entry?: SettleEntry; fresh: boolean; refused?: AddRefusal } {
    const k = settleKey(d.feedKey, d.frame.subject);
    const have = this.entries.get(k);
    if (have) return { entry: have, fresh: false };
    const entry: SettleEntry = { delivery: d, state: "pending" };
    if (sizeOf(entry) > this.lim.maxEntryBytes) return { fresh: false, refused: "too_large" };
    const mine = this.perKey.get(d.feedKey) ?? 0;
    const bytes = sizeOf(entry);
    if (this.pendingCount >= this.lim.maxPending) return { fresh: false, refused: "queue_full" };
    if (mine >= this.lim.maxPendingPerKey) return { fresh: false, refused: "feed_key_full" };
    // Fair share: a nearly full queue is for keys that hold little, not for the ones that already hold the most.
    if (this.pendingCount >= this.lim.maxPending * this.lim.softFraction && mine >= this.lim.fairShare) return { fresh: false, refused: "queue_full" };
    // Byte fair share (R2): a few keys with large parked settles cannot take the whole byte budget either.
    if (this.pendingBytes >= this.lim.maxPendingBytes * this.lim.softFraction && (this.perKeyBytes.get(d.feedKey) ?? 0) >= this.lim.fairShareBytes) return { fresh: false, refused: "bytes_full" };
    if (this.pendingBytes + bytes > this.lim.maxPendingBytes || (this.perKeyBytes.get(d.feedKey) ?? 0) + bytes > this.lim.maxPendingBytesPerKey) return { fresh: false, refused: "bytes_full" };
    this.put(entry);
    try {
      this.append({ op: "add", e: entry });
    } catch (e) {
      // not durable: undo, so the caller does not pretend
      this.entries.delete(k);
      this.countPending(d.feedKey, -1, bytes);
      throw e;
    }
    return { entry, fresh: true };
  }

  finish(subject: string, feedKey: string, state: "settled" | "rejected", info: { signature?: string; reason?: string } = {}): SettleEntry | undefined {
    const k = settleKey(feedKey, subject);
    const e = this.entries.get(k);
    if (!e) return undefined;
    if (e.state === "pending") {
      const doneAt = Date.now();
      this.applyFinish(k, state, info, doneAt);
      this.prune();
      this.append({ op: "fin", k, state, signature: info.signature, reason: info.reason, doneAt });
    }
    return e;
  }

  private applyFinish(k: string, state: "settled" | "rejected", info: { signature?: string; reason?: string }, doneAt: number): void {
    const e = this.entries.get(k);
    if (!e || e.state !== "pending") return;
    this.countPending(e.delivery.feedKey, -1, sizeOf(e));
    e.state = state;
    e.doneAt = doneAt;
    if (info.signature) e.signature = info.signature;
    if (info.reason) e.reason = info.reason;
    // Only a settle that landed serves its leaves (GET /settles/<subject>/leaves); a refused one needs none.
    if (state === "rejected") delete e.delivery.leafMessages;
    this.doneBytes += sizeOf(e);
  }

  markSent(subject: string, feedKey: string, at: number): void {
    const e = this.entries.get(settleKey(feedKey, subject));
    if (e) e.sentAt = at;
  }

  pending(): SettleEntry[] {
    return [...this.entries.values()].filter((e) => e.state === "pending");
  }

  /** Settled entries for one subject (normally one: the creator whose feed key landed the verdict). */
  settledFor(subject: string): SettleEntry[] {
    return [...this.entries.values()].filter((e) => e.state === "settled" && e.delivery.frame.subject === subject);
  }

  pendingOf(feedKey: string): number {
    return this.perKey.get(feedKey) ?? 0;
  }

  get pendingBytesTotal(): number {
    return this.pendingBytes;
  }

  get pendingTotal(): number {
    return this.pendingCount;
  }

  get size(): number {
    return this.entries.size;
  }

  private prune(): void {
    let done = 0;
    for (const e of this.entries.values()) if (e.state !== "pending") done++;
    if (done <= this.lim.maxDone && this.doneBytes <= this.lim.maxDoneBytes) return;
    for (const [k, e] of this.entries) {
      if (e.state === "pending") continue;
      if (done <= this.lim.maxDone && this.doneBytes <= this.lim.maxDoneBytes) break;
      this.entries.delete(k);
      this.doneBytes -= sizeOf(e);
      done--;
    }
  }

  private append(row: LogRow): void {
    if (!this.path) return;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      appendFileSync(this.path, `${JSON.stringify(row)}\n`, { mode: 0o600 });
      this.logRows++;
      this.dirty = false;
      if (this.logRows > 2000 && this.logRows > this.entries.size * 3) this.compact();
    } catch (e) {
      this.dirty = true;
      throw new Error(`settle store could not be written: ${(e as Error).message}`);
    }
  }

  /** Rewrites the log as one add (plus fin) row per live entry, atomically. */
  private compact(): void {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    const lines: string[] = [];
    for (const [k, e] of this.entries) {
      const { state, signature, reason, doneAt, sentAt: _sent, ...rest } = e;
      lines.push(JSON.stringify({ op: "add", e: { ...rest, state: "pending" } satisfies SettleEntry }));
      if (state !== "pending") lines.push(JSON.stringify({ op: "fin", k, state, signature, reason, doneAt: doneAt ?? 0 } satisfies LogRow));
    }
    writeFileSync(tmp, lines.length ? `${lines.join("\n")}\n` : "", { mode: 0o600 });
    renameSync(tmp, this.path);
    this.logRows = lines.length;
  }

  /** Compacts the log now (also what a periodic timer calls). */
  save(): void {
    if (!this.path) return;
    try {
      this.compact();
      this.dirty = false;
    } catch (e) {
      this.dirty = true;
      throw new Error(`settle store could not be written: ${(e as Error).message}`);
    }
  }

  get unsaved(): boolean {
    return this.dirty;
  }
}
