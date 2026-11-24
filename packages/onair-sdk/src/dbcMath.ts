/**
 * Meteora Dynamic Bonding Curve swap math, exact-in, from the pool's own config and state (P6-23, OFFWEB-5 / OFFSDK-9).
 * Prices are Q64.64 square roots; a curve segment i spans (curve[i-1].sqrtPrice or sqrtStartPrice) .. curve[i].sqrtPrice with curve[i].liquidity.
 *   quote in a segment  = L x (sqrtHi - sqrtLo) / 2^128               (rounded up when paying, down when receiving)
 *   base in a segment   = L x (sqrtHi - sqrtLo) / (sqrtLo x sqrtHi)
 * The quote covers only the flat base fee with no dynamic fee. A pool with a fee schedule, a rate limiter or the dynamic fee on is answered with
 * `undefined`, and the caller keeps its estimate: a number is only called exact when this math produced it.
 */
export interface DbcPoint { sqrtPrice: bigint; liquidity: bigint }
export interface DbcView {
  curve: DbcPoint[];
  sqrtStartPrice: bigint;
  /** the pool's current sqrt price */
  sqrtPrice: bigint;
  /** fee numerator over 1e9 */
  feeNumerator: bigint;
  /** collect_fee_mode 0: the fee comes out of the quote token; 1: out of the output token */
  feeOnQuote: boolean;
}
export interface DbcConfigLike {
  curve: readonly DbcPoint[]; sqrtStartPrice: bigint; collectFeeMode: number;
  poolFees: { baseFee: { cliffFeeNumerator: bigint; firstFactor: number }; dynamicFee: { initialized: number } };
}

const FEE_DENOM = 1_000_000_000n;
const Q128 = 1n << 128n;
const divUp = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** The view of a pool, or undefined when its fee is not the flat base fee (the math here would be wrong for it). */
export function dbcView(cfg: DbcConfigLike, pool: { sqrtPrice: bigint }): DbcView | undefined {
  if (cfg.poolFees.baseFee.firstFactor !== 0 || cfg.poolFees.dynamicFee.initialized !== 0) return undefined;
  const curve = cfg.curve.filter((p) => p.sqrtPrice > 0n && p.liquidity > 0n);
  if (!curve.length) return undefined;
  return { curve, sqrtStartPrice: cfg.sqrtStartPrice, sqrtPrice: pool.sqrtPrice, feeNumerator: cfg.poolFees.baseFee.cliffFeeNumerator, feeOnQuote: cfg.collectFeeMode === 0 };
}

const quoteDelta = (lo: bigint, hi: bigint, l: bigint, up: boolean) => { const n = l * (hi - lo); return up ? divUp(n, Q128) : n / Q128; };
const baseDelta = (lo: bigint, hi: bigint, l: bigint, up: boolean) => { const n = l * (hi - lo); const d = lo * hi; return up ? divUp(n, d) : n / d; };
const fee = (x: bigint, num: bigint) => divUp(x * num, FEE_DENOM);

export interface DbcSwap { out: bigint; fee: bigint; sqrtAfter: bigint }

/** Buy: `quoteIn` of the quote token for base. undefined when the amount runs past the end of the curve. */
export function dbcBuy(v: DbcView, quoteIn: bigint): DbcSwap | undefined {
  if (quoteIn <= 0n) return { out: 0n, fee: 0n, sqrtAfter: v.sqrtPrice };
  const inFee = v.feeOnQuote ? fee(quoteIn, v.feeNumerator) : 0n;
  let left = quoteIn - inFee; let cur = v.sqrtPrice; let out = 0n;
  let done = false;
  for (const seg of v.curve) {
    if (cur >= seg.sqrtPrice) continue;
    const need = quoteDelta(cur, seg.sqrtPrice, seg.liquidity, true);
    if (left < need) {
      const next = cur + (left << 128n) / seg.liquidity;
      out += baseDelta(cur, next, seg.liquidity, false); cur = next; left = 0n; done = true; break;
    }
    out += baseDelta(cur, seg.sqrtPrice, seg.liquidity, false); left -= need; cur = seg.sqrtPrice;
  }
  if (!done && left > 0n) return undefined;
  const outFee = v.feeOnQuote ? 0n : fee(out, v.feeNumerator);
  return { out: out - outFee, fee: inFee + outFee, sqrtAfter: cur };
}

/** Sell: `baseIn` of the base token for quote. undefined when more is sold than the curve holds. */
export function dbcSell(v: DbcView, baseIn: bigint): DbcSwap | undefined {
  if (baseIn <= 0n) return { out: 0n, fee: 0n, sqrtAfter: v.sqrtPrice };
  let left = baseIn; let cur = v.sqrtPrice; let out = 0n; let done = false;
  let i = v.curve.findIndex((p) => cur <= p.sqrtPrice);
  if (i < 0) i = v.curve.length - 1;
  for (; i >= 0; i--) {
    const seg = v.curve[i]!;
    const lo = i === 0 ? v.sqrtStartPrice : v.curve[i - 1]!.sqrtPrice;
    if (cur <= lo) continue;
    const hi = cur;
    const need = baseDelta(lo, hi, seg.liquidity, true);
    if (left < need) {
      // next sqrt price after selling `left` base into this segment, rounded up (the pool keeps the rounding)
      const next = divUp(seg.liquidity * hi, seg.liquidity + left * hi);
      out += quoteDelta(next, hi, seg.liquidity, false); cur = next; left = 0n; done = true; break;
    }
    out += quoteDelta(lo, hi, seg.liquidity, false); left -= need; cur = lo;
  }
  if (!done && left > 0n) return undefined;
  const outFee = fee(out, v.feeNumerator); // a sell's output is the quote token, so both fee modes take it from the output
  return { out: out - outFee, fee: outFee, sqrtAfter: cur };
}
