//! onair_markets: a thin wrapper over pm-AMM (sparkfun-labs/pm-amm, program
//! GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y) that links each market to a stream and segment,
//! owns the market authority (one PDA per market), seeds liquidity from the Oracle vault,
//! resolves from an onair_proof Verdict, and routes the authority half of the 2% swap fee
//! (0.5% to the creator, 0.5% to the Oracle vault). Trading itself goes straight to pm-AMM.
use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};

declare_id!("HB9SVUvBKM1FnhgZMEA58qKN9Ub4MY9U5eeiUpmXh5ho");

// Generated from idls/pm_amm_cpi.json, the subset of the upstream IDL we call (see
// scripts/chain/trim_pm_amm_idl.py); idls/pm_amm.json is the full upstream IDL.
declare_program!(pm_amm_cpi);
pub use pm_amm_cpi as pm_amm;
use pm_amm::accounts::Market as PmMarket;
use pm_amm::program::PmAmm;

use onair_core::{Config as CoreConfig, Creator as CoreCreator};
use onair_proof::Verdict;
use quorum_vaults::{Allowance, Vault};

pub mod seeds {
    pub const LINK: &[u8] = b"link";
    /// Per-market pm-AMM authority (system-owned PDA that also pays pm-AMM rent).
    pub const AUTH: &[u8] = b"pm_auth";
    /// Token account (owned by the market authority) that receives the authority's 1% swap fee.
    pub const FEES: &[u8] = b"fees";
    /// Token account (owned by the market authority) that stages Oracle liquidity and payouts.
    pub const STAGE: &[u8] = b"stage";
    pub const LP_YES: &[u8] = b"lp_yes";
    pub const LP_NO: &[u8] = b"lp_no";
    /// Grantee-owned token account the Oracle vault pulls repayments from.
    pub const RET: &[u8] = b"ret";
    /// This program's CALLER_AUTH PDA: signs onair_core add/release exposure (wave 1g).
    pub const CALLER_AUTH: &[u8] = onair_core::seeds::CALLER_AUTH;
    /// pm-AMM's own seeds.
    pub const PM_MARKET: &[u8] = b"market";
    pub const PM_LP: &[u8] = b"lp";
}

pub mod kind {
    pub const SEGMENT: u8 = 0;
    pub const STREAM: u8 = 1;
    pub const SEASON: u8 = 2;
}

pub mod status {
    pub const OPEN: u8 = 0;
    pub const RESOLVED: u8 = 1;
    /// Verdict was void (or the market went stale): pm-AMM is left unresolved (it has no void side) and every
    /// holder hands YES or NO in through `refund_void` for 0.5 each (wave 1g), until the liquidity is collected.
    pub const VOID: u8 = 2;
    /// Resolved and the Oracle vault's LP position was collected back.
    pub const COLLECTED: u8 = 3;
}

/// pm-AMM minimum duration is "end_ts > now + 300".
pub const MIN_DURATION_SECS: i64 = 300;
/// Audit r2 / P2-04: floor for the Oracle's first deposit: one whole PTS (6 decimals) in Play, 0.01 SOL in Real, so a
/// market is never funded with dust (its depth, and the perp's oi_cap derived from it, would be set by the next LP).
/// `MIN_SEED` is the Play floor; use `min_seed(mode)`.
pub const MIN_SEED: u64 = 1_000_000;
pub const MIN_SEED_REAL: u64 = 10_000_000;
/// P2-09 / P2-04: the most Oracle liquidity a market can take when its funder is the creator rather than the Onair admin
/// (the admin path is not capped here): 10,000 PTS in Play, 5 SOL in Real. Cumulative per market (`lp_deposited`).
pub const MAX_CREATOR_SEED: u64 = 10_000_000_000;
pub const MAX_CREATOR_SEED_REAL: u64 = 5_000_000_000;
/// P2-08: a creator's seed price off 50% costs the Oracle about `d^2 * 70%` of the seed (d = |p - 0.5| * 2, measured
/// on the real pm-AMM: 0.7% of the seed at the 55% edge); the creator pays that up front, so the in-band skew is no
/// longer a transfer from the Oracle. In 1e-4 units of d^2.
pub const SKEW_FEE_K_BPS: u128 = 7_000;

/// NF-1 (P2-09 follow-up): a creator-funded market takes at most this many creator deposits (the first one is the seed)
/// and only within `CREATOR_TOPUP_WINDOW_SECS` of creation, so a creator cannot hold a market open and top it up late.
/// Every creator deposit also needs the pool price inside the seed band and pays the skew fee at that price. The admin
/// path is unchanged.
pub const MAX_CREATOR_DEPOSITS: u8 = 3;
pub const CREATOR_TOPUP_WINDOW_SECS: i64 = 900;

pub fn min_seed(mode: u8) -> u64 {
    if mode == onair_core::constants::MODE_REAL { MIN_SEED_REAL } else { MIN_SEED }
}
pub fn max_creator_seed(mode: u8) -> u64 {
    if mode == onair_core::constants::MODE_REAL { MAX_CREATOR_SEED_REAL } else { MAX_CREATOR_SEED }
}
/// P2-08: what the creator pays on the first Oracle deposit for a seed at `price_bps`: seed * (2|p - 0.5|)^2 * 70%.
pub fn skew_fee(seed: u64, price_bps: u16) -> u64 {
    let d = (price_bps as i64 - 5_000).unsigned_abs() as u128 * 2;
    ((seed as u128) * d * d * SKEW_FEE_K_BPS / 1_000_000_000_000u128) as u64
}
/// RT-B-5: the seed price of a creator's market is bounded around 50% (the Oracle puts its liquidity in at that
/// price, so a creator-chosen 1% would let an accomplice take the Oracle's liquidity). House creators set any price.
pub const CREATOR_SEED_PRICE_MIN_BPS: u16 = 4_500;
pub const CREATOR_SEED_PRICE_MAX_BPS: u16 = 5_500;
/// Wave 1g: a void market refunds YES and NO at 0.5 each for at least this long after it voided (and ended)
/// before its liquidity can be collected.
pub const VOID_REFUND_SECS: i64 = 7 * 24 * 3600;
/// Wave 1g: an open market with no verdict this long after its end can be voided by anyone (`void_stale`).
pub const MARKET_STALE_SECS: i64 = 2 * 24 * 3600;
/// Lamports reserved per Metaplex metadata account pm-AMM creates (rent for 679 bytes plus
/// headroom for Metaplex's creation fee).
pub const METADATA_ALLOWANCE: u64 = 25_000_000;
pub const PM_MARKET_LEN: usize = 443;
pub const PM_LP_LEN: usize = 8 + 32 + 32 + 16 + 8 + 16 + 16 + 1 + 16;
pub const MINT_LEN: usize = 82;
pub const TOKEN_ACCOUNT_LEN: usize = 165;
/// Wrapped SOL, the Real-mode mint.
pub const NATIVE_MINT: Pubkey = pubkey!("So11111111111111111111111111111111111111112");

/// One per pm-AMM market. Verdict subject for resolution is this account's key.
/// PDA seeds: [LINK, pm_market].
#[account]
#[derive(InitSpace)]
pub struct MarketLink {
    pub pm_market: Pubkey,
    pub pm_market_id: u64,
    /// onair_calls Stream this market belongs to.
    pub stream: Pubkey,
    pub segment: u32,
    pub kind: u8,
    pub mode: u8,
    pub status: u8,
    /// onair_proof outcome once resolved (1 yes, 2 no, 3 void).
    pub outcome: u8,
    /// Creator wallet that receives 0.5% of volume.
    pub creator: Pubkey,
    pub mint: Pubkey,
    pub authority: Pubkey,
    pub fee_account: Pubkey,
    pub stage: Pubkey,
    pub end_ts: i64,
    pub created_at: i64,
    pub lp_deposited: u64,
    pub lp_returned: u64,
    pub fees_to_creator: u64,
    pub fees_to_oracle: u64,
    pub auth_bump: u8,
    pub bump: u8,
    // ---- appended (wave 1g) ----
    /// When the market voided (verdict or stale); 0 otherwise. The refund window runs from max(end_ts, void_at).
    pub void_at: i64,
    // ---- appended (zero-residual round) ----
    /// P2-08: the seed price the market opened at (the first Oracle deposit's skew fee is computed from it).
    pub seed_price_bps: u16,
    /// P2-06: YES and NO the escrow received on purpose in a void market: the Oracle's own LP tokens and the holders'
    /// refunds. The void winner is the side with the larger count, so a direct token donation cannot tilt it.
    pub void_yes: u64,
    pub void_no: u64,
    // ---- appended (P2/P3 round 2) ----
    /// NF-1: how many deposits a non-admin funder (the creator) has made. A creator may make at most
    /// `MAX_CREATOR_DEPOSITS`, each inside `CREATOR_TOPUP_WINDOW_SECS` of the market's creation.
    pub creator_deposits: u8,
    // ---- appended (R4, NF-E) ----
    /// The market's creator is a house operator (onair_core Creator.is_house at creation): a perp on it is a house perp.
    pub is_house: bool,
}

impl MarketLink {
    /// Earliest time a void market's liquidity can be collected (the refund window has run).
    pub fn refund_ends_at(&self) -> Option<i64> {
        self.end_ts.max(self.void_at).checked_add(VOID_REFUND_SECS)
    }
}

#[event]
pub struct MarketCreated {
    pub link: Pubkey,
    pub pm_market: Pubkey,
    pub pm_market_id: u64,
    pub stream: Pubkey,
    pub segment: u32,
    pub kind: u8,
    pub mode: u8,
    pub creator: Pubkey,
    pub end_ts: i64,
    pub initial_price_bps: u16,
}
#[event]
pub struct LiquidityDeposited {
    pub link: Pubkey,
    pub amount: u64,
    pub total: u64,
}
#[event]
pub struct MarketResolved {
    pub link: Pubkey,
    pub pm_market: Pubkey,
    pub outcome: u8,
    pub verdict: Pubkey,
}
#[event]
pub struct FeesRouted {
    pub link: Pubkey,
    pub to_creator: u64,
    pub to_oracle: u64,
}
/// Wave 1g: a holder handed `yes` YES and `no` NO in to a void market and was paid `payout` (half of each).
#[event]
pub struct VoidRefunded {
    pub link: Pubkey,
    pub holder: Pubkey,
    pub yes: u64,
    pub no: u64,
    pub payout: u64,
}
#[event]
pub struct LiquidityCollected {
    pub link: Pubkey,
    pub returned: u64,
    pub principal: u64,
    pub loss: u64,
    pub gain: u64,
}

#[error_code]
pub enum MarketsError {
    #[msg("end time must be more than 300 s out")]
    EndTooSoon,
    #[msg("unknown market kind")]
    BadKind,
    #[msg("unknown mode")]
    BadMode,
    #[msg("collateral mint does not match the mode")]
    WrongMint,
    #[msg("pm-AMM market address does not match the market id")]
    WrongPmMarket,
    #[msg("market is not open")]
    NotOpen,
    #[msg("market is not resolved")]
    NotResolved,
    #[msg("verdict is not final")]
    VerdictNotFinal,
    #[msg("verdict has no outcome")]
    NoOutcome,
    #[msg("market has not reached its end time")]
    NotEnded,
    #[msg("only the Onair admin may do this")]
    NotAdmin,
    #[msg("vault does not match")]
    WrongVault,
    #[msg("token account does not match")]
    WrongTokenAccount,
    #[msg("liquidity draw did not arrive")]
    DrawShort,
    #[msg("zero amount")]
    ZeroAmount,
    #[msg("nothing to route")]
    NothingToRoute,
    #[msg("math overflow")]
    Overflow,
    #[msg("verdict was not written by the market creator, or is for another mode")]
    WrongVerdict,
    #[msg("a void market's liquidity comes back after its end time")]
    VoidBeforeEnd,
    #[msg("Real-mode markets need the onair_proof resolver registry with enough staked resolvers")]
    TooFewResolvers,
    #[msg("not enough paired collateral yet to refund this much; try a smaller amount or later")]
    RefundNotReady,
    #[msg("the void refund window is still open")]
    RefundWindowOpen,
    #[msg("the market is not stale yet")]
    NotStale,
    #[msg("a verdict exists for this market; it resolves through resolve")]
    VerdictInFlight,
    #[msg("create_market must be followed, in the same transaction, by the Oracle deposit_liquidity for this market")]
    FundingMissing,
    #[msg("the void refund window has closed; the liquidity is collected from now")]
    RefundWindowClosed,
    #[msg("A creator's market must open at a seed price of 45% to 55% (house markets may set any price)")]
    SeedPriceOutOfBand,
    #[msg("a creator-funded market takes at most MAX_CREATOR_SEED of Oracle liquidity")]
    SeedOverCap,
    #[msg("this seed price needs the funder's collateral token account to pay the skew fee")]
    SkewFeeMissing,
    #[msg("only the market creator or the Onair admin may fund a market")]
    NotFunder,
    #[msg("a creator may top a market up only while the pool price is inside the 45% to 55% band")]
    PoolPriceOutOfBand,
    #[msg("a creator makes at most MAX_CREATOR_DEPOSITS deposits into a market")]
    TooManyCreatorDeposits,
    #[msg("a creator may top a market up only in the first minutes after it opens")]
    TopupWindowClosed,
}

/// Audit PMP-1: pm-AMM lets anyone bootstrap and trade a pool the moment it exists, so a market must be funded
/// by the Oracle in the very transaction that creates it: the next top-level instruction is this program's
/// `deposit_liquidity` for this link, and this instruction itself runs at the top level.
fn require_funded_next(ix_sysvar: &AccountInfo, link: &Pubkey, mode: u8) -> Result<()> {
    use anchor_lang::compat::solana_instructions_sysvar::{load_current_index_checked, load_instruction_at_checked};
    let idx = load_current_index_checked(ix_sysvar).map_err(|_| error!(MarketsError::FundingMissing))? as usize;
    let me = load_instruction_at_checked(idx, ix_sysvar).map_err(|_| error!(MarketsError::FundingMissing))?;
    require_keys_eq!(me.program_id, crate::ID, MarketsError::FundingMissing);
    let next = load_instruction_at_checked(idx + 1, ix_sysvar).map_err(|_| error!(MarketsError::FundingMissing))?;
    let disc = <crate::instruction::DepositLiquidity as anchor_lang::Discriminator>::DISCRIMINATOR;
    let amount = next.data.get(8..16).and_then(|b| <[u8; 8]>::try_from(b).ok()).map(u64::from_le_bytes).unwrap_or(0);
    require!(
        next.program_id == crate::ID
            && next.data.get(..8) == Some(disc)
            && amount >= min_seed(mode)
            && next.accounts.get(2).map(|a| a.pubkey) == Some(*link),
        MarketsError::FundingMissing
    );
    Ok(())
}

/// onair_core Creator PDA of a creator wallet: the key a market's verdict is written under.
pub fn creator_pda(wallet: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[onair_core::seeds::CREATOR, wallet.as_ref()], &onair_core::ID).0
}

fn mode_mint(config: &CoreConfig, mode: u8) -> Result<Pubkey> {
    match mode {
        0 => Ok(config.pts_mint),
        1 => Ok(NATIVE_MINT),
        _ => err!(MarketsError::BadMode),
    }
}

/// Make sure a system-owned PDA holds at least `target` lamports, paid by `payer`.
fn top_up<'info>(
    system: &Program<'info, System>,
    payer: &AccountInfo<'info>,
    pda: &AccountInfo<'info>,
    target: u64,
) -> Result<()> {
    let have = pda.lamports();
    if have < target {
        system_program::transfer(
            CpiContext::new(system.key(), system_program::Transfer { from: payer.clone(), to: pda.clone() }),
            target - have,
        )?;
    }
    Ok(())
}

/// Plain token transfer signed by a market authority.
fn auth_transfer<'info>(
    token_program: &Program<'info, Token>,
    from: AccountInfo<'info>,
    to: AccountInfo<'info>,
    authority: AccountInfo<'info>,
    signer: &[&[&[u8]]],
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    token::transfer(
        CpiContext::new_with_signer(token_program.key(), Transfer { from, to, authority }, signer),
        amount,
    )
}

/// The pm-AMM accounts a void refund or a collection touches, all signed for by the market authority.
struct PmCpi<'info> {
    program: AccountInfo<'info>,
    authority: AccountInfo<'info>,
    market: AccountInfo<'info>,
    collateral_mint: AccountInfo<'info>,
    yes_mint: AccountInfo<'info>,
    no_mint: AccountInfo<'info>,
    vault: AccountInfo<'info>,
    lp_position: AccountInfo<'info>,
    lp_yes: AccountInfo<'info>,
    lp_no: AccountInfo<'info>,
    stage: AccountInfo<'info>,
    token_program: AccountInfo<'info>,
}

impl<'info> PmCpi<'info> {
    /// Withdraw the authority's whole LP position (if any) into lp_yes / lp_no. Returns the (YES, NO) it paid out
    /// (measured as the balance change, so tokens already sitting in lp_yes / lp_no are not counted).
    fn withdraw_lp(&self, signer: &[&[&[u8]]]) -> Result<(u64, u64)> {
        let shares = if self.lp_position.data_len() > 0 {
            let data = self.lp_position.try_borrow_data()?;
            let mut slice: &[u8] = &data;
            pm_amm::accounts::LpPosition::try_deserialize(&mut slice)?.shares
        } else {
            0
        };
        if shares == 0 {
            return Ok((0, 0));
        }
        let (y0, n0) = (token_amount(&self.lp_yes)?, token_amount(&self.lp_no)?);
        pm_amm::cpi::withdraw_liquidity(
            CpiContext::new_with_signer(
                self.program.key(),
                pm_amm::cpi::accounts::WithdrawLiquidity {
                    signer: self.authority.clone(),
                    market: self.market.clone(),
                    collateral_mint: self.collateral_mint.clone(),
                    yes_mint: self.yes_mint.clone(),
                    no_mint: self.no_mint.clone(),
                    lp_position: self.lp_position.clone(),
                    user_yes: self.lp_yes.clone(),
                    user_no: self.lp_no.clone(),
                    token_program: self.token_program.clone(),
                },
                signer,
            ),
            shares,
        )?;
        Ok((token_amount(&self.lp_yes)?.saturating_sub(y0), token_amount(&self.lp_no)?.saturating_sub(n0)))
    }

    /// Redeem `pairs` YES+NO from lp_yes / lp_no into the stage at 1 each.
    fn redeem_pairs(&self, signer: &[&[&[u8]]], pairs: u64) -> Result<()> {
        if pairs == 0 {
            return Ok(());
        }
        pm_amm::cpi::redeem_pair(
            CpiContext::new_with_signer(
                self.program.key(),
                pm_amm::cpi::accounts::RedeemPair {
                    signer: self.authority.clone(),
                    market: self.market.clone(),
                    collateral_mint: self.collateral_mint.clone(),
                    yes_mint: self.yes_mint.clone(),
                    no_mint: self.no_mint.clone(),
                    vault: self.vault.clone(),
                    user_yes: self.lp_yes.clone(),
                    user_no: self.lp_no.clone(),
                    user_collateral: self.stage.clone(),
                    token_program: self.token_program.clone(),
                },
                signer,
            ),
            pairs,
        )
    }

    fn resolve(&self, signer: &[&[&[u8]]], side: pm_amm::types::Side) -> Result<()> {
        pm_amm::cpi::resolve_market(
            CpiContext::new_with_signer(
                self.program.key(),
                pm_amm::cpi::accounts::ResolveMarket { signer: self.authority.clone(), market: self.market.clone() },
                signer,
            ),
            side,
        )
    }

    fn claim_winnings(&self, signer: &[&[&[u8]]]) -> Result<()> {
        pm_amm::cpi::claim_winnings(
            CpiContext::new_with_signer(
                self.program.key(),
                pm_amm::cpi::accounts::ClaimWinnings {
                    signer: self.authority.clone(),
                    market: self.market.clone(),
                    collateral_mint: self.collateral_mint.clone(),
                    yes_mint: self.yes_mint.clone(),
                    no_mint: self.no_mint.clone(),
                    vault: self.vault.clone(),
                    user_yes: self.lp_yes.clone(),
                    user_no: self.lp_no.clone(),
                    user_collateral: self.stage.clone(),
                    token_program: self.token_program.clone(),
                },
                signer,
            ),
            0,
        )
    }
}

/// Token account balance read straight from its data (an initialized SPL token account).
fn token_amount(info: &AccountInfo) -> Result<u64> {
    let d = info.try_borrow_data()?;
    let b: [u8; 8] = d.get(64..72).and_then(|x| x.try_into().ok()).ok_or(MarketsError::WrongTokenAccount)?;
    Ok(u64::from_le_bytes(b))
}

/// Wave 1g: the YES mint, NO mint and vault passed beside a pm-AMM market must be that market's (raw reads of
/// its yes_mint, no_mint and vault fields, so the escrow and the void resolution can never use a wrong mint).
fn check_pm_keys(market: &AccountInfo, yes_mint: &Pubkey, no_mint: &Pubkey, vault: &Pubkey) -> Result<()> {
    const YES: usize = 8 + 32 + 8 + 32;
    let d = market.try_borrow_data()?;
    let key = |o: usize| -> Result<Pubkey> {
        let b: [u8; 32] = d.get(o..o + 32).and_then(|x| x.try_into().ok()).ok_or(MarketsError::WrongPmMarket)?;
        Ok(Pubkey::new_from_array(b))
    };
    require_keys_eq!(key(YES)?, *yes_mint, MarketsError::WrongTokenAccount);
    require_keys_eq!(key(YES + 32)?, *no_mint, MarketsError::WrongTokenAccount);
    require_keys_eq!(key(YES + 64)?, *vault, MarketsError::WrongTokenAccount);
    Ok(())
}

/// Mint supply read straight from its data (fresh after CPIs that minted or burned).
fn mint_supply(info: &AccountInfo) -> Result<u64> {
    let d = info.try_borrow_data()?;
    let b: [u8; 8] = d.get(36..44).and_then(|x| x.try_into().ok()).ok_or(MarketsError::WrongTokenAccount)?;
    Ok(u64::from_le_bytes(b))
}

/// onair_core add/release exposure for the market creator, signed by this program's CALLER_AUTH PDA (wave 1g).
fn exposure_cpi<'info>(
    add: bool,
    core_program: AccountInfo<'info>,
    config: AccountInfo<'info>,
    creator: AccountInfo<'info>,
    caller_auth: AccountInfo<'info>,
    caller_bump: u8,
    mode: u8,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let signer: &[&[&[u8]]] = &[&[seeds::CALLER_AUTH, &[caller_bump]]];
    let ctx = CpiContext::new_with_signer(
        core_program.key(),
        onair_core::cpi::accounts::Exposure { config, creator, caller_auth },
        signer,
    );
    if add {
        onair_core::cpi::add_exposure(ctx, mode, amount)
    } else {
        onair_core::cpi::release_exposure(ctx, mode, amount)
    }
}

#[program]
pub mod onair_markets {
    use super::*;

    /// Create a pm-AMM binary market with this program's per-market PDA as authority, linked to
    /// a stream and segment. The signer must be a registered creator (house included). Real mode: the
    /// onair_proof ResolverRegistry is the first trailing account and must hold `REAL_MIN_RESOLVERS` staked
    /// resolvers (`TooFewResolvers`).
    #[allow(clippy::too_many_arguments)]
    pub fn create_market(
        ctx: Context<CreateMarket>,
        market_id: u64,
        end_ts: i64,
        name: String,
        initial_price_bps: u16,
        kind: u8,
        mode: u8,
        stream: Pubkey,
        segment: u32,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(end_ts > now.checked_add(MIN_DURATION_SECS).ok_or(MarketsError::Overflow)?, MarketsError::EndTooSoon);
        // Real mode opens only while a dispute on the market can be heard: the onair_proof ResolverRegistry is
        // the first trailing account and must hold REAL_MIN_RESOLVERS resolvers. Play is not gated.
        if mode == onair_core::constants::MODE_REAL {
            let reg = ctx.remaining_accounts.first().ok_or_else(|| error!(MarketsError::TooFewResolvers))?;
            require!(
                onair_proof::staked_resolvers(reg)? >= onair_proof::params::REAL_MIN_RESOLVERS,
                MarketsError::TooFewResolvers
            );
        }
        require!(kind <= kind::SEASON, MarketsError::BadKind);
        if !ctx.accounts.core_creator.is_house {
            require!(
                (CREATOR_SEED_PRICE_MIN_BPS..=CREATOR_SEED_PRICE_MAX_BPS).contains(&initial_price_bps),
                MarketsError::SeedPriceOutOfBand
            );
        }
        require_keys_eq!(ctx.accounts.collateral_mint.key(), mode_mint(&ctx.accounts.core_config, mode)?, MarketsError::WrongMint);
        let (expected, _) = Pubkey::find_program_address(&[seeds::PM_MARKET, &market_id.to_le_bytes()], &pm_amm::ID);
        require_keys_eq!(ctx.accounts.pm_market.key(), expected, MarketsError::WrongPmMarket);

        // The authority PDA is pm-AMM's payer: fund rent for the market, two mints, the vault
        // and two metadata accounts, and keep it rent-exempt as a bare system account.
        let rent = Rent::get()?;
        let need = rent.minimum_balance(PM_MARKET_LEN)
            + 2 * rent.minimum_balance(MINT_LEN)
            + rent.minimum_balance(TOKEN_ACCOUNT_LEN)
            + 2 * METADATA_ALLOWANCE
            + rent.minimum_balance(0);
        top_up(&ctx.accounts.system_program, &ctx.accounts.creator.to_account_info(), &ctx.accounts.authority.to_account_info(), need)?;

        let pm_key = ctx.accounts.pm_market.key();
        let auth_bump = ctx.bumps.authority;
        let signer: &[&[&[u8]]] = &[&[seeds::AUTH, pm_key.as_ref(), &[auth_bump]]];
        pm_amm::cpi::initialize_market(
            CpiContext::new_with_signer(
                ctx.accounts.pm_amm_program.key(),
                pm_amm::cpi::accounts::InitializeMarket {
                    authority: ctx.accounts.authority.to_account_info(),
                    market: ctx.accounts.pm_market.to_account_info(),
                    collateral_mint: ctx.accounts.collateral_mint.to_account_info(),
                    yes_mint: ctx.accounts.yes_mint.to_account_info(),
                    no_mint: ctx.accounts.no_mint.to_account_info(),
                    vault: ctx.accounts.pm_vault.to_account_info(),
                    yes_metadata: ctx.accounts.yes_metadata.to_account_info(),
                    no_metadata: ctx.accounts.no_metadata.to_account_info(),
                    token_metadata_program: ctx.accounts.token_metadata_program.to_account_info(),
                    system_program: ctx.accounts.system_program.to_account_info(),
                    token_program: ctx.accounts.token_program.to_account_info(),
                    rent: ctx.accounts.rent.to_account_info(),
                },
                signer,
            ),
            market_id,
            end_ts,
            name,
            initial_price_bps,
        )?;

        let link = &mut ctx.accounts.link;
        link.pm_market = pm_key;
        link.pm_market_id = market_id;
        link.stream = stream;
        link.segment = segment;
        link.kind = kind;
        link.mode = mode;
        link.status = status::OPEN;
        link.outcome = 0;
        link.creator = ctx.accounts.creator.key();
        link.mint = ctx.accounts.collateral_mint.key();
        link.authority = ctx.accounts.authority.key();
        link.fee_account = ctx.accounts.fee_account.key();
        link.stage = ctx.accounts.stage.key();
        link.end_ts = end_ts;
        link.created_at = now;
        link.auth_bump = auth_bump;
        link.bump = ctx.bumps.link;
        link.seed_price_bps = initial_price_bps;
        link.is_house = ctx.accounts.core_creator.is_house;
        require_funded_next(&ctx.accounts.instructions, &link.key(), mode)?;
        emit!(MarketCreated {
            link: link.key(),
            pm_market: pm_key,
            pm_market_id: market_id,
            stream,
            segment,
            kind,
            mode,
            creator: link.creator,
            end_ts,
            initial_price_bps,
        });
        Ok(())
    }

    /// Seed pm-AMM liquidity from the Oracle vault: draw (signed by this program's grantee PDA)
    /// into the market's stage account, then deposit as the market authority. The LP position
    /// belongs to the authority and comes back to the vault through `collect_liquidity`. Wave 1g: the amount
    /// is added to the market creator's onair_core exposure (so the creator needs a bond covering it).
    /// P2-09: the funder (`admin` account, kept under that name for the IDL) is the market's creator or the Onair
    /// admin, so a creator launches and funds a market alone. A creator-funded market is bounded three ways: the
    /// allowance's `max_per_draw` (the draw below), `max_creator_seed` per market, and the creator's bond exposure.
    /// P2-08: on the first deposit of a non-house creator's market the funder also pays the seed-skew fee
    /// (`skew_fee`) from `payer_token` into the market's stage; collect_liquidity hands it to the Oracle vault.
    pub fn deposit_liquidity(ctx: Context<DepositLiquidity>, amount: u64) -> Result<()> {
        require!(amount > 0, MarketsError::ZeroAmount);
        require!(ctx.accounts.link.status == status::OPEN, MarketsError::NotOpen);
        let funder = ctx.accounts.admin.key();
        if funder != ctx.accounts.core_config.admin {
            let link = &ctx.accounts.link;
            require!(
                link.lp_deposited.checked_add(amount).ok_or(MarketsError::Overflow)? <= max_creator_seed(link.mode),
                MarketsError::SeedOverCap
            );
        }
        let is_admin = funder == ctx.accounts.core_config.admin;
        let is_house = ctx.accounts.core_creator.is_house;
        // NF-1: a non-admin (creator) funder is held to the seed rules on EVERY deposit, not only the first: a bounded
        // number of deposits inside a short window, the live pool price inside the seed band, and the skew fee on each
        // deposit at the live price. pm-AMM scales a top-up to the current price, so without this a creator could push
        // the pool away from 50% with an accomplice and then add large unpriced liquidity.
        let mut price_bps = ctx.accounts.link.seed_price_bps;
        if !is_admin {
            let now = Clock::get()?.unix_timestamp;
            let link = &ctx.accounts.link;
            require!(link.creator_deposits < MAX_CREATOR_DEPOSITS, MarketsError::TooManyCreatorDeposits);
            if link.lp_deposited > 0 {
                require!(
                    now <= link.created_at.checked_add(CREATOR_TOPUP_WINDOW_SECS).ok_or(MarketsError::Overflow)?,
                    MarketsError::TopupWindowClosed
                );
                if !is_house {
                    let pmk = &ctx.accounts.pm_market;
                    let secs_left = pmk.end_ts.checked_sub(now).filter(|s| *s > 0).ok_or(MarketsError::PoolPriceOutOfBand)? as u64;
                    let ppm = onair_math::perps::pm_amm_price_ppm(pmk.reserve_yes, pmk.reserve_no, pmk.l_zero, secs_left)
                        .ok_or(MarketsError::PoolPriceOutOfBand)?;
                    price_bps = (ppm / 100) as u16;
                    require!(
                        (CREATOR_SEED_PRICE_MIN_BPS..=CREATOR_SEED_PRICE_MAX_BPS).contains(&price_bps),
                        MarketsError::PoolPriceOutOfBand
                    );
                }
            }
        }
        if !is_house && (ctx.accounts.link.lp_deposited == 0 || !is_admin) {
            let fee = skew_fee(amount, price_bps);
            if fee > 0 {
                let from = ctx.accounts.payer_token.as_ref().ok_or(MarketsError::SkewFeeMissing)?;
                token::transfer(
                    CpiContext::new(
                        ctx.accounts.token_program.key(),
                        Transfer {
                            from: from.to_account_info(),
                            to: ctx.accounts.stage.to_account_info(),
                            authority: ctx.accounts.admin.to_account_info(),
                        },
                    ),
                    fee,
                )?;
            }
        }
        let grantee_bump = ctx.bumps.grantee_auth;
        let gsigner: &[&[&[u8]]] = &[&[quorum_vaults::seeds::GRANTEE_AUTH, &[grantee_bump]]];
        quorum_vaults::cpi::draw(
            CpiContext::new_with_signer(
                ctx.accounts.quorum_vaults_program.key(),
                quorum_vaults::cpi::accounts::Draw {
                    vault: ctx.accounts.oracle_vault.to_account_info(),
                    allowance: ctx.accounts.allowance.to_account_info(),
                    treasury: ctx.accounts.oracle_treasury.to_account_info(),
                    destination: ctx.accounts.stage.to_account_info(),
                    grantee_auth: ctx.accounts.grantee_auth.to_account_info(),
                    token_program: ctx.accounts.token_program.to_account_info(),
                },
                gsigner,
            ),
            amount,
        )?;
        ctx.accounts.stage.reload()?;
        require!(ctx.accounts.stage.amount >= amount, MarketsError::DrawShort);

        let rent = Rent::get()?;
        let need = rent.minimum_balance(PM_LP_LEN) + rent.minimum_balance(0);
        top_up(&ctx.accounts.system_program, &ctx.accounts.admin.to_account_info(), &ctx.accounts.authority.to_account_info(), need)?;

        let pm_key = ctx.accounts.pm_market.key();
        let signer: &[&[&[u8]]] = &[&[seeds::AUTH, pm_key.as_ref(), &[ctx.accounts.link.auth_bump]]];
        pm_amm::cpi::deposit_liquidity(
            CpiContext::new_with_signer(
                ctx.accounts.pm_amm_program.key(),
                pm_amm::cpi::accounts::DepositLiquidity {
                    signer: ctx.accounts.authority.to_account_info(),
                    market: ctx.accounts.pm_market.to_account_info(),
                    collateral_mint: ctx.accounts.collateral_mint.to_account_info(),
                    vault: ctx.accounts.pm_vault.to_account_info(),
                    user_collateral: ctx.accounts.stage.to_account_info(),
                    lp_position: ctx.accounts.lp_position.to_account_info(),
                    system_program: ctx.accounts.system_program.to_account_info(),
                    token_program: ctx.accounts.token_program.to_account_info(),
                },
                signer,
            ),
            amount,
        )?;
        // Wave 1g: the Oracle liquidity at stake sits on the creator's bond, like a call's pot (onair_core
        // add_exposure: refused past exposure_cap_bps of the bond), until collect_liquidity releases it.
        exposure_cpi(
            true,
            ctx.accounts.onair_core_program.to_account_info(),
            ctx.accounts.core_config.to_account_info(),
            ctx.accounts.core_creator.to_account_info(),
            ctx.accounts.caller_auth.to_account_info(),
            ctx.bumps.caller_auth,
            ctx.accounts.link.mode,
            amount,
        )?;
        let link = &mut ctx.accounts.link;
        link.lp_deposited = link.lp_deposited.checked_add(amount).ok_or(MarketsError::Overflow)?;
        if !is_admin {
            link.creator_deposits = link.creator_deposits.saturating_add(1);
        }
        emit!(LiquidityDeposited { link: link.key(), amount, total: link.lp_deposited });
        Ok(())
    }

    /// Resolve from a final (or overturned, which carries the panel's outcome) onair_proof Verdict whose
    /// subject is this link. Yes/No resolves pm-AMM (it requires end time reached); Void leaves pm-AMM
    /// unresolved and marks the link (wave 1g: holders then refund through `refund_void`). A verdict under the wrong mode, or written before `end_ts` (onair_proof
    /// refuses both when the link is passed; this is a backstop), can never resolve the market, so once it is
    /// FINAL it voids the market.
    pub fn resolve(ctx: Context<Resolve>) -> Result<()> {
        let link = &mut ctx.accounts.link;
        require!(link.status == status::OPEN, MarketsError::NotOpen);
        let v = &ctx.accounts.verdict;
        require_keys_eq!(v.creator, creator_pda(&link.creator), MarketsError::WrongVerdict);
        require!(
            v.status == onair_proof::status::FINAL || v.status == onair_proof::status::OVERTURNED,
            MarketsError::VerdictNotFinal
        );
        // A verdict under the wrong mode, or written before the market ended (onair_proof refuses both when the
        // link is passed; this is a backstop), voids the market once FINAL.
        let outcome = if v.mode != link.mode || v.settled_at < link.end_ts { onair_proof::outcome::VOID } else { v.outcome };
        let side = match outcome {
            onair_proof::outcome::YES => Some(pm_amm::types::Side::Yes),
            onair_proof::outcome::NO => Some(pm_amm::types::Side::No),
            onair_proof::outcome::VOID => None,
            _ => return err!(MarketsError::NoOutcome),
        };
        if let Some(side) = side {
            let now = Clock::get()?.unix_timestamp;
            require!(now >= link.end_ts, MarketsError::NotEnded);
            let pm_key = link.pm_market;
            let signer: &[&[&[u8]]] = &[&[seeds::AUTH, pm_key.as_ref(), &[link.auth_bump]]];
            pm_amm::cpi::resolve_market(
                CpiContext::new_with_signer(
                    ctx.accounts.pm_amm_program.key(),
                    pm_amm::cpi::accounts::ResolveMarket {
                        signer: ctx.accounts.authority.to_account_info(),
                        market: ctx.accounts.pm_market.to_account_info(),
                    },
                    signer,
                ),
                side,
            )?;
            link.status = status::RESOLVED;
        } else {
            link.status = status::VOID;
            link.void_at = Clock::get()?.unix_timestamp;
        }
        link.outcome = outcome;
        emit!(MarketResolved { link: link.key(), pm_market: link.pm_market, outcome, verdict: v.key() });
        Ok(())
    }

    /// Split the authority's 1% swap fee: half to the creator (0.5% of volume), half to the
    /// Oracle vault treasury (0.5%). Permissionless.
    pub fn route_fees(ctx: Context<RouteFees>) -> Result<()> {
        let amount = ctx.accounts.fee_account.amount;
        require!(amount > 0, MarketsError::NothingToRoute);
        let to_creator = amount / 2;
        let to_oracle = amount - to_creator;
        let link = &ctx.accounts.link;
        let pm_key = link.pm_market;
        let signer: &[&[&[u8]]] = &[&[seeds::AUTH, pm_key.as_ref(), &[link.auth_bump]]];
        let tp = &ctx.accounts.token_program;
        let auth = ctx.accounts.authority.to_account_info();
        auth_transfer(tp, ctx.accounts.fee_account.to_account_info(), ctx.accounts.creator_token.to_account_info(), auth.clone(), signer, to_creator)?;
        // The Oracle half is vault income: hop to the grantee-owned account and book it.
        auth_transfer(tp, ctx.accounts.fee_account.to_account_info(), ctx.accounts.ret.to_account_info(), auth, signer, to_oracle)?;
        if to_oracle > 0 {
            let gsigner: &[&[&[u8]]] = &[&[quorum_vaults::seeds::GRANTEE_AUTH, &[ctx.bumps.grantee_auth]]];
            quorum_vaults::cpi::book_gain(
                CpiContext::new_with_signer(
                    ctx.accounts.quorum_vaults_program.key(),
                    quorum_vaults::cpi::accounts::Repay {
                        vault: ctx.accounts.oracle_vault.to_account_info(),
                        allowance: ctx.accounts.allowance.to_account_info(),
                        source: ctx.accounts.ret.to_account_info(),
                        treasury: ctx.accounts.oracle_treasury.to_account_info(),
                        grantee_auth: ctx.accounts.grantee_auth.to_account_info(),
                        token_program: ctx.accounts.token_program.to_account_info(),
                    },
                    gsigner,
                ),
                to_oracle,
            )?;
        }
        let link = &mut ctx.accounts.link;
        link.fees_to_creator = link.fees_to_creator.checked_add(to_creator).ok_or(MarketsError::Overflow)?;
        link.fees_to_oracle = link.fees_to_oracle.checked_add(to_oracle).ok_or(MarketsError::Overflow)?;
        emit!(FeesRouted { link: link.key(), to_creator, to_oracle });
        Ok(())
    }

    /// After resolution: claim the authority's LP residuals and winnings from pm-AMM, then hand
    /// everything back to the Oracle vault. Wave 1g, a void market: only once its refund window has run
    /// (`RefundWindowOpen`); the LP comes out and every YES+NO pair the escrow holds is redeemed, then pm-AMM is
    /// resolved to the side the escrow holds in excess (on a tie, the larger supply) and the escrow claims it at 1
    /// (wave 1h). Every escrow token is then worth at least the 0.5 it cost, so the Oracle gets back at least half
    /// a unit for each LP token it held at the void, whatever holders refunded. Late holders claim from pm-AMM,
    /// which backs the winning side 1:1 (nothing is left stranded there): the winning side at 1, the other at 0
    /// (they skipped the refund window). The whole stage goes back to the Oracle vault.
    /// `repay(principal - loss, loss)` closes the drawn principal exactly (amount + loss ==
    /// principal); anything above principal is booked with `book_gain`. The creator's exposure is released.
    /// Permissionless.
    pub fn collect_liquidity(ctx: Context<CollectLiquidity>) -> Result<()> {
        let st = ctx.accounts.link.status;
        require!(st == status::RESOLVED || st == status::VOID, MarketsError::NotResolved);
        let a = &ctx.accounts;
        check_pm_keys(&a.pm_market, &a.yes_mint.key(), &a.no_mint.key(), &a.pm_vault.key())?;
        let pm_key = ctx.accounts.pm_market.key();
        let auth_bump = ctx.accounts.link.auth_bump;
        let signer: &[&[&[u8]]] = &[&[seeds::AUTH, pm_key.as_ref(), &[auth_bump]]];
        let a = &ctx.accounts;
        let pm = PmCpi {
            program: a.pm_amm_program.to_account_info(),
            authority: a.authority.to_account_info(),
            market: a.pm_market.to_account_info(),
            collateral_mint: a.collateral_mint.to_account_info(),
            yes_mint: a.yes_mint.to_account_info(),
            no_mint: a.no_mint.to_account_info(),
            vault: a.pm_vault.to_account_info(),
            lp_position: a.lp_position.to_account_info(),
            lp_yes: a.lp_yes.to_account_info(),
            lp_no: a.lp_no.to_account_info(),
            stage: a.stage.to_account_info(),
            token_program: a.token_program.to_account_info(),
        };
        if st == status::VOID {
            let now = Clock::get()?.unix_timestamp;
            require!(now >= a.link.end_ts, MarketsError::VoidBeforeEnd);
            require!(now >= a.link.refund_ends_at().ok_or(MarketsError::Overflow)?, MarketsError::RefundWindowOpen);
            let (lp_yes_out, lp_no_out) = pm.withdraw_lp(signer)?;
            // P2-06: the void winner is decided by what the escrow received on purpose (the Oracle's LP tokens and
            // the holders' refunds, counted in refund_void), so a token donated into lp_yes / lp_no cannot tilt it.
            let link = &mut ctx.accounts.link;
            link.void_yes = link.void_yes.checked_add(lp_yes_out).ok_or(MarketsError::Overflow)?;
            link.void_no = link.void_no.checked_add(lp_no_out).ok_or(MarketsError::Overflow)?;
            let (counted_yes, counted_no) = (link.void_yes, link.void_no);
            let (y, n) = (token_amount(&pm.lp_yes)?, token_amount(&pm.lp_no)?);
            pm.redeem_pairs(signer, y.min(n))?;
            let (y, n) = (token_amount(&pm.lp_yes)?, token_amount(&pm.lp_no)?);
            // Wave 1h: the side the escrow holds in excess wins and the escrow claims it at 1, before anything goes
            // back. Every token the escrow holds (the Oracle's own LP tokens and every token a holder refunded at
            // 0.5) is then worth at least 0.5, so refunds can never be paid out of the Oracle's stake, whichever
            // tokens a holder chose to refund. Late holders of the other side get 0 (they skipped the window).
            // With no excess (all paired), the side with more supply out, which leaves the least in pm-AMM.
            let yes_wins = if counted_yes != counted_no {
                counted_yes > counted_no
            } else {
                mint_supply(&pm.yes_mint)? >= mint_supply(&pm.no_mint)?
            };
            let side = if yes_wins { pm_amm::types::Side::Yes } else { pm_amm::types::Side::No };
            pm.resolve(signer, side)?;
            if y > 0 || n > 0 {
                pm.claim_winnings(signer)?;
            }
        } else if a.lp_position.data_len() > 0 {
            pm_amm::cpi::claim_lp_residuals(CpiContext::new_with_signer(
                a.pm_amm_program.key(),
                pm_amm::cpi::accounts::ClaimLpResiduals {
                    signer: pm.authority.clone(),
                    market: pm.market.clone(),
                    yes_mint: pm.yes_mint.clone(),
                    no_mint: pm.no_mint.clone(),
                    lp_position: pm.lp_position.clone(),
                    user_yes: pm.lp_yes.clone(),
                    user_no: pm.lp_no.clone(),
                    token_program: pm.token_program.clone(),
                },
                signer,
            ))?;
        }
        if st == status::RESOLVED && (token_amount(&pm.lp_yes)? > 0 || token_amount(&pm.lp_no)? > 0) {
            pm.claim_winnings(signer)?;
        }
        drop(pm);
        ctx.accounts.stage.reload()?;
        // Everything in the stage is this market's: LP pairs, winnings and, after a void, what the refunds left.
        let returned = ctx.accounts.stage.amount;
        let principal = ctx.accounts.link.lp_deposited;
        let back = core::cmp::min(returned, principal);
        let loss = principal - back;
        let gain = returned - back;

        let grantee_bump = ctx.bumps.grantee_auth;
        let gsigner: &[&[&[u8]]] = &[&[quorum_vaults::seeds::GRANTEE_AUTH, &[grantee_bump]]];
        // The vault pulls repayments from a grantee-owned source; the stage belongs to the
        // market authority (pm-AMM needs the payout owner to be the signer), so hop once.
        let tp = &ctx.accounts.token_program;
        auth_transfer(tp, ctx.accounts.stage.to_account_info(), ctx.accounts.ret.to_account_info(), ctx.accounts.authority.to_account_info(), signer, returned)?;
        // Vault repay rule (INTERFACES.md): repay closes exactly the drawn principal
        // (back + loss == principal); anything above it is booked with book_gain.
        let accs = || quorum_vaults::cpi::accounts::Repay {
            vault: ctx.accounts.oracle_vault.to_account_info(),
            allowance: ctx.accounts.allowance.to_account_info(),
            source: ctx.accounts.ret.to_account_info(),
            treasury: ctx.accounts.oracle_treasury.to_account_info(),
            grantee_auth: ctx.accounts.grantee_auth.to_account_info(),
            token_program: ctx.accounts.token_program.to_account_info(),
        };
        let qv = ctx.accounts.quorum_vaults_program.key();
        if principal > 0 {
            quorum_vaults::cpi::repay(CpiContext::new_with_signer(qv, accs(), gsigner), back, loss)?;
        }
        if gain > 0 {
            quorum_vaults::cpi::book_gain(CpiContext::new_with_signer(qv, accs(), gsigner), gain)?;
        }
        exposure_cpi(
            false,
            ctx.accounts.onair_core_program.to_account_info(),
            ctx.accounts.core_config.to_account_info(),
            ctx.accounts.core_creator.to_account_info(),
            ctx.accounts.caller_auth.to_account_info(),
            ctx.bumps.caller_auth,
            ctx.accounts.link.mode,
            principal,
        )?;
        let link = &mut ctx.accounts.link;
        link.lp_returned = returned;
        link.status = status::COLLECTED;
        emit!(LiquidityCollected { link: link.key(), returned, principal, loss, gain });
        Ok(())
    }

    /// Wave 1g: a void market refunds every holder half a unit per YES or NO token. The holder hands `yes` YES
    /// and `no` NO in to the market's escrow (lp_yes / lp_no); the first call also withdraws the Oracle's LP
    /// into it. Every YES+NO pair the escrow then holds is redeemed at 1 into the stage, and the holder is paid
    /// (yes + no) / 2 from it. The Oracle's paired LP collateral and its unpaired LP tokens (which offset the
    /// holders' net side exactly) are the float, so a refund only waits (`RefundNotReady`, nothing moves) when
    /// the escrow is short of the other side; a smaller amount or a later try goes through. Open from the end
    /// of trading (pm-AMM refuses swaps after end_ts) until the liquidity is collected, at least
    /// `VOID_REFUND_SECS` after the void. Permissionless for the holder's own tokens.
    pub fn refund_void(ctx: Context<RefundVoid>, yes: u64, no: u64) -> Result<()> {
        let (lp_yes_out, lp_no_out, payout) = {
            let a = &ctx.accounts;
            require!(a.link.status == status::VOID, MarketsError::NotResolved);
            let now = Clock::get()?.unix_timestamp;
            require!(now >= a.link.end_ts, MarketsError::VoidBeforeEnd);
            // Audit PMP-5: refunds and the collection never overlap (refund_void runs only before `refund_ends_at`,
            // collect_liquidity only from it), so nobody can change the escrow's composition, which decides the void
            // winner, in the collect transaction.
            require!(now < a.link.refund_ends_at().ok_or(MarketsError::Overflow)?, MarketsError::RefundWindowClosed);
            let total = yes.checked_add(no).ok_or(MarketsError::Overflow)?;
            require!(total > 0, MarketsError::ZeroAmount);
            check_pm_keys(&a.pm_market, &a.yes_mint.key(), &a.no_mint.key(), &a.pm_vault.key())?;
            let pm_key = a.pm_market.key();
            let signer: &[&[&[u8]]] = &[&[seeds::AUTH, pm_key.as_ref(), &[a.link.auth_bump]]];
            let pm = PmCpi {
                program: a.pm_amm_program.to_account_info(),
                authority: a.authority.to_account_info(),
                market: a.pm_market.to_account_info(),
                collateral_mint: a.collateral_mint.to_account_info(),
                yes_mint: a.yes_mint.to_account_info(),
                no_mint: a.no_mint.to_account_info(),
                vault: a.pm_vault.to_account_info(),
                lp_position: a.lp_position.to_account_info(),
                lp_yes: a.lp_yes.to_account_info(),
                lp_no: a.lp_no.to_account_info(),
                stage: a.stage.to_account_info(),
                token_program: a.token_program.to_account_info(),
            };
            let (lp_yes_out, lp_no_out) = pm.withdraw_lp(signer)?;
            let tp = a.token_program.key();
            let holder = a.holder.to_account_info();
            for (amount, from, to) in [(yes, &a.holder_yes, &pm.lp_yes), (no, &a.holder_no, &pm.lp_no)] {
                if amount == 0 {
                    continue;
                }
                let from = from.as_ref().ok_or(MarketsError::WrongTokenAccount)?;
                token::transfer(
                    CpiContext::new(tp, Transfer { from: from.to_account_info(), to: to.clone(), authority: holder.clone() }),
                    amount,
                )?;
            }
            let (y, n) = (token_amount(&pm.lp_yes)?, token_amount(&pm.lp_no)?);
            pm.redeem_pairs(signer, y.min(n))?;
            let payout = total / 2;
            require!(token_amount(&pm.stage)? >= payout, MarketsError::RefundNotReady);
            auth_transfer(
                &a.token_program,
                pm.stage.clone(),
                a.holder_collateral.to_account_info(),
                pm.authority.clone(),
                signer,
                payout,
            )?;
            (lp_yes_out, lp_no_out, payout)
        };
        // P2-06: count what the escrow received on purpose (the Oracle's LP tokens and this refund), never donations
        let link = &mut ctx.accounts.link;
        link.void_yes = link.void_yes.checked_add(lp_yes_out).and_then(|v| v.checked_add(yes)).ok_or(MarketsError::Overflow)?;
        link.void_no = link.void_no.checked_add(lp_no_out).and_then(|v| v.checked_add(no)).ok_or(MarketsError::Overflow)?;
        emit!(VoidRefunded { link: link.key(), holder: ctx.accounts.holder.key(), yes, no, payout });
        Ok(())
    }

    /// Audit PMP-8: after the liquidity is collected, whatever the market authority PDA still holds above its
    /// rent-exempt minimum (the unspent Metaplex allowance) goes back to the market creator who paid it.
    /// Permissionless.
    pub fn sweep_authority(ctx: Context<SweepAuthority>) -> Result<()> {
        let floor = Rent::get()?.minimum_balance(0);
        let excess = ctx.accounts.authority.lamports().saturating_sub(floor);
        require!(excess > 0, MarketsError::NothingToRoute);
        let pm_key = ctx.accounts.link.pm_market;
        let signer: &[&[&[u8]]] = &[&[seeds::AUTH, pm_key.as_ref(), &[ctx.accounts.link.auth_bump]]];
        system_program::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.system_program.key(),
                system_program::Transfer { from: ctx.accounts.authority.to_account_info(), to: ctx.accounts.creator.to_account_info() },
                signer,
            ),
            excess,
        )
    }

    /// Wave 1g: an open market with no verdict at all `MARKET_STALE_SECS` after its end voids, so its
    /// collateral never sits in pm-AMM forever (holders then refund through `refund_void`). A market with a
    /// verdict in any state resolves through `resolve` instead (`VerdictInFlight`). Permissionless.
    pub fn void_stale(ctx: Context<VoidStale>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let link = &mut ctx.accounts.link;
        require!(link.status == status::OPEN, MarketsError::NotOpen);
        require!(now >= link.end_ts.checked_add(MARKET_STALE_SECS).ok_or(MarketsError::Overflow)?, MarketsError::NotStale);
        let v = ctx.accounts.verdict.key();
        let (want, _) = Pubkey::find_program_address(
            &[onair_proof::seeds::VERDICT, creator_pda(&link.creator).as_ref(), link.key().as_ref()],
            &onair_proof::ID,
        );
        require_keys_eq!(v, want, MarketsError::WrongVerdict);
        require!(ctx.accounts.verdict.data_is_empty(), MarketsError::VerdictInFlight);
        link.status = status::VOID;
        link.outcome = onair_proof::outcome::VOID;
        link.void_at = now;
        emit!(MarketResolved { link: link.key(), pm_market: link.pm_market, outcome: link.outcome, verdict: Pubkey::default() });
        Ok(())
    }
}

#[derive(Accounts)]
#[instruction(market_id: u64)]
pub struct CreateMarket<'info> {
    #[account(mut)]
    pub creator: Signer<'info>,
    #[account(seeds = [onair_core::seeds::CREATOR, creator.key().as_ref()], bump = core_creator.bump, seeds::program = onair_core::ID)]
    pub core_creator: Box<Account<'info, CoreCreator>>,
    #[account(seeds = [onair_core::seeds::CONFIG], bump = core_config.bump, seeds::program = onair_core::ID)]
    pub core_config: Box<Account<'info, CoreConfig>>,
    #[account(init, payer = creator, space = 8 + MarketLink::INIT_SPACE, seeds = [seeds::LINK, pm_market.key().as_ref()], bump)]
    pub link: Box<Account<'info, MarketLink>>,
    /// CHECK: per-market pm-AMM authority, a bare system account PDA of this program.
    #[account(mut, seeds = [seeds::AUTH, pm_market.key().as_ref()], bump)]
    pub authority: SystemAccount<'info>,
    /// CHECK: created by pm-AMM; address checked against market_id in the handler.
    #[account(mut)]
    pub pm_market: UncheckedAccount<'info>,
    pub collateral_mint: Box<Account<'info, Mint>>,
    /// CHECK: created and checked by pm-AMM (PDA of pm-AMM).
    #[account(mut)]
    pub yes_mint: UncheckedAccount<'info>,
    /// CHECK: created and checked by pm-AMM.
    #[account(mut)]
    pub no_mint: UncheckedAccount<'info>,
    /// CHECK: created and checked by pm-AMM.
    #[account(mut)]
    pub pm_vault: UncheckedAccount<'info>,
    /// CHECK: Metaplex metadata, created by pm-AMM's CPI.
    #[account(mut)]
    pub yes_metadata: UncheckedAccount<'info>,
    /// CHECK: Metaplex metadata, created by pm-AMM's CPI.
    #[account(mut)]
    pub no_metadata: UncheckedAccount<'info>,
    #[account(init, payer = creator, seeds = [seeds::FEES, link.key().as_ref()], bump, token::mint = collateral_mint, token::authority = authority)]
    pub fee_account: Box<Account<'info, TokenAccount>>,
    #[account(init, payer = creator, seeds = [seeds::STAGE, link.key().as_ref()], bump, token::mint = collateral_mint, token::authority = authority)]
    pub stage: Box<Account<'info, TokenAccount>>,
    /// CHECK: pm-AMM checks it is the Metaplex token metadata program.
    pub token_metadata_program: UncheckedAccount<'info>,
    pub pm_amm_program: Program<'info, PmAmm>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    pub rent: Sysvar<'info, Rent>,
    /// CHECK: the instructions sysvar (audit PMP-1: create_market must be followed by the Oracle deposit).
    #[account(address = anchor_lang::compat::solana_instructions_sysvar::ID)]
    pub instructions: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct DepositLiquidity<'info> {
    /// P2-09: the funder: the market's creator wallet or the Onair admin (named `admin` for IDL compatibility).
    #[account(mut, constraint = admin.key() == link.creator || admin.key() == core_config.admin @ MarketsError::NotFunder)]
    pub admin: Signer<'info>,
    #[account(seeds = [onair_core::seeds::CONFIG], bump = core_config.bump, seeds::program = onair_core::ID)]
    pub core_config: Box<Account<'info, CoreConfig>>,
    #[account(mut, has_one = pm_market, has_one = authority, has_one = stage)]
    pub link: Box<Account<'info, MarketLink>>,
    /// CHECK: market authority PDA, matched to link.authority.
    #[account(mut)]
    pub authority: SystemAccount<'info>,
    #[account(mut)]
    pub pm_market: Box<Account<'info, PmMarket>>,
    #[account(address = link.mint)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    /// CHECK: pm-AMM checks has_one vault.
    #[account(mut)]
    pub pm_vault: UncheckedAccount<'info>,
    #[account(mut)]
    pub stage: Box<Account<'info, TokenAccount>>,
    /// CHECK: pm-AMM LP position PDA [lp, market, authority], created by pm-AMM.
    #[account(mut, seeds = [seeds::PM_LP, pm_market.key().as_ref(), authority.key().as_ref()], bump, seeds::program = pm_amm::ID)]
    pub lp_position: UncheckedAccount<'info>,
    #[account(mut, seeds = [quorum_vaults::seeds::VAULT, &[quorum_vaults::kind::ORACLE], &[link.mode]], bump = oracle_vault.bump, seeds::program = quorum_vaults::ID)]
    pub oracle_vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [quorum_vaults::seeds::ALLOWANCE, oracle_vault.key().as_ref(), crate::ID.as_ref()], bump = allowance.bump, seeds::program = quorum_vaults::ID)]
    pub allowance: Box<Account<'info, Allowance>>,
    /// CHECK: Oracle vault treasury, matched to the vault.
    #[account(mut, address = oracle_vault.treasury @ MarketsError::WrongVault)]
    pub oracle_treasury: UncheckedAccount<'info>,
    /// CHECK: this program's grantee PDA, signs the draw.
    #[account(seeds = [quorum_vaults::seeds::GRANTEE_AUTH], bump)]
    pub grantee_auth: UncheckedAccount<'info>,
    pub quorum_vaults_program: Program<'info, quorum_vaults::program::QuorumVaults>,
    pub pm_amm_program: Program<'info, PmAmm>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    /// Wave 1g: the market creator's onair_core Creator (its bond carries the market's exposure).
    #[account(mut, seeds = [onair_core::seeds::CREATOR, link.creator.as_ref()], bump = core_creator.bump, seeds::program = onair_core::ID)]
    pub core_creator: Box<Account<'info, CoreCreator>>,
    /// CHECK: this program's CALLER_AUTH PDA; signs onair_core add/release exposure.
    #[account(seeds = [seeds::CALLER_AUTH], bump)]
    pub caller_auth: UncheckedAccount<'info>,
    pub onair_core_program: Program<'info, onair_core::program::OnairCore>,
    /// P2-08: the funder's collateral token account that pays the seed-skew fee (needed only when the fee is above 0).
    #[account(mut, token::mint = link.mint, token::authority = admin)]
    pub payer_token: Option<Box<Account<'info, TokenAccount>>>,
}

#[derive(Accounts)]
pub struct Resolve<'info> {
    pub cranker: Signer<'info>,
    #[account(mut, has_one = pm_market, has_one = authority)]
    pub link: Box<Account<'info, MarketLink>>,
    /// CHECK: market authority PDA, matched to link.authority; signs pm-AMM resolve.
    pub authority: UncheckedAccount<'info>,
    /// CHECK: pm-AMM market, matched to the link; pm-AMM checks the rest.
    #[account(mut)]
    pub pm_market: UncheckedAccount<'info>,
    /// The link's verdict under the market creator's onair_core Creator PDA (checked in the handler), so a
    /// verdict any other creator wrote for this link is never read.
    #[account(seeds = [onair_proof::seeds::VERDICT, verdict.creator.as_ref(), link.key().as_ref()], bump = verdict.bump, seeds::program = onair_proof::ID)]
    pub verdict: Box<Account<'info, Verdict>>,
    pub pm_amm_program: Program<'info, PmAmm>,
}

#[derive(Accounts)]
pub struct RouteFees<'info> {
    #[account(mut)]
    pub cranker: Signer<'info>,
    #[account(mut, has_one = authority, has_one = fee_account)]
    pub link: Box<Account<'info, MarketLink>>,
    /// CHECK: market authority PDA, matched to link.authority.
    pub authority: UncheckedAccount<'info>,
    #[account(mut)]
    pub fee_account: Box<Account<'info, TokenAccount>>,
    #[account(mut, constraint = creator_token.owner == link.creator @ MarketsError::WrongTokenAccount, constraint = creator_token.mint == link.mint @ MarketsError::WrongTokenAccount)]
    pub creator_token: Box<Account<'info, TokenAccount>>,
    #[account(address = link.mint)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    /// Grantee-owned account the Oracle vault pulls booked income from.
    #[account(init_if_needed, payer = cranker, seeds = [seeds::RET, link.key().as_ref()], bump, token::mint = collateral_mint, token::authority = grantee_auth)]
    pub ret: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [quorum_vaults::seeds::VAULT, &[quorum_vaults::kind::ORACLE], &[link.mode]], bump = oracle_vault.bump, seeds::program = quorum_vaults::ID)]
    pub oracle_vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [quorum_vaults::seeds::ALLOWANCE, oracle_vault.key().as_ref(), crate::ID.as_ref()], bump = allowance.bump, seeds::program = quorum_vaults::ID)]
    pub allowance: Box<Account<'info, Allowance>>,
    /// CHECK: Oracle vault treasury.
    #[account(mut, address = oracle_vault.treasury @ MarketsError::WrongVault)]
    pub oracle_treasury: UncheckedAccount<'info>,
    /// CHECK: this program's grantee PDA, signs book_gain.
    #[account(seeds = [quorum_vaults::seeds::GRANTEE_AUTH], bump)]
    pub grantee_auth: UncheckedAccount<'info>,
    pub quorum_vaults_program: Program<'info, quorum_vaults::program::QuorumVaults>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct CollectLiquidity<'info> {
    #[account(mut)]
    pub cranker: Signer<'info>,
    #[account(mut, has_one = pm_market, has_one = authority, has_one = stage)]
    pub link: Box<Account<'info, MarketLink>>,
    /// CHECK: market authority PDA.
    #[account(mut)]
    pub authority: SystemAccount<'info>,
    /// CHECK: pm-AMM market, matched to the link; its mints and vault are checked against it in the handler
    /// (wave 1g; raw reads keep this context within the BPF stack).
    #[account(mut, owner = pm_amm::ID)]
    pub pm_market: UncheckedAccount<'info>,
    #[account(address = link.mint)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    /// CHECK: pm-AMM YES mint, checked against the market in the handler.
    #[account(mut)]
    pub yes_mint: UncheckedAccount<'info>,
    /// CHECK: pm-AMM NO mint, checked against the market in the handler.
    #[account(mut)]
    pub no_mint: UncheckedAccount<'info>,
    /// CHECK: pm-AMM vault, checked against the market in the handler.
    #[account(mut)]
    pub pm_vault: UncheckedAccount<'info>,
    #[account(mut)]
    pub stage: Box<Account<'info, TokenAccount>>,
    #[account(init_if_needed, payer = cranker, seeds = [seeds::LP_YES, link.key().as_ref()], bump, token::mint = yes_mint, token::authority = authority)]
    pub lp_yes: Box<Account<'info, TokenAccount>>,
    #[account(init_if_needed, payer = cranker, seeds = [seeds::LP_NO, link.key().as_ref()], bump, token::mint = no_mint, token::authority = authority)]
    pub lp_no: Box<Account<'info, TokenAccount>>,
    /// Grantee-owned account the Oracle vault pulls the repayment from.
    #[account(init_if_needed, payer = cranker, seeds = [seeds::RET, link.key().as_ref()], bump, token::mint = collateral_mint, token::authority = grantee_auth)]
    pub ret: Box<Account<'info, TokenAccount>>,
    /// CHECK: pm-AMM LP position of the authority.
    #[account(mut, seeds = [seeds::PM_LP, pm_market.key().as_ref(), authority.key().as_ref()], bump, seeds::program = pm_amm::ID)]
    pub lp_position: UncheckedAccount<'info>,
    #[account(mut, seeds = [quorum_vaults::seeds::VAULT, &[quorum_vaults::kind::ORACLE], &[link.mode]], bump = oracle_vault.bump, seeds::program = quorum_vaults::ID)]
    pub oracle_vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [quorum_vaults::seeds::ALLOWANCE, oracle_vault.key().as_ref(), crate::ID.as_ref()], bump = allowance.bump, seeds::program = quorum_vaults::ID)]
    pub allowance: Box<Account<'info, Allowance>>,
    /// CHECK: Oracle vault treasury.
    #[account(mut, address = oracle_vault.treasury @ MarketsError::WrongVault)]
    pub oracle_treasury: UncheckedAccount<'info>,
    /// CHECK: this program's grantee PDA.
    #[account(seeds = [quorum_vaults::seeds::GRANTEE_AUTH], bump)]
    pub grantee_auth: UncheckedAccount<'info>,
    pub quorum_vaults_program: Program<'info, quorum_vaults::program::QuorumVaults>,
    pub pm_amm_program: Program<'info, PmAmm>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    /// CHECK: onair_core Config PDA (address checked here; onair_core deserializes it in release_exposure).
    #[account(seeds = [onair_core::seeds::CONFIG], bump, seeds::program = onair_core::ID)]
    pub core_config: UncheckedAccount<'info>,
    /// CHECK: wave 1g: the market creator's onair_core Creator PDA (its bond carries the market's exposure);
    /// address checked here, deserialized by onair_core. Unchecked to keep this context within the BPF stack.
    #[account(mut, seeds = [onair_core::seeds::CREATOR, link.creator.as_ref()], bump, seeds::program = onair_core::ID)]
    pub core_creator: UncheckedAccount<'info>,
    /// CHECK: this program's CALLER_AUTH PDA; signs onair_core add/release exposure.
    #[account(seeds = [seeds::CALLER_AUTH], bump)]
    pub caller_auth: UncheckedAccount<'info>,
    pub onair_core_program: Program<'info, onair_core::program::OnairCore>,
}

#[derive(Accounts)]
pub struct RefundVoid<'info> {
    #[account(mut)]
    pub holder: Signer<'info>,
    #[account(mut, has_one = pm_market, has_one = authority, has_one = stage)]
    pub link: Box<Account<'info, MarketLink>>,
    /// CHECK: market authority PDA, matched to link.authority.
    #[account(mut)]
    pub authority: SystemAccount<'info>,
    /// CHECK: pm-AMM market, matched to the link; its mints and vault are checked against it in the handler
    /// (wave 1g; raw reads keep this context within the BPF stack).
    #[account(mut, owner = pm_amm::ID)]
    pub pm_market: UncheckedAccount<'info>,
    #[account(address = link.mint)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    /// CHECK: pm-AMM YES mint, checked against the market in the handler.
    #[account(mut)]
    pub yes_mint: UncheckedAccount<'info>,
    /// CHECK: pm-AMM NO mint, checked against the market in the handler.
    #[account(mut)]
    pub no_mint: UncheckedAccount<'info>,
    /// CHECK: pm-AMM vault, checked against the market in the handler.
    #[account(mut)]
    pub pm_vault: UncheckedAccount<'info>,
    #[account(mut)]
    pub stage: Box<Account<'info, TokenAccount>>,
    #[account(init_if_needed, payer = holder, seeds = [seeds::LP_YES, link.key().as_ref()], bump, token::mint = yes_mint, token::authority = authority)]
    pub lp_yes: Box<Account<'info, TokenAccount>>,
    #[account(init_if_needed, payer = holder, seeds = [seeds::LP_NO, link.key().as_ref()], bump, token::mint = no_mint, token::authority = authority)]
    pub lp_no: Box<Account<'info, TokenAccount>>,
    /// CHECK: pm-AMM LP position of the authority.
    #[account(mut, seeds = [seeds::PM_LP, pm_market.key().as_ref(), authority.key().as_ref()], bump, seeds::program = pm_amm::ID)]
    pub lp_position: UncheckedAccount<'info>,
    /// The holder's YES (needed when `yes` > 0).
    #[account(mut, token::mint = yes_mint, token::authority = holder)]
    pub holder_yes: Option<Box<Account<'info, TokenAccount>>>,
    /// The holder's NO (needed when `no` > 0).
    #[account(mut, token::mint = no_mint, token::authority = holder)]
    pub holder_no: Option<Box<Account<'info, TokenAccount>>>,
    /// Receives the refund (any account of the market's collateral mint).
    #[account(mut, token::mint = collateral_mint)]
    pub holder_collateral: Box<Account<'info, TokenAccount>>,
    pub pm_amm_program: Program<'info, PmAmm>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct SweepAuthority<'info> {
    #[account(has_one = authority, constraint = link.status == status::COLLECTED @ MarketsError::NotResolved)]
    pub link: Box<Account<'info, MarketLink>>,
    /// CHECK: market authority PDA, matched to link.authority.
    #[account(mut)]
    pub authority: SystemAccount<'info>,
    /// CHECK: the market creator's wallet, matched to the link.
    #[account(mut, address = link.creator @ MarketsError::WrongTokenAccount)]
    pub creator: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct VoidStale<'info> {
    pub cranker: Signer<'info>,
    #[account(mut)]
    pub link: Box<Account<'info, MarketLink>>,
    /// CHECK: the link's verdict PDA under the market creator (address checked in the handler); must be empty.
    pub verdict: UncheckedAccount<'info>,
}
