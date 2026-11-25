//! onair_coins: the Show Coin layer over Meteora Dynamic Bonding Curve (DBC) pools.
//!
//! - A screening agent key attests each new coin (approved, risk flags, the hash of its name, symbol
//!   and uri, and the hash of the agent's rationale). register_coin opens the DBC pool by CPI only for
//!   a screened mint and links it to its onair_core creator. Buying and selling happen on DBC itself.
//! - Holder levels come from token balances against a five-step ladder (Fan, Voter, Insider, Producer,
//!   Co-host), plus tokens the holder has locked in open votes.
//! - Holders lock tokens to vote. execute_vote settles a vote and emits VoteExecuted, which the keeper
//!   acts on (spawn a market, open a holder-only call) or which unlocks a milestone release or a
//!   holder fund spend here.
//! - Creator funds raise quote tokens toward a goal and release them milestone by milestone, each on a
//!   passed holder vote. A missed goal or a failed milestone vote opens pro-rata refunds of what was not
//!   yet released.
//! - The holder fund is a quote token account per coin that receives fees (DBC partner trading fees
//!   claimed through this program's fee-claimer PDA, the coin's share of call fees, graduated LP fees)
//!   and spends only on a passed holder vote.
//!
//! Play and Real use the same code: the quote mint is PTS in Play and wrapped SOL in Real.
#![allow(deprecated)]
use anchor_lang::prelude::*;
use anchor_spl::token_interface::{self, Mint, TokenAccount, TokenInterface, TransferChecked};

pub mod events;
pub use events::*;

declare_id!("FTiL7WV93NzSFM349kHjLKcaJHYhXFkWMMuhEvsN2GGs");

declare_program!(dbc);

pub const MODE_PLAY: u8 = 0;
pub const MODE_REAL: u8 = 1;
pub const NATIVE_MINT: Pubkey = pubkey!("So11111111111111111111111111111111111111112");
pub const TOKEN_2022_ID: Pubkey = pubkey!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
pub const DBC_POOL_AUTHORITY: Pubkey = pubkey!("FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM");
/// Meteora DAMM v2 (cp-amm): where a DBC pool migrates to. The fee-claimer PDA owns the partner's position NFT there.
pub const DAMM_V2_ID: Pubkey = pubkey!("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG");
/// sha256("global:claim_position_fee")[..8] of DAMM v2.
/// R3-6: byte offsets in a DBC `PoolConfig` account (discriminator included), from the program's IDL layout.
pub const DBC_CFG_MIGRATION_OPTION_OFFSET: usize = 233;
pub const DBC_CFG_MIGRATION_FEE_OPTION_OFFSET: usize = 243;
/// `PoolConfig.migration_option` for migration to DAMM v2 (0 = DAMM v1).
pub const DBC_MIGRATION_DAMM_V2: u8 = 1;
/// R3-6: the DAMM v2 config account DBC's migration passes for each `migration_fee_option` (FixedBps25, 30, 100, 200, 400,
/// 600, Customizable): Meteora's published list (`DAMM_V2_MIGRATION_FEE_ADDRESS` in @meteora-ag/dynamic-bonding-curve-sdk).
pub const DAMM_V2_MIGRATION_CONFIGS: [Pubkey; 7] = [
    pubkey!("7F6dnUcRuyM2TwR8myT1dYypFXpPSxqwKNSFNkxyNESd"),
    pubkey!("2nHK1kju6XjphBLbNxpM5XRGFj7p9U8vvNzyZiha1z6k"),
    pubkey!("Hv8Lmzmnju6m7kcokVKvwqz7QPmdX9XfKjJsXz8RXcjp"),
    pubkey!("2c4cYd4reUYVRAB9kUUkrq55VPyy2FNQ3FDL4o12JXmq"),
    pubkey!("AkmQWebAwFvWk55wBoCr5D62C6VVDTzi84NJuD9H7cFD"),
    pubkey!("DbCRBj8McvPYHJG1ukj8RE15h2dCNUdTAESG49XpQ44u"),
    pubkey!("A8gMrEPJkacWkcb3DGwtJwTe16HktSEfvwtuDh2MCtck"),
];
/// R3-6: the base-token vault of the DAMM v2 pool for a coin's mints under `damm_config`: pool
/// `["pool", config, max(a, b), min(a, b)]`, vault `["token_vault", base_mint, pool]` (DAMM v2 seeds). Gives (vault, pool).
pub fn damm_base_vault_of(base: &Pubkey, quote: &Pubkey, damm_config: &Pubkey) -> (Pubkey, Pubkey) {
    let (hi, lo) = if base.to_bytes() > quote.to_bytes() { (base, quote) } else { (quote, base) };
    let pool = Pubkey::find_program_address(&[b"pool", damm_config.as_ref(), hi.as_ref(), lo.as_ref()], &DAMM_V2_ID).0;
    let vault = Pubkey::find_program_address(&[b"token_vault", base.as_ref(), pool.as_ref()], &DAMM_V2_ID).0;
    (vault, pool)
}
/// R4 (NF-C): DAMM v2 account discriminators (`sha256("account:Pool")[..8]`, `sha256("account:Config")[..8]`) and the byte offsets
/// in them this program reads (damm-v2 @ 8ea1d74, pinned by tests/litesvm/tests/fin_damm.rs against the real program): a Config's
/// `pool_creator_authority` (after the 8 byte discriminator and the 32 byte vault_config_key), a Pool's `token_a_mint`,
/// `token_b_mint`, `token_a_vault`, `token_b_vault` (after discriminator + 160 bytes of pool_fees).
pub const DAMM_POOL_DISC: [u8; 8] = [241, 154, 109, 4, 17, 177, 109, 188];
pub const DAMM_CONFIG_DISC: [u8; 8] = [155, 12, 170, 224, 30, 250, 204, 130];
pub const DAMM_CFG_POOL_CREATOR_OFFSET: usize = 8 + 32;
pub const DAMM_POOL_TOKEN_A_MINT_OFFSET: usize = 8 + 160;
pub const DAMM_POOL_MIN_LEN: usize = DAMM_POOL_TOKEN_A_MINT_OFFSET + 128;
pub const DAMM_CLAIM_POSITION_FEE_DISC: [u8; 8] = [180, 38, 154, 17, 133, 33, 162, 211];
pub const BPS: u64 = 10_000;
pub const MAX_MILESTONES: usize = 4;
pub const MAX_LOCKS_PER_LEVEL_CHECK: usize = 8;
/// Longest a creator fund may raise.
pub const MAX_FUND_SECS: i64 = 90 * 86_400;
/// After the deadline (or the last release) a funded fund with no release for this long can be refunded.
pub const FUND_STALL_SECS: i64 = 30 * 86_400;
/// A failed milestone vote only starts this clock; the fund fails when it runs out without a passing release, so a
/// failed vote cannot pre-empt a passing vote for the same milestone (longer than the longest vote the config allows).
pub const FAIL_GRACE_SECS: i64 = 10 * 86_400;
/// Votes that move money (fund spend, milestone release) need this share of the base mint's supply cast,
/// on top of the config quorum. Snapshot at vote creation.
pub const MONEY_VOTE_QUORUM_BPS: u64 = 1_000;
/// RT-B-4: money votes need a supermajority (yes at least this many times no) ...
pub const MONEY_VOTE_SUPERMAJORITY: u64 = 2;
/// ... a spend that pays the coin's creator or the vote's proposer needs this share of the supply in yes votes and
/// yes at least `CREATOR_PAYEE_SUPERMAJORITY` times no ...
pub const CREATOR_PAYEE_QUORUM_BPS: u64 = 2_500;
pub const CREATOR_PAYEE_SUPERMAJORITY: u64 = 3;
/// ... a vote that FLIPS the outcome of a money vote inside its last ANTI_SNIPE_SECS pushes the end out to
/// now + ANTI_SNIPE_SECS (either side, at most MAX_SNIPE_EXTENSIONS times, so the hard limit is
/// max_vote_secs + MAX_SNIPE_EXTENSIONS * ANTI_SNIPE_SECS), so a last-second whale cannot be answered too late ...
pub const ANTI_SNIPE_SECS: i64 = 300;
pub const MAX_SNIPE_EXTENSIONS: u8 = 6;
/// P3-09: shortest vote duration a config may allow.
pub const MIN_VOTE_SECS_FLOOR: i64 = 60;
/// ... and a coin's holder fund pays out at most this share of everything it ever took in per 7 days.
pub const FUND_SPEND_PERIOD_SECS: i64 = 7 * 86_400;
pub const FUND_SPEND_PERIOD_BPS: u64 = 2_500;
/// P3-01: a spend to a payee that is not yet approved (and any spend to the creator or the proposer) waits this long
/// after the vote passed; any holder with VETO_BPS of the circulating supply may veto it meanwhile.
pub const PAYEE_TIMELOCK_SECS: i64 = 48 * 3_600;
pub const VETO_BPS: u64 = 100;
/// P3-01: a milestone needs yes votes from backers worth half of the outside money raised. A passing holder vote
/// that still lacks it after this long counts as a failed vote.
pub const BACKER_WINDOW_SECS: i64 = 7 * 86_400;
/// Backers must approve with this share of the outside money raised (2/3: a creator who funds sock-puppet backers
/// needs to out-fund the honest backers two to one; an honest third can always stall a release into a refund).
pub const BACKER_APPROVAL_BPS: u64 = 6_667;
/// NF-2: a veto is a staked challenge: the vetoer's tokens are locked in the vote's escrow (so a flash-bought stake
/// cannot veto) and the veto only cancels the spend when `veto_staked * VETO_OVERRIDE_MULT > yes tally`; a spend whose
/// yes tally is at least twice the staked veto weight goes through despite the veto.
pub const VETO_OVERRIDE_MULT: u128 = 2;
/// R3-5 / R4: a veto staked AFTER the vote passed, or in the vote's last ANTI_SNIPE_SECS (when the yes side can no longer answer
/// it), is a last-mover's veto (the result is known or about to be, the tokens can be bought for the purpose): it counts once,
/// while a stake made at least ANTI_SNIPE_SECS before the vote's end counts `VETO_OVERRIDE_MULT` times. A spend is
/// cancelled when `veto_early * 2 + veto_late > yes tally`; so a holder who buys in after seeing the result needs more than
/// the whole yes tally, not half of it, and a holder of more than half the final yes tally can no longer cancel it late.
pub const VETO_LATE_MULT: u128 = 1;
/// NF-6: a payee approval expires after this long and carries a budget (its approving vote's amount times this) per
/// spend kind; a spend beyond the budget or after expiry faces the payee bar and the timelock again. A spend to a still
/// approved payee waits KNOWN_PAYEE_DELAY_SECS after the vote passed, so the veto can act on it.
pub const PAYEE_APPROVAL_TTL_SECS: i64 = 90 * 86_400;
pub const PAYEE_BUDGET_MULT: u64 = 4;
pub const KNOWN_PAYEE_DELAY_SECS: i64 = 3_600;
/// P3-06: bits of `Screening.risk_flags` the screening agent sets. A coin is refused when its flags share a bit with the
/// config's `blocking_risk_mask`; the production default blocks the harmful bits and leaves advisory ones registrable.
/// (Tests configure `u32::MAX`, which blocks any flag.)
pub mod risk {
    pub const SCAM: u32 = 1 << 0;
    pub const IMPERSONATION: u32 = 1 << 1;
    pub const HATE_OR_HARASSMENT: u32 = 1 << 2;
    pub const SEXUAL_CONTENT: u32 = 1 << 3;
    pub const COPYRIGHT_OR_TRADEMARK: u32 = 1 << 4;
    pub const MISLEADING_CLAIMS: u32 = 1 << 5;
    /// Advisory (does not block): the coin is a parody, topical or otherwise needs a human glance.
    pub const PARODY: u32 = 1 << 8;
    pub const NEEDS_REVIEW: u32 = 1 << 9;
    pub const POLITICAL: u32 = 1 << 10;
    pub const DEFAULT_BLOCKING_MASK: u32 =
        SCAM | IMPERSONATION | HATE_OR_HARASSMENT | SEXUAL_CONTENT | COPYRIGHT_OR_TRADEMARK | MISLEADING_CLAIMS;
}

pub mod seeds {
    pub const CONFIG: &[u8] = b"coins_config";
    /// DBC fee_claimer for Onair's pool configs; signs claim_trading_fee for the holder funds.
    pub const FEE_CLAIMER: &[u8] = b"fee_claimer";
    pub const SCREENING: &[u8] = b"screening";
    pub const COIN: &[u8] = b"coin";
    /// [HOLDER_FUND, coin]: quote token account.
    pub const HOLDER_FUND: &[u8] = b"holder_fund";
    /// [HOLDER_BASE, coin]: base token account that receives any base-side DBC fees.
    pub const HOLDER_BASE: &[u8] = b"holder_base";
    /// [VOTE, coin, id u64 le].
    pub const VOTE: &[u8] = b"vote";
    /// [VOTE_ESCROW, vote]: base token account holding locked votes.
    pub const VOTE_ESCROW: &[u8] = b"vote_escrow";
    /// [LOCK, vote, voter].
    pub const LOCK: &[u8] = b"lock";
    /// [FUND, coin, id u64 le].
    pub const FUND: &[u8] = b"fund";
    /// [FUND_VAULT, fund]: quote token account.
    pub const FUND_VAULT: &[u8] = b"fund_vault";
    /// [CONTRIB, fund, backer].
    pub const CONTRIB: &[u8] = b"contrib";
    /// [PAYEE, coin, owner]: a wallet that was paid by a passed spend vote once (P3-01).
    pub const PAYEE: &[u8] = b"payee";
    /// A vetoer's staked tokens on one vote (NF-2).
    pub const VETO: &[u8] = b"veto";
    /// onair_core's creator PDA prefix.
    pub const CORE_CREATOR: &[u8] = b"creator";
    pub const DBC_EVENT_AUTHORITY: &[u8] = b"__event_authority";
    /// DBC's [token_vault, mint, pool] token accounts.
    pub const DBC_TOKEN_VAULT: &[u8] = b"token_vault";
    /// DAMM v2 pool authority PDA seed.
    pub const DAMM_POOL_AUTHORITY: &[u8] = b"pool_authority";
}

pub mod action {
    /// Plain holder poll; the keeper reads the result.
    pub const SIGNAL: u8 = 0;
    /// Keeper opens a market from the winning option.
    pub const SPAWN_MARKET: u8 = 1;
    /// Keeper opens a holder-only call.
    pub const HOLDER_CALL: u8 = 2;
    /// Spend `amount` from the holder fund to the token account `target`.
    pub const HOLDER_FUND_SPEND: u8 = 3;
    /// Release milestone `param` of the creator fund `target`.
    pub const RELEASE_MILESTONE: u8 = 4;
    /// Spend `amount` base tokens from the holder base account to the token account `target`.
    pub const HOLDER_BASE_SPEND: u8 = 5;
    pub const MAX: u8 = 5;
}

pub mod vote_status {
    pub const OPEN: u8 = 0;
    pub const PASSED: u8 = 1;
    pub const FAILED: u8 = 2;
    /// A passed spend vote cancelled by a holder veto inside its timelock (P3-01).
    pub const VETOED: u8 = 3;
}

pub mod fund_status {
    pub const RAISING: u8 = 0;
    pub const FAILED: u8 = 1;
    pub const DONE: u8 = 2;
}

/// Level for `amount` base units held against a five-step ladder: 0 = none, 1 = Fan ... 5 = Co-host.
pub fn level_for(amount: u64, ladder: &[u64; 5]) -> u8 {
    let mut lvl = 0u8;
    for (i, need) in ladder.iter().enumerate() {
        if amount >= *need {
            lvl = i as u8 + 1;
        }
    }
    lvl
}

/// Default ladder from the front end: Fan 1,000; Voter 10,000; Insider 50,000; Producer 150,000;
/// Co-host 500,000 tokens (6 decimals).
pub const DEFAULT_LADDER: [u64; 5] =
    [1_000_000_000, 10_000_000_000, 50_000_000_000, 150_000_000_000, 500_000_000_000];

/// sha256(name || 0 || symbol || 0 || uri): what the screening agent signs over.
pub fn meta_hash(name: &str, symbol: &str, uri: &str) -> [u8; 32] {
    solana_sha256_hasher::hashv(&[name.as_bytes(), &[0], symbol.as_bytes(), &[0], uri.as_bytes()])
        .to_bytes()
}

#[account]
#[derive(InitSpace)]
pub struct CoinsConfig {
    pub admin: Pubkey,
    /// Key of the screening swarm's signer.
    pub screening_key: Pubkey,
    /// Keeper that may open holder votes and acts on VoteExecuted.
    pub keeper: Pubkey,
    /// Onair's DBC pool config per mode (Play, Real).
    pub dbc_config: [Pubkey; 2],
    /// Quote mint per mode: PTS for Play, wrapped SOL for Real.
    pub quote_mint: [Pubkey; 2],
    /// Default ladder copied into each new coin, in base units.
    pub ladder: [u64; 5],
    /// Level needed to cast a vote (2 = Voter).
    pub voter_level: u8,
    /// Level a holder needs to propose a Signal or SpawnMarket vote (4 = Producer).
    pub proposer_level: u8,
    /// Votes need at least this many tokens cast in total to pass.
    pub min_vote_quorum: u64,
    pub min_vote_secs: i64,
    pub max_vote_secs: i64,
    /// Longest validity a screening attestation may carry.
    pub max_screening_ttl: i64,
    pub bump: u8,
    pub fee_claimer_bump: u8,
    // ---- appended (zero-residual P3-06) ----
    /// register_coin refuses a screening whose risk_flags share a bit with this mask.
    pub blocking_risk_mask: u32,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct ConfigParams {
    pub screening_key: Pubkey,
    pub keeper: Pubkey,
    pub dbc_config: [Pubkey; 2],
    pub quote_mint: [Pubkey; 2],
    pub ladder: [u64; 5],
    pub voter_level: u8,
    pub proposer_level: u8,
    pub min_vote_quorum: u64,
    pub min_vote_secs: i64,
    pub max_vote_secs: i64,
    pub max_screening_ttl: i64,
    pub blocking_risk_mask: u32,
}

#[account]
#[derive(InitSpace)]
pub struct Screening {
    pub base_mint: Pubkey,
    pub creator: Pubkey,
    pub approved: bool,
    pub risk_flags: u32,
    pub meta_hash: [u8; 32],
    pub rationale_hash: [u8; 32],
    pub attested_at: i64,
    pub expires_at: i64,
    /// Set once register_coin consumed it.
    pub used: bool,
    pub bump: u8,
    // ---- appended (zero-residual P3-07) ----
    /// sha256(metadataSha256 || imageSha256) the screening agent verified; clients compare fetched bytes with it.
    pub content_hash: [u8; 32],
}

#[account]
#[derive(InitSpace)]
pub struct Coin {
    pub base_mint: Pubkey,
    /// Creator wallet (onair_core Creator.authority).
    pub creator: Pubkey,
    /// onair_core Creator PDA.
    pub creator_profile: Pubkey,
    pub mode: u8,
    pub quote_mint: Pubkey,
    pub dbc_config: Pubkey,
    pub pool: Pubkey,
    pub holder_fund: Pubkey,
    pub ladder: [u64; 5],
    pub meta_hash: [u8; 32],
    pub holder_fund_in: u64,
    pub holder_fund_out: u64,
    pub next_vote: u64,
    pub next_fund: u64,
    pub created_at: i64,
    pub bump: u8,
    pub holder_fund_bump: u8,
    // ---- appended (red-team fixes) ----
    /// Holder-fund spend period (RT-B-4): when it started and what was paid out in it.
    pub spend_period_start: i64,
    pub spend_period_out: u64,
    // ---- appended (zero-residual P3-04 / P3-07) ----
    /// Base-token inflow of holder_base (DBC base-side fees, DAMM position fees); HOLDER_BASE_SPEND is capped on it.
    pub holder_base_in: u64,
    pub base_spend_period_start: i64,
    pub base_spend_period_out: u64,
    /// The content digest the screening attested, readable back from the coin.
    pub content_hash: [u8; 32],
    /// The coin's symbol (<= 10 bytes), so apps can bind a coin entry to its symbol.
    #[max_len(10)]
    pub symbol: String,
    // ---- appended (P2/P3 round 2) ----
    /// Cumulative base tokens spent out of holder_base by HOLDER_BASE_SPEND (so unbooked balance is computable, NF-8).
    pub holder_base_out: u64,
    /// The migrated DAMM pool's base-token vault, bound by the admin or keeper after graduation (NF-7): its balance is
    /// pool liquidity, not circulating supply. Default = not bound.
    pub damm_base_vault: Pubkey,
}

#[account]
#[derive(InitSpace)]
pub struct Vote {
    pub coin: Pubkey,
    pub id: u64,
    pub proposer: Pubkey,
    pub action: u8,
    pub target: Pubkey,
    pub amount: u64,
    pub param: u64,
    pub question_hash: [u8; 32],
    pub starts_at: i64,
    pub ends_at: i64,
    /// Tokens locked per option. Option 0 is "yes" for fund actions.
    pub tally: [u64; 2],
    pub voters: u32,
    pub status: u8,
    /// A milestone release or fund spend already used this vote.
    pub consumed: bool,
    pub bump: u8,
    pub escrow_bump: u8,
    // ---- appended (audit PCV-8) ----
    /// Extra quorum floor (share of the mint supply) for money-moving votes; 0 for the rest.
    pub quorum_floor: u64,
    // ---- appended (red-team fixes) ----
    /// Yes tokens a spend to the creator or the proposer needs (share of supply at creation); 0 for non-money votes.
    pub payee_floor: u64,
    // ---- appended (zero-residual P3-01 / P3-08) ----
    /// Tokens a holder needs to veto a passed spend vote (1% of the circulating supply at creation); 0 for non-money votes.
    pub veto_floor: u64,
    /// When execute_vote passed this vote (the timelock runs from it); 0 until then.
    pub passed_at: i64,
    /// How often a flipping last-window vote has already extended this money vote.
    pub extensions: u8,
    // ---- appended (P2/P3 round 2) ----
    /// Tokens vetoers have staked against this spend vote (NF-2): everything, early and late.
    pub veto_staked: u64,
    // ---- appended (final round 3, R3-5) ----
    /// Of `veto_staked`, what was staked while the vote was still open (before anyone knew the result). Counts double.
    pub veto_early: u64,
    // ---- appended (R4, NF-G) ----
    /// The vetoer whose stake was the latest one counted against this vote (what `VoteVetoed` reports for an early-veto cancel).
    pub last_vetoer: Pubkey,
}

#[account]
#[derive(InitSpace)]
pub struct VoteLock {
    pub vote: Pubkey,
    pub coin: Pubkey,
    pub voter: Pubkey,
    pub option: u8,
    pub amount: u64,
    pub unlocks_at: i64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct CreatorFund {
    pub coin: Pubkey,
    pub id: u64,
    pub creator: Pubkey,
    pub quote_mint: Pubkey,
    pub title_hash: [u8; 32],
    pub goal: u64,
    pub raised: u64,
    pub released: u64,
    pub deadline: i64,
    pub milestones_bps: [u16; 4],
    pub milestone_count: u8,
    pub next_milestone: u8,
    pub status: u8,
    pub backers: u32,
    /// What backers share pro rata once the fund failed (raised - released at that moment).
    pub refund_base: u64,
    pub bump: u8,
    pub vault_bump: u8,
    // ---- appended (audit PCV-5) ----
    /// Deadline at creation, then the time of the last milestone release: the next milestone's vote must
    /// start at or after it, and the stall refund clock runs from it.
    pub last_release_at: i64,
    // ---- appended (audit r2) ----
    /// When the first failed milestone vote since the last release was settled (0 = none). The fund fails
    /// FAIL_GRACE_SECS later unless a passing vote releases the milestone first.
    pub fail_marked_at: i64,
    // ---- appended (zero-residual P3-01 / P3-03) ----
    /// The one open or unsettled RELEASE_MILESTONE vote of this fund (default = none).
    pub pending_vote: Pubkey,
    /// Failed milestone votes since the last release; the second one fails the fund at once.
    pub fail_count: u8,
    /// What the creator wallet itself put in (not counted toward backer approval).
    pub creator_raised: u64,
    /// Backer weight (contribution amounts) for and against the next milestone.
    pub backer_yes: u64,
    pub backer_no: u64,
}

#[account]
#[derive(InitSpace)]
pub struct Contribution {
    pub fund: Pubkey,
    pub backer: Pubkey,
    pub amount: u64,
    pub bump: u8,
    // ---- appended (zero-residual P3-01) ----
    /// Milestone index + 1 this backer last voted on (0 = never), and how.
    pub voted_milestone: u8,
    pub voted_yes: bool,
}

/// A wallet a passed spend vote has paid before: later spends to it skip the payee bar and timelock (never for the
/// coin's creator or the vote's proposer).
#[account]
#[derive(InitSpace)]
pub struct PayeeApproval {
    pub coin: Pubkey,
    pub owner: Pubkey,
    pub approved_at: i64,
    pub spends: u32,
    pub bump: u8,
    // ---- appended (P2/P3 round 2, NF-6) ----
    /// After this time the approval no longer counts.
    pub expires_at: i64,
    /// What later holder-fund / holder-base spends to this payee may still take without the payee bar: the approving
    /// vote's amount times PAYEE_BUDGET_MULT, reduced by each spend.
    pub fund_budget: u64,
    pub base_budget: u64,
}

/// A vetoer's tokens staked against one spend vote, held in the vote's escrow until `unlocks_at` (NF-2).
#[account]
#[derive(InitSpace)]
pub struct VetoStake {
    pub vote: Pubkey,
    pub vetoer: Pubkey,
    pub amount: u64,
    pub unlocks_at: i64,
    pub bump: u8,
}

#[error_code]
pub enum CoinsError {
    #[msg("Math overflow")]
    MathOverflow,
    #[msg("Signer is not allowed to do this")]
    Unauthorized,
    #[msg("Mode must be 0 (Play) or 1 (Real)")]
    BadMode,
    #[msg("Mint does not match the configured mint")]
    BadMint,
    #[msg("Config values are out of range")]
    BadConfig,
    #[msg("Screening rejected this coin")]
    ScreeningRejected,
    #[msg("Screening attestation expired")]
    ScreeningExpired,
    #[msg("Screening attestation already used")]
    ScreeningUsed,
    #[msg("Coin details or creator differ from what was screened")]
    ScreeningMismatch,
    #[msg("Creator profile does not match the signer")]
    BadCreator,
    #[msg("Name, symbol or uri out of range")]
    BadMetadata,
    #[msg("Unknown vote action or bad action parameters")]
    BadAction,
    #[msg("Vote duration out of range")]
    BadDuration,
    #[msg("Vote is closed")]
    VoteClosed,
    #[msg("Vote is still open")]
    VoteOpen,
    #[msg("Vote has not been executed")]
    VoteNotExecuted,
    #[msg("Vote already used")]
    VoteConsumed,
    #[msg("Vote is for another action, coin or target, or did not pass")]
    WrongVote,
    #[msg("Option must be 0 or 1")]
    BadOption,
    #[msg("Holder level too low")]
    LevelTooLow,
    #[msg("Amount must be above zero")]
    ZeroAmount,
    #[msg("Already voted for the other option")]
    LockMismatch,
    #[msg("Tokens are locked until the vote ends")]
    StillLocked,
    #[msg("Fund is not raising")]
    FundClosed,
    #[msg("Fund has not met its goal by the deadline")]
    FundNotFunded,
    #[msg("Milestones must be 1-4 and sum to 10000 bps")]
    BadMilestones,
    #[msg("Milestone out of order")]
    MilestoneOrder,
    #[msg("Fund is not refundable")]
    NotRefundable,
    #[msg("Token account owner or mint mismatch")]
    BadTokenAccount,
    #[msg("Wrong token program")]
    BadTokenProgram,
    #[msg("Vote lock listed twice or not the holder's")]
    BadLock,
    #[msg("DBC account mismatch")]
    BadDbcAccount,
    #[msg("Deadline out of range")]
    BadDeadline,
    #[msg("Milestone vote opened before the fund closed or before the last release")]
    VoteTooEarly,
    #[msg("Not the program's upgrade authority")]
    NotUpgradeAuthority,
    #[msg("A money vote cannot be pushed past its maximum length by a last-minute yes vote")]
    VoteTooLate,
    #[msg("The holder fund's spend limit for this period is used up")]
    SpendCap,
    #[msg("A spend to the creator or the proposer needs a larger yes vote")]
    PayeeBar,
    #[msg("A spend to a new payee waits for its timelock after the vote passed")]
    PayeeTimelock,
    #[msg("Only an open or a passed, unspent spend vote inside its timelock can be vetoed")]
    NotVetoable,
    #[msg("The veto needs a holder of at least 1% of the circulating supply")]
    VetoTooSmall,
    #[msg("This fund already has a milestone vote pending")]
    PendingVote,
    #[msg("Backers have not approved this milestone yet")]
    BackerApproval,
    #[msg("The coin creator's own wallet cannot vote as a backer")]
    CreatorCannotBackerVote,
    #[msg("Screening risk flags block this coin")]
    RiskFlagged,
    #[msg("Content digest differs from what was screened")]
    ContentMismatch,
    #[msg("The DAMM pool or position is not this coin's")]
    BadDammAccount,
    #[msg("The coin creator's wallet cannot veto")]
    CreatorCannotVeto,
    #[msg("This coin's DAMM vault is bound: pass it")]
    DammVaultRequired,
    #[msg("The veto stake is still locked")]
    VetoLocked,
    #[msg("A backer's token account may not be delegated to the coin creator")]
    CreatorDelegated,
    #[msg("Not the config admin or the keeper")]
    NotAdminOrKeeper,
    #[msg("Nothing unbooked to sync")]
    NothingToSync,
    #[msg("The coin's DBC config does not migrate to a DAMM v2 pool this program knows")]
    NotDammMigration,
    #[msg("The DAMM pool is not a pool DBC's migration created for this coin")]
    DammPoolNotMigrated,
    #[msg("This coin's DAMM vault is already bound to another vault")]
    DammVaultBound,
}

/// Whether the vote would pass with its current tally: option 0 beats option 1 and the total meets the quorum
/// (a money vote also its own floor and a 2x majority, RT-B-4).
fn vote_passes(v: &Vote, min_quorum: u64) -> bool {
    let total = (v.tally[0] as u128) + (v.tally[1] as u128);
    let mut passed = v.tally[0] > v.tally[1] && total >= min_quorum.max(v.quorum_floor) as u128;
    if v.quorum_floor > 0 {
        passed = passed && (v.tally[0] as u128) >= (v.tally[1] as u128) * MONEY_VOTE_SUPERMAJORITY as u128;
    }
    passed
}

/// Circulating supply: the mint supply minus the DBC pool's unsold base tokens and, once the admin or keeper bound it
/// (graduation), the DAMM pool's base-token vault (P3-04, NF-7). The bound vault must be passed when bound.
fn circulating_supply(
    coin: &Coin,
    supply: u64,
    dbc_vault: u64,
    damm_vault: &Option<Box<InterfaceAccount<TokenAccount>>>,
) -> Result<u64> {
    let mut excluded = dbc_vault;
    if coin.damm_base_vault != Pubkey::default() {
        let d = damm_vault.as_ref().ok_or(CoinsError::DammVaultRequired)?;
        require_keys_eq!(d.key(), coin.damm_base_vault, CoinsError::DammVaultRequired);
        excluded = excluded.saturating_add(d.amount);
    }
    Ok(supply.saturating_sub(excluded))
}

fn add(a: u64, b: u64) -> Result<u64> {
    a.checked_add(b).ok_or_else(|| error!(CoinsError::MathOverflow))
}
fn sub(a: u64, b: u64) -> Result<u64> {
    a.checked_sub(b).ok_or_else(|| error!(CoinsError::MathOverflow))
}
fn mul_div(a: u64, b: u64, c: u64) -> Result<u64> {
    require!(c > 0, CoinsError::MathOverflow);
    u64::try_from((a as u128) * (b as u128) / (c as u128)).map_err(|_| error!(CoinsError::MathOverflow))
}

fn validate_params(p: &ConfigParams) -> Result<()> {
    require!(p.ladder[0] > 0, CoinsError::BadConfig);
    for i in 1..5 {
        require!(p.ladder[i] > p.ladder[i - 1], CoinsError::BadConfig);
    }
    require!((1..=5).contains(&p.voter_level), CoinsError::BadConfig);
    require!((1..=5).contains(&p.proposer_level), CoinsError::BadConfig);
    // P3-09: a money vote must be able to last longer than its anti-snipe window, and no vote may be a blink long
    require!(p.min_vote_secs >= MIN_VOTE_SECS_FLOOR, CoinsError::BadConfig);
    require!(p.max_vote_secs >= p.min_vote_secs && p.max_vote_secs > ANTI_SNIPE_SECS, CoinsError::BadConfig);
    require!(p.max_screening_ttl > 0, CoinsError::BadConfig);
    require_keys_neq!(p.quote_mint[0], NATIVE_MINT, CoinsError::BadMint);
    require_keys_eq!(p.quote_mint[1], NATIVE_MINT, CoinsError::BadMint);
    require_keys_neq!(p.dbc_config[0], p.dbc_config[1], CoinsError::BadConfig);
    Ok(())
}

/// remaining_accounts must be [play config, real config]: each the DBC config the params name, owned by
/// the DBC program, quoting the mode's mint, with this program's fee-claimer PDA as its fee claimer.
fn check_dbc_configs(p: &ConfigParams, rem: &[AccountInfo]) -> Result<()> {
    require!(rem.len() == 2, CoinsError::BadDbcAccount);
    let fee_claimer = Pubkey::find_program_address(&[seeds::FEE_CLAIMER], &crate::ID).0;
    for i in 0..2 {
        let ai = &rem[i];
        require_keys_eq!(*ai.key, p.dbc_config[i], CoinsError::BadDbcAccount);
        require_keys_eq!(*ai.owner, dbc::ID, CoinsError::BadDbcAccount);
        let d = ai.try_borrow_data()?;
        require!(d.len() >= 72, CoinsError::BadDbcAccount);
        require!(d[..8] == dbc::accounts::PoolConfig::DISCRIMINATOR[..], CoinsError::BadDbcAccount);
        require!(d[8..40] == p.quote_mint[i].to_bytes()[..], CoinsError::BadDbcAccount);
        require!(d[40..72] == fee_claimer.to_bytes()[..], CoinsError::BadDbcAccount);
    }
    Ok(())
}

fn apply_params(c: &mut CoinsConfig, p: &ConfigParams) {
    c.screening_key = p.screening_key;
    c.keeper = p.keeper;
    c.dbc_config = p.dbc_config;
    c.quote_mint = p.quote_mint;
    c.ladder = p.ladder;
    c.voter_level = p.voter_level;
    c.proposer_level = p.proposer_level;
    c.min_vote_quorum = p.min_vote_quorum;
    c.min_vote_secs = p.min_vote_secs;
    c.max_vote_secs = p.max_vote_secs;
    c.max_screening_ttl = p.max_screening_ttl;
    c.blocking_risk_mask = p.blocking_risk_mask;
}

fn emit_config(c: &CoinsConfig) {
    emit!(CoinsConfigSet {
        admin: c.admin,
        screening_key: c.screening_key,
        keeper: c.keeper,
        dbc_config: c.dbc_config,
        quote_mint: c.quote_mint,
        ladder: c.ladder,
    });
}

fn transfer<'info>(
    token_program: AccountInfo<'info>,
    from: AccountInfo<'info>,
    mint: &InterfaceAccount<'info, Mint>,
    to: AccountInfo<'info>,
    authority: AccountInfo<'info>,
    signer: &[&[&[u8]]],
    amount: u64,
) -> Result<()> {
    token_interface::transfer_checked(
        CpiContext::new_with_signer(
            token_program.key(),
            TransferChecked { from, mint: mint.to_account_info(), to, authority },
            signer,
        ),
        amount,
        mint.decimals,
    )
}

#[program]
pub mod onair_coins {
    use super::*;

    /// One-time setup; the signer, who must be the program's upgrade authority, becomes admin.
    /// remaining_accounts: [Play DBC config, Real DBC config].
    pub fn init_config<'info>(ctx: Context<'info, InitConfig<'info>>, params: ConfigParams) -> Result<()> {
        validate_params(&params)?;
        check_dbc_configs(&params, ctx.remaining_accounts)?;
        let c = &mut ctx.accounts.config;
        c.admin = ctx.accounts.admin.key();
        apply_params(c, &params);
        c.bump = ctx.bumps.config;
        c.fee_claimer_bump = Pubkey::find_program_address(&[seeds::FEE_CLAIMER], &crate::ID).1;
        emit_config(c);
        Ok(())
    }

    /// Admin only. Existing coins keep the ladder they were registered with.
    /// remaining_accounts: [Play DBC config, Real DBC config].
    pub fn set_config<'info>(
        ctx: Context<'info, SetConfig<'info>>,
        params: ConfigParams,
        new_admin: Option<Pubkey>,
    ) -> Result<()> {
        validate_params(&params)?;
        check_dbc_configs(&params, ctx.remaining_accounts)?;
        let c = &mut ctx.accounts.config;
        apply_params(c, &params);
        if let Some(a) = new_admin {
            require!(a != Pubkey::default(), CoinsError::Unauthorized);
            c.admin = a;
        }
        emit_config(c);
        Ok(())
    }

    /// The screening swarm's verdict for a mint the creator will launch. Re-attesting replaces it
    /// until the coin is registered.
    #[allow(clippy::too_many_arguments)]
    pub fn attest_screening(
        ctx: Context<AttestScreening>,
        base_mint: Pubkey,
        creator: Pubkey,
        approved: bool,
        risk_flags: u32,
        meta_hash: [u8; 32],
        rationale_hash: [u8; 32],
        ttl_secs: i64,
        content_hash: [u8; 32],
    ) -> Result<()> {
        let cfg = &ctx.accounts.config;
        require!(ttl_secs > 0 && ttl_secs <= cfg.max_screening_ttl, CoinsError::BadConfig);
        require!(rationale_hash != [0u8; 32], CoinsError::BadConfig);
        // P3-07: an approval vouches for the metadata and image bytes, so it must carry their digest
        require!(!approved || content_hash != [0u8; 32], CoinsError::BadConfig);
        let now = Clock::get()?.unix_timestamp;
        let s = &mut ctx.accounts.screening;
        require!(!s.used, CoinsError::ScreeningUsed);
        s.base_mint = base_mint;
        s.creator = creator;
        s.approved = approved;
        s.risk_flags = risk_flags;
        s.meta_hash = meta_hash;
        s.rationale_hash = rationale_hash;
        s.content_hash = content_hash;
        s.attested_at = now;
        s.expires_at = now.checked_add(ttl_secs).ok_or(CoinsError::MathOverflow)?;
        s.bump = ctx.bumps.screening;
        emit!(ScreeningAttested {
            base_mint,
            creator,
            approved,
            risk_flags,
            meta_hash,
            rationale_hash,
            expires_at: s.expires_at,
            content_hash,
        });
        Ok(())
    }

    /// Opens the DBC pool for a screened mint (CPI initialize_virtual_pool_with_token2022 on Onair's
    /// config for the mode) and records the coin. The creator signs and pays; base_mint is a fresh
    /// keypair that also signs.
    pub fn register_coin(
        ctx: Context<RegisterCoin>,
        mode: u8,
        name: String,
        symbol: String,
        uri: String,
        content_hash: [u8; 32],
    ) -> Result<()> {
        require!(mode <= MODE_REAL, CoinsError::BadMode);
        require!(!name.is_empty() && name.len() <= 32, CoinsError::BadMetadata);
        require!(!symbol.is_empty() && symbol.len() <= 10, CoinsError::BadMetadata);
        require!(uri.len() <= 200, CoinsError::BadMetadata);
        let a = &ctx.accounts;
        let cfg = &a.config;
        require_keys_eq!(a.quote_mint.key(), cfg.quote_mint[mode as usize], CoinsError::BadMint);
        require_keys_eq!(a.dbc_config.key(), cfg.dbc_config[mode as usize], CoinsError::BadDbcAccount);

        let now = Clock::get()?.unix_timestamp;
        let s = &a.screening;
        require!(!s.used, CoinsError::ScreeningUsed);
        require!(s.approved, CoinsError::ScreeningRejected);
        require!(now < s.expires_at, CoinsError::ScreeningExpired);
        require_keys_eq!(s.creator, a.creator.key(), CoinsError::ScreeningMismatch);
        let mh = meta_hash(&name, &symbol, &uri);
        require!(s.meta_hash == mh, CoinsError::ScreeningMismatch);
        // P3-06: the screening swarm's blocking risk flags refuse the registration
        require!(s.risk_flags & cfg.blocking_risk_mask == 0, CoinsError::RiskFlagged);
        // P3-07: the content digest the creator names is the one the screening agent verified
        require!(s.content_hash == content_hash && content_hash != [0u8; 32], CoinsError::ContentMismatch);
        let symbol_kept = symbol.clone();

        dbc::cpi::initialize_virtual_pool_with_token2022(
            CpiContext::new(
                a.dbc_program.key(),
                dbc::cpi::accounts::InitializeVirtualPoolWithToken2022 {
                    config: a.dbc_config.to_account_info(),
                    pool_authority: a.pool_authority.to_account_info(),
                    creator: a.creator.to_account_info(),
                    base_mint: a.base_mint.to_account_info(),
                    quote_mint: a.quote_mint.to_account_info(),
                    pool: a.pool.to_account_info(),
                    base_vault: a.base_vault.to_account_info(),
                    quote_vault: a.quote_vault.to_account_info(),
                    payer: a.creator.to_account_info(),
                    token_quote_program: a.quote_token_program.to_account_info(),
                    token_program: a.base_token_program.to_account_info(),
                    system_program: a.system_program.to_account_info(),
                    event_authority: a.dbc_event_authority.to_account_info(),
                    program: a.dbc_program.to_account_info(),
                },
            ),
            dbc::types::InitializePoolParameters { name, symbol, uri },
        )?;

        let ladder = cfg.ladder;
        let coin_key = ctx.accounts.coin.key();
        let holder_fund = ctx.accounts.holder_fund.key();
        let creator_profile = ctx.accounts.creator_profile.key();
        ctx.accounts.screening.used = true;
        let base_mint = ctx.accounts.base_mint.key();
        let creator = ctx.accounts.creator.key();
        let quote_mint = ctx.accounts.quote_mint.key();
        let dbc_config = ctx.accounts.dbc_config.key();
        let pool = ctx.accounts.pool.key();
        let c = &mut ctx.accounts.coin;
        c.base_mint = base_mint;
        c.creator = creator;
        c.creator_profile = creator_profile;
        c.mode = mode;
        c.quote_mint = quote_mint;
        c.dbc_config = dbc_config;
        c.pool = pool;
        c.holder_fund = holder_fund;
        c.ladder = ladder;
        c.meta_hash = mh;
        c.content_hash = content_hash;
        c.symbol = symbol_kept;
        c.created_at = now;
        c.bump = ctx.bumps.coin;
        c.holder_fund_bump = ctx.bumps.holder_fund;
        emit!(CoinRegistered {
            coin: coin_key,
            base_mint,
            creator,
            mode,
            quote_mint,
            dbc_config,
            pool,
            holder_fund,
            meta_hash: mh,
            content_hash,
        });
        Ok(())
    }

    /// Gives back the holder's level (0-5) and fails if it is below `min_level`. Counts the holder's
    /// token account plus their VoteLocks on this coin passed as remaining accounts (at most 8).
    /// Other programs CPI this or read the token account and Coin.ladder with `level_for`.
    pub fn assert_holder_level<'info>(
        ctx: Context<'info, HolderLevel<'info>>,
        min_level: u8,
    ) -> Result<u8> {
        let coin_key = ctx.accounts.coin.key();
        let holder = ctx.accounts.holder.key();
        let mut total = ctx.accounts.holder_token.amount;
        let rem = ctx.remaining_accounts;
        require!(rem.len() <= MAX_LOCKS_PER_LEVEL_CHECK, CoinsError::BadLock);
        for (i, info) in rem.iter().enumerate() {
            require!(rem[..i].iter().all(|o| o.key != info.key), CoinsError::BadLock);
            let lock: Account<VoteLock> = Account::try_from(info)?;
            require_keys_eq!(lock.voter, holder, CoinsError::BadLock);
            require_keys_eq!(lock.coin, coin_key, CoinsError::BadLock);
            total = add(total, lock.amount)?;
        }
        let lvl = level_for(total, &ctx.accounts.coin.ladder);
        require!(lvl >= min_level, CoinsError::LevelTooLow);
        Ok(lvl)
    }

    /// Opens a holder vote. The coin's creator or the keeper may open any action; a holder at the
    /// proposer level (Producer) may open Signal and SpawnMarket votes.
    pub fn create_vote(
        ctx: Context<CreateVote>,
        vote_action: u8,
        target: Pubkey,
        amount: u64,
        param: u64,
        question_hash: [u8; 32],
        duration_secs: i64,
    ) -> Result<()> {
        let cfg = &ctx.accounts.config;
        let coin = &ctx.accounts.coin;
        let proposer = ctx.accounts.proposer.key();
        require!(vote_action <= action::MAX, CoinsError::BadAction);
        require!(
            duration_secs >= cfg.min_vote_secs && duration_secs <= cfg.max_vote_secs,
            CoinsError::BadDuration
        );
        let privileged = proposer == coin.creator || proposer == cfg.keeper;
        if !privileged {
            require!(
                vote_action == action::SIGNAL || vote_action == action::SPAWN_MARKET,
                CoinsError::Unauthorized
            );
            let t = ctx.accounts.proposer_token.as_ref().ok_or(CoinsError::Unauthorized)?;
            require_keys_eq!(t.owner, proposer, CoinsError::BadTokenAccount);
            require_keys_eq!(t.mint, coin.base_mint, CoinsError::BadTokenAccount);
            require!(level_for(t.amount, &coin.ladder) >= cfg.proposer_level, CoinsError::LevelTooLow);
        }
        match vote_action {
            action::HOLDER_FUND_SPEND | action::HOLDER_BASE_SPEND => {
                require!(amount > 0 && target != Pubkey::default(), CoinsError::BadAction);
                // A spend above the weekly cap could pass and then never be payable (fund_spend: SpendCap).
                let inflow = if vote_action == action::HOLDER_FUND_SPEND { coin.holder_fund_in } else { coin.holder_base_in };
                let cap = mul_div(inflow, FUND_SPEND_PERIOD_BPS, BPS)?;
                require!(amount <= cap, CoinsError::SpendCap);
            }
            action::RELEASE_MILESTONE => {
                require!(param < MAX_MILESTONES as u64 && target != Pubkey::default(), CoinsError::BadAction)
            }
            _ => {}
        }
        let now = Clock::get()?.unix_timestamp;
        // P3-04: the floors count the circulating supply, not the unsold curve tokens the DBC pool still holds
        let circulating = circulating_supply(
            &ctx.accounts.coin,
            ctx.accounts.base_mint.supply,
            ctx.accounts.base_vault.amount,
            &ctx.accounts.damm_vault,
        )?;
        let vote_key = ctx.accounts.vote.key();
        let coin_key = ctx.accounts.coin.key();
        if vote_action == action::RELEASE_MILESTONE {
            // P3-03: one pending milestone vote per fund, opened only once the fund is funded and its deadline passed
            let f = ctx.accounts.fund.as_mut().ok_or(CoinsError::BadAction)?;
            require_keys_eq!(f.key(), target, CoinsError::BadAction);
            require_keys_eq!(f.coin, coin_key, CoinsError::BadAction);
            require!(f.status == fund_status::RAISING, CoinsError::FundClosed);
            require!(now >= f.deadline && f.raised >= f.goal, CoinsError::FundNotFunded);
            require!(now >= f.last_release_at, CoinsError::VoteTooEarly);
            require!(param == f.next_milestone as u64, CoinsError::MilestoneOrder);
            require!(f.pending_vote == Pubkey::default(), CoinsError::PendingVote);
            f.pending_vote = vote_key;
        }
        let id = ctx.accounts.coin.next_vote;
        ctx.accounts.coin.next_vote = add(id, 1)?;
        let v = &mut ctx.accounts.vote;
        v.coin = coin_key;
        v.id = id;
        v.proposer = proposer;
        v.action = vote_action;
        v.target = target;
        v.amount = amount;
        v.param = param;
        v.question_hash = question_hash;
        v.starts_at = now;
        v.ends_at = now.checked_add(duration_secs).ok_or(CoinsError::MathOverflow)?;
        v.status = vote_status::OPEN;
        v.bump = ctx.bumps.vote;
        v.escrow_bump = ctx.bumps.escrow;
        if matches!(
            vote_action,
            action::HOLDER_FUND_SPEND | action::HOLDER_BASE_SPEND | action::RELEASE_MILESTONE
        ) {
            // never 0: a zero floor would read as "not a money vote"
            v.quorum_floor = mul_div(circulating, MONEY_VOTE_QUORUM_BPS, BPS)?.max(1);
            v.payee_floor = mul_div(circulating, CREATOR_PAYEE_QUORUM_BPS, BPS)?.max(1);
            v.veto_floor = mul_div(circulating, VETO_BPS, BPS)?.max(1);
        }
        emit!(VoteCreated {
            coin: coin_key,
            vote: vote_key,
            id,
            proposer,
            action: vote_action,
            target,
            amount,
            param,
            question_hash,
            ends_at: v.ends_at,
        });
        Ok(())
    }

    /// Lock `amount` tokens on `option` until the vote ends. The voter needs the voter level counting
    /// what they hold and what they already locked here. More can be added to the same option.
    pub fn cast_vote(ctx: Context<CastVote>, option: u8, amount: u64) -> Result<()> {
        require!(option < 2, CoinsError::BadOption);
        require!(amount > 0, CoinsError::ZeroAmount);
        let now = Clock::get()?.unix_timestamp;
        let v = &ctx.accounts.vote;
        require!(v.status == vote_status::OPEN && now < v.ends_at, CoinsError::VoteClosed);
        let lock = &ctx.accounts.lock;
        let fresh = lock.voter == Pubkey::default();
        if !fresh {
            require!(lock.option == option, CoinsError::LockMismatch);
        }
        let held = add(ctx.accounts.voter_token.amount, lock.amount)?;
        require!(
            level_for(held, &ctx.accounts.coin.ladder) >= ctx.accounts.config.voter_level,
            CoinsError::LevelTooLow
        );
        transfer(
            ctx.accounts.base_token_program.to_account_info(),
            ctx.accounts.voter_token.to_account_info(),
            &ctx.accounts.base_mint,
            ctx.accounts.escrow.to_account_info(),
            ctx.accounts.voter.to_account_info(),
            &[],
            amount,
        )?;
        let vote_key = ctx.accounts.vote.key();
        let coin_key = ctx.accounts.coin.key();
        let voter = ctx.accounts.voter.key();
        let coin_creator = ctx.accounts.coin.creator;
        let quorum = ctx.accounts.config.min_vote_quorum;
        let v = &mut ctx.accounts.vote;
        let money = v.quorum_floor > 0;
        // the proposer of a money-moving vote and the coin's creator wallet cannot count their own tokens toward it
        // (they stay locked). Best effort: a second wallet still votes freely, so the real protection is the payee bar,
        // the timelock and the holder veto (P3-01), not this exclusion.
        let own = money && (voter == v.proposer || voter == coin_creator);
        let before = vote_passes(v, quorum);
        if !own {
            v.tally[option as usize] = add(v.tally[option as usize], amount)?;
        }
        // P3-08: a vote inside the last ANTI_SNIPE_SECS of a money vote that flips its outcome pushes the end out so
        // the other side can answer; either side, at most MAX_SNIPE_EXTENSIONS times (a vote that only piles onto
        // the side that was already winning, or arrives earlier, extends nothing).
        if money
            && now >= v.ends_at.saturating_sub(ANTI_SNIPE_SECS)
            && v.extensions < MAX_SNIPE_EXTENSIONS
            && before != vote_passes(v, quorum)
            && now.checked_add(ANTI_SNIPE_SECS).ok_or(CoinsError::MathOverflow)? > v.ends_at
        {
            v.ends_at = now.checked_add(ANTI_SNIPE_SECS).ok_or(CoinsError::MathOverflow)?;
            v.extensions += 1;
            emit!(VoteExtended { vote: vote_key, ends_at: v.ends_at, extensions: v.extensions });
        }
        let ends_at = v.ends_at;
        let tally = v.tally;
        if fresh {
            v.voters = v.voters.checked_add(1).ok_or(CoinsError::MathOverflow)?;
        }
        let l = &mut ctx.accounts.lock;
        if fresh {
            l.vote = vote_key;
            l.coin = coin_key;
            l.voter = voter;
            l.option = option;
            l.bump = ctx.bumps.lock;
        }
        // the vote may be extended later: unlock waits for the vote's current end
        l.unlocks_at = ends_at;
        l.amount = add(l.amount, amount)?;
        let locked_total = l.amount;
        emit!(CoinVoteCast { vote: vote_key, voter, option, amount, locked_total, tally });
        Ok(())
    }

    /// After the vote ends, sends the locked tokens back and closes the lock (rent back to the voter).
    pub fn unlock(ctx: Context<Unlock>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let l = &ctx.accounts.lock;
        // the vote may have been extended after this lock was made: wait for its current end
        require!(now >= l.unlocks_at.max(ctx.accounts.vote.ends_at), CoinsError::StillLocked);
        let amount = l.amount;
        let v = &ctx.accounts.vote;
        let coin_key = v.coin;
        let id = v.id.to_le_bytes();
        let bump = [v.bump];
        let signer: &[&[u8]] = &[seeds::VOTE, coin_key.as_ref(), &id, &bump];
        transfer(
            ctx.accounts.base_token_program.to_account_info(),
            ctx.accounts.escrow.to_account_info(),
            &ctx.accounts.base_mint,
            ctx.accounts.voter_token.to_account_info(),
            ctx.accounts.vote.to_account_info(),
            &[signer],
            amount,
        )?;
        emit!(VoteUnlocked { vote: ctx.accounts.vote.key(), voter: ctx.accounts.voter.key(), amount });
        Ok(())
    }

    /// Settles a vote once it has ended: passed when option 0 has more tokens than option 1 and the
    /// total meets the quorum. Anyone may call; the keeper acts on the event.
    pub fn execute_vote(ctx: Context<ExecuteVote>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let quorum = ctx.accounts.config.min_vote_quorum;
        let vote_key = ctx.accounts.vote.key();
        // NF-7: a money vote's floors rise to the live circulating supply at settlement (never fall below the
        // creation snapshot), so tokens that entered circulation during the vote cannot dilute the bars.
        let circulating = circulating_supply(
            &ctx.accounts.coin,
            ctx.accounts.base_mint.supply,
            ctx.accounts.base_vault.amount,
            &ctx.accounts.damm_vault,
        )?;
        let v = &mut ctx.accounts.vote;
        require!(v.status == vote_status::OPEN, CoinsError::VoteClosed);
        require!(now >= v.ends_at, CoinsError::VoteOpen);
        if v.quorum_floor > 0 {
            v.quorum_floor = v.quorum_floor.max(mul_div(circulating, MONEY_VOTE_QUORUM_BPS, BPS)?);
            v.payee_floor = v.payee_floor.max(mul_div(circulating, CREATOR_PAYEE_QUORUM_BPS, BPS)?);
            v.veto_floor = v.veto_floor.max(mul_div(circulating, VETO_BPS, BPS)?);
        }
        let mut passed = vote_passes(v, quorum);
        // R3-5: vetoes staked while the vote was open (double weight) decide here, before the result is a settled fact
        // anyone can buy a veto against
        let vetoed = passed && v.veto_staked > 0 && veto_cancels(v);
        if vetoed {
            passed = false;
            v.status = vote_status::VETOED;
            v.consumed = true;
            emit!(VoteVetoed { coin: v.coin, vote: vote_key, vetoer: v.last_vetoer, vetoer_amount: v.veto_staked });
        } else {
            v.status = if passed { vote_status::PASSED } else { vote_status::FAILED };
        }
        if passed {
            v.passed_at = now;
        }
        emit!(VoteExecuted {
            coin: v.coin,
            vote: vote_key,
            id: v.id,
            action: v.action,
            target: v.target,
            amount: v.amount,
            param: v.param,
            question_hash: v.question_hash,
            passed,
            tally: v.tally,
        });
        Ok(())
    }

    /// The coin's creator opens a fund: `goal` quote tokens by `deadline`, released in 1-4 milestones
    /// whose bps sum to 10,000.
    pub fn create_fund(
        ctx: Context<CreateFund>,
        goal: u64,
        deadline: i64,
        milestones_bps: Vec<u16>,
        title_hash: [u8; 32],
    ) -> Result<()> {
        require!(goal > 0, CoinsError::ZeroAmount);
        let n = milestones_bps.len();
        require!((1..=MAX_MILESTONES).contains(&n), CoinsError::BadMilestones);
        require!(milestones_bps.iter().all(|b| *b > 0), CoinsError::BadMilestones);
        require!(milestones_bps.iter().map(|b| *b as u64).sum::<u64>() == BPS, CoinsError::BadMilestones);
        let now = Clock::get()?.unix_timestamp;
        require!(deadline > now && deadline <= now + MAX_FUND_SECS, CoinsError::BadDeadline);
        let mut ms = [0u16; 4];
        ms[..n].copy_from_slice(&milestones_bps);
        let coin_key = ctx.accounts.coin.key();
        let fund_key = ctx.accounts.fund.key();
        let id = ctx.accounts.coin.next_fund;
        ctx.accounts.coin.next_fund = add(id, 1)?;
        let quote_mint = ctx.accounts.coin.quote_mint;
        let creator = ctx.accounts.creator.key();
        let f = &mut ctx.accounts.fund;
        f.coin = coin_key;
        f.id = id;
        f.creator = creator;
        f.quote_mint = quote_mint;
        f.title_hash = title_hash;
        f.goal = goal;
        f.deadline = deadline;
        f.milestones_bps = ms;
        f.milestone_count = n as u8;
        f.status = fund_status::RAISING;
        f.bump = ctx.bumps.fund;
        f.vault_bump = ctx.bumps.vault;
        f.last_release_at = deadline;
        emit!(FundCreated {
            coin: coin_key,
            fund: fund_key,
            id,
            creator,
            goal,
            deadline,
            milestones_bps: ms,
            milestone_count: n as u8,
            title_hash,
        });
        Ok(())
    }

    /// Back a fund before its deadline. Contributions above the goal are accepted.
    pub fn contribute(ctx: Context<Contribute>, amount: u64) -> Result<()> {
        require!(amount > 0, CoinsError::ZeroAmount);
        let now = Clock::get()?.unix_timestamp;
        let f = &ctx.accounts.fund;
        require!(f.status == fund_status::RAISING && now < f.deadline, CoinsError::FundClosed);
        // a backer wallet whose token account the creator can spend from is the creator's own money
        require!(
            ctx.accounts.source.delegate != anchor_lang::solana_program::program_option::COption::Some(f.creator),
            CoinsError::CreatorDelegated
        );
        transfer(
            ctx.accounts.quote_token_program.to_account_info(),
            ctx.accounts.source.to_account_info(),
            &ctx.accounts.quote_mint,
            ctx.accounts.vault.to_account_info(),
            ctx.accounts.backer.to_account_info(),
            &[],
            amount,
        )?;
        let fund_key = ctx.accounts.fund.key();
        let backer = ctx.accounts.backer.key();
        let c = &mut ctx.accounts.contribution;
        let fresh = c.backer == Pubkey::default();
        if fresh {
            c.fund = fund_key;
            c.backer = backer;
            c.bump = ctx.bumps.contribution;
        }
        c.amount = add(c.amount, amount)?;
        let backer_total = c.amount;
        let f = &mut ctx.accounts.fund;
        f.raised = add(f.raised, amount)?;
        if backer == f.creator {
            f.creator_raised = add(f.creator_raised, amount)?;
        }
        if fresh {
            f.backers = f.backers.checked_add(1).ok_or(CoinsError::MathOverflow)?;
        }
        emit!(Contributed { fund: fund_key, backer, amount, backer_total, raised: f.raised, backers: f.backers });
        Ok(())
    }

    /// Backers weigh in on the fund's next milestone (P3-01), by contribution amount. Only once the fund is funded and
    /// closed; the creator's own wallet cannot vote; a backer may change their mind until the milestone is released.
    pub fn vote_milestone(ctx: Context<VoteMilestone>, approve: bool) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let backer = ctx.accounts.backer.key();
        let fund_key = ctx.accounts.fund.key();
        let f = &mut ctx.accounts.fund;
        require!(f.status == fund_status::RAISING, CoinsError::FundClosed);
        require!(now >= f.deadline && f.raised >= f.goal, CoinsError::FundNotFunded);
        require_keys_neq!(backer, f.creator, CoinsError::CreatorCannotBackerVote);
        let c = &mut ctx.accounts.contribution;
        let marker = f.next_milestone + 1;
        let weight = c.amount;
        if c.voted_milestone == marker {
            if c.voted_yes {
                f.backer_yes = sub(f.backer_yes, weight)?;
            } else {
                f.backer_no = sub(f.backer_no, weight)?;
            }
        }
        if approve {
            f.backer_yes = add(f.backer_yes, weight)?;
        } else {
            f.backer_no = add(f.backer_no, weight)?;
        }
        c.voted_milestone = marker;
        c.voted_yes = approve;
        emit!(MilestoneBackerVote {
            fund: fund_key,
            backer,
            milestone: f.next_milestone,
            approve,
            weight,
            backer_yes: f.backer_yes,
            backer_no: f.backer_no,
        });
        Ok(())
    }

    /// Settles the next milestone with its executed holder vote (the fund's pending vote). Passed AND approved by
    /// backers holding at least half of the outside money raised: pays that milestone's share of what was raised to
    /// the creator. Failed: starts the failure grace clock (the fund fails after FAIL_GRACE_SECS unless a passing vote
    /// releases the milestone first; `refund` applies it), and the second failed vote fails the fund at once. A passed
    /// vote the backers have not approved waits (error) for BACKER_WINDOW_SECS, then counts as failed.
    /// Anyone may call; the payout only goes to the creator's own token account.
    pub fn release_milestone(ctx: Context<ReleaseMilestone>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let fund_key = ctx.accounts.fund.key();
        let vote_key = ctx.accounts.vote.key();
        {
            let f = &ctx.accounts.fund;
            let v = &ctx.accounts.vote;
            require!(f.status == fund_status::RAISING, CoinsError::FundClosed);
            require!(now >= f.deadline && f.raised >= f.goal, CoinsError::FundNotFunded);
            require!(v.action == action::RELEASE_MILESTONE, CoinsError::WrongVote);
            require_keys_eq!(v.coin, f.coin, CoinsError::WrongVote);
            require_keys_eq!(v.target, fund_key, CoinsError::WrongVote);
            require!(!v.consumed, CoinsError::VoteConsumed);
            require!(v.param == f.next_milestone as u64, CoinsError::MilestoneOrder);
            require!(v.status != vote_status::OPEN, CoinsError::VoteNotExecuted);
            // holders vote after the fund closed and after the previous release, never before
            require!(v.starts_at >= f.last_release_at, CoinsError::VoteTooEarly);
            // P3-03: only the fund's one pending vote can settle it
            require_keys_eq!(f.pending_vote, vote_key, CoinsError::WrongVote);
        }
        let mut passed = ctx.accounts.vote.status == vote_status::PASSED;
        if passed {
            // P3-01: backers (their contribution weight) must approve, on top of the holder vote; the creator's own
            // money does not count either way
            let f = &ctx.accounts.fund;
            let outside = sub(f.raised, f.creator_raised)?;
            let approved = (f.backer_yes as u128) * (BPS as u128) >= (outside as u128) * (BACKER_APPROVAL_BPS as u128);
            if !approved {
                let waited = now >= ctx.accounts.vote.passed_at.saturating_add(BACKER_WINDOW_SECS);
                require!(waited, CoinsError::BackerApproval);
                passed = false;
            }
        }
        ctx.accounts.vote.consumed = true;
        if !passed {
            // audit r2: do not fail the fund on the spot (anyone may settle, and a passing vote for the same
            // milestone may exist); start the grace clock that `refund` checks. P3-03: the second consecutive failed
            // vote fails the fund immediately.
            let f = &mut ctx.accounts.fund;
            f.pending_vote = Pubkey::default();
            f.fail_count = f.fail_count.saturating_add(1);
            if f.fail_marked_at == 0 {
                f.fail_marked_at = now;
            }
            if f.fail_count >= 2 {
                f.status = fund_status::FAILED;
                f.refund_base = sub(f.raised, f.released)?;
                emit!(FundFailed { fund: fund_key, reason: 3, refund_base: f.refund_base });
            }
            return Ok(());
        }
        let f = &ctx.accounts.fund;
        let idx = f.next_milestone;
        let last = idx + 1 == f.milestone_count;
        let amount = if last {
            sub(f.raised, f.released)?
        } else {
            mul_div(f.raised, f.milestones_bps[idx as usize] as u64, BPS)?
        };
        let coin = f.coin;
        let id = f.id.to_le_bytes();
        let bump = [f.bump];
        let signer: &[&[u8]] = &[seeds::FUND, coin.as_ref(), &id, &bump];
        transfer(
            ctx.accounts.quote_token_program.to_account_info(),
            ctx.accounts.vault.to_account_info(),
            &ctx.accounts.quote_mint,
            ctx.accounts.creator_token.to_account_info(),
            ctx.accounts.fund.to_account_info(),
            &[signer],
            amount,
        )?;
        let f = &mut ctx.accounts.fund;
        f.released = add(f.released, amount)?;
        f.next_milestone = idx + 1;
        f.last_release_at = now;
        f.fail_marked_at = 0;
        f.fail_count = 0;
        f.pending_vote = Pubkey::default();
        f.backer_yes = 0;
        f.backer_no = 0;
        if last {
            f.status = fund_status::DONE;
        }
        emit!(MilestoneReleased {
            fund: fund_key,
            vote: vote_key,
            index: idx,
            amount,
            released: f.released,
            done: last,
        });
        Ok(())
    }

    /// Pro-rata refund of what was not released, once the fund failed or missed its goal by the
    /// deadline. Closes the contribution (rent back to the backer).
    pub fn refund(ctx: Context<Refund>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let fund_key = ctx.accounts.fund.key();
        {
            let f = &mut ctx.accounts.fund;
            if f.status == fund_status::RAISING && now >= f.deadline && f.raised < f.goal {
                f.status = fund_status::FAILED;
                f.refund_base = sub(f.raised, f.released)?;
                emit!(FundFailed { fund: fund_key, reason: 0, refund_base: f.refund_base });
            } else if f.status == fund_status::RAISING
                && f.raised >= f.goal
                && f.fail_marked_at > 0
                && now >= f.fail_marked_at.saturating_add(FAIL_GRACE_SECS)
            {
                // a holder vote failed this milestone and no passing vote released it within the grace
                f.status = fund_status::FAILED;
                f.refund_base = sub(f.raised, f.released)?;
                emit!(FundFailed { fund: fund_key, reason: 1, refund_base: f.refund_base });
            } else if f.status == fund_status::RAISING
                && f.raised >= f.goal
                && now >= f.last_release_at.saturating_add(FUND_STALL_SECS)
            {
                // funded, but no holder-approved release within the stall window: backers take back the rest
                f.status = fund_status::FAILED;
                f.refund_base = sub(f.raised, f.released)?;
                emit!(FundFailed { fund: fund_key, reason: 2, refund_base: f.refund_base });
            }
            require!(f.status == fund_status::FAILED, CoinsError::NotRefundable);
        }
        let f = &ctx.accounts.fund;
        let contributed = ctx.accounts.contribution.amount;
        let amount = mul_div(contributed, f.refund_base, f.raised)?;
        if amount > 0 {
            let coin = f.coin;
            let id = f.id.to_le_bytes();
            let bump = [f.bump];
            let signer: &[&[u8]] = &[seeds::FUND, coin.as_ref(), &id, &bump];
            transfer(
                ctx.accounts.quote_token_program.to_account_info(),
                ctx.accounts.vault.to_account_info(),
                &ctx.accounts.quote_mint,
                ctx.accounts.backer_token.to_account_info(),
                ctx.accounts.fund.to_account_info(),
                &[signer],
                amount,
            )?;
        }
        emit!(Refunded { fund: fund_key, backer: ctx.accounts.backer.key(), contributed, amount });
        Ok(())
    }

    /// Anyone adds quote tokens to a coin's holder fund (the coin's share of call fees, LP fees the
    /// keeper claimed from the graduated pool).
    pub fn deposit_holder_fees(ctx: Context<DepositHolderFees>, amount: u64) -> Result<()> {
        require!(amount > 0, CoinsError::ZeroAmount);
        transfer(
            ctx.accounts.quote_token_program.to_account_info(),
            ctx.accounts.source.to_account_info(),
            &ctx.accounts.quote_mint,
            ctx.accounts.holder_fund.to_account_info(),
            ctx.accounts.depositor.to_account_info(),
            &[],
            amount,
        )?;
        let coin_key = ctx.accounts.coin.key();
        let from = ctx.accounts.depositor.key();
        let c = &mut ctx.accounts.coin;
        c.holder_fund_in = add(c.holder_fund_in, amount)?;
        emit!(HolderFundDeposited { coin: coin_key, from, amount, source: 0, total_in: c.holder_fund_in });
        Ok(())
    }

    /// Claims the pool's partner trading fees from DBC into the holder fund. Onair's DBC configs set
    /// this program's fee-claimer PDA as fee_claimer. Anyone may call.
    pub fn claim_pool_fees(ctx: Context<ClaimPoolFees>, max_base: u64, max_quote: u64) -> Result<()> {
        let before = ctx.accounts.holder_fund.amount;
        let base_before = ctx.accounts.holder_base.amount;
        let bump = [ctx.accounts.config.fee_claimer_bump];
        let signer: &[&[u8]] = &[seeds::FEE_CLAIMER, &bump];
        let a = &ctx.accounts;
        dbc::cpi::claim_trading_fee(
            CpiContext::new_with_signer(
                a.dbc_program.key(),
                dbc::cpi::accounts::ClaimTradingFee {
                    pool_authority: a.pool_authority.to_account_info(),
                    config: a.dbc_config.to_account_info(),
                    pool: a.pool.to_account_info(),
                    token_a_account: a.holder_base.to_account_info(),
                    token_b_account: a.holder_fund.to_account_info(),
                    base_vault: a.base_vault.to_account_info(),
                    quote_vault: a.quote_vault.to_account_info(),
                    base_mint: a.base_mint.to_account_info(),
                    quote_mint: a.quote_mint.to_account_info(),
                    fee_claimer: a.fee_claimer.to_account_info(),
                    token_base_program: a.base_token_program.to_account_info(),
                    token_quote_program: a.quote_token_program.to_account_info(),
                    event_authority: a.dbc_event_authority.to_account_info(),
                    program: a.dbc_program.to_account_info(),
                },
                &[signer],
            ),
            max_base,
            max_quote,
        )?;
        ctx.accounts.holder_fund.reload()?;
        ctx.accounts.holder_base.reload()?;
        let got = sub(ctx.accounts.holder_fund.amount, before)?;
        let got_base = sub(ctx.accounts.holder_base.amount, base_before)?;
        let coin_key = ctx.accounts.coin.key();
        let from = ctx.accounts.pool.key();
        let c = &mut ctx.accounts.coin;
        c.holder_fund_in = add(c.holder_fund_in, got)?;
        c.holder_base_in = add(c.holder_base_in, got_base)?;
        emit!(HolderFundDeposited { coin: coin_key, from, amount: got, source: 1, total_in: c.holder_fund_in });
        Ok(())
    }

    /// Claims the pool's partner surplus quote tokens (after migration) from DBC into the holder fund.
    /// Signed by this program's fee-claimer PDA. Anyone may call.
    pub fn claim_partner_surplus(ctx: Context<ClaimPartnerFunds>) -> Result<()> {
        let before = ctx.accounts.holder_fund.amount;
        let bump = [ctx.accounts.config.fee_claimer_bump];
        let signer: &[&[u8]] = &[seeds::FEE_CLAIMER, &bump];
        let a = &ctx.accounts;
        dbc::cpi::partner_withdraw_surplus(CpiContext::new_with_signer(
            a.dbc_program.key(),
            dbc::cpi::accounts::PartnerWithdrawSurplus {
                pool_authority: a.pool_authority.to_account_info(),
                config: a.dbc_config.to_account_info(),
                virtual_pool: a.pool.to_account_info(),
                token_quote_account: a.holder_fund.to_account_info(),
                quote_vault: a.quote_vault.to_account_info(),
                quote_mint: a.quote_mint.to_account_info(),
                fee_claimer: a.fee_claimer.to_account_info(),
                token_quote_program: a.quote_token_program.to_account_info(),
                event_authority: a.dbc_event_authority.to_account_info(),
                program: a.dbc_program.to_account_info(),
            },
            &[signer],
        ))?;
        book_claimed(ctx, before, 2)
    }

    /// Claims the partner's migration fee from DBC into the holder fund (withdraw_migration_fee, flag 0).
    /// Signed by this program's fee-claimer PDA. Anyone may call.
    pub fn claim_migration_fee(ctx: Context<ClaimPartnerFunds>) -> Result<()> {
        let before = ctx.accounts.holder_fund.amount;
        let bump = [ctx.accounts.config.fee_claimer_bump];
        let signer: &[&[u8]] = &[seeds::FEE_CLAIMER, &bump];
        let a = &ctx.accounts;
        dbc::cpi::withdraw_migration_fee(
            CpiContext::new_with_signer(
                a.dbc_program.key(),
                dbc::cpi::accounts::WithdrawMigrationFee {
                    pool_authority: a.pool_authority.to_account_info(),
                    config: a.dbc_config.to_account_info(),
                    virtual_pool: a.pool.to_account_info(),
                    token_quote_account: a.holder_fund.to_account_info(),
                    quote_vault: a.quote_vault.to_account_info(),
                    quote_mint: a.quote_mint.to_account_info(),
                    sender: a.fee_claimer.to_account_info(),
                    token_quote_program: a.quote_token_program.to_account_info(),
                    event_authority: a.dbc_event_authority.to_account_info(),
                    program: a.dbc_program.to_account_info(),
                },
                &[signer],
            ),
            0,
        )?;
        book_claimed(ctx, before, 3)
    }

    /// Claims the partner's pool-creation fee (SOL lamports the creator paid when opening the pool, partner share) from
    /// the DBC pool, signed by this program's fee-claimer PDA (P3-02). Real coins (wrapped SOL quote): into the holder
    /// fund, synced and booked. Play coins (PTS quote, no SOL fund): back to the coin creator's wallet, who paid it.
    /// Anyone may call; the receiver is pinned.
    pub fn claim_partner_pool_creation_fee(ctx: Context<ClaimPoolCreationFee>) -> Result<()> {
        let to_fund = ctx.accounts.coin.mode == MODE_REAL;
        let receiver = if to_fund {
            ctx.accounts.holder_fund.to_account_info()
        } else {
            ctx.accounts.creator_wallet.to_account_info()
        };
        let before_lamports = receiver.lamports();
        let bump = [ctx.accounts.config.fee_claimer_bump];
        let signer: &[&[u8]] = &[seeds::FEE_CLAIMER, &bump];
        let a = &ctx.accounts;
        dbc::cpi::claim_partner_pool_creation_fee(CpiContext::new_with_signer(
            a.dbc_program.key(),
            dbc::cpi::accounts::ClaimPartnerPoolCreationFee {
                config: a.dbc_config.to_account_info(),
                pool: a.pool.to_account_info(),
                fee_claimer: a.fee_claimer.to_account_info(),
                fee_receiver: receiver.clone(),
                event_authority: a.dbc_event_authority.to_account_info(),
                program: a.dbc_program.to_account_info(),
            },
            &[signer],
        ))?;
        let amount = sub(receiver.lamports(), before_lamports)?;
        let coin_key = ctx.accounts.coin.key();
        let pool = ctx.accounts.pool.key();
        let receiver_key = receiver.key();
        if to_fund {
            // the lamports landed on a wrapped-SOL token account: sync its token balance, then book it
            let before = ctx.accounts.holder_fund.amount;
            token_interface::sync_native(CpiContext::new(
                ctx.accounts.quote_token_program.key(),
                token_interface::SyncNative { account: ctx.accounts.holder_fund.to_account_info() },
            ))?;
            ctx.accounts.holder_fund.reload()?;
            let got = sub(ctx.accounts.holder_fund.amount, before)?;
            let c = &mut ctx.accounts.coin;
            c.holder_fund_in = add(c.holder_fund_in, got)?;
            emit!(HolderFundDeposited { coin: coin_key, from: pool, amount: got, source: 4, total_in: c.holder_fund_in });
        }
        emit!(PoolCreationFeeClaimed { coin: coin_key, pool, receiver: receiver_key, amount, to_holder_fund: to_fund });
        Ok(())
    }

    /// Claims the swap fees the fee-claimer PDA's DAMM v2 position earned after the pool migrated (P3-02), signed by
    /// this program's fee-claimer PDA, into holder_base (base side) and holder_fund (quote side). The pool must trade
    /// exactly this coin's base and quote mints. Anyone may call; the destinations are pinned. (The coin creator's own
    /// position is theirs to claim on DAMM v2.)
    pub fn claim_position_fee(ctx: Context<ClaimPositionFee>) -> Result<()> {
        let a = &ctx.accounts;
        let (ma, mb) = (a.token_a_mint.key(), a.token_b_mint.key());
        let (base, quote) = (a.coin.base_mint, a.coin.quote_mint);
        let a_is_base = ma == base && mb == quote;
        require!(a_is_base || (ma == quote && mb == base), CoinsError::BadDammAccount);
        // token_a/b order follows the DAMM pool: map our two token accounts and programs onto it
        let (acct_a, acct_b, prog_a, prog_b) = if a_is_base {
            (a.holder_base.to_account_info(), a.holder_fund.to_account_info(), a.base_token_program.to_account_info(), a.quote_token_program.to_account_info())
        } else {
            (a.holder_fund.to_account_info(), a.holder_base.to_account_info(), a.quote_token_program.to_account_info(), a.base_token_program.to_account_info())
        };
        let (vault_a, vault_b) = (a.token_a_vault.to_account_info(), a.token_b_vault.to_account_info());
        let base_before = a.holder_base.amount;
        let fund_before = a.holder_fund.amount;
        let metas = vec![
            AccountMeta::new_readonly(a.damm_pool_authority.key(), false),
            AccountMeta::new_readonly(a.damm_pool.key(), false),
            AccountMeta::new(a.position.key(), false),
            AccountMeta::new(acct_a.key(), false),
            AccountMeta::new(acct_b.key(), false),
            AccountMeta::new(vault_a.key(), false),
            AccountMeta::new(vault_b.key(), false),
            AccountMeta::new_readonly(ma, false),
            AccountMeta::new_readonly(mb, false),
            AccountMeta::new_readonly(a.position_nft_account.key(), false),
            AccountMeta::new_readonly(a.fee_claimer.key(), true),
            AccountMeta::new_readonly(prog_a.key(), false),
            AccountMeta::new_readonly(prog_b.key(), false),
            AccountMeta::new_readonly(a.damm_event_authority.key(), false),
            AccountMeta::new_readonly(DAMM_V2_ID, false),
        ];
        let infos = [
            a.damm_pool_authority.to_account_info(),
            a.damm_pool.to_account_info(),
            a.position.to_account_info(),
            acct_a,
            acct_b,
            vault_a,
            vault_b,
            a.token_a_mint.to_account_info(),
            a.token_b_mint.to_account_info(),
            a.position_nft_account.to_account_info(),
            a.fee_claimer.to_account_info(),
            prog_a,
            prog_b,
            a.damm_event_authority.to_account_info(),
            a.damm_program.to_account_info(),
        ];
        let ix = anchor_lang::solana_program::instruction::Instruction {
            program_id: DAMM_V2_ID,
            accounts: metas,
            data: DAMM_CLAIM_POSITION_FEE_DISC.to_vec(),
        };
        let bump = [a.config.fee_claimer_bump];
        let signer: &[&[u8]] = &[seeds::FEE_CLAIMER, &bump];
        anchor_lang::solana_program::program::invoke_signed(&ix, &infos, &[signer])?;
        ctx.accounts.holder_base.reload()?;
        ctx.accounts.holder_fund.reload()?;
        let got_base = sub(ctx.accounts.holder_base.amount, base_before)?;
        let got_quote = sub(ctx.accounts.holder_fund.amount, fund_before)?;
        let coin_key = ctx.accounts.coin.key();
        let pool = ctx.accounts.damm_pool.key();
        let position = ctx.accounts.position.key();
        let c = &mut ctx.accounts.coin;
        c.holder_fund_in = add(c.holder_fund_in, got_quote)?;
        c.holder_base_in = add(c.holder_base_in, got_base)?;
        emit!(HolderFundDeposited { coin: coin_key, from: pool, amount: got_quote, source: 4, total_in: c.holder_fund_in });
        emit!(PositionFeesClaimed { coin: coin_key, pool, position, base_amount: got_base, quote_amount: got_quote });
        Ok(())
    }

    /// Pays a passed HolderBaseSpend vote: `vote.amount` base tokens (any base-side DBC fees) from the
    /// holder base account to `vote.target`. P3-04: at most 25% of what holder_base ever took in per 7 days.
    /// P3-01: a payee that no earlier spend vote paid (and any creator or proposer payee) needs the payee bar and
    /// waits PAYEE_TIMELOCK_SECS after the vote passed, during which a 1% holder may veto it.
    pub fn holder_base_spend(ctx: Context<HolderBaseSpend>) -> Result<()> {
        let coin_key = ctx.accounts.coin.key();
        let vote_key = ctx.accounts.vote.key();
        let destination = ctx.accounts.destination.key();
        let owner = ctx.accounts.destination.owner;
        let now = Clock::get()?.unix_timestamp;
        {
            let v = &ctx.accounts.vote;
            require!(v.action == action::HOLDER_BASE_SPEND, CoinsError::WrongVote);
            require_keys_eq!(v.coin, coin_key, CoinsError::WrongVote);
            require_keys_eq!(v.target, destination, CoinsError::WrongVote);
            require!(!v.consumed, CoinsError::VoteConsumed);
            require!(v.status != vote_status::OPEN, CoinsError::VoteNotExecuted);
            require!(v.status == vote_status::PASSED, CoinsError::WrongVote);
        }
        let approved_now = settle_payee(
            &ctx.accounts.vote,
            &ctx.accounts.coin,
            owner,
            &mut ctx.accounts.payee_approval,
            ctx.bumps.payee_approval,
            now,
        )?;
        let amount = ctx.accounts.vote.amount;
        {
            let c = &mut ctx.accounts.coin;
            if now.saturating_sub(c.base_spend_period_start) >= FUND_SPEND_PERIOD_SECS {
                c.base_spend_period_start = now;
                c.base_spend_period_out = 0;
            }
            let cap = mul_div(c.holder_base_in, FUND_SPEND_PERIOD_BPS, BPS)?;
            let next = add(c.base_spend_period_out, amount)?;
            require!(next <= cap, CoinsError::SpendCap);
            c.base_spend_period_out = next;
            c.holder_base_out = add(c.holder_base_out, amount)?;
        }
        ctx.accounts.vote.consumed = true;
        let base_mint = ctx.accounts.coin.base_mint;
        let bump = [ctx.accounts.coin.bump];
        let signer: &[&[u8]] = &[seeds::COIN, base_mint.as_ref(), &bump];
        transfer(
            ctx.accounts.base_token_program.to_account_info(),
            ctx.accounts.holder_base.to_account_info(),
            &ctx.accounts.base_mint,
            ctx.accounts.destination.to_account_info(),
            ctx.accounts.coin.to_account_info(),
            &[signer],
            amount,
        )?;
        emit!(HolderBaseSpent { coin: coin_key, vote: vote_key, destination, amount });
        if approved_now {
            emit!(PayeeApproved { coin: coin_key, owner, vote: vote_key });
        }
        Ok(())
    }

    /// Pays a passed HolderFundSpend vote: `vote.amount` from the holder fund to `vote.target`. Payee bar and
    /// timelock as in holder_base_spend (P3-01).
    pub fn fund_spend(ctx: Context<FundSpend>) -> Result<()> {
        let coin_key = ctx.accounts.coin.key();
        let vote_key = ctx.accounts.vote.key();
        let destination = ctx.accounts.destination.key();
        let owner = ctx.accounts.destination.owner;
        let now = Clock::get()?.unix_timestamp;
        {
            let v = &ctx.accounts.vote;
            require!(v.action == action::HOLDER_FUND_SPEND, CoinsError::WrongVote);
            require_keys_eq!(v.coin, coin_key, CoinsError::WrongVote);
            require_keys_eq!(v.target, destination, CoinsError::WrongVote);
            require!(!v.consumed, CoinsError::VoteConsumed);
            require!(v.status != vote_status::OPEN, CoinsError::VoteNotExecuted);
            require!(v.status == vote_status::PASSED, CoinsError::WrongVote);
        }
        let approved_now = settle_payee(
            &ctx.accounts.vote,
            &ctx.accounts.coin,
            owner,
            &mut ctx.accounts.payee_approval,
            ctx.bumps.payee_approval,
            now,
        )?;
        let amount = ctx.accounts.vote.amount;
        // RT-B-4: the holder fund pays out at most FUND_SPEND_PERIOD_BPS of its lifetime inflow per period.
        {
            let c = &mut ctx.accounts.coin;
            if now.saturating_sub(c.spend_period_start) >= FUND_SPEND_PERIOD_SECS {
                c.spend_period_start = now;
                c.spend_period_out = 0;
            }
            let cap = mul_div(c.holder_fund_in, FUND_SPEND_PERIOD_BPS, BPS)?;
            let next = add(c.spend_period_out, amount)?;
            require!(next <= cap, CoinsError::SpendCap);
            c.spend_period_out = next;
        }
        ctx.accounts.vote.consumed = true;
        let base_mint = ctx.accounts.coin.base_mint;
        let bump = [ctx.accounts.coin.bump];
        let signer: &[&[u8]] = &[seeds::COIN, base_mint.as_ref(), &bump];
        transfer(
            ctx.accounts.quote_token_program.to_account_info(),
            ctx.accounts.holder_fund.to_account_info(),
            &ctx.accounts.quote_mint,
            ctx.accounts.destination.to_account_info(),
            ctx.accounts.coin.to_account_info(),
            &[signer],
            amount,
        )?;
        let c = &mut ctx.accounts.coin;
        c.holder_fund_out = add(c.holder_fund_out, amount)?;
        emit!(HolderFundSpent { coin: coin_key, vote: vote_key, destination, amount, total_out: c.holder_fund_out });
        if approved_now {
            emit!(PayeeApproved { coin: coin_key, owner, vote: vote_key });
        }
        Ok(())
    }

    /// NF-2: a holder stakes `amount` tokens (at least 1% of the live circulating supply, never the creator wallet)
    /// against a spend vote. The tokens move into the vote's escrow and stay locked until the veto window is over, so a
    /// flash-bought stake cannot veto. R3-5: a stake made while the vote is still open (before its result is known)
    /// counts twice if it precedes the end by at least ANTI_SNIPE_SECS; one made in the last ANTI_SNIPE_SECS or after it passed (inside the timelock) counts once. The spend is cancelled (VETOED) once
    /// `2 * veto_early + veto_late` exceeds the yes tally: at `execute_vote` for early stakes, at once for late ones. A
    /// spend whose yes tally is at least that veto weight goes through anyway (holders override a veto by out-voting it,
    /// no re-vote needed). Stake comes back through `release_veto`.
    pub fn veto_vote(ctx: Context<VetoVote>, amount: u64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let vetoer = ctx.accounts.vetoer.key();
        let vote_key = ctx.accounts.vote.key();
        let coin_key = ctx.accounts.coin.key();
        require_keys_neq!(vetoer, ctx.accounts.coin.creator, CoinsError::CreatorCannotVeto);
        let (early, open);
        {
            let v = &ctx.accounts.vote;
            require!(
                v.action == action::HOLDER_FUND_SPEND || v.action == action::HOLDER_BASE_SPEND,
                CoinsError::NotVetoable
            );
            open = v.status == vote_status::OPEN && now < v.ends_at;
            // R4 (NF-B): "early" needs the stake to precede the vote's end by at least the anti-snipe window: a stake in the last
            // ANTI_SNIPE_SECS (the yes side cannot answer it) counts once like a late one, but still acts only at execute_vote
            early = open && now < v.ends_at.saturating_sub(ANTI_SNIPE_SECS);
            let late = v.status == vote_status::PASSED && !v.consumed && now < v.passed_at.saturating_add(PAYEE_TIMELOCK_SECS);
            require!(open || late, CoinsError::NotVetoable);
        }
        // the floor is the larger of the creation snapshot and 1% of today's circulating supply
        let circulating = circulating_supply(
            &ctx.accounts.coin,
            ctx.accounts.base_mint.supply,
            ctx.accounts.base_vault.amount,
            &ctx.accounts.damm_vault,
        )?;
        let floor = ctx.accounts.vote.veto_floor.max(mul_div(circulating, VETO_BPS, BPS)?).max(1);
        require!(amount >= floor, CoinsError::VetoTooSmall);
        transfer(
            ctx.accounts.base_token_program.to_account_info(),
            ctx.accounts.vetoer_token.to_account_info(),
            &ctx.accounts.base_mint,
            ctx.accounts.escrow.to_account_info(),
            ctx.accounts.vetoer.to_account_info(),
            &[],
            amount,
        )?;
        // the lock outlasts the veto window: an early stake from the vote's last possible end (anti-snipe extensions
        // included) plus the timelock, a late one from now
        let unlocks_at = if open {
            ctx.accounts
                .vote
                .ends_at
                .checked_add(MAX_SNIPE_EXTENSIONS as i64 * ANTI_SNIPE_SECS)
                .and_then(|t| t.checked_add(PAYEE_TIMELOCK_SECS))
                .ok_or(CoinsError::MathOverflow)?
        } else {
            now.checked_add(PAYEE_TIMELOCK_SECS.max(ctx.accounts.config.max_vote_secs)).ok_or(CoinsError::MathOverflow)?
        };
        let st = &mut ctx.accounts.stake;
        if st.vetoer == Pubkey::default() {
            st.vote = vote_key;
            st.vetoer = vetoer;
            st.bump = ctx.bumps.stake;
        }
        st.amount = add(st.amount, amount)?;
        st.unlocks_at = st.unlocks_at.max(unlocks_at);
        let v = &mut ctx.accounts.vote;
        v.veto_staked = add(v.veto_staked, amount)?;
        if early {
            v.veto_early = add(v.veto_early, amount)?;
        }
        // a stake made while the vote is open only counts once the vote is executed; a late one cancels at once
        v.last_vetoer = vetoer;
        let cancelled = !open && veto_cancels(v);
        if cancelled {
            v.status = vote_status::VETOED;
            v.consumed = true;
            emit!(VoteVetoed { coin: coin_key, vote: vote_key, vetoer, vetoer_amount: v.veto_staked });
        }
        emit!(VetoStaked { coin: coin_key, vote: vote_key, vetoer, amount, total_staked: v.veto_staked, cancelled });
        Ok(())
    }

    /// Returns a vetoer's staked tokens once their lock has run, and closes the stake (rent back to the vetoer).
    pub fn release_veto(ctx: Context<ReleaseVeto>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let st = &ctx.accounts.stake;
        require!(now >= st.unlocks_at, CoinsError::VetoLocked);
        let amount = st.amount;
        let v = &ctx.accounts.vote;
        let coin_key = v.coin;
        let id = v.id.to_le_bytes();
        let bump = [v.bump];
        let signer: &[&[u8]] = &[seeds::VOTE, coin_key.as_ref(), &id, &bump];
        transfer(
            ctx.accounts.base_token_program.to_account_info(),
            ctx.accounts.escrow.to_account_info(),
            &ctx.accounts.base_mint,
            ctx.accounts.vetoer_token.to_account_info(),
            ctx.accounts.vote.to_account_info(),
            &[signer],
            amount,
        )?;
        emit!(VetoReleased { vote: ctx.accounts.vote.key(), vetoer: ctx.accounts.vetoer.key(), amount });
        Ok(())
    }

    /// Anyone (R3-6): bind the migrated DAMM pool's base-token vault to the coin once it graduated. Its balance is
    /// liquidity, not circulating supply, so vote floors stop counting it (NF-7). Nobody chooses the vault: it must be the
    /// base-token vault of the DAMM v2 pool that DBC's migration creates for this coin, derived from the coin's own DBC
    /// config and mints: the config must migrate to DAMM v2 (`migration_option` 1), its `migration_fee_option` selects the
    /// DAMM v2 config account (`DAMM_V2_MIGRATION_CONFIGS`), the pool is `["pool", config, max(base, quote), min(base,
    /// quote)]` and the vault `["token_vault", base_mint, pool]` under the DAMM v2 program. A compromised keeper or admin
    /// can therefore neither shrink the circulating supply (and the spend-vote floors) with a vault of their choosing nor
    /// leave the pool vault uncounted-for: the bind is permissionless and idempotent.
    pub fn bind_damm_vault(ctx: Context<BindDammVault>) -> Result<()> {
        let c = &ctx.accounts.coin;
        let cfg = ctx.accounts.dbc_config.try_borrow_data()?;
        require!(cfg.len() > DBC_CFG_MIGRATION_FEE_OPTION_OFFSET, CoinsError::BadDbcAccount);
        require!(cfg[..8] == dbc::accounts::PoolConfig::DISCRIMINATOR[..], CoinsError::BadDbcAccount);
        require!(cfg[DBC_CFG_MIGRATION_OPTION_OFFSET] == DBC_MIGRATION_DAMM_V2, CoinsError::NotDammMigration);
        let damm_config = *DAMM_V2_MIGRATION_CONFIGS
            .get(cfg[DBC_CFG_MIGRATION_FEE_OPTION_OFFSET] as usize)
            .ok_or(CoinsError::NotDammMigration)?;
        let (vault_expected, _) = damm_base_vault_of(&c.base_mint, &c.quote_mint, &damm_config);
        let vault = ctx.accounts.damm_vault.key();
        require_keys_eq!(vault, vault_expected, CoinsError::BadDammAccount);
        let c = &mut ctx.accounts.coin;
        c.damm_base_vault = vault;
        emit!(DammVaultBound { coin: c.key(), vault });
        Ok(())
    }

    /// R4 (NF-C), anyone: the fallback for `bind_damm_vault` when DBC migrated the coin with a DAMM v2 config that is not in
    /// `DAMM_V2_MIGRATION_CONFIGS` (a DBC build that does not pin the config address, or a table entry that is wrong): the
    /// vault is verified from the migrated DAMM pool itself instead of the table. The pool must be the DAMM v2 pool
    /// `["pool", config, max(base, quote), min(base, quote)]` of a config account owned by DAMM v2 whose
    /// `pool_creator_authority` is DBC's pool authority (so only DBC's own migration could have created it: nobody can
    /// make a decoy pool for the coin under such a config), the pool account is owned by DAMM v2 and names the coin's
    /// base mint and quote mint, and the vault is that pool's vault for the base mint. Binding never re-points a bound coin.
    pub fn bind_damm_vault_from_pool(ctx: Context<BindDammVaultFromPool>) -> Result<()> {
        let c = &ctx.accounts.coin;
        let config = ctx.accounts.damm_config.key();
        {
            let cfg = ctx.accounts.damm_config.try_borrow_data()?;
            require!(cfg.len() >= DAMM_CFG_POOL_CREATOR_OFFSET + 32, CoinsError::DammPoolNotMigrated);
            require!(cfg[..8] == DAMM_CONFIG_DISC, CoinsError::DammPoolNotMigrated);
            require!(
                cfg[DAMM_CFG_POOL_CREATOR_OFFSET..DAMM_CFG_POOL_CREATOR_OFFSET + 32] == DBC_POOL_AUTHORITY.to_bytes(),
                CoinsError::DammPoolNotMigrated
            );
        }
        let (vault_expected, pool_expected) = damm_base_vault_of(&c.base_mint, &c.quote_mint, &config);
        let pool = ctx.accounts.damm_pool.key();
        require_keys_eq!(pool, pool_expected, CoinsError::DammPoolNotMigrated);
        let (mint_a, mint_b, vault_a, vault_b) = {
            let d = ctx.accounts.damm_pool.try_borrow_data()?;
            require!(d.len() >= DAMM_POOL_MIN_LEN && d[..8] == DAMM_POOL_DISC, CoinsError::DammPoolNotMigrated);
            let k = |o: usize| Pubkey::new_from_array(d[o..o + 32].try_into().unwrap());
            let o = DAMM_POOL_TOKEN_A_MINT_OFFSET;
            (k(o), k(o + 32), k(o + 64), k(o + 96))
        };
        let (a_is_base, b_is_base) = (mint_a == c.base_mint, mint_b == c.base_mint);
        require!(
            (a_is_base && mint_b == c.quote_mint) || (b_is_base && mint_a == c.quote_mint),
            CoinsError::DammPoolNotMigrated
        );
        let vault = ctx.accounts.damm_vault.key();
        require_keys_eq!(vault, if a_is_base { vault_a } else { vault_b }, CoinsError::BadDammAccount);
        require_keys_eq!(vault, vault_expected, CoinsError::BadDammAccount);
        let c = &mut ctx.accounts.coin;
        require!(c.damm_base_vault == Pubkey::default() || c.damm_base_vault == vault, CoinsError::DammVaultBound);
        c.damm_base_vault = vault;
        emit!(DammVaultBound { coin: c.key(), vault });
        Ok(())
    }

    /// Anyone: books base tokens that reached holder_base outside the claim paths (direct transfers, DBC leftovers)
    /// into `holder_base_in`, so the 25% spend cap sees them (NF-8).
    pub fn sync_holder_base(ctx: Context<SyncHolderBase>) -> Result<()> {
        let c = &mut ctx.accounts.coin;
        let accounted = add(c.holder_base_in, 0)?.saturating_sub(c.holder_base_out);
        let held = ctx.accounts.holder_base.amount;
        require!(held > accounted, CoinsError::NothingToSync);
        let got = held - accounted;
        c.holder_base_in = add(c.holder_base_in, got)?;
        emit!(HolderBaseSynced { coin: c.key(), amount: got, total_in: c.holder_base_in });
        Ok(())
    }
}

/// R3-5: the veto weight (an early stake counts `VETO_OVERRIDE_MULT` times, a late one `VETO_LATE_MULT` times) exceeds the
/// yes tally.
fn veto_cancels(v: &Vote) -> bool {
    let late = v.veto_staked.saturating_sub(v.veto_early) as u128;
    (v.veto_early as u128) * VETO_OVERRIDE_MULT + late * VETO_LATE_MULT > v.tally[0] as u128
}

/// P3-01 payee rules for a passed spend vote paying token account owner `payee`. A payee that no earlier spend vote
/// paid, and any payee that is the coin's creator or the vote's proposer, needs the payee bar (`payee_floor` yes tokens,
/// yes at least `CREATOR_PAYEE_SUPERMAJORITY` times no) and waits PAYEE_TIMELOCK_SECS after the vote passed (holder
/// veto window). After one such spend a non-creator, non-proposer payee is recorded (`PayeeApproval`): for
/// PAYEE_APPROVAL_TTL_SECS and up to a budget of PAYEE_BUDGET_MULT times the approving amount per spend kind (NF-6),
/// later votes for it only face the ordinary money-vote rules plus KNOWN_PAYEE_DELAY_SECS after passing (so the veto
/// can act). An expired approval or a spend over the remaining budget counts as unknown. Gives whether the payee was
/// recorded now.
fn settle_payee(
    v: &Vote,
    coin: &Coin,
    payee: Pubkey,
    approval: &mut Account<PayeeApproval>,
    bump: u8,
    now: i64,
) -> Result<bool> {
    let special = payee == coin.creator || payee == v.proposer;
    let is_fund = v.action == action::HOLDER_FUND_SPEND;
    let mine = approval.owner == payee && approval.coin == v.coin && payee != Pubkey::default();
    let budget = if is_fund { approval.fund_budget } else { approval.base_budget };
    let known = mine && now < approval.expires_at && v.amount <= budget;
    if special || !known {
        require!(v.tally[0] >= v.payee_floor, CoinsError::PayeeBar);
        require!(
            (v.tally[0] as u128) >= (v.tally[1] as u128) * CREATOR_PAYEE_SUPERMAJORITY as u128,
            CoinsError::PayeeBar
        );
        require!(now >= v.passed_at.saturating_add(PAYEE_TIMELOCK_SECS), CoinsError::PayeeTimelock);
    } else {
        require!(now >= v.passed_at.saturating_add(KNOWN_PAYEE_DELAY_SECS), CoinsError::PayeeTimelock);
    }
    if !special {
        let grant = v.amount.saturating_mul(PAYEE_BUDGET_MULT);
        if !known {
            let live = mine && now < approval.expires_at;
            approval.coin = v.coin;
            approval.owner = payee;
            approval.approved_at = now;
            approval.bump = bump;
            approval.expires_at = now.saturating_add(PAYEE_APPROVAL_TTL_SECS);
            if !live {
                approval.fund_budget = 0;
                approval.base_budget = 0;
            }
            if is_fund {
                approval.fund_budget = grant;
            } else {
                approval.base_budget = grant;
            }
        } else if is_fund {
            approval.fund_budget -= v.amount;
        } else {
            approval.base_budget -= v.amount;
        }
        approval.spends = approval.spends.saturating_add(1);
    }
    Ok(!special && !known)
}

fn book_claimed(ctx: Context<ClaimPartnerFunds>, before: u64, source: u8) -> Result<()> {
    ctx.accounts.holder_fund.reload()?;
    let got = sub(ctx.accounts.holder_fund.amount, before)?;
    let coin_key = ctx.accounts.coin.key();
    let from = ctx.accounts.pool.key();
    let c = &mut ctx.accounts.coin;
    c.holder_fund_in = add(c.holder_fund_in, got)?;
    emit!(HolderFundDeposited { coin: coin_key, from, amount: got, source, total_in: c.holder_fund_in });
    Ok(())
}

// ------------------------------------------------------------------------------------------ accounts

#[derive(Accounts)]
pub struct InitConfig<'info> {
    #[account(init, payer = admin, space = 8 + CoinsConfig::INIT_SPACE, seeds = [seeds::CONFIG], bump)]
    pub config: Account<'info, CoinsConfig>,
    #[account(mut)]
    pub admin: Signer<'info>,
    pub system_program: Program<'info, System>,
    /// This program; init is gated on its upgrade authority so nobody can front-run the deployer.
    #[account(address = crate::ID)]
    pub program: Program<'info, crate::program::OnairCoins>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ CoinsError::NotUpgradeAuthority,
        constraint = program_data.upgrade_authority_address == Some(admin.key()) @ CoinsError::NotUpgradeAuthority)]
    pub program_data: Account<'info, ProgramData>,
}

#[derive(Accounts)]
pub struct SetConfig<'info> {
    #[account(mut, seeds = [seeds::CONFIG], bump = config.bump, has_one = admin @ CoinsError::Unauthorized)]
    pub config: Account<'info, CoinsConfig>,
    pub admin: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(base_mint: Pubkey)]
pub struct AttestScreening<'info> {
    #[account(seeds = [seeds::CONFIG], bump = config.bump,
        constraint = config.screening_key == screener.key() @ CoinsError::Unauthorized)]
    pub config: Account<'info, CoinsConfig>,
    #[account(init_if_needed, payer = screener, space = 8 + Screening::INIT_SPACE,
        seeds = [seeds::SCREENING, base_mint.as_ref()], bump)]
    pub screening: Account<'info, Screening>,
    #[account(mut)]
    pub screener: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RegisterCoin<'info> {
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, CoinsConfig>>,
    #[account(mut, seeds = [seeds::SCREENING, base_mint.key().as_ref()], bump = screening.bump)]
    pub screening: Box<Account<'info, Screening>>,
    #[account(mut)]
    pub creator: Signer<'info>,
    /// The creator's onair_core profile.
    #[account(seeds = [seeds::CORE_CREATOR, creator.key().as_ref()], bump = creator_profile.bump,
        seeds::program = onair_core::ID,
        constraint = creator_profile.authority == creator.key() @ CoinsError::BadCreator)]
    pub creator_profile: Box<Account<'info, onair_core::Creator>>,
    /// Fresh keypair; DBC creates the Token-2022 mint.
    #[account(mut)]
    pub base_mint: Signer<'info>,
    #[account(mint::token_program = quote_token_program)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(init, payer = creator, space = 8 + Coin::INIT_SPACE,
        seeds = [seeds::COIN, base_mint.key().as_ref()], bump)]
    pub coin: Box<Account<'info, Coin>>,
    #[account(init, payer = creator, seeds = [seeds::HOLDER_FUND, coin.key().as_ref()], bump,
        token::mint = quote_mint, token::authority = coin, token::token_program = quote_token_program)]
    pub holder_fund: Box<InterfaceAccount<'info, TokenAccount>>,
    /// CHECK: Onair's DBC config for the mode; checked against CoinsConfig and by DBC.
    #[account(owner = dbc::ID @ CoinsError::BadDbcAccount)]
    pub dbc_config: UncheckedAccount<'info>,
    /// CHECK: DBC pool authority constant.
    #[account(address = DBC_POOL_AUTHORITY @ CoinsError::BadDbcAccount)]
    pub pool_authority: UncheckedAccount<'info>,
    /// CHECK: created by DBC (PDA checked there).
    #[account(mut)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: created by DBC (PDA checked there).
    #[account(mut)]
    pub base_vault: UncheckedAccount<'info>,
    /// CHECK: created by DBC (PDA checked there).
    #[account(mut)]
    pub quote_vault: UncheckedAccount<'info>,
    pub quote_token_program: Interface<'info, TokenInterface>,
    /// CHECK: Token-2022 program for the base mint.
    #[account(address = TOKEN_2022_ID @ CoinsError::BadTokenProgram)]
    pub base_token_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    /// CHECK: DBC's event authority PDA.
    #[account(seeds = [seeds::DBC_EVENT_AUTHORITY], bump, seeds::program = dbc::ID)]
    pub dbc_event_authority: UncheckedAccount<'info>,
    /// CHECK: the DBC program.
    #[account(address = dbc::ID @ CoinsError::BadDbcAccount)]
    pub dbc_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct HolderLevel<'info> {
    pub coin: Account<'info, Coin>,
    /// CHECK: whose level this is.
    pub holder: UncheckedAccount<'info>,
    #[account(token::mint = coin.base_mint, token::authority = holder)]
    pub holder_token: InterfaceAccount<'info, TokenAccount>,
}

#[derive(Accounts)]
pub struct CreateVote<'info> {
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, CoinsConfig>>,
    #[account(mut, seeds = [seeds::COIN, coin.base_mint.as_ref()], bump = coin.bump)]
    pub coin: Box<Account<'info, Coin>>,
    #[account(init, payer = proposer, space = 8 + Vote::INIT_SPACE,
        seeds = [seeds::VOTE, coin.key().as_ref(), &coin.next_vote.to_le_bytes()], bump)]
    pub vote: Box<Account<'info, Vote>>,
    #[account(init, payer = proposer, seeds = [seeds::VOTE_ESCROW, vote.key().as_ref()], bump,
        token::mint = base_mint, token::authority = vote, token::token_program = base_token_program)]
    pub escrow: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = coin.base_mint @ CoinsError::BadMint)]
    pub base_mint: Box<InterfaceAccount<'info, Mint>>,
    /// The coin's DBC pool base vault (unsold curve tokens): excluded from the circulating supply (P3-04).
    #[account(seeds = [seeds::DBC_TOKEN_VAULT, base_mint.key().as_ref(), coin.pool.as_ref()], bump, seeds::program = dbc::ID)]
    pub base_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    /// The coin's bound DAMM base vault (NF-7): required once bound, ignored before.
    pub damm_vault: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    /// Needed for RELEASE_MILESTONE (P3-03): the fund the vote is for.
    #[account(mut)]
    pub fund: Option<Box<Account<'info, CreatorFund>>>,
    /// Needed only when the proposer is a holder rather than the creator or keeper.
    pub proposer_token: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    #[account(mut)]
    pub proposer: Signer<'info>,
    #[account(address = TOKEN_2022_ID @ CoinsError::BadTokenProgram)]
    pub base_token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CastVote<'info> {
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, CoinsConfig>>,
    #[account(seeds = [seeds::COIN, coin.base_mint.as_ref()], bump = coin.bump)]
    pub coin: Box<Account<'info, Coin>>,
    #[account(mut, has_one = coin @ CoinsError::WrongVote)]
    pub vote: Box<Account<'info, Vote>>,
    #[account(mut, seeds = [seeds::VOTE_ESCROW, vote.key().as_ref()], bump = vote.escrow_bump)]
    pub escrow: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(init_if_needed, payer = voter, space = 8 + VoteLock::INIT_SPACE,
        seeds = [seeds::LOCK, vote.key().as_ref(), voter.key().as_ref()], bump)]
    pub lock: Box<Account<'info, VoteLock>>,
    #[account(mut, token::mint = coin.base_mint, token::authority = voter)]
    pub voter_token: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = coin.base_mint @ CoinsError::BadMint)]
    pub base_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub voter: Signer<'info>,
    #[account(address = TOKEN_2022_ID @ CoinsError::BadTokenProgram)]
    pub base_token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Unlock<'info> {
    pub vote: Box<Account<'info, Vote>>,
    #[account(mut, seeds = [seeds::VOTE_ESCROW, vote.key().as_ref()], bump = vote.escrow_bump)]
    pub escrow: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, close = voter, has_one = vote @ CoinsError::BadLock, has_one = voter @ CoinsError::BadLock,
        seeds = [seeds::LOCK, vote.key().as_ref(), voter.key().as_ref()], bump = lock.bump)]
    pub lock: Box<Account<'info, VoteLock>>,
    #[account(mut, token::mint = base_mint, token::authority = voter)]
    pub voter_token: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = escrow.mint @ CoinsError::BadMint)]
    pub base_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub voter: Signer<'info>,
    #[account(address = TOKEN_2022_ID @ CoinsError::BadTokenProgram)]
    pub base_token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct ExecuteVote<'info> {
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, CoinsConfig>,
    #[account(seeds = [seeds::COIN, coin.base_mint.as_ref()], bump = coin.bump)]
    pub coin: Box<Account<'info, Coin>>,
    #[account(mut, has_one = coin @ CoinsError::WrongVote)]
    pub vote: Account<'info, Vote>,
    #[account(address = coin.base_mint @ CoinsError::BadMint)]
    pub base_mint: Box<InterfaceAccount<'info, Mint>>,
    /// The coin's DBC pool base vault (unsold curve tokens).
    #[account(seeds = [seeds::DBC_TOKEN_VAULT, base_mint.key().as_ref(), coin.pool.as_ref()], bump, seeds::program = dbc::ID)]
    pub base_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    /// The coin's bound DAMM base vault: required once bound.
    pub damm_vault: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
}

#[derive(Accounts)]
pub struct CreateFund<'info> {
    #[account(mut, seeds = [seeds::COIN, coin.base_mint.as_ref()], bump = coin.bump,
        has_one = creator @ CoinsError::Unauthorized)]
    pub coin: Box<Account<'info, Coin>>,
    #[account(init, payer = creator, space = 8 + CreatorFund::INIT_SPACE,
        seeds = [seeds::FUND, coin.key().as_ref(), &coin.next_fund.to_le_bytes()], bump)]
    pub fund: Box<Account<'info, CreatorFund>>,
    #[account(init, payer = creator, seeds = [seeds::FUND_VAULT, fund.key().as_ref()], bump,
        token::mint = quote_mint, token::authority = fund, token::token_program = quote_token_program)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = coin.quote_mint @ CoinsError::BadMint, mint::token_program = quote_token_program)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub creator: Signer<'info>,
    pub quote_token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Contribute<'info> {
    #[account(mut)]
    pub fund: Box<Account<'info, CreatorFund>>,
    #[account(mut, seeds = [seeds::FUND_VAULT, fund.key().as_ref()], bump = fund.vault_bump)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(init_if_needed, payer = backer, space = 8 + Contribution::INIT_SPACE,
        seeds = [seeds::CONTRIB, fund.key().as_ref(), backer.key().as_ref()], bump)]
    pub contribution: Box<Account<'info, Contribution>>,
    #[account(mut, token::mint = quote_mint, token::authority = backer)]
    pub source: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = fund.quote_mint @ CoinsError::BadMint, mint::token_program = quote_token_program)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub backer: Signer<'info>,
    pub quote_token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ReleaseMilestone<'info> {
    #[account(mut)]
    pub fund: Box<Account<'info, CreatorFund>>,
    #[account(mut, seeds = [seeds::FUND_VAULT, fund.key().as_ref()], bump = fund.vault_bump)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub vote: Box<Account<'info, Vote>>,
    #[account(mut, token::mint = quote_mint, token::authority = fund.creator)]
    pub creator_token: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = fund.quote_mint @ CoinsError::BadMint, mint::token_program = quote_token_program)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,
    pub quote_token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct Refund<'info> {
    #[account(mut)]
    pub fund: Box<Account<'info, CreatorFund>>,
    #[account(mut, seeds = [seeds::FUND_VAULT, fund.key().as_ref()], bump = fund.vault_bump)]
    pub vault: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, close = backer, has_one = fund @ CoinsError::NotRefundable,
        has_one = backer @ CoinsError::Unauthorized,
        seeds = [seeds::CONTRIB, fund.key().as_ref(), backer.key().as_ref()], bump = contribution.bump)]
    pub contribution: Box<Account<'info, Contribution>>,
    #[account(mut, token::mint = quote_mint, token::authority = backer)]
    pub backer_token: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = fund.quote_mint @ CoinsError::BadMint, mint::token_program = quote_token_program)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub backer: Signer<'info>,
    pub quote_token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct DepositHolderFees<'info> {
    #[account(mut, seeds = [seeds::COIN, coin.base_mint.as_ref()], bump = coin.bump)]
    pub coin: Box<Account<'info, Coin>>,
    #[account(mut, address = coin.holder_fund @ CoinsError::BadTokenAccount)]
    pub holder_fund: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = quote_mint, token::authority = depositor)]
    pub source: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = coin.quote_mint @ CoinsError::BadMint, mint::token_program = quote_token_program)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,
    pub depositor: Signer<'info>,
    pub quote_token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct ClaimPoolFees<'info> {
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, CoinsConfig>>,
    #[account(mut, seeds = [seeds::COIN, coin.base_mint.as_ref()], bump = coin.bump)]
    pub coin: Box<Account<'info, Coin>>,
    /// CHECK: this program's DBC fee claimer PDA; signs the CPI.
    #[account(seeds = [seeds::FEE_CLAIMER], bump = config.fee_claimer_bump)]
    pub fee_claimer: UncheckedAccount<'info>,
    /// CHECK: DBC pool authority constant.
    #[account(address = DBC_POOL_AUTHORITY @ CoinsError::BadDbcAccount)]
    pub pool_authority: UncheckedAccount<'info>,
    /// CHECK: must be the coin's DBC config.
    #[account(address = coin.dbc_config @ CoinsError::BadDbcAccount)]
    pub dbc_config: UncheckedAccount<'info>,
    /// CHECK: must be the coin's pool.
    #[account(mut, address = coin.pool @ CoinsError::BadDbcAccount)]
    pub pool: UncheckedAccount<'info>,
    #[account(init_if_needed, payer = payer, seeds = [seeds::HOLDER_BASE, coin.key().as_ref()], bump,
        token::mint = base_mint, token::authority = coin, token::token_program = base_token_program)]
    pub holder_base: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, address = coin.holder_fund @ CoinsError::BadTokenAccount)]
    pub holder_fund: Box<InterfaceAccount<'info, TokenAccount>>,
    /// CHECK: DBC checks it against the pool.
    #[account(mut)]
    pub base_vault: UncheckedAccount<'info>,
    /// CHECK: DBC checks it against the pool.
    #[account(mut)]
    pub quote_vault: UncheckedAccount<'info>,
    #[account(address = coin.base_mint @ CoinsError::BadMint)]
    pub base_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(address = coin.quote_mint @ CoinsError::BadMint)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(address = TOKEN_2022_ID @ CoinsError::BadTokenProgram)]
    pub base_token_program: Interface<'info, TokenInterface>,
    pub quote_token_program: Interface<'info, TokenInterface>,
    /// CHECK: DBC's event authority PDA.
    #[account(seeds = [seeds::DBC_EVENT_AUTHORITY], bump, seeds::program = dbc::ID)]
    pub dbc_event_authority: UncheckedAccount<'info>,
    /// CHECK: the DBC program.
    #[account(address = dbc::ID @ CoinsError::BadDbcAccount)]
    pub dbc_program: UncheckedAccount<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct FundSpend<'info> {
    #[account(mut, seeds = [seeds::COIN, coin.base_mint.as_ref()], bump = coin.bump)]
    pub coin: Box<Account<'info, Coin>>,
    #[account(mut)]
    pub vote: Box<Account<'info, Vote>>,
    #[account(mut, address = coin.holder_fund @ CoinsError::BadTokenAccount)]
    pub holder_fund: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = quote_mint)]
    pub destination: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = coin.quote_mint @ CoinsError::BadMint, mint::token_program = quote_token_program)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,
    pub quote_token_program: Interface<'info, TokenInterface>,
    /// The payee's approval record (created by the first successful spend to a non-creator, non-proposer payee).
    #[account(init_if_needed, payer = payer, space = 8 + PayeeApproval::INIT_SPACE,
        seeds = [seeds::PAYEE, coin.key().as_ref(), destination.owner.as_ref()], bump)]
    pub payee_approval: Box<Account<'info, PayeeApproval>>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct VoteMilestone<'info> {
    #[account(mut)]
    pub fund: Box<Account<'info, CreatorFund>>,
    #[account(mut, has_one = fund @ CoinsError::Unauthorized, has_one = backer @ CoinsError::Unauthorized,
        seeds = [seeds::CONTRIB, fund.key().as_ref(), backer.key().as_ref()], bump = contribution.bump)]
    pub contribution: Box<Account<'info, Contribution>>,
    pub backer: Signer<'info>,
}

#[derive(Accounts)]
pub struct VetoVote<'info> {
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, CoinsConfig>>,
    #[account(seeds = [seeds::COIN, coin.base_mint.as_ref()], bump = coin.bump)]
    pub coin: Box<Account<'info, Coin>>,
    #[account(mut, has_one = coin @ CoinsError::WrongVote)]
    pub vote: Box<Account<'info, Vote>>,
    #[account(mut, seeds = [seeds::VOTE_ESCROW, vote.key().as_ref()], bump = vote.escrow_bump)]
    pub escrow: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(init_if_needed, payer = vetoer, space = 8 + VetoStake::INIT_SPACE,
        seeds = [seeds::VETO, vote.key().as_ref(), vetoer.key().as_ref()], bump)]
    pub stake: Box<Account<'info, VetoStake>>,
    #[account(mut, token::mint = coin.base_mint, token::authority = vetoer)]
    pub vetoer_token: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = coin.base_mint @ CoinsError::BadMint)]
    pub base_mint: Box<InterfaceAccount<'info, Mint>>,
    /// The coin's DBC pool base vault (unsold curve tokens).
    #[account(seeds = [seeds::DBC_TOKEN_VAULT, base_mint.key().as_ref(), coin.pool.as_ref()], bump, seeds::program = dbc::ID)]
    pub base_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    /// The coin's bound DAMM base vault: required once bound.
    pub damm_vault: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    #[account(mut)]
    pub vetoer: Signer<'info>,
    #[account(address = TOKEN_2022_ID @ CoinsError::BadTokenProgram)]
    pub base_token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ReleaseVeto<'info> {
    pub vote: Box<Account<'info, Vote>>,
    #[account(mut, seeds = [seeds::VOTE_ESCROW, vote.key().as_ref()], bump = vote.escrow_bump)]
    pub escrow: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, close = vetoer, has_one = vote @ CoinsError::BadLock, has_one = vetoer @ CoinsError::BadLock,
        seeds = [seeds::VETO, vote.key().as_ref(), vetoer.key().as_ref()], bump = stake.bump)]
    pub stake: Box<Account<'info, VetoStake>>,
    #[account(mut, token::mint = base_mint, token::authority = vetoer)]
    pub vetoer_token: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = escrow.mint @ CoinsError::BadMint)]
    pub base_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub vetoer: Signer<'info>,
    #[account(address = TOKEN_2022_ID @ CoinsError::BadTokenProgram)]
    pub base_token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct BindDammVault<'info> {
    #[account(mut, seeds = [seeds::COIN, coin.base_mint.as_ref()], bump = coin.bump)]
    pub coin: Box<Account<'info, Coin>>,
    /// The coin's DBC config (`coin.dbc_config`): its migration option and fee option derive the DAMM pool.
    /// CHECK: key and owner are checked; the bytes are read in the handler.
    #[account(address = coin.dbc_config @ CoinsError::BadDbcAccount, owner = dbc::ID @ CoinsError::BadDbcAccount)]
    pub dbc_config: UncheckedAccount<'info>,
    /// A token account of the coin's base mint owned by the DAMM v2 pool authority PDA (where DAMM pools hold tokens);
    /// the handler requires it to be the derived pool's vault.
    #[account(token::mint = coin.base_mint, token::authority = damm_pool_authority)]
    pub damm_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    /// CHECK: DAMM v2 pool authority PDA (owner of every DAMM pool vault).
    #[account(seeds = [seeds::DAMM_POOL_AUTHORITY], bump, seeds::program = DAMM_V2_ID)]
    pub damm_pool_authority: UncheckedAccount<'info>,
    pub signer: Signer<'info>,
}

#[derive(Accounts)]
pub struct BindDammVaultFromPool<'info> {
    #[account(mut, seeds = [seeds::COIN, coin.base_mint.as_ref()], bump = coin.bump)]
    pub coin: Box<Account<'info, Coin>>,
    /// CHECK: a DAMM v2 Config account (owner checked, discriminator and pool_creator_authority read in the handler).
    #[account(owner = DAMM_V2_ID @ CoinsError::DammPoolNotMigrated)]
    pub damm_config: UncheckedAccount<'info>,
    /// CHECK: the DAMM v2 pool derived from the config and the coin's mints (key checked in the handler); its bytes are read.
    #[account(owner = DAMM_V2_ID @ CoinsError::DammPoolNotMigrated)]
    pub damm_pool: UncheckedAccount<'info>,
    /// A token account of the coin's base mint owned by the DAMM v2 pool authority PDA; the handler requires it to be the pool's vault.
    #[account(token::mint = coin.base_mint, token::authority = damm_pool_authority)]
    pub damm_vault: Box<InterfaceAccount<'info, TokenAccount>>,
    /// CHECK: DAMM v2 pool authority PDA (owner of every DAMM pool vault).
    #[account(seeds = [seeds::DAMM_POOL_AUTHORITY], bump, seeds::program = DAMM_V2_ID)]
    pub damm_pool_authority: UncheckedAccount<'info>,
    pub signer: Signer<'info>,
}

#[derive(Accounts)]
pub struct SyncHolderBase<'info> {
    #[account(mut, seeds = [seeds::COIN, coin.base_mint.as_ref()], bump = coin.bump)]
    pub coin: Box<Account<'info, Coin>>,
    #[account(seeds = [seeds::HOLDER_BASE, coin.key().as_ref()], bump)]
    pub holder_base: Box<InterfaceAccount<'info, TokenAccount>>,
}

#[derive(Accounts)]
pub struct ClaimPartnerFunds<'info> {
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, CoinsConfig>>,
    #[account(mut, seeds = [seeds::COIN, coin.base_mint.as_ref()], bump = coin.bump)]
    pub coin: Box<Account<'info, Coin>>,
    /// CHECK: this program's DBC fee claimer PDA; signs the CPI.
    #[account(seeds = [seeds::FEE_CLAIMER], bump = config.fee_claimer_bump)]
    pub fee_claimer: UncheckedAccount<'info>,
    /// CHECK: DBC pool authority constant.
    #[account(address = DBC_POOL_AUTHORITY @ CoinsError::BadDbcAccount)]
    pub pool_authority: UncheckedAccount<'info>,
    /// CHECK: must be the coin's DBC config.
    #[account(address = coin.dbc_config @ CoinsError::BadDbcAccount)]
    pub dbc_config: UncheckedAccount<'info>,
    /// CHECK: must be the coin's pool.
    #[account(mut, address = coin.pool @ CoinsError::BadDbcAccount)]
    pub pool: UncheckedAccount<'info>,
    #[account(mut, address = coin.holder_fund @ CoinsError::BadTokenAccount)]
    pub holder_fund: Box<InterfaceAccount<'info, TokenAccount>>,
    /// CHECK: DBC checks it against the pool.
    #[account(mut)]
    pub quote_vault: UncheckedAccount<'info>,
    #[account(address = coin.quote_mint @ CoinsError::BadMint)]
    pub quote_mint: Box<InterfaceAccount<'info, Mint>>,
    pub quote_token_program: Interface<'info, TokenInterface>,
    /// CHECK: DBC's event authority PDA.
    #[account(seeds = [seeds::DBC_EVENT_AUTHORITY], bump, seeds::program = dbc::ID)]
    pub dbc_event_authority: UncheckedAccount<'info>,
    /// CHECK: the DBC program.
    #[account(address = dbc::ID @ CoinsError::BadDbcAccount)]
    pub dbc_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct HolderBaseSpend<'info> {
    #[account(mut, seeds = [seeds::COIN, coin.base_mint.as_ref()], bump = coin.bump)]
    pub coin: Box<Account<'info, Coin>>,
    #[account(mut)]
    pub vote: Box<Account<'info, Vote>>,
    #[account(mut, seeds = [seeds::HOLDER_BASE, coin.key().as_ref()], bump)]
    pub holder_base: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = base_mint)]
    pub destination: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = coin.base_mint @ CoinsError::BadMint)]
    pub base_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(address = TOKEN_2022_ID @ CoinsError::BadTokenProgram)]
    pub base_token_program: Interface<'info, TokenInterface>,
    #[account(init_if_needed, payer = payer, space = 8 + PayeeApproval::INIT_SPACE,
        seeds = [seeds::PAYEE, coin.key().as_ref(), destination.owner.as_ref()], bump)]
    pub payee_approval: Box<Account<'info, PayeeApproval>>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimPoolCreationFee<'info> {
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, CoinsConfig>>,
    #[account(mut, seeds = [seeds::COIN, coin.base_mint.as_ref()], bump = coin.bump)]
    pub coin: Box<Account<'info, Coin>>,
    /// CHECK: this program's DBC fee claimer PDA; signs the CPI.
    #[account(seeds = [seeds::FEE_CLAIMER], bump = config.fee_claimer_bump)]
    pub fee_claimer: UncheckedAccount<'info>,
    /// CHECK: must be the coin's DBC config.
    #[account(address = coin.dbc_config @ CoinsError::BadDbcAccount)]
    pub dbc_config: UncheckedAccount<'info>,
    /// CHECK: must be the coin's pool.
    #[account(mut, address = coin.pool @ CoinsError::BadDbcAccount)]
    pub pool: UncheckedAccount<'info>,
    /// Receives the fee on Real coins (wrapped SOL).
    #[account(mut, address = coin.holder_fund @ CoinsError::BadTokenAccount)]
    pub holder_fund: Box<InterfaceAccount<'info, TokenAccount>>,
    /// CHECK: receives the fee on Play coins; pinned to the coin's creator wallet.
    #[account(mut, address = coin.creator @ CoinsError::Unauthorized)]
    pub creator_wallet: UncheckedAccount<'info>,
    pub quote_token_program: Interface<'info, TokenInterface>,
    /// CHECK: DBC's event authority PDA.
    #[account(seeds = [seeds::DBC_EVENT_AUTHORITY], bump, seeds::program = dbc::ID)]
    pub dbc_event_authority: UncheckedAccount<'info>,
    /// CHECK: the DBC program.
    #[account(address = dbc::ID @ CoinsError::BadDbcAccount)]
    pub dbc_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ClaimPositionFee<'info> {
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, CoinsConfig>>,
    #[account(mut, seeds = [seeds::COIN, coin.base_mint.as_ref()], bump = coin.bump)]
    pub coin: Box<Account<'info, Coin>>,
    /// CHECK: this program's fee claimer PDA: owner of the position NFT, signs the CPI.
    #[account(seeds = [seeds::FEE_CLAIMER], bump = config.fee_claimer_bump)]
    pub fee_claimer: UncheckedAccount<'info>,
    #[account(init_if_needed, payer = payer, seeds = [seeds::HOLDER_BASE, coin.key().as_ref()], bump,
        token::mint = base_mint, token::authority = coin, token::token_program = base_token_program)]
    pub holder_base: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, address = coin.holder_fund @ CoinsError::BadTokenAccount)]
    pub holder_fund: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = coin.base_mint @ CoinsError::BadMint)]
    pub base_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(address = TOKEN_2022_ID @ CoinsError::BadTokenProgram)]
    pub base_token_program: Interface<'info, TokenInterface>,
    pub quote_token_program: Interface<'info, TokenInterface>,
    /// CHECK: DAMM v2 pool authority PDA; DAMM checks it.
    #[account(seeds = [seeds::DAMM_POOL_AUTHORITY], bump, seeds::program = DAMM_V2_ID)]
    pub damm_pool_authority: UncheckedAccount<'info>,
    /// CHECK: the DAMM v2 pool (owned by DAMM; DAMM checks mints and vaults against it).
    #[account(owner = DAMM_V2_ID @ CoinsError::BadDammAccount)]
    pub damm_pool: UncheckedAccount<'info>,
    /// CHECK: the fee claimer's position in that pool (DAMM checks it belongs to the pool).
    #[account(mut, owner = DAMM_V2_ID @ CoinsError::BadDammAccount)]
    pub position: UncheckedAccount<'info>,
    /// CHECK: the pool's token A vault (DAMM checks it).
    #[account(mut)]
    pub token_a_vault: UncheckedAccount<'info>,
    /// CHECK: the pool's token B vault (DAMM checks it).
    #[account(mut)]
    pub token_b_vault: UncheckedAccount<'info>,
    /// CHECK: the pool's token A mint (checked here against the coin's mints, by DAMM against the pool).
    pub token_a_mint: UncheckedAccount<'info>,
    /// CHECK: the pool's token B mint.
    pub token_b_mint: UncheckedAccount<'info>,
    /// CHECK: the position NFT's token account, owned by the fee claimer PDA (DAMM checks it).
    pub position_nft_account: UncheckedAccount<'info>,
    /// CHECK: DAMM v2's event authority PDA.
    #[account(seeds = [seeds::DBC_EVENT_AUTHORITY], bump, seeds::program = DAMM_V2_ID)]
    pub damm_event_authority: UncheckedAccount<'info>,
    /// CHECK: the DAMM v2 program.
    #[account(address = DAMM_V2_ID @ CoinsError::BadDammAccount)]
    pub damm_program: UncheckedAccount<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}
