import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { acquireLease, type Lease } from "./lease.js";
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
  group?: string;
}

export interface LedgerBudgets {
  groupOf: Record<string, string>;
  /** Share of the cap per group for the month; groups without one are bound by the total cap only. */
  ceilingShare: Record<string, number>;
}

export interface UsageSummary {
  month: string;
  capUsd: number;
  spentUsd: number;
  reservedUsd: number;
  remainingUsd: number;
  calls: number;
  byJob: Record<string, { calls: number; costUsd: number }>;
  byGroup: Record<string, { usedUsd: number; ceilingUsd: number | null }>;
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
  /**
   * Running totals for the month instead of one row per call: memory and the cost of reserve() stay constant however
   * many calls (free local-model chat moderation included) are made. `recent` keeps the last RECENT rows for inspection.
   */
  private agg: Agg;
  private recent: LedgerEntry[] = [];
  /** Zero-cost rows are written to the file once per minute and (job, model, outcome), with a count. */
  private pendingFree = new Map<string, LedgerEntry & { count: number }>();
  private reservations = new Map<number, Reservation>();
  private nextId = 1;
  private lease: Lease | null = null;

  /** Gives up the single-writer lease (shutdown). */
  releaseLease(): void {
    this.lease?.release();
    this.lease = null;
  }

  constructor(
    public capUsd: number,
    private readonly path: string | null,
    private readonly now: () => Date = () => new Date(),
    private readonly dryRun = false,
    private budgets: LedgerBudgets = { groupOf: {}, ceilingShare: {} },
    /**
     * Floor for this month's spend (GATEWAY_MIN_SPENT_USD). A lost or empty ledger file would
     * otherwise read as $0 spent; the floor lets the operator restate what the provider already billed.
     */
    private readonly minSpentUsd = 0,
    /**
     * P4-08: take the single-writer lease on the ledger file; a second writer refuses to start (LeaseError) instead of doubling the cap.
     * Off for unit tests that stand in for a restart, on in the gateway (app.ts).
     */
    useLease: boolean | Parameters<typeof acquireLease>[1] = false,
  ) {
    if (path && useLease) this.lease = acquireLease(path, useLease === true ? undefined : useLease);
    this.agg = newAgg(monthKey(this.now()));
    if (path && existsSync(path)) {
      const month = monthKey(this.now());
      let old = "";
      const keep: string[] = [];
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line) as LedgerEntry;
          // Only this month's rows count toward the cap; dry-run rows never mix with real ones.
          if (e.month === month && Boolean(e.dryRun) === dryRun) { this.account(e); keep.push(line); }
          else if (e.month !== month && !old) old = e.month;
        } catch {
          // A torn last line from a crash is skipped; every complete row still counts.
        }
      }
      // Rotate by month: earlier months leave the live file (kept beside it), so it never grows without bound.
      if (old) {
        try {
          renameSync(path, `${path}.${old}`);
          writeFileSync(path, keep.length ? keep.join("\n") + "\n" : "");
        } catch { /* a read-only volume keeps the old file; the totals above are already right */ }
      }
    }
  }

  private account(e: LedgerEntry) {
    const n = e.count ?? 1;
    const g = this.agg;
    g.spent += e.costUsd;
    g.calls += n;
    const j = (g.byJob[e.job] ??= { calls: 0, costUsd: 0 });
    j.calls += n;
    j.costUsd += e.costUsd;
    const m = (g.byModel[e.model] ??= { calls: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 });
    m.calls += n;
    m.costUsd += e.costUsd;
    m.inputTokens += e.inputTokens;
    m.outputTokens += e.outputTokens;
    m.cacheReadTokens += e.cacheReadTokens;
  }

  private rollMonth() {
    const month = monthKey(this.now());
    if (this.agg.month !== month) {
      this.flushFree(true);
      this.agg = newAgg(month);
      this.recent = [];
    }
    for (const [id, r] of this.reservations) if (r.month !== month) this.reservations.delete(id);
  }

  spentUsd(): number {
    this.rollMonth();
    return Math.max(this.minSpentUsd, this.agg.spent);
  }

  setBudgets(b: LedgerBudgets) {
    this.budgets = b;
  }

  /** Spend plus open reservations of one budget group this month. */
  groupUsedUsd(group: string): number {
    this.rollMonth();
    let s = 0;
    for (const [job, v] of Object.entries(this.agg.byJob)) if (this.budgets.groupOf[job] === group) s += v.costUsd;
    for (const r of this.reservations.values()) if (r.group === group) s += r.amountUsd;
    return s;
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
  reserve(amountUsd: number, job?: JobName): Reservation | null {
    if (!(amountUsd >= 0)) throw new Error("reservation must be non-negative");
    if (this.spentUsd() + this.reservedUsd() + amountUsd > this.capUsd + 1e-12) return null;
    const group = job ? this.budgets.groupOf[job] : undefined;
    const share = group !== undefined ? this.budgets.ceilingShare[group] : undefined;
    const ceiling = share !== undefined ? this.capUsd * share : undefined;
    if (group !== undefined && ceiling !== undefined && this.groupUsedUsd(group) + amountUsd > ceiling + 1e-12) return null;
    const r: Reservation = { id: this.nextId++, amountUsd, month: monthKey(this.now()), ...(group !== undefined ? { group } : {}) };
    this.reservations.set(r.id, r);
    return r;
  }

  release(r: Reservation) {
    this.reservations.delete(r.id);
  }

  /** Writes pending zero-cost aggregates (all of them, or those of finished minutes). */
  flushFree(all = false) {
    if (!this.path || !this.pendingFree.size) { if (!this.path) this.pendingFree.clear(); return; }
    const minute = this.now().toISOString().slice(0, 16);
    const rows: string[] = [];
    for (const [k, row] of this.pendingFree) {
      if (!all && k.startsWith(minute)) continue;
      rows.push(JSON.stringify(row));
      this.pendingFree.delete(k);
    }
    if (rows.length) {
      mkdirSync(dirname(this.path), { recursive: true });
      appendFileSync(this.path, rows.join("\n") + "\n");
    }
  }

  /** Record a call. Settles (removes) the reservation if one is given. */
  record(entry: Omit<LedgerEntry, "ts" | "month" | "dryRun">, reservation?: Reservation): LedgerEntry {
    if (reservation) this.reservations.delete(reservation.id);
    const now = this.now();
    const full: LedgerEntry = { ...entry, ts: now.toISOString(), month: monthKey(now), dryRun: this.dryRun };
    this.rollMonth();
    this.account(full);
    this.recent.push(full);
    if (this.recent.length > RECENT) this.recent.splice(0, this.recent.length - RECENT);
    if (this.path) {
      mkdirSync(dirname(this.path), { recursive: true });
      if (full.costUsd === 0 && !full.estimated) {
        // Free local calls cost nothing against the cap: one row per minute, job, model and outcome, with a count.
        this.flushFree();
        const k = `${full.ts.slice(0, 16)}|${full.job}|${full.model}|${full.outcome}`;
        const row = this.pendingFree.get(k);
        if (row) {
          row.count++;
          row.inputTokens += full.inputTokens;
          row.outputTokens += full.outputTokens;
          row.cacheReadTokens += full.cacheReadTokens;
          row.cacheWriteTokens += full.cacheWriteTokens;
        } else if (this.pendingFree.size < 1000) this.pendingFree.set(k, { ...full, count: 1 });
      } else appendFileSync(this.path, JSON.stringify(full) + "\n");
    }
    return full;
  }

  summary(): UsageSummary {
    const spent = this.spentUsd();
    const reserved = this.reservedUsd();
    const byGroup: UsageSummary["byGroup"] = {};
    for (const g of new Set(Object.values(this.budgets.groupOf))) byGroup[g] = { usedUsd: round6(this.groupUsedUsd(g)), ceilingUsd: this.budgets.ceilingShare[g] !== undefined ? round6(this.capUsd * this.budgets.ceilingShare[g]!) : null };
    return {
      month: this.agg.month,
      capUsd: this.capUsd,
      spentUsd: round6(spent),
      reservedUsd: round6(reserved),
      remainingUsd: round6(Math.max(0, this.capUsd - spent - reserved)),
      calls: this.agg.calls,
      byJob: structuredClone(this.agg.byJob),
      byGroup,
      byModel: structuredClone(this.agg.byModel),
    };
  }

  /** The most recent calls (at most RECENT, newest last), optionally of one job. Totals live in summary(). */
  entriesFor(job?: JobName): readonly LedgerEntry[] {
    this.rollMonth();
    return job ? this.recent.filter((e) => e.job === job) : this.recent;
  }
}

const RECENT = 2000;

interface Agg {
  month: string;
  spent: number;
  calls: number;
  byJob: UsageSummary["byJob"];
  byModel: UsageSummary["byModel"];
}
function newAgg(month: string): Agg {
  return { month, spent: 0, calls: 0, byJob: {}, byModel: {} };
}

function round6(n: number) {
  return Math.round(n * 1e6) / 1e6;
}
