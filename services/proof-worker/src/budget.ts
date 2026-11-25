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
  /** the share of the day one bonded wallet may use at most (default 0.2; 1 = off) */
  walletShare?: number;
  /**
   * ZR5 (L4): a bonded wallet's daily allowance is also bounded by its REAL bond: at most `bondMultiple` x bond lamports a day (default 0.5; 0 = off).
   * So the stake a farm of bonded wallets must lock grows with the day's spend it can burn (2 SOL locked per 1 SOL of the payer's day at the default),
   * instead of one minimum bond buying a fixed fifth of the day.
   */
  bondMultiple?: number;
  /**
   * ZR5 (L3): how long a credited fee transaction is remembered, and the oldest transfer (by its on-chain block time) that may still be credited, in
   * days (default 30). A signature is forgotten only once its transfer is too old to credit anyway, so an old signature can never be credited twice.
   */
  feeTxHorizonDays?: number;
}
/** "bonded": covered by the payer (a real bond stands behind it); "credit": prepaid by the creator's own transfer. */
export type BudgetTier = "bonded" | "credit";
interface Ledger { day: string; lamports: number; wallets: Record<string, number>; alerted: boolean; alerted50?: boolean; walletLamports?: Record<string, number> }
/** `usedFeeTxs`: credited fee transaction signature -> its on-chain block time (unix s); entries are dropped by AGE, never by count (L3). */
interface Persist { credits: Record<string, number>; usedFeeTxs: Record<string, number> }
export class BudgetError extends Error {
  /** `credit_required` when a creator without a bond has no prepaid credit left */
  constructor(message: string, readonly code?: "credit_required") { super(message); }
}

const fresh = (day: string): Ledger => ({ day, lamports: 0, wallets: {}, alerted: false, alerted50: false, walletLamports: {} });

export class PayerBudget {
  private l: Ledger;
  private p: Persist = { credits: {}, usedFeeTxs: {} };
  constructor(private readonly o: BudgetOptions) {
    this.l = fresh(this.today());
    if (o.file && existsSync(o.file)) {
      try {
        const x = JSON.parse(readFileSync(o.file, "utf8")) as Ledger & Partial<Persist>;
        if (x && x.day === this.l.day && typeof x.lamports === "number" && x.wallets && typeof x.wallets === "object") this.l = { ...fresh(x.day), ...x, alerted: x.alerted === true, alerted50: x.alerted50 === true };
        if (x?.credits && typeof x.credits === "object") this.p.credits = Object.fromEntries(Object.entries(x.credits).filter(([, v]) => Number.isFinite(v) && (v as number) > 0));
        // the first format kept a bare list (cut to the newest 5000): its entries get "now" as their time, so they stay remembered for the whole horizon
        if (Array.isArray(x?.usedFeeTxs)) for (const sig of x.usedFeeTxs) { if (typeof sig === "string") this.p.usedFeeTxs[sig] = this.nowS(); }
        else if (x?.usedFeeTxs && typeof x.usedFeeTxs === "object") for (const [sig, t] of Object.entries(x.usedFeeTxs)) { if (Number.isFinite(t)) this.p.usedFeeTxs[sig] = Number(t); }
        this.pruneFeeTxs();
      } catch { /* a damaged ledger starts the day over rather than blocking every call */ }
    }
  }
  private nowS() { return Math.floor((this.o.now?.() ?? Date.now()) / 1000); }
  private horizonS() { return Math.round((this.o.feeTxHorizonDays ?? 30) * 86_400); }
  /** Forget a fee signature only when its transfer is older than the horizon (addCredit refuses such a transfer, so it cannot come back). */
  private pruneFeeTxs() { const cut = this.nowS() - this.horizonS(); for (const [sig, t] of Object.entries(this.p.usedFeeTxs)) if (t < cut) delete this.p.usedFeeTxs[sig]; }
  private today() { return new Date(this.o.now?.() ?? Date.now()).toISOString().slice(0, 10); }
  private roll() { if (this.l.day !== this.today()) this.l = fresh(this.today()); }
  private save() {
    if (!this.o.file) return;
    try {
      mkdirSync(dirname(this.o.file), { recursive: true });
      const tmp = `${this.o.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ ...this.l, credits: this.p.credits, usedFeeTxs: this.p.usedFeeTxs }), { mode: 0o600 });
      renameSync(tmp, this.o.file);
    } catch { /* the in-memory ledger still counts */ }
  }
  /**
   * Reserve one call for `wallet`; throws BudgetError when a limit would be crossed (or, for "credit", when the wallet's prepaid credit is used up).
   * Returns the bucket that paid ("bonded" or "credit"), which `refund` must be given back. ZR5 (L4): a bonded wallet that is over its allowance (its
   * bond-weighted share, or the whole day is spent) is not locked out: it falls back to its own prepaid credit when it has some, and otherwise is told
   * to prepay (`credit_required`). `bond` is the creator's real bond in lamports (omit when unknown: the plain wallet share applies).
   */
  charge(wallet: string, tier: BudgetTier = "credit", bond?: number): BudgetTier {
    this.roll();
    const { dailyLamports, perWalletCalls, lamportsPerCall } = this.o;
    const walletShare = this.o.walletShare ?? 0.2;
    const nth = (this.l.wallets[wallet] ?? 0) + 1;
    if (perWalletCalls > 0 && (this.l.wallets[wallet] ?? 0) >= perWalletCalls) throw new BudgetError(`this wallet already opened its ${perWalletCalls} calls for today; try again tomorrow`);
    const useCredit = (): BudgetTier => {
      this.p.credits[wallet] = (this.p.credits[wallet] ?? 0) - lamportsPerCall;
      this.l.wallets[wallet] = nth;
      this.save();
      return "credit";
    };
    if (tier === "credit") {
      if ((this.p.credits[wallet] ?? 0) < lamportsPerCall) throw new BudgetError(`credit_required: this creator has no bond, so the worker does not pay for its frame proofs; prepay ${lamportsPerCall} lamports a call from your own wallet (or post a bond) to record this call`, "credit_required");
      return useCredit();
    }
    const mine = (this.l.walletLamports ?? {})[wallet] ?? 0;
    let allowance = dailyLamports * walletShare;
    if (bond !== undefined && (this.o.bondMultiple ?? 0.5) > 0) allowance = Math.min(allowance, bond * (this.o.bondMultiple ?? 0.5));
    const over = (why: string): BudgetError => new BudgetError(`credit_required: ${why}; prepay ${lamportsPerCall} lamports a call from your own wallet to record this call`, "credit_required");
    let refuse: BudgetError | null = null;
    if (dailyLamports > 0 && mine + lamportsPerCall > allowance) refuse = over("this wallet used its share of today's budget");
    else if (dailyLamports > 0 && this.l.lamports + lamportsPerCall > dailyLamports) refuse = over("the proof worker has reached its spending limit for today");
    if (refuse) {
      if ((this.p.credits[wallet] ?? 0) >= lamportsPerCall) return useCredit();
      throw refuse;
    }
    this.l.lamports += lamportsPerCall;
    this.l.wallets[wallet] = nth;
    this.l.walletLamports = { ...(this.l.walletLamports ?? {}), [wallet]: mine + lamportsPerCall };
    if (dailyLamports > 0 && !this.l.alerted50 && this.l.lamports >= dailyLamports * 0.5) {
      this.l.alerted50 = true;
      this.o.alert?.(`proof worker payer has used ${Math.round((this.l.lamports / dailyLamports) * 100)}% of today's budget (${this.l.lamports} of ${dailyLamports} lamports)`);
    }
    if (dailyLamports > 0 && !this.l.alerted && this.l.lamports >= dailyLamports * 0.8) {
      this.l.alerted = true;
      this.o.alert?.(`proof worker payer has used ${Math.round((this.l.lamports / dailyLamports) * 100)}% of today's budget (${this.l.lamports} of ${dailyLamports} lamports)`);
    }
    this.save();
    return "bonded";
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
  /**
   * Adds prepaid credit for `wallet` from a verified fee transfer; a transaction signature counts once, for as long as its transfer is young enough to be
   * credited at all (L3: the transfer's on-chain block time must be within the horizon, and a signature is kept until it is older than that, so it cannot
   * be credited again after a restart or after thousands of later credits). Returns the wallet's credit.
   */
  addCredit(wallet: string, lamports: number, feeTx: string, blockTime: number | null): number {
    if (this.p.usedFeeTxs[feeTx] !== undefined) throw new BudgetError("that fee transaction was already credited");
    if (!Number.isSafeInteger(lamports) || lamports <= 0) throw new BudgetError("the fee transfer has no lamports");
    const nowS = this.nowS();
    // a transfer with no block time yet cannot be aged: refuse it (the app retries); one older than the horizon is too old to credit
    if (typeof blockTime !== "number" || !Number.isFinite(blockTime)) throw new BudgetError("that transfer has no block time yet; wait a moment and retry");
    if (blockTime < nowS - this.horizonS()) throw new BudgetError(`that transfer is older than ${Math.round(this.horizonS() / 86_400)} days and can no longer be credited`);
    this.pruneFeeTxs();
    this.p.usedFeeTxs[feeTx] = blockTime;
    this.p.credits[wallet] = (this.p.credits[wallet] ?? 0) + lamports;
    this.save();
    return this.p.credits[wallet]!;
  }
  creditOf(wallet: string): number { return this.p.credits[wallet] ?? 0; }
  snapshot() { this.roll(); return { day: this.l.day, lamports: this.l.lamports, dailyLamports: this.o.dailyLamports, wallets: Object.keys(this.l.wallets).length }; }
}
