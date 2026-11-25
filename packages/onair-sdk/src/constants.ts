/**
 * Program addresses (declare_id! / Anchor.toml; the same on localnet and devnet) and protocol constants
 * mirrored from the programs. Override addresses per cluster with `programs(...)` if a redeploy moves them.
 */
import { address, type Address } from "@solana/kit";

export const PROGRAM_IDS = {
  core: address("2Qaiipx7zMp6PtsHoX3FveyMxG8akRER1639GgUpeneo"),
  calls: address("F8AUp67e8rzSjYr2zfTxzMJaxLQkwHjTvgYiuhceePRo"),
  markets: address("B3kwYqZSmP5cM1ntHkJuAM1Y2J9hK6iNfnuyE6r3kKzg"),
  perps: address("52pbpMUrjqWiWYCgEjqp5MkVEA2N8NCuza6UKVm7pBPH"),
  coins: address("FTiL7WV93NzSFM349kHjLKcaJHYhXFkWMMuhEvsN2GGs"),
  proof: address("EaCa2Luz5atGdun6x7AawpwP7Z6zoMEDoYFfjKxywKJ"),
  vaults: address("4szJ8jCMEZ9uLws3ioQfxgvgrsdFH5VVMaRAC26w4Jug"),
  /** Partner programs. */
  pmAmm: address("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"),
  dbc: address("dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN"),
  tokenMetadata: address("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s"),
} as const;
export type ProgramName = keyof typeof PROGRAM_IDS;

export const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
export const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022_PROGRAM = address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ASSOCIATED_TOKEN_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const NATIVE_MINT = address("So11111111111111111111111111111111111111112");
/** BPF Loader Upgradeable: every Onair program is deployed under it and its ProgramData names the upgrade authority. */
export const BPF_LOADER_UPGRADEABLE = address("BPFLoaderUpgradeab1e11111111111111111111111");
export const INSTRUCTIONS_SYSVAR = address("Sysvar1nstructions1111111111111111111111111");
export const RENT_SYSVAR = address("SysvarRent111111111111111111111111111111111");
/** pm-AMM takes its protocol fee into this owner's collateral token account. */
export const PM_AMM_DAO = address("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph");
/** Meteora DBC pool authority (fixed address in the DBC program). */
export const DBC_POOL_AUTHORITY = address("FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM");

/** Mode 0 = Play (PTS mint, 6 decimals, 1 SOL = 100 pts); mode 1 = Real (wrapped devnet SOL, 9 decimals). */
export const MODE = { PLAY: 0, REAL: 1 } as const;
export type ModeCode = 0 | 1;
export type ModeName = "play" | "real";
export const modeCode = (m: ModeName | ModeCode): ModeCode => (m === "play" || m === 0 ? 0 : 1);
export const modeName = (m: ModeName | ModeCode): ModeName => (m === "play" || m === 0 ? "play" : "real");
export const PTS_DECIMALS = 6;
export const SOL_DECIMALS = 9;
export const PTS_PER_SOL = 100;
/** onair_core claim_daily: 1,000 points per wallet per UTC day. */
export const DAILY_CLAIM_PTS = 1_000;

export const SIDE = { YES: 1, NO: 2 } as const;
export type SideName = "YES" | "NO";
export const sideCode = (s: SideName): 1 | 2 => (s === "YES" ? 1 : 2);
export const sideName = (c: number): SideName => (c === 1 ? "YES" : "NO");

/** onair_calls Call.phase. */
export const CALL_PHASE = { OPEN: 0, LOCKED: 1, SETTLED: 2, VOIDED: 3 } as const;
/** onair_calls RideRound.status. */
export const RIDE_STATUS = { ACTIVE: 0, BUSTED: 1, ENDED: 2 } as const;
/** onair_proof grades, outcomes, statuses, panel kinds. */
export const GRADE = { FEED: 0, COMMIT: 1, REPLAY: 2, MOMENT: 3 } as const;
export const GRADE_LETTER = ["F", "C", "R", "M"] as const;
export const OUTCOME = { NONE: 0, YES: 1, NO: 2, VOID: 3 } as const;
export const VERDICT_STATUS = { PENDING: 0, PROVISIONAL: 1, FINAL: 2, DISPUTED: 3, OVERTURNED: 4 } as const;
export const PANEL_KIND = { REVIEW: 0, DISPUTE: 1 } as const;
export const COMMIT_KIND = { QUESTION: 0, CONFIG_ROOT: 1, WINDOW: 2 } as const;
export const DISPUTE_STATUS = { OPEN: 0, UPHELD: 1, OVERTURNED: 2, LAPSED: 3 } as const;
/** onair_proof params::LAPSE_SECS: a review or dispute with no panel drawn this long after it was needed may be lapsed. */
export const LAPSE_SECS = 21_600;
/** onair_proof params::MIN_PANEL: a review or dispute panel needs this many drawable resolvers (open_dispute refuses with fewer, no bond taken). */
export const MIN_PANEL = 3;
/** onair_proof params::REAL_MIN_RESOLVERS (MIN_PANEL + 3): Real-mode open_call / create_market need this many staked resolvers (TooFewResolvers). */
export const REAL_MIN_RESOLVERS = 6;
/** onair_calls void reasons (CallVoided.reason). BAD_VERDICT: the verdict was written under the wrong mode and can never settle the call. */
export const VOID_REASON = { VERDICT: 0, NO_REVEAL: 1, NO_CALLERS: 2, NO_WINNERS: 3, OPERATOR: 4, STALE: 5, BAD_VERDICT: 6 } as const;
/** onair_coins Vote.action codes, Vote.status and CreatorFund.status. */
export const VOTE_ACTION = { SIGNAL: 0, SPAWN_MARKET: 1, HOLDER_CALL: 2, HOLDER_FUND_SPEND: 3, RELEASE_MILESTONE: 4, HOLDER_BASE_SPEND: 5 } as const;
export const VOTE_STATUS = { OPEN: 0, PASSED: 1, FAILED: 2, VETOED: 3 } as const;
export const FUND_STATUS = { RAISING: 0, FAILED: 1, DONE: 2 } as const;
/** onair_proof params::EXIT_DELAY_SECS: a resolver's stake can be taken back this long after the exit was announced. */
export const RESOLVER_EXIT_DELAY_SECS = 6 * 3600;
/** onair_perps sides (PerpPosition.side). */
/** onair_markets MarketLink.status. */
export const MARKET_STATUS = { OPEN: 0, RESOLVED: 1, VOID: 2, COLLECTED: 3 } as const;
/** Wave 1g: a void market refunds YES and NO at 0.5 each for at least this long after max(end, void). */
export const VOID_REFUND_SECS = 7 * 24 * 3600;
/** Wave 1g: an open market with no verdict account this long after its end can be voided by anyone (void_stale). */
export const MARKET_STALE_SECS = 2 * 24 * 3600;
/** onair_core Config.exposure_cap_bps at bootstrap: exposure may reach 80% of the bond. */
export const DEFAULT_EXPOSURE_CAP_BPS = 8000;
/** Wave 1g: perps keepers poke the mark at least this often until the cut (a sample weighs at most 5 s). */
export const POKE_EVERY_SECS = 5;
/** Wave 1h: a perp's cut sits at least this long before its market ends (`latest_cut`). */
export const MIN_CUT_GAP_SECS = 300;
/** Wave 1h: ... or a quarter of the time left at listing, if that is longer. */
export const CUT_GAP_DIVISOR = 4;
/** Wave 1h: settle_cut averages the mark over this long before the cut (keepers keep poking through it). */
export const CUT_TWAP_SECS = 120;
/** Wave 1h / P2-07: after this long past the cut, settle_cut takes a partial-weight average (at least CUT_MIN_PARTIAL_SECS of the window). */
export const CUT_GRACE_SECS = 300;
/** P2-07: the least TWAP weight (seconds of CUT_TWAP_SECS) a post-grace settle_cut accepts. */
export const CUT_MIN_PARTIAL_SECS = 60;
/** P2-05: one perp market may reserve at most this share (bps) of the Tempo allowance's max_outstanding. */
export const PER_MARKET_DRAW_BPS = 2_500;
/** P2-04: the Oracle's first deposit into a market is at least this (Play: 1 PTS, Real: 0.01 SOL), in base units. */
export const MIN_SEED = { 0: 1_000_000n, 1: 10_000_000n } as const;
/** P2-09: the most Oracle liquidity a market takes when its creator (not the Onair admin) funds it: 10,000 PTS / 5 SOL. */
export const MAX_CREATOR_SEED = { 0: 10_000_000_000n, 1: 5_000_000_000n } as const;
/** P2-08: skew fee = seed * (2|p - 0.5|)^2 * 70%, paid by a non-house creator's funder on the first deposit. */
export function skewFee(seed: bigint, priceBps: number): bigint {
  const d = BigInt(Math.abs(priceBps - 5_000) * 2);
  return (seed * d * d * 7_000n) / 1_000_000_000_000n;
}
/** P2-01 / P2-02 (quorum_vaults): withdrawals price lent funds at (1 - exit haircut); a vault's default haircut is 10%, max 50%. */
export const DEFAULT_EXIT_HAIRCUT_BPS = 1_000;
export const MAX_EXIT_HAIRCUT_BPS = 5_000;
/** P2-01: a withdrawal waits while paying it would leave free funds under this share of NAV. */
export const VAULT_MIN_FREE_BPS = 2_000;
/** P2-02: one quorum MarkNav moves NAV at most this share of base NAV, spaced 300 s; deposits pay the pre-mark-down NAV for a day. */
export const QUORUM_MAX_STEP_BPS = 2_500;
export const DEPOSIT_ANCHOR_SECS = 86_400;
/** Wave 1h: open notional per side is capped at this share (bps) of the pool depth at the cut (PerpMarket.oi_cap). */
export const OI_CAP_BPS = 100;
/** pm-AMM prices and perp marks are YES ppm: 1_000_000 is 100%. */
export const PPM = 1_000_000n;
export const PERP_SIDE = { LONG: 0, SHORT: 1 } as const;
/** quorum_vaults kinds. */
export const VAULT_KIND = { SENTINEL: 0, ORACLE: 1, TEMPO: 2, HERALD: 3 } as const;
/** Ride index fixed point (1e9 = 1.0). */
export const RIDE_INDEX_ONE = 1_000_000_000n;
/** Perp marks are YES ppm (1e6 = 100%). */
export const MARK_ONE = 1_000_000n;
/** Longest session key lifetime (onair_calls MAX_SESSION_SECS). */
export const MAX_SESSION_SECS = 7 * 24 * 3600;

export type ProgramIds = { [K in ProgramName]: Address };
