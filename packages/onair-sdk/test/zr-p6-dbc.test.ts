import { describe, expect, it } from "vitest";
import { dbcBuy, dbcSell, dbcView, type DbcView } from "../src/dbcMath";

const Q = 1n << 64n;
// One flat-liquidity segment from price 1 to price 2 (sqrt in Q64.64), L_real = 1000 (stored L = 1000 x 2^64), then a second from 2 to 4 with half the liquidity.
const curve = [{ sqrtPrice: 2n * Q, liquidity: 1000n * Q }, { sqrtPrice: 4n * Q, liquidity: 500n * Q }];
const view = (feeNumerator: bigint, feeOnQuote = true, sqrtPrice = Q): DbcView => ({ curve, sqrtStartPrice: Q, sqrtPrice, feeNumerator, feeOnQuote });

describe("P6-23 DBC swap math, golden vectors", () => {
  it("buys at the exact analytic amounts with no fee: 1000 quote moves sqrt 1 -> 2 and returns 500 base", () => {
    const r = dbcBuy(view(0n), 1000n)!;
    expect(r.sqrtAfter).toBe(2n * Q);
    expect(r.out).toBe(500n);
  });
  it("crosses a segment boundary: 1000 fills segment one, the next 500 quote buys in segment two", () => {
    // segment two: L_real 500, from sqrt 2: quote = 500 x dS; dS = 1 -> sqrt 3 costs 500, base = 500 x (1/2 - 1/3) = 83.33
    const r = dbcBuy(view(0n), 1500n)!;
    expect(r.sqrtAfter).toBe(3n * Q);
    expect(r.out).toBe(500n + 83n);
  });
  it("takes a 1% fee from the quote input (fee mode 0) or the base output (fee mode 1)", () => {
    const q = dbcBuy(view(10_000_000n, true), 1000n)!;
    expect(q.fee).toBe(10n);
    // 990 in: dS = 0.99, next sqrt 1.99: base = 1000 x (1/1 - 1/1.99) = 497.48
    expect(q.out).toBe(497n);
    const o = dbcBuy(view(10_000_000n, false), 1000n)!;
    expect(o.out).toBe(495n); // 500 less the 1% output fee, rounded up to 5
    expect(o.fee).toBe(5n);
  });
  it("sells back along the same curve and never returns more than was paid in", () => {
    const buy = dbcBuy(view(0n), 1000n)!;
    const sold = dbcSell(view(0n, true, buy.sqrtAfter), buy.out)!;
    expect(sold.out).toBeLessThanOrEqual(1000n);
    expect(sold.out).toBeGreaterThanOrEqual(999n);
    // 500 base sold from sqrt 2 down to 1 returns 1000 quote at full precision
    expect(dbcSell(view(0n, true, 2n * Q), 500n)!.out).toBe(1000n);
  });
  it("refuses an amount past the end of the curve or the start", () => {
    expect(dbcBuy(view(0n), 10n ** 9n)).toBeUndefined();
    expect(dbcSell(view(0n, true, 2n * Q), 10n ** 9n)).toBeUndefined();
  });
  it("answers undefined for a pool whose fee is not the flat base fee", () => {
    const cfg = (firstFactor: number, dyn: number) => ({ curve, sqrtStartPrice: Q, collectFeeMode: 0, poolFees: { baseFee: { cliffFeeNumerator: 1n, firstFactor }, dynamicFee: { initialized: dyn } } });
    expect(dbcView(cfg(0, 0), { sqrtPrice: Q })).toBeDefined();
    expect(dbcView(cfg(5, 0), { sqrtPrice: Q })).toBeUndefined();
    expect(dbcView(cfg(0, 1), { sqrtPrice: Q })).toBeUndefined();
  });
});
