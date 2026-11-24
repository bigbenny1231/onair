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
/// ... any vote cast inside the last ANTI_SNIPE_SECS of a money vote pushes its end out to now + ANTI_SNIPE_SECS (a
/// yes vote only while that stays within max_vote_secs of the start), so a last-second vote cannot be answered too
/// late ...
pub const ANTI_SNIPE_SECS: i64 = 300;
/// ... and a coin's holder fund pays out at most this share of everything it ever took in per 7 days.
pub const FUND_SPEND_PERIOD_SECS: i64 = 7 * 86_400;
pub const FUND_SPEND_PERIOD_BPS: u64 = 2_500;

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
    /// onair_core's creator PDA prefix.
    pub const CORE_CREATOR: &[u8] = b"creator";
    pub const DBC_EVENT_AUTHORITY: &[u8] = b"__event_authority";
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
}

#[account]
#[derive(InitSpace)]
pub struct Contribution {
    pub fund: Pubkey,
    pub backer: Pubkey,
    pub amount: u64,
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
    require!(p.min_vote_secs > 0 && p.max_vote_secs >= p.min_vote_secs, CoinsError::BadConfig);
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
    ) -> Result<()> {
        let cfg = &ctx.accounts.config;
        require!(ttl_secs > 0 && ttl_secs <= cfg.max_screening_ttl, CoinsError::BadConfig);
        require!(rationale_hash != [0u8; 32], CoinsError::BadConfig);
        let now = Clock::get()?.unix_timestamp;
        let s = &mut ctx.accounts.screening;
        require!(!s.used, CoinsError::ScreeningUsed);
        s.base_mint = base_mint;
        s.creator = creator;
        s.approved = approved;
        s.risk_flags = risk_flags;
        s.meta_hash = meta_hash;
        s.rationale_hash = rationale_hash;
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
                if vote_action == action::HOLDER_FUND_SPEND {
                    // A spend above the weekly cap could pass and then never be payable (fund_spend: SpendCap).
                    let cap = mul_div(coin.holder_fund_in, FUND_SPEND_PERIOD_BPS, BPS)?;
                    require!(amount <= cap, CoinsError::SpendCap);
                }
            }
            action::RELEASE_MILESTONE => {
                require!(param < MAX_MILESTONES as u64 && target != Pubkey::default(), CoinsError::BadAction)
            }
            _ => {}
        }
        let now = Clock::get()?.unix_timestamp;
        let supply = ctx.accounts.base_mint.supply;
        let vote_key = ctx.accounts.vote.key();
        let coin_key = ctx.accounts.coin.key();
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
            v.quorum_floor = mul_div(supply, MONEY_VOTE_QUORUM_BPS, BPS)?;
            v.payee_floor = mul_div(supply, CREATOR_PAYEE_QUORUM_BPS, BPS)?;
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
        // RT-B-4 anti-snipe: a money vote cast in the last ANTI_SNIPE_SECS extends the vote, so the other side can
        // still answer; a vote (either side) that would need to extend it past max_vote_secs is refused.
        let (money, new_end) = {
            let money = v.quorum_floor > 0;
            let want = now.checked_add(ANTI_SNIPE_SECS).ok_or(CoinsError::MathOverflow)?;
            if money {
                // RT-B-4 follow-up (symmetric): a vote that could not be answered (it would need an end past the
                // hard limit) is refused for BOTH options, so the last ANTI_SNIPE_SECS before the hard limit are
                // closed to yes and no alike; no side can snipe the vote and leave the other no way to answer.
                let hard = v.starts_at.checked_add(ctx.accounts.config.max_vote_secs).ok_or(CoinsError::MathOverflow)?;
                require!(want <= hard, CoinsError::VoteTooLate);
                (true, if want > v.ends_at { Some(want) } else { None })
            } else {
                (money, None)
            }
        };
        let _ = money;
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
        if let Some(e) = new_end {
            ctx.accounts.vote.ends_at = e;
        }
        let ends_at = ctx.accounts.vote.ends_at;
        let l = &mut ctx.accounts.lock;
        if fresh {
            l.vote = vote_key;
            l.coin = coin_key;
            l.voter = voter;
            l.option = option;
            l.unlocks_at = ends_at;
            l.bump = ctx.bumps.lock;
        }
        l.amount = add(l.amount, amount)?;
        let locked_total = l.amount;
        let v = &mut ctx.accounts.vote;
        // the proposer of a money-moving vote cannot count their own tokens toward it (they stay locked)
        let own = voter == v.proposer && v.quorum_floor > 0;
        if !own {
            v.tally[option as usize] = add(v.tally[option as usize], amount)?;
        }
        if fresh {
            v.voters = v.voters.checked_add(1).ok_or(CoinsError::MathOverflow)?;
        }
        emit!(CoinVoteCast { vote: vote_key, voter, option, amount, locked_total, tally: v.tally });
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
        let v = &mut ctx.accounts.vote;
        require!(v.status == vote_status::OPEN, CoinsError::VoteClosed);
        require!(now >= v.ends_at, CoinsError::VoteOpen);
        let total = add(v.tally[0], v.tally[1])?;
        let mut passed = v.tally[0] > v.tally[1] && total >= quorum.max(v.quorum_floor);
        if v.quorum_floor > 0 {
            // money votes: a real majority of what was cast, not a plurality (RT-B-4)
            passed = passed && (v.tally[0] as u128) >= (v.tally[1] as u128) * MONEY_VOTE_SUPERMAJORITY as u128;
        }
        v.status = if passed { vote_status::PASSED } else { vote_status::FAILED };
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
        if fresh {
            f.backers = f.backers.checked_add(1).ok_or(CoinsError::MathOverflow)?;
        }
        emit!(Contributed { fund: fund_key, backer, amount, backer_total, raised: f.raised, backers: f.backers });
        Ok(())
    }

    /// Settles the next milestone with its executed holder vote. Passed: pays that milestone's share
    /// of what was raised to the creator. Failed: starts the failure grace clock (the fund fails after FAIL_GRACE_SECS unless a passing vote releases the milestone first; `refund` applies it).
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
        }
        let passed = ctx.accounts.vote.status == vote_status::PASSED;
        ctx.accounts.vote.consumed = true;
        if !passed {
            // audit r2: do not fail the fund on the spot (anyone may settle, and a passing vote for the same
            // milestone may exist); start the grace clock that `refund` checks
            let f = &mut ctx.accounts.fund;
            if f.fail_marked_at == 0 {
                f.fail_marked_at = now;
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
        let got = sub(ctx.accounts.holder_fund.amount, before)?;
        let coin_key = ctx.accounts.coin.key();
        let from = ctx.accounts.pool.key();
        let c = &mut ctx.accounts.coin;
        c.holder_fund_in = add(c.holder_fund_in, got)?;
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

    /// Pays a passed HolderBaseSpend vote: `vote.amount` base tokens (any base-side DBC fees) from the
    /// holder base account to `vote.target`.
    pub fn holder_base_spend(ctx: Context<HolderBaseSpend>) -> Result<()> {
        let coin_key = ctx.accounts.coin.key();
        let vote_key = ctx.accounts.vote.key();
        let destination = ctx.accounts.destination.key();
        {
            let v = &ctx.accounts.vote;
            require!(v.action == action::HOLDER_BASE_SPEND, CoinsError::WrongVote);
            require_keys_eq!(v.coin, coin_key, CoinsError::WrongVote);
            require_keys_eq!(v.target, destination, CoinsError::WrongVote);
            require!(!v.consumed, CoinsError::VoteConsumed);
            require!(v.status != vote_status::OPEN, CoinsError::VoteNotExecuted);
            require!(v.status == vote_status::PASSED, CoinsError::WrongVote);
            check_payee_bar(v, &ctx.accounts.coin, ctx.accounts.destination.owner)?;
        }
        let amount = ctx.accounts.vote.amount;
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
        Ok(())
    }

    /// Pays a passed HolderFundSpend vote: `vote.amount` from the holder fund to `vote.target`.
    pub fn fund_spend(ctx: Context<FundSpend>) -> Result<()> {
        let coin_key = ctx.accounts.coin.key();
        let vote_key = ctx.accounts.vote.key();
        let destination = ctx.accounts.destination.key();
        {
            let v = &ctx.accounts.vote;
            require!(v.action == action::HOLDER_FUND_SPEND, CoinsError::WrongVote);
            require_keys_eq!(v.coin, coin_key, CoinsError::WrongVote);
            require_keys_eq!(v.target, destination, CoinsError::WrongVote);
            require!(!v.consumed, CoinsError::VoteConsumed);
            require!(v.status != vote_status::OPEN, CoinsError::VoteNotExecuted);
            require!(v.status == vote_status::PASSED, CoinsError::WrongVote);
            check_payee_bar(v, &ctx.accounts.coin, ctx.accounts.destination.owner)?;
        }
        let amount = ctx.accounts.vote.amount;
        // RT-B-4: the holder fund pays out at most FUND_SPEND_PERIOD_BPS of its lifetime inflow per period.
        {
            let now = Clock::get()?.unix_timestamp;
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
        Ok(())
    }
}

/// RT-B-4: a spend that pays the coin's creator or the vote's proposer needs a bigger yes vote than any other
/// payee: `payee_floor` yes tokens and yes at least `CREATOR_PAYEE_SUPERMAJORITY` times no.
fn check_payee_bar(v: &Vote, coin: &Coin, payee: Pubkey) -> Result<()> {
    if payee == coin.creator || payee == v.proposer {
        require!(v.tally[0] >= v.payee_floor, CoinsError::PayeeBar);
        require!(
            (v.tally[0] as u128) >= (v.tally[1] as u128) * CREATOR_PAYEE_SUPERMAJORITY as u128,
            CoinsError::PayeeBar
        );
    }
    Ok(())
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
    #[account(mut)]
    pub vote: Account<'info, Vote>,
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
    #[account(seeds = [seeds::COIN, coin.base_mint.as_ref()], bump = coin.bump)]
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
}
