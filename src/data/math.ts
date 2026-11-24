/**
 * Pure money math shared by every data layer (mock today, src/data/solana later). Mirrors onair_math on chain.
 * Decisions 2, 4, 5 and 13 of the plan.
 */
import type { Mode, PerpQuote, Side } from "./types";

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
export function payoutMultiplier(yesPool: number, noPool: number, side: Side) {
  const win = side === "YES" ? yesPool : noPool, lose = side === "YES" ? noPool : yesPool;
  if (win <= 0) return 1;
  return 1 + ((1 - FEE) * Math.max(0, lose)) / win;
}
/** Payout for a stake that wins, in the stake's own unit. */
export const winPayout = (stake: number, yesPool: number, noPool: number, side: Side) => stake * payoutMultiplier(yesPool, noPool, side);

/** Ride: one rung's step when the survive side wins. Riders sit on the survive side (decision 2). */
export const rideStep = (survivePool: number, bustPool: number) => (survivePool > 0 ? 1 + ((1 - FEE) * Math.max(0, bustPool)) / survivePool : 1);

/* ---------------- turbo perps (decision 5) ---------------- */
export const OPEN_FEE = 0.001;
/** Gain cap as a multiple of collateral. */
export const gainCapK = (moment: boolean) => (moment ? 2 : 3);
/**
 * Max leverage shrinks near the edges: 5x at 15¢ on the side you hold, up to 20x mid-book.
 * Moment markets (odds jump on one event) stop at 5x.
 */
export function maxLeverage(sidePrice: number, moment: boolean) {
  const edge = Math.min(sidePrice, 100 - sidePrice);
  const lev = Math.max(1, Math.min(20, Math.round(edge / 3)));
  return moment ? Math.min(5, lev) : lev;
}
/** Price of the side a position holds: YES for a long, NO for a short. */
export const sidePrice = (yesMark: number, side: "LONG" | "SHORT") => (side === "LONG" ? yesMark : 100 - yesMark);

export function perpQuote(o: { yesMark: number; side: "LONG" | "SHORT"; collateral: number; lev: number; moment: boolean; borrowPerHour: number }): PerpQuote {
  const p = sidePrice(o.yesMark, o.side);
  const maxLev = maxLeverage(p, o.moment);
  const lev = Math.min(o.lev, maxLev);
  const notional = o.collateral * lev;
  const k = gainCapK(o.moment);
  const koSide = p * (1 - 1 / lev);
  const capSide = Math.min(100, p * (1 + k / lev));
  // report prices on the YES scale so the chart and the panel agree
  const toYes = (x: number) => (o.side === "LONG" ? x : 100 - x);
  return { notional, openFee: notional * OPEN_FEE, knockOut: toYes(koSide), maxGain: k * o.collateral, maxGainAt: toYes(capSide), borrowPerHour: notional * o.borrowPerHour, maxLev, lev };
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

/* ---------------- disputes (decision 11) ---------------- */
/** Dispute bond: 10% of the pot, min 5, max 50 (SOL-equivalent). */
export const disputeBond = (potSol: number) => Math.max(5, Math.min(50, potSol * 0.1));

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
