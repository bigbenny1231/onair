import type { Mode, VaultKind } from "../chain/adapter.js";

/** Public vault state from the indexer feed. Agents see only the public feed. Amounts are u64 base units. */
export interface VaultSnapshot {
  kind: VaultKind;
  mode: Mode;
  /** Slot the snapshot was read at; part of every rationale so its hash is reproducible. */
  slot: number;
  /** Feed time of the snapshot (ISO 8601). */
  takenAt: string;
  free: bigint;
  reserved: bigint;
  outstanding: bigint;
  paused: boolean;
  /** Peak-to-now drawdown of NAV per share, in basis points. */
  drawdownBps: number;
  /** Open disputes touching this vault's positions. */
  disputesOpen: number;
}

export interface SentinelPolicy {
  seedPerSide: bigint;
  /** A seed may use at most this share of free funds (both sides together), in bps. */
  maxSeedBpsOfFree: number;
  maxOpenSeeds: number;
  /** Bounds for the discretionary seed-size moves. */
  minSeedPerSide: bigint;
  maxSeedPerSide: bigint;
}
export interface OraclePolicy {
  targetDepth: bigint;
  minSecondsToEnd: number;
}
export interface TempoPolicy {
  targetUtilBps: number;
  bandBps: number;
  capStep: bigint;
}
export interface HeraldPolicy {
  maxSpendPerMilestone: bigint;
  minSweep: bigint;
}

/** Limits the quorum signed (set_policy). Hard checks in code; a model can only veto, never widen. */
export interface VaultPolicy {
  maxMoveBps: number;
  minFreeBps: number;
  maxDrawdownBps: number;
  pauseOnDispute: boolean;
  maxSnapshotAgeS: number;
  /** Seconds before the same move may be proposed again. */
  cooldownS: number;
  sentinel?: SentinelPolicy;
  oracle?: OraclePolicy;
  tempo?: TempoPolicy;
  herald?: HeraldPolicy;
}

/** Context from the public feed that a strategy reads besides the vault itself. */
export interface StrategyContext {
  now: Date;
  /** Sentinel: seed utilisation (open seeds and their total). */
  openSeeds?: number;
  /** Oracle: pm-AMM markets the vault can provide liquidity to. */
  markets?: {
    marketId: string; depth: bigint; secondsToEnd: number; resolved: boolean; oracleShare: bigint;
    /**
     * Wave 1g: liquidity the market creator's core bond still covers (cap - exposure; the bond must be 125% of the
     * liquidity at the 80% cap). Deposits are capped at it; undefined = not checked.
     */
    bondRoom?: bigint;
    /** The market's stage token account: where an Oracle deposit is transferred to (MarketLink.stage). Without it the chain adapter refuses the deposit. */
    destination?: string;
    /** The market creator's wallet (for the core bond check). */
    creator?: string;
  }[];
  /** Tempo: perp markets backed by the vault. */
  perps?: { market: string; reserved: bigint; cap: bigint; openInterest: bigint }[];
  /** Herald: holder-voted milestones and accrued LP fees per coin. */
  milestones?: { coin: string; milestoneId: string; approvedByVote: boolean; requested: bigint; released: boolean; /** Receiving token account for the release. */ destination?: string }[];
  feeSweeps?: { coin: string; accrued: bigint }[];
}

/** Whether a move adds risk (uses free funds) or reduces it. */
export type MoveEffect = "adds_risk" | "reduces_risk" | "neutral";

export interface VaultMove {
  action: string;
  amount: bigint;
  params: Record<string, string | number | boolean>;
  effect: MoveEffect;
  reasonCodes: string[];
  metrics: Record<string, string | number | boolean>;
}

export function totalOf(s: VaultSnapshot): bigint {
  return s.free + s.reserved + s.outstanding;
}

/** Basis points of a part over a whole, floor, 0 when whole is 0. */
export function bps(part: bigint, whole: bigint): number {
  if (whole <= 0n) return 0;
  return Number((part * 10_000n) / whole);
}

export function mulBps(v: bigint, b: number): bigint {
  return (v * BigInt(Math.trunc(b))) / 10_000n;
}
