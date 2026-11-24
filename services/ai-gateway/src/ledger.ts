import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { JobName, LedgerEntry, Price, Usage } from "./types.js";

/** Dollar cost of one call from its token usage. */
export function costOf(price: Price, u: Usage): number {
  const promptTokens = u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
  let input = price.input;
  let output = price.output;
  if (price.longContext && promptTokens > price.longContext.thresholdTokens) {
    input = price.longContext.input;
    output = price.longContext.output;
  }
  return (
    (u.inputTokens * input +
      u.outputTokens * output +
      u.cacheReadTokens * price.cacheRead +
      u.cacheWriteTokens * price.cacheWrite) /
    1_000_000
  );
}

/** Month key in UTC, e.g. "2026-11". The cap resets when the key changes. */
export function monthKey(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export interface Reservation {
  id: number;
  amountUsd: number;
  month: string;
}

export interface UsageSummary {
  month: string;
  capUsd: number;
  spentUsd: number;
  reservedUsd: number;
  remainingUsd: number;
  calls: number;
  byJob: Record<string, { calls: number; costUsd: number }>;
  byModel: Record<string, { calls: number; costUsd: number; inputTokens: number; outputTokens: number; cacheReadTokens: number }>;
}

/**
 * Append-only usage ledger with a hard monthly cap.
 *
 * Before a paid call the gateway reserves its worst-case cost (estimated prompt plus max_tokens at
 * full price). A reservation that would push spent + reserved above the cap is refused, so
 * concurrent calls can never overshoot. After the call the reservation is settled with the real
 * usage; a call that was aborted without a usage report is charged the full reservation.
 */
export class Ledger {
  private entries: LedgerEntry[] = [];
  private reservations = new Map<number, Reservation>();
  private nextId = 1;

  constructor(
    public capUsd: number,
    private readonly path: string | null,
    private readonly now: () => Date = () => new Date(),
    private readonly dryRun = false,
  ) {
    if (path && existsSync(path)) {
      const month = monthKey(this.now());
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line) as LedgerEntry;
          // Only this month's rows count toward the cap; dry-run rows never mix with real ones.
          if (e.month === month && Boolean(e.dryRun) === dryRun) this.entries.push(e);
        } catch {
          // A torn last line from a crash is skipped; every complete row still counts.
        }
      }
    }
  }

  private rollMonth() {
    const month = monthKey(this.now());
    if (this.entries.length && this.entries[0]!.month !== month) {
      this.entries = this.entries.filter((e) => e.month === month);
    }
    for (const [id, r] of this.reservations) if (r.month !== month) this.reservations.delete(id);
  }

  spentUsd(): number {
    this.rollMonth();
    return this.entries.reduce((s, e) => s + e.costUsd, 0);
  }

  reservedUsd(): number {
    this.rollMonth();
    let s = 0;
    for (const r of this.reservations.values()) s += r.amountUsd;
    return s;
  }

  /** True when no further paid call can fit at all. */
  exhausted(minCallUsd = 0): boolean {
    return this.spentUsd() + this.reservedUsd() + minCallUsd > this.capUsd + 1e-12;
  }

  /** Reserve a worst-case amount, or return null when it would cross the cap. */
  reserve(amountUsd: number): Reservation | null {
    if (!(amountUsd >= 0)) throw new Error("reservation must be non-negative");
    if (this.spentUsd() + this.reservedUsd() + amountUsd > this.capUsd + 1e-12) return null;
    const r: Reservation = { id: this.nextId++, amountUsd, month: monthKey(this.now()) };
    this.reservations.set(r.id, r);
    return r;
  }

  release(r: Reservation) {
    this.reservations.delete(r.id);
  }

  /** Record a call. Settles (removes) the reservation if one is given. */
  record(entry: Omit<LedgerEntry, "ts" | "month" | "dryRun">, reservation?: Reservation): LedgerEntry {
    if (reservation) this.reservations.delete(reservation.id);
    const now = this.now();
    const full: LedgerEntry = { ...entry, ts: now.toISOString(), month: monthKey(now), dryRun: this.dryRun };
    this.rollMonth();
    this.entries.push(full);
    if (this.path) {
      mkdirSync(dirname(this.path), { recursive: true });
      appendFileSync(this.path, JSON.stringify(full) + "\n");
    }
    return full;
  }

  summary(): UsageSummary {
    const spent = this.spentUsd();
    const reserved = this.reservedUsd();
    const byJob: UsageSummary["byJob"] = {};
    const byModel: UsageSummary["byModel"] = {};
    for (const e of this.entries) {
      const j = (byJob[e.job] ??= { calls: 0, costUsd: 0 });
      j.calls++;
      j.costUsd += e.costUsd;
      const m = (byModel[e.model] ??= { calls: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 });
      m.calls++;
      m.costUsd += e.costUsd;
      m.inputTokens += e.inputTokens;
      m.outputTokens += e.outputTokens;
      m.cacheReadTokens += e.cacheReadTokens;
    }
    return {
      month: monthKey(this.now()),
      capUsd: this.capUsd,
      spentUsd: round6(spent),
      reservedUsd: round6(reserved),
      remainingUsd: round6(Math.max(0, this.capUsd - spent - reserved)),
      calls: this.entries.length,
      byJob,
      byModel,
    };
  }

  entriesFor(job?: JobName): readonly LedgerEntry[] {
    this.rollMonth();
    return job ? this.entries.filter((e) => e.job === job) : this.entries;
  }
}

function round6(n: number) {
  return Math.round(n * 1e6) / 1e6;
}
