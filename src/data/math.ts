/**
 * Pure money math shared by every data layer (mock today, src/data/solana later). Mirrors onair_math on chain.
 * Decisions 2, 4, 5 and 13 of the plan.
 */
import type { EarningsBreakdown, Mode, PerpQuote, Side } from "./types";

/** Points are the Play-mode unit: 1 SOL-equivalent = 100 pts. */
export const toUnit = (sol: number, mode: Mode) => (mode === "play" ? sol * 100 : sol);
export const fromUnit = (v: number, mode: Mode) => (mode === "play" ? v / 100 : v);

/** 2% fee, taken from the losing pool only. */
export const FEE = 0.02;
/** Fee split (fractions of the losing pool): creator, protocol, holder fund, resolvers. */
export const FEE_SPLIT = { creator: 0.008, protocol: 0.007, holders: 0.003, resolvers: 0.002 } as const;

/**
 * Parimutuel multiplier for the winning side: stake back plus a share of 98% of the losing pool.
 * Never below 1, so a winner never gets back less than their stake. No floor beyond that.
 */
export function payoutMultiplier(yesPool: number, noPool: number, side: Side, newStake = 1) {
  // A stake joins the winning pool (onair_math::calls::payout has it inside), so a NEW stake of `newStake` (1 unit by default)
  // dilutes its own share. Pass 0 for a stake that is already inside the pools.
  const win = (side === "YES" ? yesPool : noPool) + newStake, lose = side === "YES" ? noPool : yesPool;
  if (win <= 0) return 1;
  return 1 + ((1 - FEE) * Math.max(0, lose)) / win;
}
/** Payout for a stake that wins and is already inside the pools, in the stake's own unit. */
export const winPayout = (stake: number, yesPool: number, noPool: number, side: Side) => stake * payoutMultiplier(yesPool, noPool, side, 0);
/**
 * What a NEW stake would pay if its side wins, at today's pools. The stake joins the winning pool, so it dilutes
 * its own share (onair_math::calls::payout takes the stake inside the winning pool): stake + stake x 0.98 x L / (W + stake).
 * Other calls placed before the lock dilute it further, which the sheet says.
 */
export function previewPayout(stake: number, yesPool: number, noPool: number, side: Side) {
  if (stake <= 0) return 0;
  const win = side === "YES" ? yesPool : noPool, lose = side === "YES" ? noPool : yesPool;
  return stake + (stake * (1 - FEE) * Math.max(0, lose)) / (Math.max(0, win) + stake);
}

/**
 * The call sheet's "Pays if right", in the mode's own unit. The pools are SOL-equivalent in both modes (points = SOL x 100) while the stake
 * is typed in the mode's unit (50 / 100 / 250 / 500 pts in Play), so the stake goes into previewPayout as SOL-equivalent and the result comes back in points.
 */
export const callPayoutPreview = (amount: number, yesPool: number, noPool: number, side: Side, mode: Mode) => toUnit(previewPayout(fromUnit(amount, mode), yesPool, noPool, side), mode);

/** Ride: one rung's step when the survive side wins. Riders sit on the survive side (decision 2). */
export const rideStep = (survivePool: number, bustPool: number) => (survivePool > 0 ? 1 + ((1 - FEE) * Math.max(0, bustPool)) / survivePool : 1);

/* ---------------- turbo perps (decision 5) ---------------- */
export const OPEN_FEE = 0.001;
/** Gain cap as a multiple of collateral. */
export const gainCapK = (moment: boolean) => (moment ? 2 : 3);
/**
 * onair_math::perps::max_leverage_at, in ppm integer math (1 cent = 10,000 ppm), floored: with d the distance to the
 * nearest edge, 0 below 2 cents (the order is refused), 1x at 2 cents rising to 5x at 15 cents, then to 20x at 50 cents.
 * Moment markets (odds jump on one event) stop at 5x.
 */
export function maxLeverage(sidePrice: number, moment: boolean) {
  const m = Math.round(sidePrice * 10_000);
  if (!(m > 0) || m >= 1_000_000) return 0;
  const d = Math.min(m, 1_000_000 - m);
  if (d < 20_000) return 0;
  const lev = d < 150_000 ? 1 + Math.floor(((d - 20_000) * 4) / 130_000) : 5 + Math.floor(((d - 150_000) * 15) / 350_000);
  const capped = Math.min(lev, 20);
  return moment ? Math.min(5, capped) : capped;
}
/** Price of the side a position holds: YES for a long, NO for a short. */
export const sidePrice = (yesMark: number, side: "LONG" | "SHORT") => (side === "LONG" ? yesMark : 100 - yesMark);

export function perpQuote(o: { yesMark: number; side: "LONG" | "SHORT"; collateral: number; lev: number; moment: boolean; borrowPerHour: number }): PerpQuote {
  const p = sidePrice(o.yesMark, o.side);
  const maxLev = maxLeverage(p, o.moment);
  const lev = Math.min(o.lev, maxLev);
  const k = gainCapK(o.moment);
  // Below the 2 cent edge the program refuses to open (max leverage 0): nothing to quote.
  if (lev < 1) return { notional: 0, openFee: 0, knockOut: o.yesMark, maxGain: 0, maxGainAt: o.yesMark, borrowPerHour: 0, maxLev, lev: 0 };
  const notional = o.collateral * lev;
  const koSide = p * (1 - 1 / lev);
  // onair_math::perps::max_gain: the vault reserves min(K x collateral, the gain at a side price of 100).
  const fullGain = (o.collateral * lev * (100 - p)) / p;
  const maxGain = Math.min(k * o.collateral, fullGain);
  const capSide = k * o.collateral <= fullGain ? Math.min(100, p * (1 + k / lev)) : 100;
  // report prices on the YES scale so the chart and the panel agree
  const toYes = (x: number) => (o.side === "LONG" ? x : 100 - x);
  return { notional, openFee: notional * OPEN_FEE, knockOut: toYes(koSide), maxGain, maxGainAt: toYes(capSide), borrowPerHour: notional * o.borrowPerHour, maxLev, lev };
}
/**
 * Linear PnL on the side price, floored at minus collateral (knock-out) and capped at K x collateral.
 * A short uses the NO price: entry NO = 100 - entry YES.
 */
export function perpPnl(o: { side: "LONG" | "SHORT"; entryYes: number; markYes: number; collateral: number; lev: number; moment: boolean }) {
  const e = sidePrice(o.entryYes, o.side), m = sidePrice(o.markYes, o.side);
  const raw = (o.collateral * o.lev * (m - e)) / e;
  return Math.max(-o.collateral, Math.min(gainCapK(o.moment) * o.collateral, raw));
}
export const knockedOut = (side: "LONG" | "SHORT", markYes: number, knockOutYes: number) => (side === "LONG" ? markYes <= knockOutYes : markYes >= knockOutYes);

/* ---------------- Show Coin curve (decision 13) ---------------- */
/** SOL per token, s in millions sold. p = 1e-8 x s^1.6; graduation near 47M sold (85 SOL raised). */
export const curvePrice = (s: number) => 1e-8 * Math.pow(Math.max(1, s), 1.6);
export const GRADUATION_M = 47;

/* ---------------- creator earnings and bonds (creator flow) ---------------- */
/** A creator's share of each 30-second call's losing pool (0.8%). */
export const CREATOR_CALL_FEE = FEE_SPLIT.creator;
/** A creator's share of pm-AMM trading volume (0.5%, half of the 1% swap fee). */
export const PM_AMM_CREATOR_FEE = 0.005;
/** Exposure cap as a fraction of the fair-play bond. */
export const EXPOSURE_CAP = 0.8;
/** Smallest bond a creator can post in Play, in points. */
export const MIN_BOND_PLAY_PTS = 1000;
/** Graduation point of a Show Coin: 85 SOL, which is 8,500 points in Play. */
export const GRADUATION_SOL = 85;
export const GRADUATION_PTS = 8500;
export const GRADUATION_TOKENS_M = GRADUATION_M;
/** Most a creator can expose against a bond. */
export const bondCap = (bond: number) => bond * EXPOSURE_CAP;
/** A creator's last-30-day earnings by source, SOL-equivalent. */
export function earningsBreakdown(f: { calls: number; markets: number; coin: number }): EarningsBreakdown {
  const rows: EarningsBreakdown["rows"] = [
    { id: "calls", label: "30-second calls", rate: "0.8% of each call's losing pool", amount: f.calls },
    { id: "markets", label: "pm-AMM markets", rate: "0.5% of trading volume", amount: f.markets },
    { id: "coin", label: "Show Coin", rate: "coin trading fees and perks", amount: f.coin },
  ];
  return { rows, total: rows.reduce((a, r) => a + r.amount, 0) };
}

/* ---------------- disputes (decision 11) ---------------- */
/**
 * Dispute bond (onair_proof dispute_bond): 10% of the pot, at least 5 and at most 50 bond units. A unit is 0.01 SOL in Real
 * and 1 point (0.01 SOL-equivalent) in Play, so in SOL-equivalent the bond is clamped to [0.05, 0.5].
 */
export const disputeBond = (potSol: number) => Math.max(0.05, Math.min(0.5, potSol * 0.1));

/* ---------------- hashing ---------------- */
/** Real SHA-256 in the browser (Show pack commits, replay state hashes). */
export async function sha256Hex(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
}
/** Small deterministic hash for seeding sims (FNV-1a, 32 bit). */
export function fnv(s: string) { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return h >>> 0; }
/** Deterministic PRNG (mulberry32). */
export function rng(seed: number) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
