use anchor_lang::prelude::*;

pub mod seeds {
    pub const CONFIG: &[u8] = b"calls_config";
    pub const TREASURY: &[u8] = b"treasury";
    pub const ESCROW: &[u8] = b"escrow";
    pub const WALLET: &[u8] = b"wallet";
    pub const STREAM: &[u8] = b"stream";
    pub const CALL: &[u8] = b"call";
    pub const POSITION: &[u8] = b"position";
    pub const RIDE: &[u8] = b"ride";
    pub const RIDER: &[u8] = b"rider";
    pub const SESSION: &[u8] = b"session";
    /// Signs onair_core add_exposure / release_exposure (onair_core::seeds::CALLER_AUTH).
    pub const CALLER_AUTH: &[u8] = b"onair_caller";
    /// Signs quorum_vaults draw / repay (quorum_vaults::seeds::GRANTEE_AUTH). It also owns the
    /// per-mode escrow token accounts, so a Sentinel draw lands straight in escrow and a repay
    /// pulls straight from it.
    pub const GRANTEE_AUTH: &[u8] = b"onair_grantee";
    /// onair_core Excluded PDA seed (checked under the core program id).
    pub const EXCLUDED: &[u8] = b"excluded";
    pub const CREATOR: &[u8] = b"creator";
    pub const CORE_CONFIG: &[u8] = b"config";
    pub const VERDICT: &[u8] = b"verdict";
    /// onair_proof seeds (checked under the proof program id).
    pub const COMMIT: &[u8] = b"commit";
    pub const DISPUTE: &[u8] = b"dispute";
    /// onair_core seeds for the dispute pool payout.
    pub const VAULT_AUTH: &[u8] = b"vault_auth";
    pub const DISPUTE_POOL: &[u8] = b"dispute_pool";
}

pub mod phase {
    /// Taking calls until lock_at.
    pub const OPEN: u8 = 0;
    /// lock_call ran; watch window, then waiting for the verdict.
    pub const LOCKED: u8 = 1;
    pub const SETTLED: u8 = 2;
    pub const VOIDED: u8 = 3;
}

pub mod ride_status {
    pub const ACTIVE: u8 = 0;
    pub const BUSTED: u8 = 1;
    pub const ENDED: u8 = 2;
}

pub mod void_reason {
    pub const VERDICT: u8 = 0;
    pub const NO_REVEAL: u8 = 1;
    pub const NO_CALLERS: u8 = 2;
    pub const NO_WINNERS: u8 = 3;
    pub const OPERATOR: u8 = 4;
    pub const STALE: u8 = 5;
    /// The creator's verdict can never settle this call (written under the wrong mode).
    pub const BAD_VERDICT: u8 = 6;
}

/// Native mint (wrapped SOL), the Real-mode mint.
pub const NATIVE_MINT: Pubkey = pubkey!("So11111111111111111111111111111111111111112");
/// Longest session key lifetime.
pub const MAX_SESSION_SECS: i64 = 7 * 24 * 3600;
pub const MODE_PLAY: u8 = 0;
pub const MODE_REAL: u8 = 1;
/// Smallest ride stake in raw token units (1 point in play mode, 0.001 SOL in real mode): a dust
/// rider block cannot be used to push the ride index past u64.
pub const MIN_RIDE_STAKE: u64 = 1_000_000;
/// How long after settling an account must wait before close when no FINAL verdict proves that no
/// dispute payout can still be claimed (7 days, well past the dispute window and panel votes).
pub const CLOSE_GRACE_SECS: i64 = 7 * 24 * 3600;

/// Program config. PDA [CONFIG].
#[account]
#[derive(InitSpace)]
pub struct CallsConfig {
    pub admin: Pubkey,
    /// House runner / keeper key: may open calls on any stream and request Sentinel seeds.
    pub keeper: Pubkey,
    /// Wallets that receive swept fees: [protocol, holder fund, resolver pool].
    pub fee_recipients: [Pubkey; 3],
    pub paused: bool,
    pub bump: u8,
}

/// One per mode. PDA [TREASURY, [mode]]. Holds the escrow token account every Wallet balance,
/// open pool, ride balance and unswept fee in that mode lives in.
#[account]
#[derive(InitSpace)]
pub struct Treasury {
    pub mode: u8,
    pub mint: Pubkey,
    /// Token account PDA [ESCROW, [mode]], authority GRANTEE_AUTH.
    pub escrow: Pubkey,
    pub token_program: Pubkey,
    pub decimals: u8,
    pub bump: u8,
}

/// A user's spendable balance in one mode. PDA [WALLET, owner, [mode]]. Placing calls moves
/// balance into pools without token CPIs, so it is cheap and runs on an ephemeral rollup.
#[account]
#[derive(InitSpace)]
pub struct Wallet {
    pub owner: Pubkey,
    pub mode: u8,
    pub balance: u64,
    pub bump: u8,
}

/// PDA [STREAM, authority, id_le].
#[account]
#[derive(InitSpace)]
pub struct Stream {
    pub authority: Pubkey,
    /// onair_core Creator PDA of the authority.
    pub creator: Pubkey,
    /// Extra key allowed to run the stream (house runner, host console). Default = none.
    pub operator: Pubkey,
    pub id: u64,
    pub mode: u8,
    pub is_house: bool,
    /// Show Coin mint for holder-only calls. Default = none.
    pub coin_mint: Pubkey,
    pub next_call: u64,
    pub next_ride: u64,
    /// Current RideRound (default = none).
    pub active_ride: Pubkey,
    pub creator_fees: u64,
    pub protocol_fees: u64,
    pub holder_fees: u64,
    pub resolver_fees: u64,
    pub bump: u8,
    /// Bumps of this program's CALLER_AUTH and GRANTEE_AUTH PDAs, cached so the hot path signs
    /// CPIs without re-deriving them (a wrong account then fails the CPI signer check).
    pub caller_bump: u8,
    pub grantee_bump: u8,
}

/// PDA [CALL, stream, index_le].
#[account]
#[derive(InitSpace)]
pub struct Call {
    pub stream: Pubkey,
    pub index: u64,
    /// sha256 of the question text (the text travels in the event and off chain).
    pub question_hash: [u8; 32],
    pub phase: u8,
    pub opened_at: i64,
    /// No call is accepted at or after this time.
    pub lock_at: i64,
    pub watch_starts_at: i64,
    pub watch_ends_at: i64,
    /// House streams: if no verdict by this time the call voids. 0 on creator streams.
    pub reveal_deadline: i64,
    /// House streams: sealed fingerprint of the window secret posted at open.
    pub secret_hash: [u8; 32],
    /// drand quicknet round the watch window starts on (house streams, set by lock_call).
    pub drand_round: u64,
    /// Minimum Show Coin balance to call (0 = open to all).
    pub holder_threshold: u64,
    /// Totals per side, including Sentinel seeds and the riders' block.
    pub yes_pool: u64,
    pub no_pool: u64,
    /// Sentinel seed on each side (drawn 2x at open, repaid at settle).
    pub seed_each: u64,
    /// RideRound this call is a rung of (default = not a rung).
    pub ride: Pubkey,
    /// The rung's survive side (1 yes, 2 no), 0 when not a rung.
    pub survive_side: u8,
    /// The riders' block on the survive side.
    pub rider_pool: u64,
    /// Exposure added to the creator in onair_core, released at settle or void.
    pub exposure: u64,
    /// onair_proof outcome: 0 none, 1 yes, 2 no, 3 void.
    pub outcome: u8,
    pub winning_pool: u64,
    pub losing_pool: u64,
    pub fee_total: u64,
    /// Everything paid out of this call so far (claims, riders' block, seed return).
    pub paid_out: u64,
    pub settled_at: i64,
    pub bump: u8,
    // ---- appended (integration) ----
    /// Paid to wronged positions from the onair_core dispute pool after an overturn.
    pub dispute_paid: u64,
    // ---- appended (audit fixes) ----
    /// Positions created on this call and not closed yet (close_call needs 0).
    pub open_positions: u32,
    /// Who paid this account's rent (the runner that opened it); close_call refunds them.
    pub rent_payer: Pubkey,
    /// The ride index the riders' block was valued at when the rung opened (it does not move during
    /// the rung). A rider's share of a busted block is shares x rider_index / 1e9.
    pub rider_index: u64,
}

impl Call {
    pub fn pool(&self, side: u8) -> u64 {
        if side == onair_math::calls::SIDE_YES { self.yes_pool } else { self.no_pool }
    }
    pub fn total(&self) -> Option<u64> {
        self.yes_pool.checked_add(self.no_pool)
    }
}

/// PDA [POSITION, call, owner].
#[account]
#[derive(InitSpace)]
pub struct Position {
    pub call: Pubkey,
    pub owner: Pubkey,
    pub yes_amount: u64,
    pub no_amount: u64,
    pub claimed: bool,
    pub payout: u64,
    pub bump: u8,
    // ---- appended (integration) ----
    /// Set once the position took its share of the dispute pool after an overturn.
    pub dispute_claimed: bool,
    pub dispute_payout: u64,
    // ---- appended (audit fixes) ----
    /// Who paid this account's rent (the owner or their session signer); close_position refunds them.
    pub rent_payer: Pubkey,
}

/// A Ride on a stream. PDA [RIDE, stream, id_le]. Rungs are consecutive calls of the stream
/// opened as rungs; riders sit on each rung's survive side.
#[account]
#[derive(InitSpace)]
pub struct RideRound {
    pub stream: Pubkey,
    pub id: u64,
    pub survive_side: u8,
    pub question_hash: [u8; 32],
    pub status: u8,
    /// Fixed point, 1e9 = 1.0. A rider's value is shares x index / 1e9.
    pub index: u64,
    pub total_shares: u64,
    /// Tokens the ride holds between rungs (the riders' block is in the rung call while open).
    pub balance: u64,
    /// The rung call riders are in now (default = between rungs).
    pub rung_call: Pubkey,
    pub rungs: u32,
    pub riders: u32,
    pub started_at: i64,
    pub bump: u8,
    // ---- appended (audit fixes) ----
    pub rent_payer: Pubkey,
    /// The rung call that busted the ride (default = not busted). Riders' dispute claims point here.
    pub bust_call: Pubkey,
}

/// PDA [RIDER, ride, owner].
#[account]
#[derive(InitSpace)]
pub struct RidePosition {
    pub ride: Pubkey,
    pub owner: Pubkey,
    pub shares: u64,
    /// Total staked (display only; value comes from shares).
    pub stake: u64,
    pub entry_index: u64,
    pub cashed_out: bool,
    pub payout: u64,
    pub bump: u8,
    // ---- appended (audit fixes) ----
    pub rent_payer: Pubkey,
    /// Shares held when the ride busted (kept after cash_out so a dispute overturn can still pay the block).
    pub bust_shares: u64,
    pub dispute_claimed: bool,
    pub dispute_payout: u64,
}

/// A wallet's authorization for an ephemeral signer (MagicBlock session-keys style).
/// PDA [SESSION, owner, session_signer].
#[account]
#[derive(InitSpace)]
pub struct SessionToken {
    pub owner: Pubkey,
    pub session_signer: Pubkey,
    pub expires_at: i64,
    /// Max total stake the session may place.
    pub spend_cap: u64,
    pub spent: u64,
    pub bump: u8,
}
