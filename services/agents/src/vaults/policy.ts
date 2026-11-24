import { bps, mulBps, totalOf, type VaultMove, type VaultPolicy, type VaultSnapshot } from "./types.js";

export interface GuardResult {
  ok: boolean;
  violations: string[];
}

/**
 * Hard policy limits, checked in code before any review. A move that fails here is never sent to
 * the model and never reaches the chain. Risk-reducing moves (withdrawals, lower caps, pauses)
 * pass even when the vault is paused, in a dispute or in drawdown, so an agent can always back
 * off.
 */
export function checkPolicy(move: VaultMove, s: VaultSnapshot, p: VaultPolicy, now: Date): GuardResult {
  const v: string[] = [];
  const total = totalOf(s);
  if (move.amount < 0n) v.push("negative_amount");
  if (move.amount > 0xffff_ffff_ffff_ffffn) v.push("amount_over_u64");
  const ageS = (now.getTime() - new Date(s.takenAt).getTime()) / 1000;
  if (!(ageS <= p.maxSnapshotAgeS)) v.push("stale_snapshot");

  if (move.effect === "adds_risk") {
    if (s.paused) v.push("vault_paused");
    if (p.pauseOnDispute && s.disputesOpen > 0) v.push("dispute_open");
    if (s.drawdownBps > p.maxDrawdownBps) v.push("drawdown_over_limit");
    if (move.amount > mulBps(total, p.maxMoveBps)) v.push("move_over_max_bps");
    if (move.amount > s.free) v.push("move_over_free");
    else if (bps(s.free - move.amount, total) < p.minFreeBps) v.push("free_below_min");
  }
  return { ok: v.length === 0, violations: v };
}
