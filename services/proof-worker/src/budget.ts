/**
 * The worker payer's daily spend cap (P6-15, OFF-PROOF-BRIDGE-9). Every Studio call the worker accepts means one CommitFrames transaction
 * the payer funds (fee plus the rent of the frames account), so an account that opens calls in a loop drains the payer.
 *
 * Who is covered (fin-off2): ONLY a creator with an on-chain REAL bond of at least `minBondLamports` ("bonded", decided in studio.ts from the Creator
 * account). A bond is real stake, so a farm of wallets costs the attacker `minBondLamports` each, locked for the bond cooldown and slashable, instead of
 * nothing: no counting trick ("first 5 calls per wallet") can be farmed any more. Bonded wallets share the day's lamports (`dailyLamports`), and one wallet
 * can use at most `walletShare` of the day, so a few bonded wallets cannot starve the rest either. A creator WITHOUT a bond ("credit": a free Play
 * creator) is not covered: the app has them prepay the fee from their own wallet (a verified transfer to the payer, see StudioSessions.addCredit) and each
 * accepted call spends `lamportsPerCall` of that credit. Prepaid calls cost the payer nothing net, so they do not count against the day's budget.
 *
 * Per UTC day it keeps the lamports the payer is expected to spend (covered calls accepted x lamportsPerCall) against the daily budget, and how many calls
 * each wallet had accepted against a per-wallet daily count. The ledger is a small JSON file rewritten on every charge, so a restart keeps the day's total
 * and the credits (credits and the used fee transactions do not reset at midnight).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface BudgetOptions {
  /** lamports the payer may spend per UTC day on covered (bonded) creators (0 = no limit) */
  dailyLamports: number;
  /** calls one wallet may open per UTC day (0 = no limit) */
  perWalletCalls: number;
  /** what one accepted call is expected to cost the payer */
  lamportsPerCall: number;
  file?: string;
  now?: () => number;
  /** called once per day when the spend passes 50% and 80% of the budget */
  alert?: (msg: string) => void;
  /** the share of the day one bonded wallet may use (default 0.2; 1 = off) */
  walletShare?: number;
}
/** "bonded": covered by the payer (a real bond stands behind it); "credit": prepaid by the creator's own transfer. */
export type BudgetTier = "bonded" | "credit";
interface Ledger { day: string; lamports: number; wallets: Record<string, number>; alerted: boolean; alerted50?: boolean; walletLamports?: Record<string, number> }
interface Persist { credits: Record<string, number>; usedFeeTxs: string[] }
export class BudgetError extends Error {
  /** `credit_required` when a creator without a bond has no prepaid credit left */
  constructor(message: string, readonly code?: "credit_required") { super(message); }
}

const fresh = (day: string): Ledger => ({ day, lamports: 0, wallets: {}, alerted: false, alerted50: false, walletLamports: {} });

export class PayerBudget {
  private l: Ledger;
  private p: Persist = { credits: {}, usedFeeTxs: [] };
  constructor(private readonly o: BudgetOptions) {
    this.l = fresh(this.today());
    if (o.file && existsSync(o.file)) {
      try {
        const x = JSON.parse(readFileSync(o.file, "utf8")) as Ledger & Partial<Persist>;
        if (x && x.day === this.l.day && typeof x.lamports === "number" && x.wallets && typeof x.wallets === "object") this.l = { ...fresh(x.day), ...x, alerted: x.alerted === true, alerted50: x.alerted50 === true };
        if (x?.credits && typeof x.credits === "object") this.p.credits = Object.fromEntries(Object.entries(x.credits).filter(([, v]) => Number.isFinite(v) && (v as number) > 0));
        if (Array.isArray(x?.usedFeeTxs)) this.p.usedFeeTxs = x.usedFeeTxs.filter((s): s is string => typeof s === "string");
      } catch { /* a damaged ledger starts the day over rather than blocking every call */ }
    }
  }
  private today() { return new Date(this.o.now?.() ?? Date.now()).toISOString().slice(0, 10); }
  private roll() { if (this.l.day !== this.today()) this.l = fresh(this.today()); }
  private save() {
    if (!this.o.file) return;
    try {
      mkdirSync(dirname(this.o.file), { recursive: true });
      const tmp = `${this.o.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ ...this.l, credits: this.p.credits, usedFeeTxs: this.p.usedFeeTxs.slice(-5000) }), { mode: 0o600 });
      renameSync(tmp, this.o.file);
    } catch { /* the in-memory ledger still counts */ }
  }
  /** Reserve one call for `wallet`; throws BudgetError when a limit would be crossed (or, for "credit", when the wallet's prepaid credit is used up). */
  charge(wallet: string, tier: BudgetTier = "credit"): void {
    this.roll();
    const { dailyLamports, perWalletCalls, lamportsPerCall } = this.o;
    const walletShare = this.o.walletShare ?? 0.2;
    const nth = (this.l.wallets[wallet] ?? 0) + 1;
    if (perWalletCalls > 0 && (this.l.wallets[wallet] ?? 0) >= perWalletCalls) throw new BudgetError(`this wallet already opened its ${perWalletCalls} calls for today; try again tomorrow`);
    if (tier === "credit") {
      if ((this.p.credits[wallet] ?? 0) < lamportsPerCall) throw new BudgetError(`credit_required: this creator has no bond, so the worker does not pay for its frame proofs; prepay ${lamportsPerCall} lamports a call from your own wallet (or post a bond) to record this call`, "credit_required");
      this.p.credits[wallet] = (this.p.credits[wallet] ?? 0) - lamportsPerCall;
      this.l.wallets[wallet] = nth;
      this.save();
      return;
    }
    if (dailyLamports > 0 && ((this.l.walletLamports ?? {})[wallet] ?? 0) + lamportsPerCall > dailyLamports * walletShare) throw new BudgetError("this wallet used its share of today's budget; try again tomorrow");
    if (dailyLamports > 0 && this.l.lamports + lamportsPerCall > dailyLamports) throw new BudgetError("the proof worker has reached its spending limit for today, so new calls cannot be recorded until tomorrow");
    this.l.lamports += lamportsPerCall;
    this.l.wallets[wallet] = nth;
    this.l.walletLamports = { ...(this.l.walletLamports ?? {}), [wallet]: ((this.l.walletLamports ?? {})[wallet] ?? 0) + lamportsPerCall };
    if (dailyLamports > 0 && !this.l.alerted50 && this.l.lamports >= dailyLamports * 0.5) {
      this.l.alerted50 = true;
      this.o.alert?.(`proof worker payer has used ${Math.round((this.l.lamports / dailyLamports) * 100)}% of today's budget (${this.l.lamports} of ${dailyLamports} lamports)`);
    }
    if (dailyLamports > 0 && !this.l.alerted && this.l.lamports >= dailyLamports * 0.8) {
      this.l.alerted = true;
      this.o.alert?.(`proof worker payer has used ${Math.round((this.l.lamports / dailyLamports) * 100)}% of today's budget (${this.l.lamports} of ${dailyLamports} lamports)`);
    }
    this.save();
  }
  /** Give a reservation back (the request failed after it was charged), to the very bucket it came from. */
  refund(wallet: string, tier: BudgetTier = "credit"): void {
    this.roll();
    this.l.wallets[wallet] = Math.max(0, (this.l.wallets[wallet] ?? 0) - 1);
    if (tier === "credit") this.p.credits[wallet] = (this.p.credits[wallet] ?? 0) + this.o.lamportsPerCall;
    else {
      this.l.lamports = Math.max(0, this.l.lamports - this.o.lamportsPerCall);
      this.l.walletLamports = { ...(this.l.walletLamports ?? {}), [wallet]: Math.max(0, ((this.l.walletLamports ?? {})[wallet] ?? 0) - this.o.lamportsPerCall) };
    }
    this.save();
  }
  /** Adds prepaid credit for `wallet` from a verified fee transfer; a transaction signature counts once. Returns the wallet's credit. */
  addCredit(wallet: string, lamports: number, feeTx: string): number {
    if (this.p.usedFeeTxs.includes(feeTx)) throw new BudgetError("that fee transaction was already credited");
    if (!Number.isSafeInteger(lamports) || lamports <= 0) throw new BudgetError("the fee transfer has no lamports");
    this.p.usedFeeTxs.push(feeTx);
    this.p.credits[wallet] = (this.p.credits[wallet] ?? 0) + lamports;
    this.save();
    return this.p.credits[wallet]!;
  }
  creditOf(wallet: string): number { return this.p.credits[wallet] ?? 0; }
  snapshot() { this.roll(); return { day: this.l.day, lamports: this.l.lamports, dailyLamports: this.o.dailyLamports, wallets: Object.keys(this.l.wallets).length }; }
}
