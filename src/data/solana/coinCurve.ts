/**
 * A Show Coin's price, supply sold and graduation point, read off its Meteora DBC curve (the pool config's curve and the
 * pool's current sqrt price, port CoinCurveView). Nothing here is a model of the curve: every figure is the DBC math on
 * the on-chain numbers (packages/onair-sdk/src/dbcMath.ts has the swap side of the same math).
 *   price (quote base units per base unit) = (sqrtPrice / 2^64)^2
 *   base in a segment from lo to hi        = L x (hi - lo) / (lo x hi)
 * A segment i spans (curve[i-1].sqrtPrice, or sqrtStartPrice for the first) to curve[i].sqrtPrice with curve[i].liquidity.
 */
import type { dbcMath } from "@onair/sdk";
import type { CoinCurveView } from "./port";

const Q64 = 2 ** 64;

/** The sqrt price the curve stops at: the config's migration price, else its last point. */
const stopOf = (c: CoinCurveView) => c.migrationSqrtPrice && c.migrationSqrtPrice > 0n ? c.migrationSqrtPrice : c.points[c.points.length - 1]!.sqrtPrice;
/** The base mint's decimals the pool config states (6, the DBC default, when it states none that make sense). */
export const decimalsOf = (c: Pick<CoinCurveView, "baseDecimals">) => (Number.isInteger(c.baseDecimals) && c.baseDecimals > 0 && c.baseDecimals <= 18 ? c.baseDecimals : 6);

/** Base units sold along the curve between two sqrt prices (lo below hi). */
export function baseBetween(c: CoinCurveView, from: bigint, to: bigint): bigint {
  let out = 0n; let lo = c.sqrtStartPrice;
  for (const p of c.points) {
    const a = from > lo ? from : lo; const b = to < p.sqrtPrice ? to : p.sqrtPrice;
    if (b > a && a > 0n) out += (p.liquidity * (b - a)) / (a * b);
    lo = p.sqrtPrice;
    if (lo >= to) break;
  }
  return out;
}

/** The sqrt price after `base` base units were sold from the start of the curve; undefined past its end. */
export function sqrtAtSold(c: CoinCurveView, base: bigint): bigint | undefined {
  let left = base; let lo = c.sqrtStartPrice;
  const stop = stopOf(c);
  for (const p of c.points) {
    const hi = p.sqrtPrice < stop ? p.sqrtPrice : stop;
    if (hi > lo) {
      const whole = (p.liquidity * (hi - lo)) / (lo * hi);
      if (left <= whole) {
        const d = p.liquidity - left * lo;
        return d > 0n ? (p.liquidity * lo) / d : hi;
      }
      left -= whole;
    }
    lo = p.sqrtPrice;
    if (lo >= stop) break;
  }
  return left === 0n ? stop : undefined;
}

/** SOL-equivalent per whole token at a sqrt price (`quotePerSol`: quote base units per SOL-equivalent, 1e8 for points, 1e9 for lamports). */
export const priceAtSqrt = (c: CoinCurveView, sqrt: bigint, quotePerSol: number) => (Number(sqrt) / Q64) ** 2 * 10 ** decimalsOf(c) / quotePerSol;

export interface CoinCurveFigures {
  /** SOL-equivalent per whole token now */
  price: number;
  /** tokens sold on the curve so far and at graduation, in millions */
  soldM: number; maxM: number;
  /** the raise that graduates the coin, SOL-equivalent */
  gradSol: number;
  /** SOL-equivalent per token after `s` million tokens were sold */
  priceAt(s: number): number;
}

export function curveFigures(c: CoinCurveView, quotePerSol: number): CoinCurveFigures | undefined {
  if (!c.points.length || c.sqrtStartPrice <= 0n) return undefined;
  const unit = 10 ** decimalsOf(c) * 1e6; // base units per million tokens
  const stop = stopOf(c);
  const max = c.swapBaseAmount && c.swapBaseAmount > 0n ? c.swapBaseAmount : baseBetween(c, c.sqrtStartPrice, stop);
  const cur = c.sqrtPrice > c.sqrtStartPrice ? c.sqrtPrice : c.sqrtStartPrice;
  const maxM = Number(max) / unit;
  if (!(maxM > 0)) return undefined;
  return {
    price: priceAtSqrt(c, cur, quotePerSol),
    soldM: Math.min(maxM, Number(baseBetween(c, c.sqrtStartPrice, cur)) / unit),
    maxM,
    gradSol: Number(c.migrationQuoteThreshold) / quotePerSol,
    priceAt: (s) => {
      const base = BigInt(Math.max(0, Math.floor(Math.min(s, maxM) * unit)));
      return priceAtSqrt(c, sqrtAtSold(c, base) ?? stop, quotePerSol);
    },
  };
}

/** The curve as a swap view for estimates (dbcMath.dbcBuy / dbcSell) when the exact view is not available (a fee schedule): the base fee only. */
export const estimateView = (c: CoinCurveView): dbcMath.DbcView | undefined => (c.done ? undefined : {
  curve: c.points, sqrtStartPrice: c.sqrtStartPrice, sqrtPrice: c.sqrtPrice, ...(c.migrationSqrtPrice ? { migrationSqrtPrice: c.migrationSqrtPrice } : {}),
  feeNumerator: c.feeNumerator, feeOnQuote: c.feeOnQuote,
});
