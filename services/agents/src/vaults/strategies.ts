import type { VaultKind } from "../chain/adapter.js";
import { bps, mulBps, totalOf, type StrategyContext, type VaultMove, type VaultPolicy, type VaultSnapshot } from "./types.js";

/**
 * Deterministic vault strategies. Same snapshot, context and policy give the same moves, so any
 * proposal can be re-derived from the public feed. Each gives back the moves it wants to make; the
 * hard policy check and the review come after.
 */
export type Strategy = (s: VaultSnapshot, ctx: StrategyContext, p: VaultPolicy) => VaultMove[];

const min = (a: bigint, b: bigint) => (a < b ? a : b);
const max = (a: bigint, b: bigint) => (a > b ? a : b);

/** Routine Sentinel seed per side for a new call. No model involved; see SentinelSeeder. */
export function sentinelSeedPerSide(s: VaultSnapshot, p: VaultPolicy, openSeeds: number): { amount: bigint; reason: string } {
  const sp = p.sentinel;
  if (!sp) return { amount: 0n, reason: "no_sentinel_policy" };
  if (s.paused) return { amount: 0n, reason: "vault_paused" };
  if (p.pauseOnDispute && s.disputesOpen > 0) return { amount: 0n, reason: "dispute_open" };
  if (s.drawdownBps > p.maxDrawdownBps) return { amount: 0n, reason: "drawdown_over_limit" };
  if (openSeeds >= sp.maxOpenSeeds) return { amount: 0n, reason: "max_open_seeds" };
  const budget = mulBps(s.free, sp.maxSeedBpsOfFree) / 2n;
  // Keep the policy's minimum free share after both sides are seeded.
  const total = totalOf(s);
  const minFree = mulBps(total, p.minFreeBps);
  const room = s.free > minFree ? (s.free - minFree) / 2n : 0n;
  const amount = min(sp.seedPerSide, min(budget, room));
  return { amount, reason: amount > 0n ? "seed" : "no_room" };
}

/** Sentinel discretionary moves: resize the standing seed when seed utilisation drifts. */
export const sentinel: Strategy = (s, ctx, p) => {
  const sp = p.sentinel;
  if (!sp) return [];
  const total = totalOf(s);
  const utilBps = bps(s.outstanding, total);
  const moves: VaultMove[] = [];
  if (utilBps > 6000 && sp.seedPerSide > sp.minSeedPerSide) {
    const next = max(sp.minSeedPerSide, (sp.seedPerSide * 3n) / 4n);
    moves.push({
      action: "set_seed_size",
      amount: 0n,
      params: { seedPerSide: next.toString(), previous: sp.seedPerSide.toString() },
      effect: "reduces_risk",
      reasonCodes: ["seed_utilisation_high"],
      metrics: { utilBps, openSeeds: ctx.openSeeds ?? 0 },
    });
  } else if (utilBps < 2000 && bps(s.free, total) > 7000 && sp.seedPerSide < sp.maxSeedPerSide) {
    const next = min(sp.maxSeedPerSide, (sp.seedPerSide * 5n) / 4n);
    moves.push({
      action: "set_seed_size",
      amount: (next - sp.seedPerSide) * 2n,
      params: { seedPerSide: next.toString(), previous: sp.seedPerSide.toString() },
      effect: "adds_risk",
      reasonCodes: ["seed_utilisation_low"],
      metrics: { utilBps, openSeeds: ctx.openSeeds ?? 0 },
    });
  }
  return moves;
};

/** Oracle: top up thin pm-AMM markets with time left; pull liquidity from resolved or ending ones. */
export const oracle: Strategy = (s, ctx, p) => {
  const op = p.oracle;
  if (!op) return [];
  const total = totalOf(s);
  const maxMove = mulBps(total, p.maxMoveBps);
  const moves: VaultMove[] = [];
  const markets = [...(ctx.markets ?? [])].sort((a, b) => a.marketId.localeCompare(b.marketId));
  for (const m of markets) {
    if ((m.resolved || m.secondsToEnd < op.minSecondsToEnd) && m.oracleShare > 0n) {
      moves.push({
        action: "withdraw_liquidity",
        amount: m.oracleShare,
        params: { market: m.marketId },
        effect: "reduces_risk",
        reasonCodes: [m.resolved ? "market_resolved" : "market_ending"],
        metrics: { secondsToEnd: m.secondsToEnd },
      });
    } else if (!m.resolved && m.secondsToEnd >= op.minSecondsToEnd && m.depth < op.targetDepth) {
      const want = min(op.targetDepth - m.depth, maxMove);
      // Wave 1g: the deposit counts against the market creator's bond; never ask for more than it covers.
      const amount = m.bondRoom === undefined ? want : min(want, m.bondRoom);
      if (amount > 0n) {
        moves.push({
          action: "deposit_liquidity",
          amount,
          params: { market: m.marketId, ...(m.destination ? { destination: m.destination } : {}), ...(m.creator ? { creator: m.creator } : {}) },
          effect: "adds_risk",
          reasonCodes: amount < want ? ["depth_below_target", "creator_bond_short"] : ["depth_below_target"],
          metrics: { depth: m.depth.toString(), targetDepth: op.targetDepth.toString(), secondsToEnd: m.secondsToEnd, ...(m.bondRoom !== undefined ? { bondRoom: m.bondRoom.toString() } : {}) },
        });
      }
    }
  }
  return moves;
};

/** Tempo: keep reserve utilisation inside the band by stepping per-market reserve caps. */
export const tempo: Strategy = (s, ctx, p) => {
  const tp = p.tempo;
  if (!tp) return [];
  const total = totalOf(s);
  const utilBps = bps(s.reserved, total);
  const perps = [...(ctx.perps ?? [])].sort((a, b) => a.market.localeCompare(b.market));
  if (perps.length === 0) return [];
  if (s.drawdownBps > p.maxDrawdownBps) {
    return [{ action: "pause_new_opens", amount: 0n, params: {}, effect: "reduces_risk", reasonCodes: ["drawdown_over_limit"], metrics: { drawdownBps: s.drawdownBps } }];
  }
  if (utilBps > tp.targetUtilBps + tp.bandBps) {
    const top = perps.reduce((a, b) => (b.reserved > a.reserved ? b : a));
    const newCap = top.cap > tp.capStep ? top.cap - tp.capStep : 0n;
    return [{ action: "lower_reserve_cap", amount: top.cap - newCap, params: { market: top.market, cap: newCap.toString(), previousCap: top.cap.toString() }, effect: "reduces_risk", reasonCodes: ["reserve_utilisation_high"], metrics: { utilBps } }];
  }
  if (utilBps < tp.targetUtilBps - tp.bandBps) {
    // Raise the cap where demand presses hardest (open interest closest to its cap).
    const pressure = (x: (typeof perps)[number]) => (x.cap > 0n ? Number((x.openInterest * 10_000n) / x.cap) : 0);
    const top = perps.reduce((a, b) => (pressure(b) > pressure(a) ? b : a));
    if (pressure(top) < 8000) return [];
    return [{ action: "raise_reserve_cap", amount: tp.capStep, params: { market: top.market, cap: (top.cap + tp.capStep).toString(), previousCap: top.cap.toString() }, effect: "adds_risk", reasonCodes: ["reserve_utilisation_low", "cap_pressure"], metrics: { utilBps, pressureBps: pressure(top) } }];
  }
  return [];
};

/** Herald: release holder-approved milestones and sweep LP fees into the holder fund. */
export const herald: Strategy = (_s, ctx, p) => {
  const hp = p.herald;
  if (!hp) return [];
  const moves: VaultMove[] = [];
  for (const m of [...(ctx.milestones ?? [])].sort((a, b) => a.milestoneId.localeCompare(b.milestoneId))) {
    if (!m.approvedByVote || m.released) continue;
    const amount = min(m.requested, hp.maxSpendPerMilestone);
    moves.push({
      action: "release_milestone",
      amount,
      params: { coin: m.coin, milestone: m.milestoneId, requested: m.requested.toString(), ...(m.destination ? { destination: m.destination } : {}) },
      effect: "adds_risk",
      reasonCodes: amount < m.requested ? ["holder_vote_passed", "capped_at_policy"] : ["holder_vote_passed"],
      metrics: {},
    });
  }
  for (const f of [...(ctx.feeSweeps ?? [])].sort((a, b) => a.coin.localeCompare(b.coin))) {
    if (f.accrued >= hp.minSweep) {
      moves.push({ action: "sweep_fees_to_holder_fund", amount: f.accrued, params: { coin: f.coin }, effect: "neutral", reasonCodes: ["fees_accrued"], metrics: {} });
    }
  }
  return moves;
};

export const STRATEGIES: Record<VaultKind, Strategy> = { sentinel, oracle, tempo, herald };
