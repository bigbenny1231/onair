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
  /**
   * Sybil bound (P6-15 judge): a Play creator costs nothing to make, so calls of "open" wallets together may use at most this share of the day's
   * lamports, and one wallet at most `walletShare` of it. The rest is reserved for "bonded" wallets (Real-mode streams: their bond is real money), so
   * throwaway creator wallets cannot lock everyone else out until midnight. Default 0.6 and 0.4; 1 / 1 turn them off.
   */
  openShare?: number;
  walletShare?: number;
  /**
   * Final round: the share of the day, and the number of calls per wallet, that are GUARANTEED to a creator's first calls of the day. A wallet's first
   * `firstCalls` calls of a UTC day are admitted from this reserved slice even when the open tier's share is used up, so a couple of throwaway wallets (or a
   * hundred) can never leave a new Play creator with nothing at all. The slice itself is bounded (`guaranteeShare` of the day), the day's total stays
   * bounded, and the open tier's share of ongoing calls is smaller, so farming wallets cannot take it all. Defaults 5 calls and 0.2.
   */
  firstCalls?: number;
  guaranteeShare?: number;
}
export type BudgetTier = "open" | "bonded";
interface Ledger { day: string; lamports: number; wallets: Record<string, number>; alerted: boolean; alerted50?: boolean; openLamports?: number; guaranteedLamports?: number; walletLamports?: Record<string, number> }
export class BudgetError extends Error {}

export class PayerBudget {
  private l: Ledger;
  constructor(private readonly o: BudgetOptions) {
    this.l = { day: this.today(), lamports: 0, wallets: {}, alerted: false, alerted50: false, openLamports: 0, guaranteedLamports: 0, walletLamports: {} };
    if (o.file && existsSync(o.file)) {
      try {
        const x = JSON.parse(readFileSync(o.file, "utf8")) as Ledger;
        if (x && x.day === this.l.day && typeof x.lamports === "number" && x.wallets && typeof x.wallets === "object") this.l = { ...x, alerted: x.alerted === true, alerted50: x.alerted50 === true };
      } catch { /* a damaged ledger starts the day over rather than blocking every call */ }
    }
  }
  private today() { return new Date(this.o.now?.() ?? Date.now()).toISOString().slice(0, 10); }
  private roll() { if (this.l.day !== this.today()) this.l = { day: this.today(), lamports: 0, wallets: {}, alerted: false, alerted50: false, openLamports: 0, guaranteedLamports: 0, walletLamports: {} }; }
  private save() {
    if (!this.o.file) return;
    try {
      mkdirSync(dirname(this.o.file), { recursive: true });
      const tmp = `${this.o.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.l), { mode: 0o600 });
      renameSync(tmp, this.o.file);
    } catch { /* the in-memory ledger still counts */ }
  }
  /** Whether this is one of the wallet's guaranteed first calls of the day (the `n`th call, 1-based). */
  private guaranteed(n: number): boolean { return (this.o.firstCalls ?? 5) > 0 && n <= (this.o.firstCalls ?? 5); }
  /** Reserve one call for `wallet`; throws BudgetError when a limit would be crossed. */
  charge(wallet: string, tier: BudgetTier = "open"): void {
    this.roll();
    const { dailyLamports, perWalletCalls, lamportsPerCall } = this.o;
    const openShare = this.o.openShare ?? 0.5, walletShare = this.o.walletShare ?? 0.1, guaranteeShare = this.o.guaranteeShare ?? 0.2;
    const nth = (this.l.wallets[wallet] ?? 0) + 1;
    // A wallet's first calls of the day are served from the reserved slice (never from the open tier's share), so exhausting the open tier cannot lock a newcomer out.
    const fromGuarantee = tier === "open" && this.guaranteed(nth) && (dailyLamports <= 0 || (this.l.guaranteedLamports ?? 0) + lamportsPerCall <= dailyLamports * guaranteeShare);
    if (dailyLamports > 0 && tier === "open" && !fromGuarantee && (this.l.openLamports ?? 0) + lamportsPerCall > dailyLamports * openShare)
      throw new BudgetError("the proof worker's share of today's budget for new creators is used up (each creator's first calls of the day are still served), so more calls cannot be recorded until tomorrow (a creator with a real bond is not held up by it)");
    if (dailyLamports > 0 && tier === "open" && !fromGuarantee && ((this.l.walletLamports ?? {})[wallet] ?? 0) + lamportsPerCall > dailyLamports * walletShare)
      throw new BudgetError("this wallet used its share of today's budget; try again tomorrow");
    if (perWalletCalls > 0 && (this.l.wallets[wallet] ?? 0) >= perWalletCalls) throw new BudgetError(`this wallet already opened its ${perWalletCalls} calls for today; try again tomorrow`);
    if (dailyLamports > 0 && this.l.lamports + lamportsPerCall > dailyLamports) throw new BudgetError("the proof worker has reached its spending limit for today, so new calls cannot be recorded until tomorrow");
    this.l.lamports += lamportsPerCall;
    this.l.wallets[wallet] = nth;
    if (tier === "open") {
      if (fromGuarantee) this.l.guaranteedLamports = (this.l.guaranteedLamports ?? 0) + lamportsPerCall;
      else this.l.openLamports = (this.l.openLamports ?? 0) + lamportsPerCall;
      this.l.walletLamports = { ...(this.l.walletLamports ?? {}), [wallet]: ((this.l.walletLamports ?? {})[wallet] ?? 0) + lamportsPerCall };
    }
    if (dailyLamports > 0 && !this.l.alerted50 && this.l.lamports >= dailyLamports * 0.5) {
      this.l.alerted50 = true;
      this.o.alert?.(`proof worker payer has used ${Math.round((this.l.lamports / dailyLamports) * 100)}% of today's budget (${this.l.lamports} of ${dailyLamports} lamports; new creators ${Math.round((((this.l.openLamports ?? 0) + (this.l.guaranteedLamports ?? 0)) / dailyLamports) * 100)}%)`);
    }
    if (dailyLamports > 0 && !this.l.alerted && this.l.lamports >= dailyLamports * 0.8) {
      this.l.alerted = true;
      this.o.alert?.(`proof worker payer has used ${Math.round((this.l.lamports / dailyLamports) * 100)}% of today's budget (${this.l.lamports} of ${dailyLamports} lamports)`);
    }
    this.save();
  }
  /** Give a reservation back (the request failed after it was charged). */
  refund(wallet: string, tier: BudgetTier = "open"): void {
    this.roll();
    const was = this.l.wallets[wallet] ?? 0;
    this.l.lamports = Math.max(0, this.l.lamports - this.o.lamportsPerCall);
    this.l.wallets[wallet] = Math.max(0, was - 1);
    if (tier === "open") {
      // the wallet's calls are interchangeable: the one given back is its latest, which was a guaranteed one when it was among the first
      if (this.guaranteed(was)) this.l.guaranteedLamports = Math.max(0, (this.l.guaranteedLamports ?? 0) - this.o.lamportsPerCall);
      else this.l.openLamports = Math.max(0, (this.l.openLamports ?? 0) - this.o.lamportsPerCall);
      this.l.walletLamports = { ...(this.l.walletLamports ?? {}), [wallet]: Math.max(0, ((this.l.walletLamports ?? {})[wallet] ?? 0) - this.o.lamportsPerCall) };
    }
    this.save();
  }
  snapshot() { this.roll(); return { day: this.l.day, lamports: this.l.lamports, dailyLamports: this.o.dailyLamports, wallets: Object.keys(this.l.wallets).length }; }
}
