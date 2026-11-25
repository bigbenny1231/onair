/**
 * fin-chain item 2 (a): the SDK's DBC swap math against swaps executed on the real Meteora DBC program (LiteSVM,
 * tests/litesvm/tests/fin_dbc.rs writes test/vectors/dbc_golden.json). The config is decoded from the raw on-chain account
 * bytes with the generated codec, exactly as production code reads it. Exact pools must match the program to the base unit;
 * every shape the SDK calls inexact must answer `undefined` (so nothing labels an estimate "exact"), and the flat math
 * really is wrong for the fee-dependent ones (the guard is needed).
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { dbcMath } from "../src";
import { getPoolConfigDecoder } from "../src/generated/dbc/accounts/poolConfig";

interface Step { op: "buy" | "sell" | "warp"; secs?: number; amountIn?: string; sqrtBefore?: string; quoteReserveBefore?: string; isMigratedBefore?: number; migrationProgressBefore?: number; ok?: boolean; out?: string; sqrtAfter?: string; error?: string }
interface Pool { name: string; note: string; exact: boolean; real: boolean; config: string; pool: string; steps: Step[] }
const doc = JSON.parse(readFileSync(new URL("./vectors/dbc_golden.json", import.meta.url), "utf8")) as { pools: Pool[] };
const cfgOf = (p: Pool) => getPoolConfigDecoder().decode(Buffer.from(p.config, "base64"));
const poolOf = (s: Step) => ({ sqrtPrice: BigInt(s.sqrtBefore!), isMigrated: s.isMigratedBefore, migrationProgress: s.migrationProgressBefore, quoteReserve: BigInt(s.quoteReserveBefore!) });
const trades = (p: Pool) => p.steps.filter((s) => s.op !== "warp");

describe("fin-chain: golden DBC vectors from the real program", () => {
  it("has every shape", () => {
    expect(doc.pools.map((p) => p.name)).toEqual([
      "play_flat_1pct", "play_flat_025pct_output_mode", "play_flat_5pct_quote_mode", "real_flat_1pct", "play_first_swap_min_fee_flag", "play_early_migration_price",
      "play_fee_scheduler_linear", "play_fee_scheduler_exponential", "play_dynamic_fee", "play_rate_limiter", "play_graduated",
    ]);
  });

  for (const p of doc.pools.filter((x) => x.exact)) {
    it(`${p.name}: every buy and sell equals the program's output and price`, () => {
      const cfg = cfgOf(p);
      let checked = 0; let refused = 0;
      for (const s of trades(p)) {
        const v = dbcMath.dbcView(cfg, poolOf(s));
        expect(v, `${p.name} must be exact`).toBeDefined();
        const r = s.op === "buy" ? dbcMath.dbcBuy(v!, BigInt(s.amountIn!)) : dbcMath.dbcSell(v!, BigInt(s.amountIn!));
        if (s.ok) {
          expect(r, `${s.op} ${s.amountIn}`).toBeDefined();
          expect(r!.out.toString(), `${s.op} ${s.amountIn} out`).toBe(s.out);
          expect(r!.sqrtAfter.toString(), `${s.op} ${s.amountIn} price after`).toBe(s.sqrtAfter);
          checked++;
        } else {
          // the program refuses (the amount runs past the migration price): the SDK must not invent a number
          expect(r, `${s.op} ${s.amountIn} is refused on chain (${s.error})`).toBeUndefined();
          refused++;
        }
      }
      expect(checked).toBeGreaterThanOrEqual(6);
      expect(refused).toBeGreaterThanOrEqual(1);
    });
  }

  for (const p of doc.pools.filter((x) => !x.exact && x.name !== "play_graduated")) {
    it(`${p.name}: marked inexact, never answered as exact, and flat math would be wrong`, () => {
      const cfg = cfgOf(p);
      const reason = dbcMath.dbcInexactReason(cfg, { sqrtPrice: BigInt(p.steps[0]!.sqrtBefore!) });
      expect(reason).toBe(p.name.includes("rate_limiter") ? "rate-limiter" : p.name.includes("dynamic") ? "dynamic-fee" : "fee-scheduler");
      for (const s of trades(p)) expect(dbcMath.dbcView(cfg, poolOf(s))).toBeUndefined();
      // what the flat-fee math would have said, forcing a view: it differs from the program on at least one swap
      const forced: dbcMath.DbcView = {
        curve: cfg.curve.filter((x) => x.sqrtPrice > 0n && x.liquidity > 0n), sqrtStartPrice: cfg.sqrtStartPrice, sqrtPrice: 0n,
        migrationSqrtPrice: cfg.migrationSqrtPrice, feeNumerator: cfg.poolFees.baseFee.cliffFeeNumerator, feeOnQuote: cfg.collectFeeMode === 0,
      };
      let differs = 0;
      for (const s of trades(p).filter((x) => x.ok)) {
        forced.sqrtPrice = BigInt(s.sqrtBefore!);
        const r = s.op === "buy" ? dbcMath.dbcBuy(forced, BigInt(s.amountIn!)) : dbcMath.dbcSell(forced, BigInt(s.amountIn!));
        if (!r || r.out.toString() !== s.out) differs++;
      }
      expect(differs, "the flat math is off for this shape").toBeGreaterThan(0);
    });
  }

  it("a graduated pool is not tradable on DBC: the program refuses and the SDK gives no quote", () => {
    const p = doc.pools.find((x) => x.name === "play_graduated")!;
    const cfg = cfgOf(p);
    for (const s of trades(p)) {
      expect(s.ok).toBe(false);
      expect(s.error).toBe("PoolIsCompleted");
      expect(dbcMath.dbcInexactReason(cfg, poolOf(s))).toBe("curve-complete");
      expect(dbcMath.dbcView(cfg, poolOf(s))).toBeUndefined();
    }
  });

  it("a migrated pool (isMigrated set) is inexact even when its reserve and price look normal", () => {
    const p = doc.pools[0]!;
    const cfg = cfgOf(p);
    const pool = { sqrtPrice: BigInt(p.steps[0]!.sqrtBefore!), quoteReserve: 0n };
    expect(dbcMath.dbcView(cfg, pool)).toBeDefined();
    expect(dbcMath.dbcInexactReason(cfg, { ...pool, isMigrated: 1 })).toBe("migrated");
    expect(dbcMath.dbcView(cfg, { ...pool, isMigrated: 1 })).toBeUndefined();
    expect(dbcMath.dbcInexactReason(cfg, { ...pool, migrationProgress: 3 })).toBe("curve-complete");
    expect(dbcMath.dbcView(cfg, { ...pool, migrationProgress: 3 })).toBeUndefined();
  });

  it("a buy stops at the config's migration price, not at the last curve point (real vectors from a mid-curve migration price)", () => {
    const p = doc.pools.find((x) => x.name === "play_early_migration_price")!;
    const cfg = cfgOf(p);
    const lastPoint = cfg.curve.filter((x) => x.sqrtPrice > 0n).at(-1)!.sqrtPrice;
    expect(cfg.migrationSqrtPrice).toBeLessThan(lastPoint);
    const refused = trades(p).filter((s) => !s.ok);
    expect(refused.length).toBeGreaterThanOrEqual(1);
    for (const s of refused) {
      const v = dbcMath.dbcView(cfg, poolOf(s))!;
      expect(dbcMath.dbcBuy(v, BigInt(s.amountIn!)), "the program refuses, so does the SDK").toBeUndefined();
      // an older caller that does not know the migration price would have invented a quote past it
      const noStop = { ...v, migrationSqrtPrice: undefined } as dbcMath.DbcView;
      if (s.amountIn === "600000000") expect(dbcMath.dbcBuy(noStop, BigInt(s.amountIn!)), "past the migration price but inside the curve").toBeDefined();
    }
    expect(refused.some((s) => s.amountIn === "600000000")).toBe(true);
  });
});
