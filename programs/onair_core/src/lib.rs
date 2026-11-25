//! onair_core: config, the Play points mint (PTS) and daily claim, creator bonds with the 80% exposure cap,
//! the house creator, excluded wallets, the non-transferable eligibility pass and reputation tiers.
//!
//! Money custody: bonds sit in one token account per mode (`[b"bond_vault", mode]`), slashed bond moves to a
//! per-mode dispute pool (`[b"dispute_pool", mode]`). Both are owned by the `[b"vault_auth"]` PDA. Mode 0 uses
//! the PTS mint, mode 1 the native mint (wrapped devnet SOL); every instruction runs the same code for both.
use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, Token, TokenAccount};
use anchor_spl::token_2022::Token2022;
use anchor_spl::token_interface as ti;

declare_id!("7bGjfPuWL5GWKnGEDg4e25b1NZ4SgoPcZZCNXrCbSr79");

pub mod seeds {
    pub const CONFIG: &[u8] = b"config";
    pub const CREATOR: &[u8] = b"creator";
    pub const EXCLUDED: &[u8] = b"excluded";
    pub const PROFILE: &[u8] = b"profile";
    /// PDA that other Onair programs sign with when they CPI into core (seeds: [CALLER_AUTH]).
    pub const CALLER_AUTH: &[u8] = b"onair_caller";
    /// Mint authority of the PTS mint and the eligibility pass mint.
    pub const MINT_AUTH: &[u8] = b"mint_auth";
    /// Owner of the bond vaults and dispute pools.
    pub const VAULT_AUTH: &[u8] = b"vault_auth";
    pub const PTS_MINT: &[u8] = b"pts_mint";
    pub const PASS_MINT: &[u8] = b"pass_mint";
    pub const BOND_VAULT: &[u8] = b"bond_vault";
    pub const DISPUTE_POOL: &[u8] = b"dispute_pool";
    /// FeedKeyClaim: [b"feed_key", key], one creator per feed key (RT-C-8).
    pub const FEED_KEY: &[u8] = b"feed_key";
}

pub mod constants {
    use anchor_lang::prelude::*;
    pub const MODE_PLAY: u8 = 0;
    pub const MODE_REAL: u8 = 1;
    pub const PTS_DECIMALS: u8 = 6;
    pub const PTS_UNIT: u64 = 1_000_000;
    /// 1,000 points per wallet per UTC day.
    pub const DAILY_CLAIM: u64 = 1_000 * PTS_UNIT;
    pub const SECONDS_PER_DAY: i64 = 86_400;
    pub const BPS_DENOM: u64 = 10_000;
    /// Bond withdrawals wait this long after the last exposure change (longer than the 10 min dispute window).
    pub const DEFAULT_BOND_COOLDOWN: i64 = 900;
    /// Profile.last_claim value for a wallet that never claimed.
    pub const NEVER: i64 = i64::MIN;
    pub const NATIVE_MINT: Pubkey = pubkey!("So11111111111111111111111111111111111111112");
}

/// Reputation tiers. Thresholds are on `Profile.rep`:
/// bronze >= 100, silver >= 500, gold >= 2,000. Resolvers need silver.
pub mod tiers {
    pub const NONE: u8 = 0;
    pub const BRONZE: u8 = 1;
    pub const SILVER: u8 = 2;
    pub const GOLD: u8 = 3;
    pub const BRONZE_REP: u32 = 100;
    pub const SILVER_REP: u32 = 500;
    pub const GOLD_REP: u32 = 2_000;
    pub const RESOLVER_MIN_TIER: u8 = SILVER;

    pub fn tier_for(rep: u32) -> u8 {
        if rep >= GOLD_REP {
            GOLD
        } else if rep >= SILVER_REP {
            SILVER
        } else if rep >= BRONZE_REP {
            BRONZE
        } else {
            NONE
        }
    }
}

/// FROZEN INTERFACE (wave 0). Fields may be appended, never reordered or removed.
#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    /// Play-mode points mint (PTS). Real mode uses the native mint (wrapped devnet SOL).
    pub pts_mint: Pubkey,
    pub house_creator: Pubkey,
    /// Programs allowed to call add_exposure / release_exposure / slash_bond (their CALLER_AUTH PDAs).
    pub calls_program: Pubkey,
    pub proof_program: Pubkey,
    /// Max exposure as basis points of bond (8000 = 80%).
    pub exposure_cap_bps: u16,
    pub paused: bool,
    pub bump: u8,
    // ---- appended in wave 1 ----
    /// Non-transferable Token-2022 eligibility pass mint (default until init_pass_mint).
    pub pass_mint: Pubkey,
    /// [CALLER_AUTH] PDA of calls_program, cached so the hot path skips find_program_address.
    pub calls_caller: Pubkey,
    /// [CALLER_AUTH] PDA of proof_program.
    pub proof_caller: Pubkey,
    pub bond_cooldown: i64,
    pub mint_auth_bump: u8,
    pub vault_auth_bump: u8,
    // ---- appended in the audit fixes ----
    /// Per mode: disputer bonds forfeited into the dispute pool by an upheld dispute (onair_proof reports them with
    /// `record_forfeit`) and not swept yet. Nothing owes them to anyone, so this is all `sweep_dispute_pool` may
    /// take: a slashed bond in the pool (the reward and the wronged side's budget) is never counted here.
    pub dispute_forfeited: [u64; 2],
}

impl Config {
    pub fn mint_for(&self, mode: u8) -> Option<Pubkey> {
        match mode {
            constants::MODE_PLAY => Some(self.pts_mint),
            constants::MODE_REAL => Some(constants::NATIVE_MINT),
            _ => None,
        }
    }
}

/// FROZEN INTERFACE (wave 0).
#[account]
#[derive(InitSpace)]
pub struct Creator {
    pub authority: Pubkey,
    /// Signs Grade F feed events and Grade R checkpoints for this creator.
    pub feed_key: Pubkey,
    pub is_house: bool,
    /// Bond per mode, in that mode's mint base units. index 0 = play, 1 = real.
    pub bond: [u64; 2],
    pub exposure: [u64; 2],
    pub slashed: [u64; 2],
    pub rep: u32,
    pub bump: u8,
    // ---- appended in wave 1 ----
    /// Unix time of the last add/release exposure; bond withdrawals wait config.bond_cooldown after it.
    pub last_exposure_at: i64,
    /// Open disputes against this creator's verdicts (set by onair_proof). Withdrawals blocked while > 0.
    pub disputes_open: u16,
}

/// Claims a creator feed key for exactly one Creator: the relay maps a signing key to its creator and refuses an
/// ambiguous key, so a second registration of the same public key must not exist (RT-C-8). Created by
/// register_creator / register_house_creator / set_feed_key, closed when the key is rotated away.
#[account]
#[derive(InitSpace)]
pub struct FeedKeyClaim {
    pub creator: Pubkey,
    pub bump: u8,
}

/// FROZEN INTERFACE (wave 0). Existence of this PDA means the wallet may not trade.
#[account]
#[derive(InitSpace)]
pub struct Excluded {
    pub wallet: Pubkey,
    /// 0 = house wallet, 1 = house key, 2 = creator on own stream, 3 = host or contestant, 4 = other
    pub reason: u8,
    pub bump: u8,
}

/// FROZEN INTERFACE (wave 0).
#[account]
#[derive(InitSpace)]
pub struct Profile {
    pub wallet: Pubkey,
    pub last_claim: i64,
    pub rep: u32,
    /// 0 none, 1 bronze, 2 silver, 3 gold
    pub tier: u8,
    pub eligible: bool,
    pub bump: u8,
}

/// True when the Excluded PDA for a wallet does not exist (no data). Other programs can use the same check.
pub fn is_not_excluded(excluded_pda: &AccountInfo) -> bool {
    excluded_pda.data_is_empty()
}

fn init_profile_if_new(profile: &mut Profile, wallet: Pubkey, bump: u8) {
    if profile.wallet == Pubkey::default() {
        profile.wallet = wallet;
        profile.last_claim = constants::NEVER;
        profile.rep = 0;
        profile.tier = tiers::NONE;
        profile.eligible = false;
        profile.bump = bump;
    }
}

/// onair_markets program (Anchor.toml). Wave 1g: its CALLER_AUTH PDA may add and release exposure, so a market's
/// Oracle liquidity sits on the creator's bond like a call's pot (no config field: the PDA is derived).
pub const MARKETS_PROGRAM_ID: Pubkey = pubkey!("HB9SVUvBKM1FnhgZMEA58qKN9Ub4MY9U5eeiUpmXh5ho");

/// onair_calls and onair_proof program ids (Anchor.toml). `initialize` refuses any other pair, so the cached
/// CALLER_AUTH PDAs in Config can never point at a wrong program. The one place the ids are written (onair_proof
/// re-exports them); pinned against `onair_calls::ID` / `onair_proof::ID` by tests/litesvm/tests/audit_core_proof.rs.
pub const CALLS_PROGRAM_ID: Pubkey = pubkey!("7JugJKGoX7FBpsPNQ7vAUL7UEwubkV5Wob4dNVhP5bSk");
pub const PROOF_PROGRAM_ID: Pubkey = pubkey!("TEX3wPwX2XiMc6urY5HWs8YVvpHXv3NqbV6m56pDW4Q");

/// onair_proof ProofConfig: seed and the byte offset of `dispute_window` (8-byte discriminator included). `update_config`
/// refuses a bond cooldown shorter than it. Pinned by tests/litesvm/tests/audit_core_proof.rs.
pub const PROOF_CONFIG_SEED: &[u8] = b"proof_config";
pub const PROOF_CONFIG_DISPUTE_WINDOW_OFFSET: usize = 138;

/// onair_markets' CALLER_AUTH PDA ([CALLER_AUTH] under onair_markets).
pub fn markets_caller() -> Pubkey {
    Pubkey::find_program_address(&[seeds::CALLER_AUTH], &MARKETS_PROGRAM_ID).0
}

/// add/release exposure callers: onair_calls (config.calls_caller) or onair_markets (its CALLER_AUTH PDA). The
/// account is a Signer, so only the owning program can pass it.
fn is_exposure_caller(config: &Config, key: &Pubkey) -> bool {
    *key == config.calls_caller || *key == markets_caller()
}

#[program]
pub mod onair_core {
    use super::*;

    /// One-time setup: config and the PTS mint (6 decimals, PDA mint authority).
    pub fn initialize(
        ctx: Context<Initialize>,
        calls_program: Pubkey,
        proof_program: Pubkey,
        exposure_cap_bps: u16,
    ) -> Result<()> {
        require!(exposure_cap_bps as u64 <= constants::BPS_DENOM, CoreError::BadCap);
        // The caller programs are fixed: a wrong id would cache a CALLER_AUTH nobody can sign with (or one an
        // attacker controls), and Config cannot be re-initialized.
        require_keys_eq!(calls_program, CALLS_PROGRAM_ID, CoreError::WrongProgramId);
        require_keys_eq!(proof_program, PROOF_PROGRAM_ID, CoreError::WrongProgramId);
        let c = &mut ctx.accounts.config;
        c.admin = ctx.accounts.admin.key();
        c.pts_mint = ctx.accounts.pts_mint.key();
        c.house_creator = Pubkey::default();
        c.calls_program = calls_program;
        c.proof_program = proof_program;
        c.exposure_cap_bps = exposure_cap_bps;
        c.paused = false;
        c.bump = ctx.bumps.config;
        c.pass_mint = Pubkey::default();
        c.calls_caller = Pubkey::find_program_address(&[seeds::CALLER_AUTH], &calls_program).0;
        c.proof_caller = Pubkey::find_program_address(&[seeds::CALLER_AUTH], &proof_program).0;
        c.bond_cooldown = constants::DEFAULT_BOND_COOLDOWN;
        c.mint_auth_bump = ctx.bumps.mint_auth;
        c.vault_auth_bump = Pubkey::find_program_address(&[seeds::VAULT_AUTH], &crate::ID).1;
        c.dispute_forfeited = [0; 2];
        emit!(Initialized {
            admin: c.admin,
            pts_mint: c.pts_mint,
            calls_program,
            proof_program,
            exposure_cap_bps,
        });
        Ok(())
    }

    /// Admin: change the cap, the withdrawal cooldown or the pause flag.
    pub fn update_config(
        ctx: Context<AdminConfig>,
        exposure_cap_bps: u16,
        bond_cooldown: i64,
        paused: bool,
    ) -> Result<()> {
        require!(exposure_cap_bps as u64 <= constants::BPS_DENOM, CoreError::BadCap);
        require!(bond_cooldown >= 0, CoreError::BadCooldown);
        // A verdict stays disputable for onair_proof's dispute window after the exposure that backs it is released,
        // so the bond must stay put at least that long (open disputes block withdrawal on their own).
        let pc = &ctx.accounts.proof_config;
        if *pc.owner == ctx.accounts.config.proof_program {
            let data = pc.try_borrow_data()?;
            let o = PROOF_CONFIG_DISPUTE_WINDOW_OFFSET;
            let window = data
                .get(o..o + 8)
                .map(|b| i64::from_le_bytes(b.try_into().unwrap()))
                .ok_or(CoreError::BadCooldown)?;
            require!(bond_cooldown >= window, CoreError::CooldownBelowDisputeWindow);
        }
        let c = &mut ctx.accounts.config;
        c.exposure_cap_bps = exposure_cap_bps;
        c.bond_cooldown = bond_cooldown;
        c.paused = paused;
        emit!(ConfigUpdated { exposure_cap_bps, bond_cooldown, paused });
        Ok(())
    }

    /// Admin: create the bond vault and dispute pool token accounts for a mode.
    pub fn init_mode_vaults(ctx: Context<InitModeVaults>, mode: u8) -> Result<()> {
        emit!(ModeVaultsCreated {
            mode,
            mint: ctx.accounts.mint.key(),
            bond_vault: ctx.accounts.bond_vault.key(),
            dispute_pool: ctx.accounts.dispute_pool.key(),
        });
        Ok(())
    }

    /// Admin: create the eligibility pass mint (Token-2022, NonTransferable, 0 decimals, PDA authority).
    pub fn init_pass_mint(ctx: Context<InitPassMint>) -> Result<()> {
        require_keys_eq!(ctx.accounts.config.pass_mint, Pubkey::default(), CoreError::AlreadySet);
        let size = ti::find_mint_account_size(Some(&vec![
            ti::spl_token_2022::extension::ExtensionType::NonTransferable,
        ]))?;
        let lamports = Rent::get()?.minimum_balance(size);
        let bump = [ctx.bumps.pass_mint];
        let signer: &[&[&[u8]]] = &[&[seeds::PASS_MINT, &bump]];
        anchor_lang::system_program::create_account(
            CpiContext::new_with_signer(
                ctx.accounts.system_program.key(),
                anchor_lang::system_program::CreateAccount {
                    from: ctx.accounts.admin.to_account_info(),
                    to: ctx.accounts.pass_mint.to_account_info(),
                },
                signer,
            ),
            lamports,
            size as u64,
            &ctx.accounts.token_2022_program.key(),
        )?;
        ti::non_transferable_mint_initialize(CpiContext::new(
            ctx.accounts.token_2022_program.key(),
            ti::NonTransferableMintInitialize {
                token_program_id: ctx.accounts.token_2022_program.to_account_info(),
                mint: ctx.accounts.pass_mint.to_account_info(),
            },
        ))?;
        ti::initialize_mint2(
            CpiContext::new(
                ctx.accounts.token_2022_program.key(),
                ti::InitializeMint2 { mint: ctx.accounts.pass_mint.to_account_info() },
            ),
            0,
            &ctx.accounts.mint_auth.key(),
            None,
        )?;
        ctx.accounts.config.pass_mint = ctx.accounts.pass_mint.key();
        emit!(PassMintCreated { pass_mint: ctx.accounts.pass_mint.key() });
        Ok(())
    }

    /// 1,000 points per wallet per UTC day, minted to the wallet's PTS token account. Creates the Profile.
    pub fn claim_daily(ctx: Context<ClaimDaily>) -> Result<()> {
        let config = &ctx.accounts.config;
        require!(!config.paused, CoreError::Paused);
        require!(is_not_excluded(&ctx.accounts.excluded), CoreError::WalletExcluded);
        let now = Clock::get()?.unix_timestamp;
        let today = now.div_euclid(constants::SECONDS_PER_DAY);
        let profile = &mut ctx.accounts.profile;
        init_profile_if_new(profile, ctx.accounts.wallet.key(), ctx.bumps.profile);
        if profile.last_claim != constants::NEVER {
            require!(
                profile.last_claim.div_euclid(constants::SECONDS_PER_DAY) < today,
                CoreError::AlreadyClaimedToday
            );
        }
        profile.last_claim = now;
        let bump = [config.mint_auth_bump];
        let signer: &[&[&[u8]]] = &[&[seeds::MINT_AUTH, &bump]];
        token::mint_to(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                token::MintTo {
                    mint: ctx.accounts.pts_mint.to_account_info(),
                    to: ctx.accounts.wallet_pts.to_account_info(),
                    authority: ctx.accounts.mint_auth.to_account_info(),
                },
                signer,
            ),
            constants::DAILY_CLAIM,
        )?;
        emit!(DailyClaimed { wallet: profile.wallet, amount: constants::DAILY_CLAIM, day: today });
        Ok(())
    }

    /// A creator registers with a feed key (the key that signs Grade F events and checkpoints).
    pub fn register_creator(ctx: Context<RegisterCreator>, feed_key: Pubkey) -> Result<()> {
        require!(!ctx.accounts.config.paused, CoreError::Paused);
        require_keys_neq!(feed_key, Pubkey::default(), CoreError::BadFeedKey);
        let c = &mut ctx.accounts.creator;
        c.authority = ctx.accounts.authority.key();
        c.feed_key = feed_key;
        c.is_house = false;
        c.bump = ctx.bumps.creator;
        c.last_exposure_at = 0;
        let claim = &mut ctx.accounts.feed_key_claim;
        claim.creator = c.key();
        claim.bump = ctx.bumps.feed_key_claim;
        emit!(CreatorRegistered { creator: c.key(), authority: c.authority, feed_key, is_house: false });
        Ok(())
    }

    /// Admin + house wallet: register the house creator. Its wallet and feed key go on the excluded list.
    pub fn register_house_creator(ctx: Context<RegisterHouseCreator>, feed_key: Pubkey) -> Result<()> {
        require_keys_eq!(ctx.accounts.config.house_creator, Pubkey::default(), CoreError::AlreadySet);
        require_keys_neq!(feed_key, Pubkey::default(), CoreError::BadFeedKey);
        require_keys_neq!(feed_key, ctx.accounts.house_authority.key(), CoreError::BadFeedKey);
        let c = &mut ctx.accounts.creator;
        c.authority = ctx.accounts.house_authority.key();
        c.feed_key = feed_key;
        c.is_house = true;
        c.bump = ctx.bumps.creator;
        let creator_key = c.key();
        let claim = &mut ctx.accounts.feed_key_claim;
        claim.creator = creator_key;
        claim.bump = ctx.bumps.feed_key_claim;
        let wallet = c.authority;

        let a = &mut ctx.accounts.authority_excluded;
        a.wallet = wallet;
        a.reason = 0;
        a.bump = ctx.bumps.authority_excluded;
        let f = &mut ctx.accounts.feed_excluded;
        f.wallet = feed_key;
        f.reason = 1;
        f.bump = ctx.bumps.feed_excluded;

        ctx.accounts.config.house_creator = creator_key;
        emit!(CreatorRegistered { creator: creator_key, authority: wallet, feed_key, is_house: true });
        emit!(ExcludedSet { wallet, reason: 0 });
        emit!(ExcludedSet { wallet: feed_key, reason: 1 });
        Ok(())
    }

    /// Rotate the feed key. A house creator's new key must already be on the excluded list.
    pub fn set_feed_key(ctx: Context<SetFeedKey>, new_key: Pubkey) -> Result<()> {
        require_keys_neq!(new_key, Pubkey::default(), CoreError::BadFeedKey);
        if ctx.accounts.creator.is_house {
            let ex = &ctx.accounts.new_key_excluded;
            require!(
                !ex.data_is_empty() && ex.owner == &crate::ID,
                CoreError::HouseKeyNotExcluded
            );
        }
        let c = &mut ctx.accounts.creator;
        let old = c.feed_key;
        require_keys_neq!(new_key, old, CoreError::BadFeedKey);
        let claim = &mut ctx.accounts.new_feed_key_claim;
        claim.creator = c.key();
        claim.bump = ctx.bumps.new_feed_key_claim;
        // Release the old key: close its claim when it is ours.
        let old_claim = ctx.accounts.old_feed_key_claim.to_account_info();
        if !old_claim.data_is_empty() && *old_claim.owner == crate::ID {
            let held = {
                let d = old_claim.try_borrow_data()?;
                FeedKeyClaim::try_deserialize(&mut &d[..])?.creator
            };
            if held == c.key() {
                let auth = ctx.accounts.authority.to_account_info();
                let lamports = old_claim.lamports();
                **old_claim.try_borrow_mut_lamports()? = 0;
                **auth.try_borrow_mut_lamports()? = auth.lamports().checked_add(lamports).ok_or(CoreError::MathOverflow)?;
                old_claim.assign(&anchor_lang::system_program::ID);
                old_claim.resize(0)?;
            }
        }
        c.feed_key = new_key;
        emit!(FeedKeySet { creator: c.key(), old_key: old, new_key });
        Ok(())
    }

    pub fn post_bond(ctx: Context<PostBond>, mode: u8, amount: u64) -> Result<()> {
        require!(!ctx.accounts.config.paused, CoreError::Paused);
        require!(amount > 0, CoreError::ZeroAmount);
        let m = mode_index(mode)?;
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                token::Transfer {
                    from: ctx.accounts.from.to_account_info(),
                    to: ctx.accounts.bond_vault.to_account_info(),
                    authority: ctx.accounts.authority.to_account_info(),
                },
            ),
            amount,
        )?;
        let c = &mut ctx.accounts.creator;
        c.bond[m] = c.bond[m].checked_add(amount).ok_or(CoreError::MathOverflow)?;
        emit!(BondPosted { creator: c.key(), mode, amount, bond: c.bond[m] });
        Ok(())
    }

    /// Withdraw bond. Blocked while exposure in that mode is above zero, while a dispute is open,
    /// or within config.bond_cooldown seconds of the last exposure change.
    pub fn withdraw_bond(ctx: Context<WithdrawBond>, mode: u8, amount: u64) -> Result<()> {
        require!(amount > 0, CoreError::ZeroAmount);
        let m = mode_index(mode)?;
        let config = &ctx.accounts.config;
        let c = &ctx.accounts.creator;
        require!(c.exposure[m] == 0, CoreError::ExposureOpen);
        require!(c.disputes_open == 0, CoreError::DisputeOpen);
        let now = Clock::get()?.unix_timestamp;
        let ready_at = c.last_exposure_at.checked_add(config.bond_cooldown).ok_or(CoreError::MathOverflow)?;
        require!(now >= ready_at, CoreError::BondCooldown);
        require!(amount <= c.bond[m], CoreError::InsufficientBond);
        let bump = [config.vault_auth_bump];
        let signer: &[&[&[u8]]] = &[&[seeds::VAULT_AUTH, &bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                token::Transfer {
                    from: ctx.accounts.bond_vault.to_account_info(),
                    to: ctx.accounts.to.to_account_info(),
                    authority: ctx.accounts.vault_auth.to_account_info(),
                },
                signer,
            ),
            amount,
        )?;
        let c = &mut ctx.accounts.creator;
        c.bond[m] -= amount;
        emit!(BondWithdrawn { creator: c.key(), mode, amount, bond: c.bond[m] });
        Ok(())
    }

    /// FROZEN CPI: called by onair_calls (signed by its CALLER_AUTH PDA) when a creator stream's pools grow, and
    /// (wave 1g) by onair_markets (its CALLER_AUTH PDA) when Oracle liquidity is deposited into a creator's market.
    /// Fails if exposure would exceed exposure_cap_bps of bond.
    pub fn add_exposure(ctx: Context<Exposure>, mode: u8, amount: u64) -> Result<()> {
        let config = &ctx.accounts.config;
        require!(!config.paused, CoreError::Paused);
        require!(is_exposure_caller(config, &ctx.accounts.caller_auth.key()), CoreError::UnauthorizedCaller);
        let m = mode_index(mode)?;
        let c = &mut ctx.accounts.creator;
        let next = c.exposure[m].checked_add(amount).ok_or(CoreError::MathOverflow)?;
        let cap = (c.bond[m] as u128)
            .checked_mul(config.exposure_cap_bps as u128)
            .ok_or(CoreError::MathOverflow)?
            / constants::BPS_DENOM as u128;
        require!((next as u128) <= cap, CoreError::ExposureCapExceeded);
        c.exposure[m] = next;
        c.last_exposure_at = Clock::get()?.unix_timestamp;
        emit!(ExposureChanged { creator: c.key(), mode, delta: amount as i128, exposure: next, cap: cap as u64 });
        Ok(())
    }

    /// FROZEN CPI: releases exposure when a call settles or voids, or a market's liquidity is collected.
    pub fn release_exposure(ctx: Context<Exposure>, mode: u8, amount: u64) -> Result<()> {
        let config = &ctx.accounts.config;
        require!(is_exposure_caller(config, &ctx.accounts.caller_auth.key()), CoreError::UnauthorizedCaller);
        let m = mode_index(mode)?;
        let c = &mut ctx.accounts.creator;
        let next = c.exposure[m].checked_sub(amount).ok_or(CoreError::ExposureUnderflow)?;
        c.exposure[m] = next;
        c.last_exposure_at = Clock::get()?.unix_timestamp;
        let cap = (c.bond[m] as u128) * (config.exposure_cap_bps as u128) / constants::BPS_DENOM as u128;
        emit!(ExposureChanged { creator: c.key(), mode, delta: -(amount as i128), exposure: next, cap: cap as u64 });
        Ok(())
    }

    /// Only onair_proof's CALLER_AUTH PDA. Moves up to `amount` (capped at the bond) into the dispute pool.
    pub fn slash_bond(ctx: Context<SlashBond>, mode: u8, amount: u64) -> Result<()> {
        require_keys_eq!(ctx.accounts.caller_auth.key(), ctx.accounts.config.proof_caller, CoreError::UnauthorizedCaller);
        slash_inner(ctx, mode, amount)
    }

    /// Only onair_calls' CALLER_AUTH PDA, and only against the HOUSE creator's bond (P1-04): a house call whose
    /// operator never revealed voids at no cost to the operator, so the void is priced by moving a slice of the house
    /// bond into the dispute pool, where that call's players claim it. Same effect as `slash_bond`.
    pub fn slash_house_bond(ctx: Context<SlashBond>, mode: u8, amount: u64) -> Result<()> {
        require_keys_eq!(ctx.accounts.caller_auth.key(), ctx.accounts.config.calls_caller, CoreError::UnauthorizedCaller);
        require!(ctx.accounts.creator.is_house, CoreError::HouseOnly);
        slash_inner(ctx, mode, amount)
    }

    /// Only onair_proof: count an open dispute against a creator (blocks bond withdrawal) or close one.
    pub fn set_dispute_hold(ctx: Context<DisputeHold>, open: bool) -> Result<()> {
        require_keys_eq!(
            ctx.accounts.caller_auth.key(),
            ctx.accounts.config.proof_caller,
            CoreError::UnauthorizedCaller
        );
        let c = &mut ctx.accounts.creator;
        c.disputes_open = if open {
            c.disputes_open.checked_add(1).ok_or(CoreError::MathOverflow)?
        } else {
            c.disputes_open.checked_sub(1).ok_or(CoreError::MathOverflow)?
        };
        emit!(DisputeHoldChanged { creator: c.key(), disputes_open: c.disputes_open });
        Ok(())
    }

    /// onair_proof (dispute winners) or onair_calls (wronged side) pay out of the dispute pool.
    pub fn dispute_payout(ctx: Context<DisputePayout>, mode: u8, amount: u64) -> Result<()> {
        let config = &ctx.accounts.config;
        let caller = ctx.accounts.caller_auth.key();
        require!(
            caller == config.proof_caller || caller == config.calls_caller,
            CoreError::UnauthorizedCaller
        );
        mode_index(mode)?;
        require!(amount > 0, CoreError::ZeroAmount);
        let bump = [config.vault_auth_bump];
        let signer: &[&[&[u8]]] = &[&[seeds::VAULT_AUTH, &bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                token::Transfer {
                    from: ctx.accounts.dispute_pool.to_account_info(),
                    to: ctx.accounts.to.to_account_info(),
                    authority: ctx.accounts.vault_auth.to_account_info(),
                },
                signer,
            ),
            amount,
        )?;
        emit!(DisputePaid { mode, to: ctx.accounts.to.key(), amount, caller });
        Ok(())
    }

    /// onair_proof (an upheld dispute's bond moved from its escrow into the dispute pool) or onair_calls (a call's
    /// unclaimed dispute remainder, P1-11): nothing owes it to anyone, so the admin may sweep it (`sweep_dispute_pool`).
    pub fn record_forfeit(ctx: Context<RecordForfeit>, mode: u8, amount: u64) -> Result<()> {
        let m = mode_index(mode)?;
        let config = &mut ctx.accounts.config;
        let caller = ctx.accounts.caller_auth.key();
        require!(caller == config.proof_caller || caller == config.calls_caller, CoreError::UnauthorizedCaller);
        config.dispute_forfeited[m] = config.dispute_forfeited[m].checked_add(amount).ok_or(CoreError::MathOverflow)?;
        emit!(DisputeForfeited { mode, amount, forfeited: config.dispute_forfeited[m] });
        Ok(())
    }

    /// Admin: sweep forfeited dispute bonds out of the dispute pool to `to` (the treasury). Bounded by
    /// `config.dispute_forfeited[mode]`, which only counts upheld-dispute bonds, so the slashed bond a dispute
    /// still owes (the disputer's reward and the wronged side's budget) can never be taken.
    pub fn sweep_dispute_pool(ctx: Context<SweepDisputePool>, mode: u8, amount: u64) -> Result<()> {
        let m = mode_index(mode)?;
        require!(amount > 0, CoreError::ZeroAmount);
        let config = &mut ctx.accounts.config;
        require!(amount <= config.dispute_forfeited[m], CoreError::SweepExceedsFree);
        require!(amount <= ctx.accounts.dispute_pool.amount, CoreError::SweepExceedsFree);
        config.dispute_forfeited[m] -= amount;
        let bump = [config.vault_auth_bump];
        let signer: &[&[&[u8]]] = &[&[seeds::VAULT_AUTH, &bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                token::Transfer {
                    from: ctx.accounts.dispute_pool.to_account_info(),
                    to: ctx.accounts.to.to_account_info(),
                    authority: ctx.accounts.vault_auth.to_account_info(),
                },
                signer,
            ),
            amount,
        )?;
        emit!(DisputePoolSwept { mode, to: ctx.accounts.to.key(), amount, forfeited: config.dispute_forfeited[m] });
        Ok(())
    }

    /// Admin: put a wallet on the excluded list (it may not trade).
    pub fn set_excluded(ctx: Context<SetExcluded>, wallet: Pubkey, reason: u8) -> Result<()> {
        require!(reason <= 4, CoreError::BadReason);
        let e = &mut ctx.accounts.excluded;
        e.wallet = wallet;
        e.reason = reason;
        e.bump = ctx.bumps.excluded;
        emit!(ExcludedSet { wallet, reason });
        Ok(())
    }

    /// Admin: take a wallet off the excluded list.
    pub fn clear_excluded(_ctx: Context<ClearExcluded>, wallet: Pubkey) -> Result<()> {
        emit!(ExcludedCleared { wallet });
        Ok(())
    }

    /// Admin: mint the non-transferable eligibility pass (one human per wallet, checked off chain) and
    /// mark the Profile eligible.
    pub fn issue_pass(ctx: Context<IssuePass>) -> Result<()> {
        require!(is_not_excluded(&ctx.accounts.excluded), CoreError::WalletExcluded);
        let wallet = ctx.accounts.wallet.key();
        let profile = &mut ctx.accounts.profile;
        init_profile_if_new(profile, wallet, ctx.bumps.profile);
        require!(!profile.eligible, CoreError::AlreadyEligible);
        if ctx.accounts.wallet_pass.amount == 0 {
            let bump = [ctx.accounts.config.mint_auth_bump];
            let signer: &[&[&[u8]]] = &[&[seeds::MINT_AUTH, &bump]];
            ti::mint_to(
                CpiContext::new_with_signer(
                    ctx.accounts.token_2022_program.key(),
                    ti::MintTo {
                        mint: ctx.accounts.pass_mint.to_account_info(),
                        to: ctx.accounts.wallet_pass.to_account_info(),
                        authority: ctx.accounts.mint_auth.to_account_info(),
                    },
                    signer,
                ),
                1,
            )?;
        }
        profile.eligible = true;
        emit!(PassIssued { wallet });
        Ok(())
    }

    /// Admin: mark a Profile ineligible. The pass token cannot move; Profile.eligible is what programs read.
    pub fn revoke_pass(ctx: Context<RevokePass>) -> Result<()> {
        let p = &mut ctx.accounts.profile;
        p.eligible = false;
        emit!(PassRevoked { wallet: p.wallet });
        Ok(())
    }

    /// Admin or onair_proof's CALLER_AUTH PDA: move a profile's rep by `delta` (floored at 0) and retier.
    pub fn update_reputation(ctx: Context<UpdateReputation>, delta: i32) -> Result<()> {
        let config = &ctx.accounts.config;
        let who = ctx.accounts.authority.key();
        require!(who == config.admin || who == config.proof_caller, CoreError::UnauthorizedCaller);
        let p = &mut ctx.accounts.profile;
        let next = (p.rep as i64).checked_add(delta as i64).ok_or(CoreError::MathOverflow)?;
        p.rep = next.clamp(0, u32::MAX as i64) as u32;
        p.tier = tiers::tier_for(p.rep);
        emit!(ReputationUpdated { wallet: p.wallet, delta, rep: p.rep, tier: p.tier });
        Ok(())
    }
}

fn mode_index(mode: u8) -> Result<usize> {
    require!(mode <= constants::MODE_REAL, CoreError::BadMode);
    Ok(mode as usize)
}

/// Moves up to `amount` (capped at the bond) from the bond vault into the dispute pool. The caller has checked
/// which program may slash.
fn slash_inner(ctx: Context<SlashBond>, mode: u8, amount: u64) -> Result<()> {
    let config = &ctx.accounts.config;
    let m = mode_index(mode)?;
    let take = amount.min(ctx.accounts.creator.bond[m]);
    if take > 0 {
        let bump = [config.vault_auth_bump];
        let signer: &[&[&[u8]]] = &[&[seeds::VAULT_AUTH, &bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                token::Transfer {
                    from: ctx.accounts.bond_vault.to_account_info(),
                    to: ctx.accounts.dispute_pool.to_account_info(),
                    authority: ctx.accounts.vault_auth.to_account_info(),
                },
                signer,
            ),
            take,
        )?;
    }
    let c = &mut ctx.accounts.creator;
    c.bond[m] -= take;
    c.slashed[m] = c.slashed[m].checked_add(take).ok_or(CoreError::MathOverflow)?;
    emit!(BondSlashed { creator: c.key(), mode, requested: amount, slashed: take, bond: c.bond[m] });
    Ok(())
}

// ---------------------------------------------------------------- accounts

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [seeds::CONFIG], bump)]
    pub config: Account<'info, Config>,
    /// CHECK: PDA used only as a mint authority.
    #[account(seeds = [seeds::MINT_AUTH], bump)]
    pub mint_auth: UncheckedAccount<'info>,
    #[account(
        init, payer = admin, seeds = [seeds::PTS_MINT], bump,
        mint::decimals = constants::PTS_DECIMALS, mint::authority = mint_auth,
    )]
    pub pts_mint: Account<'info, Mint>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    /// This program; its ProgramData names the upgrade authority, the only wallet that may initialize.
    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ CoreError::Unauthorized)]
    pub program: Program<'info, crate::program::OnairCore>,
    #[account(constraint = program_data.upgrade_authority_address == Some(admin.key()) @ CoreError::Unauthorized)]
    pub program_data: Account<'info, ProgramData>,
}

#[derive(Accounts)]
pub struct AdminConfig<'info> {
    #[account(address = config.admin @ CoreError::Unauthorized)]
    pub admin: Signer<'info>,
    #[account(mut, seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    /// CHECK: onair_proof's ProofConfig PDA ([PROOF_CONFIG_SEED] under config.proof_program); its dispute window is
    /// read raw when it exists (empty before onair_proof is initialized).
    #[account(seeds = [PROOF_CONFIG_SEED], seeds::program = config.proof_program, bump)]
    pub proof_config: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct RecordForfeit<'info> {
    #[account(mut, seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    /// onair_proof's CALLER_AUTH PDA.
    pub caller_auth: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(mode: u8)]
pub struct SweepDisputePool<'info> {
    #[account(address = config.admin @ CoreError::Unauthorized)]
    pub admin: Signer<'info>,
    #[account(mut, seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    /// CHECK: vault owner PDA.
    #[account(seeds = [seeds::VAULT_AUTH], bump = config.vault_auth_bump)]
    pub vault_auth: UncheckedAccount<'info>,
    #[account(mut, seeds = [seeds::DISPUTE_POOL, &[mode]], bump)]
    pub dispute_pool: Account<'info, TokenAccount>,
    /// The treasury token account that receives the swept funds (same mint as the pool).
    #[account(mut, constraint = to.mint == dispute_pool.mint @ CoreError::BadMode)]
    pub to: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
#[instruction(mode: u8)]
pub struct InitModeVaults<'info> {
    #[account(mut, address = config.admin @ CoreError::Unauthorized)]
    pub admin: Signer<'info>,
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(constraint = Some(mint.key()) == config.mint_for(mode) @ CoreError::BadMode)]
    pub mint: Account<'info, Mint>,
    /// CHECK: PDA that owns the vaults.
    #[account(seeds = [seeds::VAULT_AUTH], bump = config.vault_auth_bump)]
    pub vault_auth: UncheckedAccount<'info>,
    #[account(
        init, payer = admin, seeds = [seeds::BOND_VAULT, &[mode]], bump,
        token::mint = mint, token::authority = vault_auth,
    )]
    pub bond_vault: Account<'info, TokenAccount>,
    #[account(
        init, payer = admin, seeds = [seeds::DISPUTE_POOL, &[mode]], bump,
        token::mint = mint, token::authority = vault_auth,
    )]
    pub dispute_pool: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitPassMint<'info> {
    #[account(mut, address = config.admin @ CoreError::Unauthorized)]
    pub admin: Signer<'info>,
    #[account(mut, seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    /// CHECK: created here as a Token-2022 mint with the NonTransferable extension.
    #[account(mut, seeds = [seeds::PASS_MINT], bump)]
    pub pass_mint: UncheckedAccount<'info>,
    /// CHECK: PDA mint authority.
    #[account(seeds = [seeds::MINT_AUTH], bump = config.mint_auth_bump)]
    pub mint_auth: UncheckedAccount<'info>,
    pub token_2022_program: Program<'info, Token2022>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimDaily<'info> {
    #[account(mut)]
    pub wallet: Signer<'info>,
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        init_if_needed, payer = wallet, space = 8 + Profile::INIT_SPACE,
        seeds = [seeds::PROFILE, wallet.key().as_ref()], bump,
    )]
    pub profile: Account<'info, Profile>,
    /// CHECK: must be empty; the wallet's Excluded PDA.
    #[account(seeds = [seeds::EXCLUDED, wallet.key().as_ref()], bump)]
    pub excluded: UncheckedAccount<'info>,
    #[account(mut, address = config.pts_mint)]
    pub pts_mint: Account<'info, Mint>,
    /// CHECK: PDA mint authority.
    #[account(seeds = [seeds::MINT_AUTH], bump = config.mint_auth_bump)]
    pub mint_auth: UncheckedAccount<'info>,
    #[account(
        init_if_needed, payer = wallet,
        associated_token::mint = pts_mint, associated_token::authority = wallet,
        associated_token::token_program = token_program,
    )]
    pub wallet_pts: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(feed_key: Pubkey)]
pub struct RegisterCreator<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        init, payer = authority, space = 8 + Creator::INIT_SPACE,
        seeds = [seeds::CREATOR, authority.key().as_ref()], bump,
    )]
    pub creator: Account<'info, Creator>,
    /// One creator per feed key: a second registration with the same key fails here (RT-C-8).
    #[account(
        init, payer = authority, space = 8 + FeedKeyClaim::INIT_SPACE,
        seeds = [seeds::FEED_KEY, feed_key.as_ref()], bump,
    )]
    pub feed_key_claim: Account<'info, FeedKeyClaim>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(feed_key: Pubkey)]
pub struct RegisterHouseCreator<'info> {
    #[account(mut, address = config.admin @ CoreError::Unauthorized)]
    pub admin: Signer<'info>,
    #[account(mut, seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    pub house_authority: Signer<'info>,
    #[account(
        init, payer = admin, space = 8 + Creator::INIT_SPACE,
        seeds = [seeds::CREATOR, house_authority.key().as_ref()], bump,
    )]
    pub creator: Account<'info, Creator>,
    #[account(
        init, payer = admin, space = 8 + Excluded::INIT_SPACE,
        seeds = [seeds::EXCLUDED, house_authority.key().as_ref()], bump,
    )]
    pub authority_excluded: Account<'info, Excluded>,
    #[account(
        init, payer = admin, space = 8 + Excluded::INIT_SPACE,
        seeds = [seeds::EXCLUDED, feed_key.as_ref()], bump,
    )]
    pub feed_excluded: Account<'info, Excluded>,
    #[account(
        init, payer = admin, space = 8 + FeedKeyClaim::INIT_SPACE,
        seeds = [seeds::FEED_KEY, feed_key.as_ref()], bump,
    )]
    pub feed_key_claim: Account<'info, FeedKeyClaim>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(new_key: Pubkey)]
pub struct SetFeedKey<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(
        mut, seeds = [seeds::CREATOR, authority.key().as_ref()], bump = creator.bump,
        has_one = authority @ CoreError::Unauthorized,
    )]
    pub creator: Account<'info, Creator>,
    /// CHECK: the new key's Excluded PDA; must exist for a house creator.
    #[account(seeds = [seeds::EXCLUDED, new_key.as_ref()], bump)]
    pub new_key_excluded: UncheckedAccount<'info>,
    /// Claims the new key for this creator; fails when another creator already holds it (RT-C-8).
    #[account(
        init, payer = authority, space = 8 + FeedKeyClaim::INIT_SPACE,
        seeds = [seeds::FEED_KEY, new_key.as_ref()], bump,
    )]
    pub new_feed_key_claim: Account<'info, FeedKeyClaim>,
    /// CHECK: the claim on the key being rotated away (closed to the authority); absent for a creator registered
    /// before claims existed.
    #[account(mut, seeds = [seeds::FEED_KEY, creator.feed_key.as_ref()], bump)]
    pub old_feed_key_claim: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(mode: u8)]
pub struct PostBond<'info> {
    pub authority: Signer<'info>,
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut, seeds = [seeds::CREATOR, authority.key().as_ref()], bump = creator.bump,
        has_one = authority @ CoreError::Unauthorized,
    )]
    pub creator: Account<'info, Creator>,
    #[account(mut, constraint = Some(from.mint) == config.mint_for(mode) @ CoreError::BadMode)]
    pub from: Account<'info, TokenAccount>,
    #[account(mut, seeds = [seeds::BOND_VAULT, &[mode]], bump)]
    pub bond_vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
#[instruction(mode: u8)]
pub struct WithdrawBond<'info> {
    pub authority: Signer<'info>,
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut, seeds = [seeds::CREATOR, authority.key().as_ref()], bump = creator.bump,
        has_one = authority @ CoreError::Unauthorized,
    )]
    pub creator: Account<'info, Creator>,
    #[account(mut, constraint = Some(to.mint) == config.mint_for(mode) @ CoreError::BadMode)]
    pub to: Account<'info, TokenAccount>,
    #[account(mut, seeds = [seeds::BOND_VAULT, &[mode]], bump)]
    pub bond_vault: Account<'info, TokenAccount>,
    /// CHECK: vault owner PDA.
    #[account(seeds = [seeds::VAULT_AUTH], bump = config.vault_auth_bump)]
    pub vault_auth: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

/// FROZEN accounts for add_exposure / release_exposure.
#[derive(Accounts)]
pub struct Exposure<'info> {
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub creator: Account<'info, Creator>,
    /// The calling program's CALLER_AUTH PDA, checked against config.
    pub caller_auth: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(mode: u8)]
pub struct SlashBond<'info> {
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub creator: Account<'info, Creator>,
    /// onair_proof's CALLER_AUTH PDA.
    pub caller_auth: Signer<'info>,
    /// CHECK: vault owner PDA.
    #[account(seeds = [seeds::VAULT_AUTH], bump = config.vault_auth_bump)]
    pub vault_auth: UncheckedAccount<'info>,
    #[account(mut, seeds = [seeds::BOND_VAULT, &[mode]], bump)]
    pub bond_vault: Account<'info, TokenAccount>,
    #[account(mut, seeds = [seeds::DISPUTE_POOL, &[mode]], bump)]
    pub dispute_pool: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct DisputeHold<'info> {
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub creator: Account<'info, Creator>,
    pub caller_auth: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(mode: u8)]
pub struct DisputePayout<'info> {
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    pub caller_auth: Signer<'info>,
    /// CHECK: vault owner PDA.
    #[account(seeds = [seeds::VAULT_AUTH], bump = config.vault_auth_bump)]
    pub vault_auth: UncheckedAccount<'info>,
    #[account(mut, seeds = [seeds::DISPUTE_POOL, &[mode]], bump)]
    pub dispute_pool: Account<'info, TokenAccount>,
    #[account(mut, constraint = to.mint == dispute_pool.mint @ CoreError::BadMode)]
    pub to: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
#[instruction(wallet: Pubkey)]
pub struct SetExcluded<'info> {
    #[account(mut, address = config.admin @ CoreError::Unauthorized)]
    pub admin: Signer<'info>,
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        init, payer = admin, space = 8 + Excluded::INIT_SPACE,
        seeds = [seeds::EXCLUDED, wallet.as_ref()], bump,
    )]
    pub excluded: Account<'info, Excluded>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(wallet: Pubkey)]
pub struct ClearExcluded<'info> {
    #[account(mut, address = config.admin @ CoreError::Unauthorized)]
    pub admin: Signer<'info>,
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, close = admin, seeds = [seeds::EXCLUDED, wallet.as_ref()], bump = excluded.bump)]
    pub excluded: Account<'info, Excluded>,
}

#[derive(Accounts)]
pub struct IssuePass<'info> {
    #[account(mut, address = config.admin @ CoreError::Unauthorized)]
    pub admin: Signer<'info>,
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    /// CHECK: the wallet that receives the pass.
    pub wallet: UncheckedAccount<'info>,
    #[account(
        init_if_needed, payer = admin, space = 8 + Profile::INIT_SPACE,
        seeds = [seeds::PROFILE, wallet.key().as_ref()], bump,
    )]
    pub profile: Account<'info, Profile>,
    /// CHECK: must be empty; the wallet's Excluded PDA.
    #[account(seeds = [seeds::EXCLUDED, wallet.key().as_ref()], bump)]
    pub excluded: UncheckedAccount<'info>,
    #[account(mut, address = config.pass_mint @ CoreError::BadMint)]
    pub pass_mint: InterfaceAccount<'info, ti::Mint>,
    /// CHECK: PDA mint authority.
    #[account(seeds = [seeds::MINT_AUTH], bump = config.mint_auth_bump)]
    pub mint_auth: UncheckedAccount<'info>,
    #[account(
        init_if_needed, payer = admin,
        associated_token::mint = pass_mint, associated_token::authority = wallet,
        associated_token::token_program = token_2022_program,
    )]
    pub wallet_pass: InterfaceAccount<'info, ti::TokenAccount>,
    pub token_2022_program: Program<'info, Token2022>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RevokePass<'info> {
    #[account(address = config.admin @ CoreError::Unauthorized)]
    pub admin: Signer<'info>,
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [seeds::PROFILE, profile.wallet.as_ref()], bump = profile.bump)]
    pub profile: Account<'info, Profile>,
}

#[derive(Accounts)]
pub struct UpdateReputation<'info> {
    /// Admin wallet or onair_proof's CALLER_AUTH PDA.
    pub authority: Signer<'info>,
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [seeds::PROFILE, profile.wallet.as_ref()], bump = profile.bump)]
    pub profile: Account<'info, Profile>,
}

// ---------------------------------------------------------------- events

#[event]
pub struct Initialized {
    pub admin: Pubkey,
    pub pts_mint: Pubkey,
    pub calls_program: Pubkey,
    pub proof_program: Pubkey,
    pub exposure_cap_bps: u16,
}
#[event]
pub struct ConfigUpdated {
    pub exposure_cap_bps: u16,
    pub bond_cooldown: i64,
    pub paused: bool,
}
#[event]
pub struct ModeVaultsCreated {
    pub mode: u8,
    pub mint: Pubkey,
    pub bond_vault: Pubkey,
    pub dispute_pool: Pubkey,
}
#[event]
pub struct PassMintCreated {
    pub pass_mint: Pubkey,
}
#[event]
pub struct DailyClaimed {
    pub wallet: Pubkey,
    pub amount: u64,
    pub day: i64,
}
#[event]
pub struct CreatorRegistered {
    pub creator: Pubkey,
    pub authority: Pubkey,
    pub feed_key: Pubkey,
    pub is_house: bool,
}
#[event]
pub struct FeedKeySet {
    pub creator: Pubkey,
    pub old_key: Pubkey,
    pub new_key: Pubkey,
}
#[event]
pub struct BondPosted {
    pub creator: Pubkey,
    pub mode: u8,
    pub amount: u64,
    pub bond: u64,
}
#[event]
pub struct BondWithdrawn {
    pub creator: Pubkey,
    pub mode: u8,
    pub amount: u64,
    pub bond: u64,
}
#[event]
pub struct ExposureChanged {
    pub creator: Pubkey,
    pub mode: u8,
    pub delta: i128,
    pub exposure: u64,
    pub cap: u64,
}
#[event]
pub struct BondSlashed {
    pub creator: Pubkey,
    pub mode: u8,
    pub requested: u64,
    pub slashed: u64,
    pub bond: u64,
}
#[event]
pub struct DisputeHoldChanged {
    pub creator: Pubkey,
    pub disputes_open: u16,
}
#[event]
pub struct DisputePoolSwept {
    pub mode: u8,
    pub to: Pubkey,
    pub amount: u64,
    pub forfeited: u64,
}
#[event]
pub struct DisputeForfeited {
    pub mode: u8,
    pub amount: u64,
    pub forfeited: u64,
}
#[event]
pub struct DisputePaid {
    pub mode: u8,
    pub to: Pubkey,
    pub amount: u64,
    pub caller: Pubkey,
}
#[event]
pub struct ExcludedSet {
    pub wallet: Pubkey,
    pub reason: u8,
}
#[event]
pub struct ExcludedCleared {
    pub wallet: Pubkey,
}
#[event]
pub struct PassIssued {
    pub wallet: Pubkey,
}
#[event]
pub struct PassRevoked {
    pub wallet: Pubkey,
}
#[event]
pub struct ReputationUpdated {
    pub wallet: Pubkey,
    pub delta: i32,
    pub rep: u32,
    pub tier: u8,
}

// ---------------------------------------------------------------- errors

#[error_code]
pub enum CoreError {
    #[msg("Signer is not allowed to do this")]
    Unauthorized,
    #[msg("Caller PDA is not the configured program's CALLER_AUTH")]
    UnauthorizedCaller,
    #[msg("Mode must be 0 (play) or 1 (real), with that mode's mint")]
    BadMode,
    #[msg("Exposure cap must be at most 10,000 bps")]
    BadCap,
    #[msg("Cooldown must not be negative")]
    BadCooldown,
    #[msg("Program is paused")]
    Paused,
    #[msg("Already set")]
    AlreadySet,
    #[msg("Wallet is on the excluded list")]
    WalletExcluded,
    #[msg("Daily points already claimed today (UTC)")]
    AlreadyClaimedToday,
    #[msg("Feed key is not valid")]
    BadFeedKey,
    #[msg("A house creator's feed key must be on the excluded list first")]
    HouseKeyNotExcluded,
    #[msg("Amount must be above zero")]
    ZeroAmount,
    #[msg("Math overflow")]
    MathOverflow,
    #[msg("Exposure would exceed the cap on bond")]
    ExposureCapExceeded,
    #[msg("Release is larger than the open exposure")]
    ExposureUnderflow,
    #[msg("Exposure is open in this mode")]
    ExposureOpen,
    #[msg("A dispute against this creator is open")]
    DisputeOpen,
    #[msg("Bond cooldown has not passed since the last exposure change")]
    BondCooldown,
    #[msg("Not enough bond")]
    InsufficientBond,
    #[msg("Excluded reason must be 0-4")]
    BadReason,
    #[msg("Wallet already holds an active pass")]
    AlreadyEligible,
    #[msg("Wrong mint")]
    BadMint,
    #[msg("calls_program / proof_program must be the real onair_calls / onair_proof ids")]
    WrongProgramId,
    #[msg("Bond cooldown must be at least onair_proof's dispute window")]
    CooldownBelowDisputeWindow,
    #[msg("Sweep is larger than the forfeited dispute bonds the pool holds")]
    SweepExceedsFree,
    #[msg("House creator only")]
    HouseOnly,
}
