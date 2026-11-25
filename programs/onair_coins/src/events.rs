//! Events for every onair_coins state change. The indexer and keeper read these from the logs.
use anchor_lang::prelude::*;

#[event]
pub struct CoinsConfigSet {
    pub admin: Pubkey,
    pub screening_key: Pubkey,
    pub keeper: Pubkey,
    pub dbc_config: [Pubkey; 2],
    pub quote_mint: [Pubkey; 2],
    pub ladder: [u64; 5],
}

#[event]
pub struct ScreeningAttested {
    pub base_mint: Pubkey,
    pub creator: Pubkey,
    pub approved: bool,
    pub risk_flags: u32,
    pub meta_hash: [u8; 32],
    pub rationale_hash: [u8; 32],
    pub expires_at: i64,
    pub content_hash: [u8; 32],
}

#[event]
pub struct CoinRegistered {
    pub coin: Pubkey,
    pub base_mint: Pubkey,
    pub creator: Pubkey,
    pub mode: u8,
    pub quote_mint: Pubkey,
    pub dbc_config: Pubkey,
    pub pool: Pubkey,
    pub holder_fund: Pubkey,
    pub meta_hash: [u8; 32],
    pub content_hash: [u8; 32],
}

#[event]
pub struct VoteCreated {
    pub coin: Pubkey,
    pub vote: Pubkey,
    pub id: u64,
    pub proposer: Pubkey,
    pub action: u8,
    pub target: Pubkey,
    pub amount: u64,
    pub param: u64,
    pub question_hash: [u8; 32],
    pub ends_at: i64,
}

#[event]
pub struct CoinVoteCast {
    pub vote: Pubkey,
    pub voter: Pubkey,
    pub option: u8,
    pub amount: u64,
    pub locked_total: u64,
    pub tally: [u64; 2],
}

#[event]
pub struct VoteUnlocked {
    pub vote: Pubkey,
    pub voter: Pubkey,
    pub amount: u64,
}

/// The keeper acts on this: SpawnMarket opens a market, HolderCall opens a holder-only call.
#[event]
pub struct VoteExecuted {
    pub coin: Pubkey,
    pub vote: Pubkey,
    pub id: u64,
    pub action: u8,
    pub target: Pubkey,
    pub amount: u64,
    pub param: u64,
    pub question_hash: [u8; 32],
    pub passed: bool,
    pub tally: [u64; 2],
}

#[event]
pub struct FundCreated {
    pub coin: Pubkey,
    pub fund: Pubkey,
    pub id: u64,
    pub creator: Pubkey,
    pub goal: u64,
    pub deadline: i64,
    pub milestones_bps: [u16; 4],
    pub milestone_count: u8,
    pub title_hash: [u8; 32],
}

#[event]
pub struct Contributed {
    pub fund: Pubkey,
    pub backer: Pubkey,
    pub amount: u64,
    pub backer_total: u64,
    pub raised: u64,
    pub backers: u32,
}

#[event]
pub struct MilestoneReleased {
    pub fund: Pubkey,
    pub vote: Pubkey,
    pub index: u8,
    pub amount: u64,
    pub released: u64,
    pub done: bool,
}

#[event]
pub struct FundFailed {
    pub fund: Pubkey,
    /// 0 = goal missed by the deadline, 1 = holders voted a milestone down and the grace ran out, 2 = stalled,
    /// 3 = a second failed milestone vote.
    pub reason: u8,
    pub refund_base: u64,
}

#[event]
pub struct Refunded {
    pub fund: Pubkey,
    pub backer: Pubkey,
    pub contributed: u64,
    pub amount: u64,
}

#[event]
pub struct HolderFundDeposited {
    pub coin: Pubkey,
    pub from: Pubkey,
    pub amount: u64,
    /// 0 = direct deposit (call fee share, keeper), 1 = DBC partner trading fees.
    pub source: u8,
    pub total_in: u64,
}

#[event]
pub struct HolderFundSpent {
    pub coin: Pubkey,
    pub vote: Pubkey,
    pub destination: Pubkey,
    pub amount: u64,
    pub total_out: u64,
}

#[event]
pub struct HolderBaseSpent {
    pub coin: Pubkey,
    pub vote: Pubkey,
    pub destination: Pubkey,
    pub amount: u64,
}

/// A holder cancelled a passed spend vote inside its timelock (P3-01).
#[event]
pub struct VoteVetoed {
    pub coin: Pubkey,
    pub vote: Pubkey,
    pub vetoer: Pubkey,
    pub vetoer_amount: u64,
}

/// A vetoer staked tokens against a passed spend vote (NF-2); `cancelled` when the stake tipped the veto.
#[event]
pub struct VetoStaked {
    pub coin: Pubkey,
    pub vote: Pubkey,
    pub vetoer: Pubkey,
    pub amount: u64,
    pub total_staked: u64,
    pub cancelled: bool,
}

#[event]
pub struct VetoReleased {
    pub vote: Pubkey,
    pub vetoer: Pubkey,
    pub amount: u64,
}

#[event]
pub struct DammVaultBound {
    pub coin: Pubkey,
    pub vault: Pubkey,
}

#[event]
pub struct HolderBaseSynced {
    pub coin: Pubkey,
    pub amount: u64,
    pub total_in: u64,
}

/// A spend to a new payee went through and the payee is now approved for this coin (P3-01).
#[event]
pub struct PayeeApproved {
    pub coin: Pubkey,
    pub owner: Pubkey,
    pub vote: Pubkey,
}

/// A backer voted on the fund's next milestone (P3-01).
#[event]
pub struct MilestoneBackerVote {
    pub fund: Pubkey,
    pub backer: Pubkey,
    pub milestone: u8,
    pub approve: bool,
    pub weight: u64,
    pub backer_yes: u64,
    pub backer_no: u64,
}

/// A last-window vote flipped a money vote's outcome and pushed its end out (P3-08).
#[event]
pub struct VoteExtended {
    pub vote: Pubkey,
    pub ends_at: i64,
    pub extensions: u8,
}

/// The partner pool-creation fee (lamports) was claimed from the DBC pool (P3-02).
#[event]
pub struct PoolCreationFeeClaimed {
    pub coin: Pubkey,
    pub pool: Pubkey,
    pub receiver: Pubkey,
    pub amount: u64,
    /// 1 = into the holder fund (wrapped SOL), 0 = to the coin creator (Play: no SOL fund).
    pub to_holder_fund: bool,
}

/// Fees the fee-claimer's DAMM v2 position earned were claimed into holder_base / holder_fund (P3-02).
#[event]
pub struct PositionFeesClaimed {
    pub coin: Pubkey,
    pub pool: Pubkey,
    pub position: Pubkey,
    pub base_amount: u64,
    pub quote_amount: u64,
}
