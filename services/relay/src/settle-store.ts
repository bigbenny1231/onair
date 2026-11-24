/**
 * Durable record of Bridge (Grade F) settles. A settle frame the relay has verified is written here BEFORE anything
 * else happens to it, stays `pending` until the settler reports the verdict on chain (or refuses it for good), and is
 * only then acknowledged to the Bridge. A relay restart reloads the file, so nothing a Bridge has handed over is lost
 * between "accepted" and "on chain". Finished entries are kept (bounded) so a Bridge that resends an acknowledged
 * settle is answered at once and never settled twice.
 *
 * One JSON file, rewritten atomically (temp file + rename); with no path the store is memory only (tests, dev).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SettleFrame } from "@onair/bridge/src/protocol.ts";

export interface SettleDelivery { creator: string; feedKey: string; sessionId: string; frame: SettleFrame; at: number; /** hex of each evidence-leaf event message, in `leaves` order (taken from the checked session, not from the frame) */ leafMessages?: string[] }

export type SettleState = "pending" | "settled" | "rejected";
export interface SettleEntry { delivery: SettleDelivery; state: SettleState; signature?: string; reason?: string; doneAt?: number; sentAt?: number }

const MAX_DONE = 5000;
const MAX_PENDING = 5000;

export class SettleStore {
  private readonly entries = new Map<string, SettleEntry>();
  private readonly path: string | undefined;
  private dirty = false;

  constructor(path?: string) {
    this.path = path || undefined;
    if (this.path && existsSync(this.path)) {
      try {
        const rows = JSON.parse(readFileSync(this.path, "utf8")) as SettleEntry[];
        for (const r of rows) if (r?.delivery?.frame?.subject) this.entries.set(r.delivery.frame.subject, r);
      } catch {
        // A damaged file must not stop the relay; keep it aside so nothing is silently overwritten.
        try {
          renameSync(this.path, `${this.path}.corrupt-${Date.now()}`);
        } catch {
          /* best effort */
        }
      }
    }
  }

  get(subject: string): SettleEntry | undefined {
    return this.entries.get(subject);
  }

  /** Adds a verified settle as pending (a repeat of a known subject is not added again). Returns the entry. */
  add(d: SettleDelivery): { entry: SettleEntry; fresh: boolean } {
    const have = this.entries.get(d.frame.subject);
    if (have) return { entry: have, fresh: false };
    const entry: SettleEntry = { delivery: d, state: "pending" };
    this.entries.set(d.frame.subject, entry);
    if (this.pending().length > MAX_PENDING) {
      // Never silently drop an accepted settle: refuse the oldest instead, loudly (the caller logs state changes).
      const oldest = this.pending()[0]!;
      this.finish(oldest.delivery.frame.subject, "rejected", { reason: "relay settle queue full" });
    }
    this.save();
    return { entry, fresh: true };
  }

  finish(subject: string, state: "settled" | "rejected", info: { signature?: string; reason?: string } = {}): SettleEntry | undefined {
    const e = this.entries.get(subject);
    if (!e) return undefined;
    if (e.state === "pending") {
      e.state = state;
      e.doneAt = Date.now();
      if (info.signature) e.signature = info.signature;
      if (info.reason) e.reason = info.reason;
      this.prune();
      this.save();
    }
    return e;
  }

  markSent(subject: string, at: number): void {
    const e = this.entries.get(subject);
    if (e) e.sentAt = at;
  }

  pending(): SettleEntry[] {
    return [...this.entries.values()].filter((e) => e.state === "pending");
  }

  get size(): number {
    return this.entries.size;
  }

  private prune(): void {
    const done = [...this.entries.values()].filter((e) => e.state !== "pending");
    for (const e of done.slice(0, Math.max(0, done.length - MAX_DONE))) this.entries.delete(e.delivery.frame.subject);
  }

  /** Writes the file now (atomic). Cheap enough to call per change: entries are few and small. */
  save(): void {
    if (!this.path) return;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.tmp`;
      writeFileSync(tmp, JSON.stringify([...this.entries.values()]), { mode: 0o600 });
      renameSync(tmp, this.path);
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
