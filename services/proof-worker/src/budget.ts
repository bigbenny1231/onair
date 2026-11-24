/**
 * The worker payer's daily spend cap (P6-15, OFF-PROOF-BRIDGE-9). Every Studio call the worker accepts means one CommitFrames transaction
 * the payer funds (fee plus the rent of the frames account), so an account that opens calls in a loop drains the payer. This keeps, per UTC day:
 *   - the lamports the payer is expected to spend (calls accepted x lamportsPerCall) against a daily budget, and
 *   - how many calls each wallet had accepted against a per-wallet daily count.
 * Either limit refuses the request with a plain message. The ledger is a small JSON file rewritten on every charge, so a restart keeps the day's total.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface BudgetOptions {
  /** lamports the payer may spend per UTC day (0 = no limit) */
  dailyLamports: number;
  /** calls one wallet may open per UTC day (0 = no limit) */
  perWalletCalls: number;
  /** what one accepted call is expected to cost the payer */
  lamportsPerCall: number;
  file?: string;
  now?: () => number;
  /** called once per day when the spend passes 80% of the budget */
  alert?: (msg: string) => void;
}
interface Ledger { day: string; lamports: number; wallets: Record<string, number>; alerted: boolean }
export class BudgetError extends Error {}

export class PayerBudget {
  private l: Ledger;
  constructor(private readonly o: BudgetOptions) {
    this.l = { day: this.today(), lamports: 0, wallets: {}, alerted: false };
    if (o.file && existsSync(o.file)) {
      try {
        const x = JSON.parse(readFileSync(o.file, "utf8")) as Ledger;
        if (x && x.day === this.l.day && typeof x.lamports === "number" && x.wallets && typeof x.wallets === "object") this.l = { ...x, alerted: x.alerted === true };
      } catch { /* a damaged ledger starts the day over rather than blocking every call */ }
    }
  }
  private today() { return new Date(this.o.now?.() ?? Date.now()).toISOString().slice(0, 10); }
  private roll() { if (this.l.day !== this.today()) this.l = { day: this.today(), lamports: 0, wallets: {}, alerted: false }; }
  private save() {
    if (!this.o.file) return;
    try {
      mkdirSync(dirname(this.o.file), { recursive: true });
      const tmp = `${this.o.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.l), { mode: 0o600 });
      renameSync(tmp, this.o.file);
    } catch { /* the in-memory ledger still counts */ }
  }
  /** Reserve one call for `wallet`; throws BudgetError when a limit would be crossed. */
  charge(wallet: string): void {
    this.roll();
    const { dailyLamports, perWalletCalls, lamportsPerCall } = this.o;
    if (perWalletCalls > 0 && (this.l.wallets[wallet] ?? 0) >= perWalletCalls) throw new BudgetError(`this wallet already opened its ${perWalletCalls} calls for today; try again tomorrow`);
    if (dailyLamports > 0 && this.l.lamports + lamportsPerCall > dailyLamports) throw new BudgetError("the proof worker has reached its spending limit for today, so new calls cannot be recorded until tomorrow");
    this.l.lamports += lamportsPerCall;
    this.l.wallets[wallet] = (this.l.wallets[wallet] ?? 0) + 1;
    if (dailyLamports > 0 && !this.l.alerted && this.l.lamports >= dailyLamports * 0.8) {
      this.l.alerted = true;
      this.o.alert?.(`proof worker payer has used ${Math.round((this.l.lamports / dailyLamports) * 100)}% of today's budget (${this.l.lamports} of ${dailyLamports} lamports)`);
    }
    this.save();
  }
  /** Give a reservation back (the request failed after it was charged). */
  refund(wallet: string): void {
    this.roll();
    this.l.lamports = Math.max(0, this.l.lamports - this.o.lamportsPerCall);
    this.l.wallets[wallet] = Math.max(0, (this.l.wallets[wallet] ?? 0) - 1);
    this.save();
  }
  snapshot() { this.roll(); return { day: this.l.day, lamports: this.l.lamports, dailyLamports: this.o.dailyLamports, wallets: Object.keys(this.l.wallets).length }; }
}
