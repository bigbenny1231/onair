//! onair_calls: live 30-second calls on streams, per-user mode wallets, Sentinel seeds on house
//! streams, creator exposure, Ride (a ladder of calls), and native session keys.
//!
//! Money: every mode has one escrow token account (owned by the GRANTEE_AUTH PDA). Deposits
//! credit a Wallet balance; calls, rides and claims move balance internally, so the hot path has
//! no token CPIs and runs on a MagicBlock ephemeral rollup (feature `er`).
use anchor_lang::prelude::*;
use anchor_spl::token_interface::{transfer_checked, TransferChecked};
use onair_math::calls as m;

declare_id!("7JugJKGoX7FBpsPNQ7vAUL7UEwubkV5Wob4dNVhP5bSk");

pub mod contexts;
pub mod errors;
pub mod events;
pub mod logic;
pub mod state;
#[cfg(feature = "er")]
pub mod er;

pub use contexts::*;
#[cfg(feature = "er")]
pub use er::*;
use errors::CallsError;
use events::*;
use logic::*;
use state::*;

/// Runs the CPIs a settle or void leaves behind: Sentinel repay and exposure release.
macro_rules! run_followups {
    ($a:expr, $call_key:expr, $mode:expr, $f:expr) => {{
        let f: Followups = $f;
        if let Some((principal, returned)) = f.repay {
            let s = sentinel_accs(
                &$a.stream, &$a.treasury, &$a.sentinel_vault, &$a.sentinel_allowance, &$a.sentinel_treasury,
                &$a.escrow, &$a.grantee_auth, &$a.token_program, &$a.vaults_program,
            )?;
            let (loss, gain) = sentinel_repay(&s, principal, returned)?;
            emit!(SeedRepaid { call: $call_key, returned, loss, gain, principal });
        }
        if f.release > 0 {
            let core = core_accs(&$a.stream, &$a.core_config, &$a.creator, &$a.caller_auth, &$a.core_program)?;
            exposure_cpi(&core, $call_key, $a.stream.creator, $mode, f.release, false)?;
        }
    }};
}

#[cfg_attr(feature = "er", ephemeral_rollups_sdk::anchor::ephemeral)]
#[program]
pub mod onair_calls {
    use super::*;

    // ------------------------------------------------------------ config

    pub fn init_config(ctx: Context<InitConfig>, keeper: Pubkey, fee_recipients: [Pubkey; 3]) -> Result<()> {
        // First caller must not win: only the program's upgrade authority may create the config.
        require_upgrade_authority(&ctx.accounts.program, &ctx.accounts.program_data, &ctx.accounts.admin.key())?;
        let c = &mut ctx.accounts.config;
        c.admin = ctx.accounts.admin.key();
        c.keeper = keeper;
        c.fee_recipients = fee_recipients;
        c.paused = false;
        c.bump = ctx.bumps.config;
        c.real_pot_cap = 0;
        c.er_validator = Pubkey::default();
        c.house_call_cap_bps = 0;
        c.house_wallet_cap_bps = 0;
        c.house_reserve_bps = 0;
        c.real_wallet_cap_bps = 0;
        c.reveal_grace_secs = 0;
        emit!(CallsConfigSet { admin: c.admin, keeper, fee_recipients, paused: false });
        Ok(())
    }

    /// Admin: the per-call pot cap of Real mode (0 = the 5 SOL default; P1-01) and the ER validator delegations are pinned
    /// to (P1-13). `set_config`'s signature stays as it was.
    pub fn set_extra_config(ctx: Context<SetConfig>, real_pot_cap: u64, er_validator: Pubkey) -> Result<()> {
        let c = &mut ctx.accounts.config;
        c.real_pot_cap = real_pot_cap;
        c.er_validator = er_validator;
        emit!(ExtraConfigSet { real_pot_cap, er_validator });
        Ok(())
    }

    /// Admin (round 2): the stake limits and the reveal grace. Every value 0 = its default (`HOUSE_CALL_CAP_BPS`,
    /// `HOUSE_WALLET_CAP_BPS`, `HOUSE_RESERVE_BPS`, `REAL_WALLET_CAP_BPS`, `REVEAL_GRACE_DEFAULT_SECS`). House limits are bps of
    /// the house bond's exposure cap (N3), `real_wallet_cap_bps` is a share of the Real pot cap (N4), `reveal_grace_secs` is how long a
    /// house operator may still reveal after the watch window (N8; 30..=600). Applies to calls opened afterwards (a call keeps the
    /// deadline it was opened with).
    pub fn set_house_params(
        ctx: Context<SetConfig>,
        house_call_cap_bps: u16,
        house_wallet_cap_bps: u16,
        house_reserve_bps: u16,
        real_wallet_cap_bps: u16,
        reveal_grace_secs: i64,
    ) -> Result<()> {
        require!(house_call_cap_bps <= 10_000 && house_wallet_cap_bps <= 10_000 && real_wallet_cap_bps <= 10_000, CallsError::BadParams);
        require!(house_reserve_bps < 10_000, CallsError::BadParams);
        require!(
            reveal_grace_secs == 0 || (REVEAL_GRACE_MIN_SECS..=REVEAL_GRACE_MAX_SECS).contains(&reveal_grace_secs),
            CallsError::BadParams
        );
        let c = &mut ctx.accounts.config;
        c.house_call_cap_bps = house_call_cap_bps;
        c.house_wallet_cap_bps = house_wallet_cap_bps;
        c.house_reserve_bps = house_reserve_bps;
        c.real_wallet_cap_bps = real_wallet_cap_bps;
        c.reveal_grace_secs = reveal_grace_secs;
        emit!(HouseParamsSet { house_call_cap_bps, house_wallet_cap_bps, house_reserve_bps, real_wallet_cap_bps, reveal_grace_secs });
        Ok(())
    }

    pub fn set_config(ctx: Context<SetConfig>, keeper: Pubkey, fee_recipients: [Pubkey; 3], paused: bool) -> Result<()> {
        let c = &mut ctx.accounts.config;
        c.keeper = keeper;
        c.fee_recipients = fee_recipients;
        c.paused = paused;
        emit!(CallsConfigSet { admin: c.admin, keeper, fee_recipients, paused });
        Ok(())
    }

    /// One escrow per mode. Mode 0 must use core's PTS mint, mode 1 the native mint.
    pub fn init_treasury(ctx: Context<InitTreasury>, mode: u8) -> Result<()> {
        let mint = ctx.accounts.mint.key();
        match mode {
            MODE_PLAY => require_keys_eq!(mint, ctx.accounts.core_config.pts_mint, CallsError::BadMint),
            MODE_REAL => require_keys_eq!(mint, NATIVE_MINT, CallsError::BadMint),
            _ => return err!(CallsError::BadMode),
        }
        let t = &mut ctx.accounts.treasury;
        t.mode = mode;
        t.mint = mint;
        t.escrow = ctx.accounts.escrow.key();
        t.token_program = ctx.accounts.token_program.key();
        t.decimals = ctx.accounts.mint.decimals;
        t.bump = ctx.bumps.treasury;
        emit!(TreasuryCreated { mode, mint, escrow: t.escrow });
        Ok(())
    }

    // ------------------------------------------------------------ wallets

    pub fn deposit(ctx: Context<Deposit>, mode: u8, amount: u64) -> Result<()> {
        require!(amount > 0, CallsError::ZeroAmount);
        let a = &ctx.accounts;
        transfer_checked(
            CpiContext::new(
                a.token_program.key(),
                TransferChecked {
                    from: a.user_token.to_account_info(),
                    mint: a.mint.to_account_info(),
                    to: a.escrow.to_account_info(),
                    authority: a.owner.to_account_info(),
                },
            ),
            amount,
            a.mint.decimals,
        )?;
        let w = &mut ctx.accounts.wallet;
        if w.owner == Pubkey::default() {
            w.owner = ctx.accounts.owner.key();
            w.mode = mode;
            w.bump = ctx.bumps.wallet;
        }
        w.balance = math(w.balance.checked_add(amount))?;
        emit!(WalletDeposited { owner: w.owner, mode, amount, balance: w.balance });
        Ok(())
    }

    pub fn withdraw(ctx: Context<Withdraw>, mode: u8, amount: u64) -> Result<()> {
        require!(amount > 0, CallsError::ZeroAmount);
        let w = &mut ctx.accounts.wallet;
        w.balance = w.balance.checked_sub(amount).ok_or_else(|| error!(CallsError::InsufficientBalance))?;
        let balance = w.balance;
        let a = &ctx.accounts;
        let bump = [ctx.bumps.grantee_auth];
        let signer: &[&[&[u8]]] = &[&[seeds::GRANTEE_AUTH, &bump]];
        transfer_checked(
            CpiContext::new_with_signer(
                a.token_program.key(),
                TransferChecked {
                    from: a.escrow.to_account_info(),
                    mint: a.mint.to_account_info(),
                    to: a.user_token.to_account_info(),
                    authority: a.grantee_auth.to_account_info(),
                },
                signer,
            ),
            amount,
            a.mint.decimals,
        )?;
        emit!(Withdrawn { owner: a.owner.key(), mode, amount, balance });
        Ok(())
    }

    // ------------------------------------------------------------ streams

    /// `label` is the stream's slug; its sha256 is stored on chain (`Stream.label_hash`, P1-16) so a catalog entry can be
    /// pinned to this stream by hash (an empty label stores no hash).
    pub fn create_stream(ctx: Context<CreateStream>, id: u64, mode: u8, coin_mint: Option<Pubkey>, label: String) -> Result<()> {
        require!(!ctx.accounts.config.paused, CallsError::Paused);
        require!(mode <= MODE_REAL, CallsError::BadMode);
        require!(label.len() <= 64, CallsError::LabelTooLong);
        let s = &mut ctx.accounts.stream;
        s.label_hash = if label.is_empty() { [0u8; 32] } else { solana_sha256_hasher::hashv(&[label.as_bytes()]).to_bytes() };
        s.authority = ctx.accounts.authority.key();
        s.creator = ctx.accounts.creator.key();
        s.operator = Pubkey::default();
        s.id = id;
        s.mode = mode;
        s.is_house = ctx.accounts.creator.is_house;
        s.coin_mint = coin_mint.unwrap_or_default();
        s.bump = ctx.bumps.stream;
        s.caller_bump = Pubkey::find_program_address(&[seeds::CALLER_AUTH], &crate::ID).1;
        s.grantee_bump = Pubkey::find_program_address(&[seeds::GRANTEE_AUTH], &crate::ID).1;
        emit!(StreamCreated { stream: s.key(), authority: s.authority, id, mode, is_house: s.is_house, coin_mint: s.coin_mint });
        Ok(())
    }

    pub fn set_stream(ctx: Context<SetStream>, operator: Pubkey, coin_mint: Option<Pubkey>) -> Result<()> {
        let s = &mut ctx.accounts.stream;
        s.operator = operator;
        s.coin_mint = coin_mint.unwrap_or_default();
        emit!(StreamUpdated { stream: s.key(), operator, coin_mint: s.coin_mint });
        Ok(())
    }

    // ------------------------------------------------------------ calls

    /// Opens the next call on a stream: 12 s open, lock, 30 s watch. On house streams it stores
    /// the sealed window secret; the keeper may seed both sides from Sentinel; as a ride rung the
    /// riders' block joins the survive side. Real mode: the onair_proof ResolverRegistry is the first trailing
    /// account and must hold `REAL_MIN_RESOLVERS` staked resolvers (`TooFewResolvers`).
    pub fn open_call(ctx: Context<OpenCall>, args: OpenCallArgs) -> Result<()> {
        let now = now()?;
        let a = &mut *ctx.accounts;
        require!(!a.config.paused, CallsError::Paused);
        let signer = a.signer.key();
        require!(is_runner(&signer, &a.stream, &a.config), CallsError::Unauthorized);
        let call_key = a.call.key();
        let stream_key = a.stream.key();
        let mode = a.stream.mode;
        let is_house = a.stream.is_house;
        // Real mode opens only while a dispute on the call can be heard: the onair_proof ResolverRegistry is
        // passed as the first trailing account and must hold REAL_MIN_RESOLVERS resolvers. Play is not gated.
        if mode == onair_core::constants::MODE_REAL {
            let reg = ctx.remaining_accounts.first().ok_or_else(|| error!(CallsError::TooFewResolvers))?;
            require!(
                onair_proof::staked_resolvers(reg)? >= onair_proof::params::REAL_MIN_RESOLVERS,
                CallsError::TooFewResolvers
            );
            // P1-01: the Real resolver pool (staked in wSOL) must cover the per-call pot cap.
            require!(onair_proof::real_stake_capacity(reg)? >= a.config.pot_cap(), CallsError::RealStakeTooLow);
        }

        if is_house {
            require!(args.secret_hash != [0u8; 32], CallsError::MissingSecret);
            // P1-04: a house stream that voided too many calls without revealing stays closed until the cooloff passes.
            house_void_gate(&mut a.stream, now)?;
            // P1-03: the house creator has a real bond behind its calls (an overturned house verdict slashes it).
            let creator = a.creator.as_ref().ok_or_else(|| error!(CallsError::MissingCoreAccounts))?;
            require_keys_eq!(creator.key(), a.stream.creator, CallsError::MissingCoreAccounts);
            require!(creator.bond[mode as usize] > 0, CallsError::HouseBondRequired);
        }
        if args.holder_threshold > 0 {
            require!(a.stream.coin_mint != Pubkey::default(), CallsError::NoCoin);
            require!(!args.ride_rung, CallsError::BadRide);
        }

        let lock_at = math(now.checked_add(m::OPEN_SECS))?;
        let watch_starts_at = if is_house {
            // estimate until lock_call fixes the drand round
            math(m::drand_round_time(math(m::drand_watch_round(lock_at))?))?
        } else {
            lock_at
        };
        let watch_ends_at = math(watch_starts_at.checked_add(m::WATCH_SECS))?;

        let c = &mut a.call;
        c.stream = stream_key;
        c.index = a.stream.next_call;
        c.question_hash = args.question_hash;
        c.phase = phase::OPEN;
        c.opened_at = now;
        c.lock_at = lock_at;
        c.watch_starts_at = watch_starts_at;
        c.watch_ends_at = watch_ends_at;
        c.reveal_deadline = if is_house { math(watch_ends_at.checked_add(a.config.reveal_grace()))? } else { 0 };
        c.secret_hash = args.secret_hash;
        c.holder_threshold = args.holder_threshold;
        c.rent_payer = signer;
        c.bump = ctx.bumps.call;
        a.stream.next_call = math(a.stream.next_call.checked_add(1))?;

        // Sentinel seeds: equal on both sides, keeper only.
        if args.seed_each > 0 {
            // Sentinel money only seeds house streams (a creator stream has no bond to cover a bad outcome).
            require!(is_house, CallsError::SeedNotAllowed);
            require_keys_eq!(signer, a.config.keeper, CallsError::SeedNotAllowed);
            let total = math(args.seed_each.checked_mul(2))?;
            let s = sentinel_accs(
                &a.stream, &a.treasury, &a.sentinel_vault, &a.sentinel_allowance, &a.sentinel_treasury,
                &a.escrow, &a.grantee_auth, &a.token_program, &a.vaults_program,
            )?;
            sentinel_draw(&s, total)?;
            a.call.seed_each = args.seed_each;
            a.call.yes_pool = args.seed_each;
            a.call.no_pool = args.seed_each;
            emit!(SeedDrawn { call: call_key, seed_each: args.seed_each, total });
            // P1-03: the Sentinel's seed is capital a wrong house verdict would cost, so it counts as exposure on the
            // house bond like a creator's pot does (the cap on bond fails the open when the bond is too small).
            let core = core_accs(&a.stream, &a.core_config, &a.creator, &a.caller_auth, &a.core_program)?;
            exposure_cpi(&core, call_key, a.stream.creator, mode, total, true)?;
            a.call.exposure = total;
        }

        // Ride rung: the riders' block moves from the ride onto the survive side.
        let mut rider_pool = 0u64;
        let mut ride_key = Pubkey::default();
        if args.ride_rung {
            let r = a.ride.as_mut().ok_or_else(|| error!(CallsError::BadRide))?;
            require_keys_eq!(r.key(), a.stream.active_ride, CallsError::BadRide);
            require_keys_eq!(r.stream, stream_key, CallsError::BadRide);
            require!(r.status == ride_status::ACTIVE, CallsError::RideNotActive);
            require!(r.rung_call == Pubkey::default(), CallsError::RideLocked);
            let v = math(m::ride_value(r.total_shares, r.index))?;
            r.balance = math(r.balance.checked_sub(v))?;
            r.rung_call = call_key;
            ride_key = r.key();
            rider_pool = v;
            let survive = r.survive_side;
            let index = r.index;
            let c = &mut a.call;
            c.ride = ride_key;
            c.survive_side = survive;
            c.rider_pool = v;
            c.rider_index = index;
            if survive == m::SIDE_YES {
                c.yes_pool = math(c.yes_pool.checked_add(v))?;
            } else {
                c.no_pool = math(c.no_pool.checked_add(v))?;
            }
            emit!(RideRungOpened { ride: ride_key, call: call_key, rider_pool: v, index });
            if v > 0 {
                let core = core_accs(&a.stream, &a.core_config, &a.creator, &a.caller_auth, &a.core_program)?;
                exposure_cpi(&core, call_key, a.stream.creator, mode, v, true)?;
                a.call.exposure = math(a.call.exposure.checked_add(v))?;
            }
        }
        if mode == onair_core::constants::MODE_REAL {
            require!(math(a.call.total())? <= a.config.pot_cap(), CallsError::PotCapExceeded);
        }

        let c = &a.call;
        emit!(CallOpened {
            stream: stream_key,
            call: call_key,
            index: c.index,
            question_hash: c.question_hash,
            opened_at: now,
            lock_at,
            watch_ends_at,
            is_house,
            secret_hash: c.secret_hash,
            holder_threshold: c.holder_threshold,
            seed_each: c.seed_each,
            ride: ride_key,
            rider_pool,
            yes_pool: c.yes_pool,
            no_pool: c.no_pool,
        });
        Ok(())
    }

    /// Moves `amount` of the wallet's balance onto a side. Signed by the owner or by a session
    /// key. Rejected at or after lock, for excluded wallets, for the creator on their own stream,
    /// and on holder-only calls below the coin threshold.
    pub fn place_call(ctx: Context<PlaceCall>, side: u8, amount: u64) -> Result<()> {
        let now = now()?;
        let a = &mut *ctx.accounts;
        require!(!a.config.paused, CallsError::Paused);
        require!(side == m::SIDE_YES || side == m::SIDE_NO, CallsError::BadSide);
        require!(amount > 0, CallsError::ZeroAmount);
        require!(a.call.phase == phase::OPEN && now < a.call.lock_at, CallsError::CallLocked);
        let owner = a.wallet.owner;
        ensure_not_excluded(&a.excluded.to_account_info())?;
        require_keys_neq!(owner, a.stream.authority, CallsError::OwnStream);
        // P1-04: the people who run the stream (its operator, the keeper) cannot bet on it.
        require!(!is_staff(&owner, &a.stream, &a.config), CallsError::Excluded);
        // N6: the key that signs the stream's Grade F verdicts cannot bet on the stream either (it is passed with the
        // core accounts every place_call already carries).
        let cr = a.creator.as_ref().ok_or_else(|| error!(CallsError::MissingCoreAccounts))?;
        require_keys_eq!(cr.key(), a.stream.creator, CallsError::MissingCoreAccounts);
        require_keys_neq!(owner, cr.feed_key, CallsError::FeedKeyBarred);
        let via_session = authorize(&a.signer.key(), &owner, &mut a.session, amount, now)?;

        if a.call.holder_threshold > 0 {
            let t = a.holder_token.as_ref().ok_or_else(|| error!(CallsError::HolderGate))?;
            require_keys_eq!(t.mint, a.stream.coin_mint, CallsError::HolderGate);
            require_keys_eq!(t.owner, owner, CallsError::HolderGate);
            require!(t.amount >= a.call.holder_threshold, CallsError::HolderGate);
        }

        a.wallet.balance = a.wallet.balance.checked_sub(amount).ok_or_else(|| error!(CallsError::InsufficientBalance))?;
        let call_key = a.call.key();
        let c = &mut a.call;
        if side == m::SIDE_YES {
            c.yes_pool = math(c.yes_pool.checked_add(amount))?;
        } else {
            c.no_pool = math(c.no_pool.checked_add(amount))?;
        }
        let p = &mut a.position;
        if p.call == Pubkey::default() {
            p.call = call_key;
            p.owner = owner;
            p.bump = ctx.bumps.position;
            // P1-08: a session key's rent is the owner's money (the owner funded the key), so it goes back to the owner.
            p.rent_payer = if via_session { owner } else { a.signer.key() };
            c.open_positions = math(c.open_positions.checked_add(1))?;
        }
        if side == m::SIDE_YES {
            p.yes_amount = math(p.yes_amount.checked_add(amount))?;
        } else {
            p.no_amount = math(p.no_amount.checked_add(amount))?;
        }

        // N3 / N4: per-wallet and per-call limits (house bond headroom, Real pot cap), before the exposure is added.
        let wallet_total = math(a.position.yes_amount.checked_add(a.position.no_amount))?;
        check_stake_limits(&a.config, &a.stream, &a.call, a.core_config.as_ref().map(|c| &***c), a.creator.as_ref().map(|c| &***c), wallet_total, amount)?;
        // P1-03: house calls count exposure on the house bond like creator calls do.
        let core = core_accs(&a.stream, &a.core_config, &a.creator, &a.caller_auth, &a.core_program)?;
        exposure_cpi(&core, call_key, a.stream.creator, a.stream.mode, amount, true)?;
        a.call.exposure = math(a.call.exposure.checked_add(amount))?;
        if a.stream.mode == onair_core::constants::MODE_REAL {
            require!(math(a.call.total())? <= a.config.pot_cap(), CallsError::PotCapExceeded);
        }
        emit!(CallPlaced {
            call: call_key,
            owner,
            side,
            amount,
            yes_pool: a.call.yes_pool,
            no_pool: a.call.no_pool,
            session: via_session,
            balance: a.wallet.balance,
        });
        Ok(())
    }

    /// Permissionless once lock_at passes. On house streams it records the drand quicknet round
    /// the watch window starts on: the first round published 2 s or more after lock.
    pub fn lock_call(ctx: Context<LockCall>) -> Result<()> {
        let now = now()?;
        let is_house = ctx.accounts.stream.is_house;
        let key = ctx.accounts.call.key();
        let c = &mut ctx.accounts.call;
        require!(c.phase == phase::OPEN, CallsError::WrongPhase);
        require!(now >= c.lock_at, CallsError::TooEarly);
        c.phase = phase::LOCKED;
        if is_house {
            // N8: the grace the call was opened with (the estimate's deadline minus its watch end) carries over.
            let grace = c.reveal_deadline.saturating_sub(c.watch_ends_at);
            let round = math(m::drand_watch_round(c.lock_at))?;
            c.drand_round = round;
            c.watch_starts_at = math(m::drand_round_time(round))?;
            c.watch_ends_at = math(c.watch_starts_at.checked_add(m::WATCH_SECS))?;
            c.reveal_deadline = math(c.watch_ends_at.checked_add(grace))?;
        }
        emit!(CallLocked {
            call: key,
            drand_round: c.drand_round,
            watch_starts_at: c.watch_starts_at,
            watch_ends_at: c.watch_ends_at,
            reveal_deadline: c.reveal_deadline,
            yes_pool: c.yes_pool,
            no_pool: c.no_pool,
        });
        Ok(())
    }

    /// Permissionless. Reads the onair_proof Verdict for the call, written under the stream's own creator:
    /// YES/NO pays, VOID refunds. House calls take only Grade R verdicts on the call's drand round and sealed
    /// window. A house call voids at the reveal deadline only when no verdict is in flight (none exists, or
    /// a final one that cannot settle a house call). Also steps or busts the ride when the call is a rung,
    /// repays the Sentinel seed, and releases creator exposure.
    pub fn settle_call(ctx: Context<SettleCall>) -> Result<()> {
        let now = now()?;
        let a = &mut *ctx.accounts;
        let call_key = a.call.key();
        let mode = a.stream.mode;
        let is_house = a.stream.is_house;
        require!(a.call.phase == phase::LOCKED, CallsError::WrongPhase);

        let verdict = read_verdict(&a.verdict.to_account_info())?;
        if let Some(v) = &verdict {
            // The PDA is derived from stream.creator; the fields must agree.
            require_keys_eq!(v.subject, call_key, CallsError::BadVerdict);
            require_keys_eq!(v.creator, a.stream.creator, CallsError::BadVerdict);
        }
        // A verdict under the wrong mode (onair_proof refuses one when the Call is passed, so this is a
        // backstop) occupies the call's only verdict PDA and can never settle it. It stays disputable like any
        // other; once it is FINAL (or overturned) the call voids and everyone is refunded. Until then it waits.
        // Wave 1f: so is a verdict written before the call locked (onair_proof refuses one when the Call is
        // passed; a verdict for a call that did not exist yet, or one still open, is never accepted). Wave 1g: on a
        // creator stream, before its watch window ended.
        // Wave 1g: a creator call is not decided before its watch window ends (house calls: lock_at, their
        // verdict must also match the drand round sealed for the window).
        let not_before = if is_house { a.call.lock_at } else { a.call.watch_ends_at };
        let bad_mode = verdict.as_ref().is_some_and(|v| v.mode != mode || v.settled_at < not_before);
        let bad_mode_final = verdict
            .as_ref()
            .is_some_and(|v| bad_mode && matches!(v.status, onair_proof::status::FINAL | onair_proof::status::OVERTURNED));
        // House: the window account must be passed, so a missing account is never read as "nothing sealed".
        // An absent commitment at the PDA is proven on chain: nothing was sealed, no Grade R verdict can match.
        let window = if is_house && !bad_mode {
            let w = a.window.as_ref().ok_or_else(|| error!(CallsError::WindowRequired))?;
            read_commitment(&w.to_account_info())?
        } else {
            None
        };

        use onair_proof::{outcome as o, status as st};
        // R4 (NF-A): a house verdict whose dispute lapsed settles on its original (deterministic, chain-checked) outcome.
        let lapsed_house = verdict.as_ref().filter(|v| is_house && !bad_mode && dispute_lapsed(v)).map(|v| {
            let mut e = v.clone();
            e.outcome = e.original_outcome;
            e
        });
        let usable = lapsed_house.as_ref().or(verdict.as_ref()).filter(|v| {
            !bad_mode && matches!(v.status, st::PROVISIONAL | st::FINAL | st::OVERTURNED) && v.outcome != o::NONE
        });
        let in_flight = verdict.as_ref().is_some_and(|v| matches!(v.status, st::PENDING | st::DISPUTED | st::PROVISIONAL));
        let house_expired = is_house && now > a.call.reveal_deadline;
        let pot = math(a.call.total())?;

        // House: the verdict must be Grade R on this call's drand round, from the window sealed at open.
        let house_err = match usable {
            Some(v) if is_house => house_verdict_check(v, &a.call, window.as_ref(), dispute_made_void(v)).err(),
            _ => None,
        };

        let mut followups = match (usable, house_err) {
            _ if bad_mode_final => {
                let ride = ride_for(&a.call, &mut a.ride)?;
                apply_void(call_key, &mut a.call, ride, void_reason::BAD_VERDICT, now)?
            }
            _ if bad_mode => return err!(CallsError::VerdictNotReady),
            (Some(v), None) => {
                // The pot sizes the dispute bond; record it once while the verdict is still disputable.
                if v.pot == 0 && v.status == st::PROVISIONAL && pot > 0 {
                    let miss = || error!(CallsError::MissingProofAccounts);
                    a.proof_program.as_ref().ok_or_else(miss)?;
                    let cfg = a.core_config.as_ref().ok_or_else(miss)?;
                    let caller = a.caller_auth.as_ref().ok_or_else(miss)?;
                    record_pot_cpi(
                        cfg.to_account_info(),
                        caller.to_account_info(),
                        a.verdict.to_account_info(),
                        a.stream.caller_bump,
                        mode,
                        pot,
                    )?;
                    emit!(CallPotRecorded { call: call_key, pot });
                }
                let ride = ride_for(&a.call, &mut a.ride)?;
                match v.outcome {
                    o::YES | o::NO => {
                        require!(now >= a.call.watch_ends_at, CallsError::TooEarly);
                        apply_outcome(call_key, &mut a.call, &mut a.stream, ride, v.outcome, v.grade, v.status, now)?
                    }
                    o::VOID => apply_void(call_key, &mut a.call, ride, void_reason::VERDICT, now)?,
                    _ => return err!(CallsError::BadVerdict),
                }
            }
            // A verdict that can never settle this house call: void once it can no longer change.
            (Some(_), Some(_)) if house_expired && !in_flight => {
                let ride = ride_for(&a.call, &mut a.ride)?;
                apply_void(call_key, &mut a.call, ride, void_reason::NO_REVEAL, now)?
            }
            (Some(_), Some(e)) => return Err(e),
            (None, _) if house_expired && !in_flight => {
                let ride = ride_for(&a.call, &mut a.ride)?;
                apply_void(call_key, &mut a.call, ride, void_reason::NO_REVEAL, now)?
            }
            (None, _) => return err!(CallsError::VerdictNotReady),
        };
        // RT-A-2: a verdict that paid out stays disputable for its window (and a dispute can run on), and a slash
        // is capped by the one bond. So the call's exposure stays on the creator until the verdict can no longer be
        // overturned (`release_call_exposure`); releasing it here let one bond back many calls inside one window.
        let defer = a.call.phase == phase::SETTLED
            && usable.is_some_and(|v| v.status == st::PROVISIONAL && matches!(v.outcome, o::YES | o::NO));
        if defer {
            followups.release = 0;
        }
        // N2: a house call that voided for no reveal slashes the bond into the dispute pool right here, before its
        // exposure is released, so the penalty is always collectible and no separate (dodgeable) crank exists.
        if is_house && a.call.phase == phase::VOIDED && a.call.void_reason == void_reason::NO_REVEAL {
            let bonus = slash_house_withhold(
                call_key, &mut a.call, &a.stream, &a.core_config, &mut a.creator, &a.caller_auth, &a.core_program,
                &a.core_vault_auth, &a.bond_vault, &a.dispute_pool, &a.token_program, &a.escrow,
            )?;
            // R3-3: the seed block's compensation rides the seed repayment (booked as a vault gain)
            if let Some((principal, returned)) = followups.repay {
                followups.repay = Some((principal, math(returned.checked_add(bonus))?));
            }
        }
        run_followups!(a, call_key, mode, followups);
        if !defer {
            a.call.exposure = 0;
        }
        // P1-04: a resolved house call goes into the stream's record of no-reveal voids.
        if is_house {
            let voided = a.call.phase == phase::VOIDED && a.call.void_reason == void_reason::NO_REVEAL;
            record_house_resolution(a.stream.key(), &mut a.stream, voided, now);
        }
        Ok(())
    }

    /// Permissionless. Releases the creator exposure that `settle_call` kept on a settled call while its verdict
    /// was disputable (RT-A-2), once that verdict can no longer be overturned: FINAL, OVERTURNED, or PROVISIONAL
    /// with its dispute window over (open_dispute refuses it then). A DISPUTED verdict keeps its exposure.
    pub fn release_call_exposure(ctx: Context<ReleaseCallExposure>) -> Result<()> {
        let a = &mut *ctx.accounts;
        require!(a.call.phase == phase::SETTLED || a.call.phase == phase::VOIDED, CallsError::WrongPhase);
        require!(a.call.exposure > 0, CallsError::NothingOwed);
        let v = read_verdict(&a.verdict.to_account_info())?.ok_or_else(|| error!(CallsError::VerdictNotReady))?;
        require_keys_eq!(v.subject, a.call.key(), CallsError::BadVerdict);
        require_keys_eq!(v.creator, a.stream.creator, CallsError::BadVerdict);
        use onair_proof::status as st;
        let final_now = match v.status {
            st::FINAL | st::OVERTURNED => true,
            st::PROVISIONAL => now()? >= v.dispute_ends_at,
            _ => false,
        };
        require!(final_now, CallsError::VerdictNotReady);
        let amount = a.call.exposure;
        a.call.exposure = 0;
        let core = core_accs(&a.stream, &Some(a.core_config.clone()), &Some(a.creator.clone()), &Some(a.caller_auth.clone()), &Some(a.core_program.clone()))?;
        exposure_cpi(&core, a.call.key(), a.stream.creator, a.stream.mode, amount, false)?;
        Ok(())
    }

    /// Permissionless: records a locked or finished call's pot on its verdict (onair_proof
    /// record_pot) when settle has not done it yet, e.g. while a Grade M review panel is out.
    pub fn record_call_pot(ctx: Context<RecordCallPot>) -> Result<()> {
        let a = &ctx.accounts;
        require!(a.call.phase != phase::OPEN, CallsError::WrongPhase);
        let v = read_verdict(&a.verdict.to_account_info())?.ok_or_else(|| error!(CallsError::VerdictNotReady))?;
        require_keys_eq!(v.subject, a.call.key(), CallsError::BadVerdict);
        require_keys_eq!(v.creator, a.stream.creator, CallsError::BadVerdict);
        let pot = math(a.call.total())?;
        require!(pot > 0, CallsError::ZeroAmount);
        record_pot_cpi(
            a.core_config.to_account_info(),
            a.caller_auth.to_account_info(),
            a.verdict.to_account_info(),
            a.stream.caller_bump,
            a.stream.mode,
            pot,
        )?;
        emit!(CallPotRecorded { call: a.call.key(), pot });
        Ok(())
    }

    /// After a dispute overturned the verdict a call settled on, a wronged position takes what it
    /// would have received under the corrected outcome minus what it received, from the onair_core
    /// dispute pool (the creator's slashed bond, less the disputer's reward). Winners keep their
    /// payout. When the slash is short, every wronged position gets the same fraction. The tokens
    /// land in the mode escrow and credit the owner's wallet. Permissionless crank.
    pub fn claim_dispute_payout(ctx: Context<ClaimDisputePayout>) -> Result<()> {
        let a = &mut *ctx.accounts;
        // N1: once the remainder was swept (recorded as forfeit, admin-sweepable) nothing may still be paid from it.
        require!(!a.call.remainder_swept, CallsError::RemainderSwept);
        let call_key = a.call.key();
        let mode = a.stream.mode;
        let v = &a.verdict;
        let d = &a.dispute;
        require!(
            v.status == onair_proof::status::OVERTURNED && d.status == onair_proof::dispute_status::OVERTURNED,
            CallsError::NotOverturned
        );
        require!(v.mode == mode, CallsError::BadVerdict);
        // The call must have settled on the original outcome (a later settle already used the corrected one).
        require!(a.call.outcome == v.original_outcome && v.outcome != v.original_outcome, CallsError::NotOverturned);
        require!(!a.position.dispute_claimed, CallsError::AlreadyClaimed);
        let (owed, cap) = dispute_owed(&a.call, &a.position, v.outcome)?;
        require!(owed > 0 && cap > 0, CallsError::NothingOwed);
        let budget = d.slashed.saturating_sub(d.reward);
        let amount = ((owed as u128) * (budget.min(cap) as u128) / (cap as u128)) as u64;
        require!(amount > 0, CallsError::NothingOwed);
        let paid = math(a.call.dispute_paid.checked_add(amount))?;
        require!(paid <= budget, CallsError::PoolExceeded);

        let bump = [a.stream.caller_bump];
        let signer: &[&[&[u8]]] = &[&[seeds::CALLER_AUTH, &bump]];
        onair_core::cpi::dispute_payout(
            CpiContext::new_with_signer(
                onair_core::ID,
                onair_core::cpi::accounts::DisputePayout {
                    config: a.core_config.to_account_info(),
                    caller_auth: a.caller_auth.to_account_info(),
                    vault_auth: a.core_vault_auth.to_account_info(),
                    dispute_pool: a.dispute_pool.to_account_info(),
                    to: a.escrow.to_account_info(),
                    token_program: a.token_program.to_account_info(),
                },
                signer,
            ),
            mode,
            amount,
        )?;
        a.call.dispute_paid = paid;
        a.position.dispute_claimed = true;
        a.position.dispute_payout = amount;
        a.wallet.balance = math(a.wallet.balance.checked_add(amount))?;
        emit!(CallDisputePaid {
            call: call_key,
            owner: a.position.owner,
            entitled: owed,
            amount,
            outcome: v.outcome,
            original_outcome: v.original_outcome,
        });
        Ok(())
    }

    /// Credits a position's payout (or refund on a void) to the owner's wallet. Permissionless
    /// crank: the money only ever goes to the owner's wallet.
    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        let a = &mut *ctx.accounts;
        let call_key = a.call.key();
        let c = &mut a.call;
        let p = &mut a.position;
        require!(!p.claimed, CallsError::AlreadyClaimed);
        let (amount, refund) = match c.phase {
            phase::SETTLED => {
                let stake = if c.outcome == m::SIDE_YES { p.yes_amount } else { p.no_amount };
                (math(m::payout(stake, c.winning_pool, c.losing_pool))?, false)
            }
            phase::VOIDED => (math(p.yes_amount.checked_add(p.no_amount))?, true),
            _ => return err!(CallsError::WrongPhase),
        };
        p.claimed = true;
        p.payout = amount;
        c.paid_out = math(c.paid_out.checked_add(amount))?;
        require!(math(c.paid_out.checked_add(c.fee_total))? <= math(c.total())?, CallsError::PoolExceeded);
        a.wallet.balance = math(a.wallet.balance.checked_add(amount))?;
        emit!(Claimed { call: call_key, owner: p.owner, amount, refund });
        Ok(())
    }

    /// After a dispute overturned the verdict a call settled on and that verdict had busted the call's
    /// ride, a rider whose block was lost takes their part of it (shares x the rung's index) as it would
    /// have paid under the corrected outcome (the block's stake plus its share when the survive side
    /// was right, a refund on a void) from the same dispute budget the positions share. Permissionless
    /// crank; the tokens land in the mode escrow and credit the rider's wallet. The ride itself keeps
    /// stepping and busting on the provisional verdict; this is how a wrong one is made right.
    pub fn claim_ride_dispute_payout(ctx: Context<ClaimRideDisputePayout>) -> Result<()> {
        let a = &mut *ctx.accounts;
        // N1: once the remainder was swept (recorded as forfeit, admin-sweepable) nothing may still be paid from it.
        require!(!a.call.remainder_swept, CallsError::RemainderSwept);
        let call_key = a.call.key();
        let mode = a.stream.mode;
        let v = &a.verdict;
        let d = &a.dispute;
        require!(
            v.status == onair_proof::status::OVERTURNED && d.status == onair_proof::dispute_status::OVERTURNED,
            CallsError::NotOverturned
        );
        require!(v.mode == mode, CallsError::BadVerdict);
        require!(a.call.outcome == v.original_outcome && v.outcome != v.original_outcome, CallsError::NotOverturned);
        require_keys_eq!(a.call.ride, a.ride.key(), CallsError::BadRide);
        require_keys_eq!(a.ride.bust_call, call_key, CallsError::BadRide);
        require!(!a.rider.dispute_claimed, CallsError::AlreadyClaimed);
        let shares = math(a.rider.shares.checked_add(a.rider.bust_shares))?;
        let (owed, cap) = rider_dispute_owed(&a.call, shares, v.outcome)?;
        require!(owed > 0 && cap > 0, CallsError::NothingOwed);
        let budget = d.slashed.saturating_sub(d.reward);
        let amount = ((owed as u128) * (budget.min(cap) as u128) / (cap as u128)) as u64;
        require!(amount > 0, CallsError::NothingOwed);
        let paid = math(a.call.dispute_paid.checked_add(amount))?;
        require!(paid <= budget, CallsError::PoolExceeded);
        dispute_pool_payout(
            a.core_config.to_account_info(),
            a.caller_auth.to_account_info(),
            a.core_vault_auth.to_account_info(),
            a.dispute_pool.to_account_info(),
            a.escrow.to_account_info(),
            a.token_program.to_account_info(),
            a.stream.caller_bump,
            mode,
            amount,
        )?;
        a.call.dispute_paid = paid;
        a.call.ride_claims_open = a.call.ride_claims_open.saturating_sub(1);
        a.rider.dispute_claimed = true;
        a.rider.dispute_payout = amount;
        a.wallet.balance = math(a.wallet.balance.checked_add(amount))?;
        emit!(RideDisputePaid { call: call_key, ride: a.ride.key(), owner: a.rider.owner, entitled: owed, amount });
        Ok(())
    }


    // ------------------------------------------------------------ house void penalty, seed compensation, remainder

    /// Permissionless. N2: `settle_call` / `void_forward` now slash the bond inside the void itself (no crank to dodge), so this
    /// fallback only finds work for a no-reveal void that predates that (it fails `NoPenalty` once the penalty is set). A house
    /// call that voided because its operator never revealed (P1-04) slashes
    /// HOUSE_VOID_PENALTY_BPS of what its players put in off the house bond into the dispute pool, where `claim_void_penalty`
    /// (positions) and `claim_void_penalty_ride` (the riders' block) pay it out pro rata, on top of the refund. Withholding a
    /// reveal after seeing the outcome is no longer free. Runs once per call.
    pub fn penalize_house_void(ctx: Context<PenalizeHouseVoid>) -> Result<()> {
        let a = &mut *ctx.accounts;
        require!(a.stream.is_house && is_withhold_void(&a.call), CallsError::NoPenalty);
        require!(!a.call.void_penalty_set && !a.call.remainder_swept, CallsError::NoPenalty);
        let players = players_total(&a.call)?;
        let requested = math(m::mul_div(players, HOUSE_VOID_PENALTY_BPS, 10_000))?;
        let mode = a.stream.mode;
        let before = a.creator.bond[mode as usize];
        let bump = [a.stream.caller_bump];
        let signer: &[&[&[u8]]] = &[&[seeds::CALLER_AUTH, &bump]];
        onair_core::cpi::slash_house_bond(
            CpiContext::new_with_signer(
                onair_core::ID,
                onair_core::cpi::accounts::SlashBond {
                    config: a.core_config.to_account_info(),
                    creator: a.creator.to_account_info(),
                    caller_auth: a.caller_auth.to_account_info(),
                    vault_auth: a.core_vault_auth.to_account_info(),
                    bond_vault: a.bond_vault.to_account_info(),
                    dispute_pool: a.dispute_pool.to_account_info(),
                    token_program: a.token_program.to_account_info(),
                },
                signer,
            ),
            mode,
            requested,
        )?;
        a.creator.reload()?;
        let slashed = before.saturating_sub(a.creator.bond[mode as usize]);
        a.call.void_penalty = slashed;
        a.call.void_penalty_set = true;
        emit!(HouseVoidPenalized { call: a.call.key(), requested, slashed, players_stake: players, seed_bonus: 0 });
        Ok(())
    }

    /// Permissionless crank. A position's share of the house void penalty (pro rata to its stake over everything the players
    /// put in), from the onair_core dispute pool into the owner's wallet. On top of the refund `claim` pays.
    pub fn claim_void_penalty(ctx: Context<ClaimVoidPenalty>) -> Result<()> {
        let a = &mut *ctx.accounts;
        // N1: once the remainder was swept (recorded as forfeit, admin-sweepable) nothing may still be paid from it.
        require!(!a.call.remainder_swept, CallsError::RemainderSwept);
        require!(is_withhold_void(&a.call) && a.call.void_penalty_set, CallsError::NoPenalty);
        require!(!a.position.void_penalty_claimed, CallsError::AlreadyClaimed);
        let stake = math(a.position.yes_amount.checked_add(a.position.no_amount))?;
        let amount = void_penalty_share(&a.call, stake)?;
        require!(amount > 0, CallsError::NothingOwed);
        let paid = math(a.call.void_penalty_paid.checked_add(amount))?;
        require!(paid <= a.call.void_penalty, CallsError::PoolExceeded);
        dispute_pool_payout(
            a.core_config.to_account_info(),
            a.caller_auth.to_account_info(),
            a.core_vault_auth.to_account_info(),
            a.dispute_pool.to_account_info(),
            a.escrow.to_account_info(),
            a.token_program.to_account_info(),
            a.stream.caller_bump,
            a.stream.mode,
            amount,
        )?;
        a.call.void_penalty_paid = paid;
        a.position.void_penalty_claimed = true;
        a.wallet.balance = math(a.wallet.balance.checked_add(amount))?;
        emit!(VoidPenaltyClaimed { call: a.call.key(), owner: a.position.owner, amount, ride: false });
        Ok(())
    }

    /// Permissionless crank. The riders' block's share of the house void penalty goes to the ride (it lifts the index, so every
    /// rider gets their part), between rungs of a ride that has not busted.
    pub fn claim_void_penalty_ride(ctx: Context<ClaimVoidPenaltyRide>) -> Result<()> {
        let a = &mut *ctx.accounts;
        // N1: once the remainder was swept (recorded as forfeit, admin-sweepable) nothing may still be paid from it.
        require!(!a.call.remainder_swept, CallsError::RemainderSwept);
        require!(is_withhold_void(&a.call) && a.call.void_penalty_set, CallsError::NoPenalty);
        require!(!a.call.void_penalty_ride_paid, CallsError::AlreadyClaimed);
        require_keys_eq!(a.call.ride, a.ride.key(), CallsError::BadRide);
        require!(a.ride.status != ride_status::BUSTED, CallsError::RideNotActive);
        require!(a.ride.rung_call == Pubkey::default(), CallsError::RideLocked);
        let players = players_total(&a.call)?;
        let amount = if players == 0 { 0 } else { math(m::mul_div(a.call.void_penalty, a.call.rider_pool, players))? };
        let paid = math(a.call.void_penalty_paid.checked_add(amount))?;
        require!(paid <= a.call.void_penalty, CallsError::PoolExceeded);
        a.call.void_penalty_ride_paid = true;
        if amount == 0 {
            return Ok(());
        }
        dispute_pool_payout(
            a.core_config.to_account_info(),
            a.caller_auth.to_account_info(),
            a.core_vault_auth.to_account_info(),
            a.dispute_pool.to_account_info(),
            a.escrow.to_account_info(),
            a.token_program.to_account_info(),
            a.stream.caller_bump,
            a.stream.mode,
            amount,
        )?;
        a.call.void_penalty_paid = paid;
        if a.ride.total_shares > 0 {
            a.ride.balance = math(a.ride.balance.checked_add(amount))?;
            let lift = math(m::mul_div(amount, m::INDEX_SCALE, a.ride.total_shares))?;
            a.ride.index = math(a.ride.index.checked_add(lift))?;
        } else {
            a.stream.protocol_fees = math(a.stream.protocol_fees.checked_add(amount))?;
        }
        emit!(VoidPenaltyClaimed { call: a.call.key(), owner: a.ride.key(), amount, ride: true });
        Ok(())
    }

    /// After a dispute overturned the verdict a house call settled on, the Sentinel's seed takes what it would have received
    /// under the corrected outcome minus what it got back (P1-03), from the same dispute budget the positions and riders share
    /// (the house bond's slash). The tokens land in the mode escrow and are booked to the Sentinel vault as a gain, so its NAV
    /// is made whole. Permissionless crank.
    pub fn claim_seed_dispute(ctx: Context<ClaimSeedDispute>) -> Result<()> {
        let a = &mut *ctx.accounts;
        // N1: once the remainder was swept (recorded as forfeit, admin-sweepable) nothing may still be paid from it.
        require!(!a.call.remainder_swept, CallsError::RemainderSwept);
        let call_key = a.call.key();
        let mode = a.stream.mode;
        let v = &a.verdict;
        let d = &a.dispute;
        require!(
            v.status == onair_proof::status::OVERTURNED && d.status == onair_proof::dispute_status::OVERTURNED,
            CallsError::NotOverturned
        );
        require!(v.mode == mode, CallsError::BadVerdict);
        require!(a.call.outcome == v.original_outcome && v.outcome != v.original_outcome, CallsError::NotOverturned);
        require!(a.call.seed_each > 0 && !a.call.seed_dispute_claimed, CallsError::AlreadyClaimed);
        let owed = seed_owed(&a.call, v.outcome)?;
        let cap = dispute_cap(&a.call, v.outcome)?;
        require!(owed > 0 && cap > 0, CallsError::NothingOwed);
        let budget = d.slashed.saturating_sub(d.reward);
        let amount = ((owed as u128) * (budget.min(cap) as u128) / (cap as u128)) as u64;
        require!(amount > 0, CallsError::NothingOwed);
        let paid = math(a.call.dispute_paid.checked_add(amount))?;
        require!(paid <= budget, CallsError::PoolExceeded);
        dispute_pool_payout(
            a.core_config.to_account_info(),
            a.caller_auth.to_account_info(),
            a.core_vault_auth.to_account_info(),
            a.dispute_pool.to_account_info(),
            a.escrow.to_account_info(),
            a.token_program.to_account_info(),
            a.stream.caller_bump,
            mode,
            amount,
        )?;
        let (outcome, original_outcome) = (v.outcome, v.original_outcome);
        let s = sentinel_accs(
            &a.stream,
            &Some(a.treasury.clone()),
            &Some(a.sentinel_vault.clone()),
            &Some(a.sentinel_allowance.clone()),
            &Some(a.sentinel_treasury.clone()),
            &Some(a.escrow.clone()),
            &Some(a.grantee_auth.clone()),
            &Some(a.token_program.clone()),
            &Some(a.vaults_program.clone()),
        )?;
        // principal 0: nothing closes, the whole amount is booked as a gain (escrow -> vault treasury)
        sentinel_repay(&s, 0, amount)?;
        a.call.dispute_paid = paid;
        a.call.seed_dispute_claimed = true;
        emit!(SeedDisputePaid { call: call_key, entitled: owed, amount, outcome, original_outcome });
        Ok(())
    }

    /// Permissionless, once claims are over (and any riders' escape passed). What no claimant took of an overturned verdict's
    /// dispute budget, or of a house void penalty, goes to the onair_core forfeit counter (P1-11), where the admin may sweep
    /// it, so the pool carries no dust nobody can ever claim. Runs once per call; `close_call` waits for it.
    pub fn sweep_dispute_remainder(ctx: Context<SweepDisputeRemainder>) -> Result<()> {
        let now = now()?;
        let a = &mut *ctx.accounts;
        require!(a.call.phase == phase::SETTLED || a.call.phase == phase::VOIDED, CallsError::WrongPhase);
        require!(!a.call.remainder_swept, CallsError::AlreadyClaimed);
        let verdict = read_verdict(&a.verdict.to_account_info())?;
        require!(claims_over(&verdict, &a.call, now)?, CallsError::CloseNotReady);
        require!(ride_claims_done(&verdict, &a.call, now)?, CallsError::RideClaimsOpen);
        // N1: a house no-reveal penalty the players have not all claimed waits for the claim grace even when a FINAL verdict
        // makes `claims_over` true at once (the players of that call have not been given the time to claim it yet).
        let penalty_owed = a.stream.is_house && is_withhold_void(&a.call) && a.call.void_penalty > a.call.void_penalty_paid;
        require!(!penalty_owed || now > math(a.call.settled_at.checked_add(CLOSE_GRACE_SECS))?, CallsError::CloseNotReady);
        let mut amount = 0u64;
        let mut kind = 0u8;
        // N1: an overturned verdict's budget is only swept with its Dispute in hand (a cranker cannot omit it and strand the
        // remainder: the call would be marked swept and nothing would ever forfeit it).
        // R3-2: also when the call settled AFTER the ruling, on the corrected outcome (the dispute blocked settle_call until
        // then): no claim path applies (claims need call.outcome == original_outcome), so the whole budget is forfeited here
        // instead of staying in the dispute pool forever.
        let overturned_verdict = matches!(&verdict, Some(v) if v.status == onair_proof::status::OVERTURNED
            && v.outcome != v.original_outcome);
        if overturned_verdict {
            let d = a.dispute.as_ref().ok_or_else(|| error!(CallsError::DisputeRequired))?;
            require!(d.status == onair_proof::dispute_status::OVERTURNED, CallsError::DisputeRequired);
            let budget = d.slashed.saturating_sub(d.reward);
            amount = amount.saturating_add(budget.saturating_sub(a.call.dispute_paid));
            kind = 1;
        }
        if a.stream.is_house && is_withhold_void(&a.call) {
            require!(a.call.void_penalty_set, CallsError::NoPenalty);
            amount = amount.saturating_add(a.call.void_penalty.saturating_sub(a.call.void_penalty_paid));
            // ZR5 (NF-D): the unseeded call's retained seed bonus sits in the dispute pool owed to nobody: forfeit it too
            amount = amount.saturating_add(a.call.retained_forfeit);
            kind = 2;
        }
        a.call.remainder_swept = true;
        if amount > 0 {
            let bump = [a.stream.caller_bump];
            let signer: &[&[&[u8]]] = &[&[seeds::CALLER_AUTH, &bump]];
            onair_core::cpi::record_forfeit(
                CpiContext::new_with_signer(
                    onair_core::ID,
                    onair_core::cpi::accounts::RecordForfeit {
                        config: a.core_config.to_account_info(),
                        caller_auth: a.caller_auth.to_account_info(),
                    },
                    signer,
                ),
                a.stream.mode,
                amount,
            )?;
        }
        emit!(RemainderSwept { call: a.call.key(), amount, kind });
        Ok(())
    }

    // ------------------------------------------------------------ close (rent back to whoever paid it)

    /// Permissionless. Closes a claimed Position and returns its rent to the account that paid it. Allowed
    /// once nothing more can be claimed on it: the verdict is FINAL, or the position already took (or is
    /// owed nothing from) the dispute payout, or the long grace after settling has passed.
    pub fn close_position(ctx: Context<ClosePosition>) -> Result<()> {
        let now = now()?;
        let a = &mut *ctx.accounts;
        require!(a.position.claimed, CallsError::CloseNotReady);
        require!(a.call.phase == phase::SETTLED || a.call.phase == phase::VOIDED, CallsError::CloseNotReady);
        let verdict = read_verdict(&a.verdict.to_account_info())?;
        let dispute_done = a.position.dispute_claimed
            || match &verdict {
                Some(v) if v.status == onair_proof::status::OVERTURNED => {
                    a.call.outcome != v.original_outcome
                        || dispute_owed(&a.call, &a.position, v.outcome).map(|(o, _)| o == 0).unwrap_or(true)
                }
                _ => false,
            };
        require!(dispute_done || claims_over(&verdict, &a.call, now)?, CallsError::CloseNotReady);
        // P1-04: a house no-reveal void owes its players a share of the slashed bond; wait for it (or the long grace).
        let stake = math(a.position.yes_amount.checked_add(a.position.no_amount))?;
        let penalty_wait = a.stream.is_house
            && is_withhold_void(&a.call)
            && !a.position.void_penalty_claimed
            && !(a.call.void_penalty_set && void_penalty_share(&a.call, stake)? == 0)
            && now <= math(a.call.settled_at.checked_add(CLOSE_GRACE_SECS))?;
        require!(!penalty_wait, CallsError::CloseNotReady);
        a.call.open_positions = math(a.call.open_positions.checked_sub(1))?;
        emit!(AccountClosed { account: a.position.key(), kind: 0, rent_to: a.position.rent_payer, dust: 0 });
        Ok(())
    }

    /// Permissionless. Closes a SETTLED or VOIDED Call once every position on it is closed and no
    /// dispute payout can still be claimed (see close_position), refunds its rent to the runner that
    /// opened it and sweeps the rounding dust (pool minus fees minus everything paid out) to the
    /// stream's protocol fees.
    pub fn close_call(ctx: Context<CloseCall>) -> Result<()> {
        let now = now()?;
        let a = &mut *ctx.accounts;
        require!(a.call.phase == phase::SETTLED || a.call.phase == phase::VOIDED, CallsError::CloseNotReady);
        require!(a.call.open_positions == 0, CallsError::CloseNotReady);
        // RT-A-2 follow-up: a deferred creator exposure lives only on this account; closing it first would strand
        // the exposure in onair_core (release_call_exposure needs the Call) and lock the creator's bond.
        require!(a.call.exposure == 0, CallsError::CloseNotReady);
        let verdict = read_verdict(&a.verdict.to_account_info())?;
        require!(claims_over(&verdict, &a.call, now)?, CallsError::CloseNotReady);
        // P1-05: every rider of a busted ride's call claims or closes first (or the 90-day escape passes).
        require!(ride_claims_done(&verdict, &a.call, now)?, CallsError::RideClaimsOpen);
        // P1-11: a dispute budget or void penalty that is still owed to someone is swept to the pool remainder first.
        require!(
            !remainder_pending(&verdict, &a.call, a.stream.is_house, now)? || a.call.remainder_swept,
            CallsError::RemainderPending
        );
        let used = math(a.call.paid_out.checked_add(a.call.fee_total))?;
        let dust = math(math(a.call.total())?.checked_sub(used))?;
        a.stream.protocol_fees = math(a.stream.protocol_fees.checked_add(dust))?;
        emit!(AccountClosed { account: a.call.key(), kind: 1, rent_to: a.call.rent_payer, dust });
        Ok(())
    }

    /// Permissionless. Closes a RidePosition and returns its rent to the account that paid it: after
    /// cash_out, or (busted ride) once the busting verdict can no longer pay the block back. A busted
    /// ride's rider need not cash out first: their shares are worth nothing and are dropped here.
    pub fn close_ride_position(ctx: Context<CloseRidePosition>) -> Result<()> {
        let now = now()?;
        let a = &mut *ctx.accounts;
        let busted = a.ride.status == ride_status::BUSTED;
        require!(busted || a.rider.shares == 0, CallsError::CloseNotReady);
        let held = if busted { math(a.rider.shares.checked_add(a.rider.bust_shares))? } else { 0 };
        if held > 0 && !a.rider.dispute_claimed {
            let call_ai = a.bust_call.as_ref().ok_or_else(|| error!(CallsError::CloseNotReady))?;
            require_keys_eq!(call_ai.key(), a.ride.bust_call, CallsError::BadRide);
            // A closed busting call (close_call needs claims_over first) leaves nothing claimable.
            let call_closed = call_ai.owner == &anchor_lang::system_program::ID && call_ai.data_is_empty();
            if !call_closed {
                require_keys_eq!(*call_ai.owner, crate::ID, CallsError::BadRide);
                let call: Call = {
                    let data = call_ai.try_borrow_data()?;
                    let mut slice: &[u8] = &data;
                    Call::try_deserialize(&mut slice)?
                };
                let vinfo = a.verdict.as_ref().ok_or_else(|| error!(CallsError::CloseNotReady))?;
                let expected = Pubkey::find_program_address(&[seeds::VERDICT, a.stream.creator.as_ref(), call_ai.key().as_ref()], &onair_proof::ID).0;
                require_keys_eq!(vinfo.key(), expected, CallsError::BadVerdict);
                let verdict = read_verdict(&vinfo.to_account_info())?;
                let nothing_owed = match &verdict {
                    Some(v) if v.status == onair_proof::status::OVERTURNED => {
                        call.outcome != v.original_outcome
                            || rider_dispute_owed(&call, held, v.outcome).map(|(o, _)| o == 0).unwrap_or(true)
                    }
                    _ => false,
                };
                require!(nothing_owed || claims_over(&verdict, &call, now)?, CallsError::CloseNotReady);
                // P1-05: this rider is done with the busting call's dispute claims, so it no longer holds the call open.
                let mut call = call;
                call.ride_claims_open = call.ride_claims_open.saturating_sub(1);
                let mut data = call_ai.try_borrow_mut_data()?;
                call.try_serialize(&mut &mut data[..])?;
            }
        }
        if a.rider.shares > 0 {
            a.ride.total_shares = math(a.ride.total_shares.checked_sub(a.rider.shares))?;
            a.ride.holders = a.ride.holders.saturating_sub(1);
        }
        a.ride.riders = math(a.ride.riders.checked_sub(1))?;
        if a.ride.total_shares == 0 && a.ride.status != ride_status::ACTIVE && a.ride.balance > 0 {
            a.stream.protocol_fees = math(a.stream.protocol_fees.checked_add(a.ride.balance))?;
            a.ride.balance = 0;
        }
        emit!(AccountClosed { account: a.rider.key(), kind: 2, rent_to: a.rider.rent_payer, dust: 0 });
        Ok(())
    }

    /// Permissionless. Closes an ENDED or BUSTED RideRound with no riders left, sweeps its rounding dust
    /// to the stream's protocol fees and returns the rent to the runner that started it.
    pub fn close_ride(ctx: Context<CloseRide>) -> Result<()> {
        let a = &mut *ctx.accounts;
        require!(a.ride.status != ride_status::ACTIVE, CallsError::CloseNotReady);
        require!(a.ride.riders == 0 && a.ride.total_shares == 0, CallsError::CloseNotReady);
        require!(a.ride.rung_call == Pubkey::default(), CallsError::CloseNotReady);
        let dust = a.ride.balance;
        a.stream.protocol_fees = math(a.stream.protocol_fees.checked_add(dust))?;
        emit!(AccountClosed { account: a.ride.key(), kind: 3, rent_to: a.ride.rent_payer, dust });
        Ok(())
    }

    /// Voids a call so the stream can move forward: the stream runner (authority, operator or
    /// keeper) only while the call is open and before lock_at, so nobody voids once the outcome
    /// can be seen; anyone once the call is stale and no verdict exists. Stale means the reveal
    /// deadline (or watch end) passed by STALE_VOID_SECS, longer than the full dispute window.
    pub fn void_forward(ctx: Context<VoidForward>) -> Result<()> {
        let now = now()?;
        let a = &mut *ctx.accounts;
        let signer = a.signer.key();
        let call_key = a.call.key();
        let mode = a.stream.mode;
        let last = a.call.watch_ends_at.max(a.call.reveal_deadline);
        let stale = now > math(last.checked_add(m::STALE_VOID_SECS))?;
        let no_verdict = read_verdict(&a.verdict.to_account_info())?.is_none();
        let reason = if is_runner(&signer, &a.stream, &a.config) && a.call.phase == phase::OPEN && now < a.call.lock_at {
            void_reason::OPERATOR
        } else if stale && no_verdict {
            void_reason::STALE
        } else if stale {
            return err!(CallsError::VerdictInFlight);
        } else {
            return err!(CallsError::Unauthorized);
        };
        let ride = ride_for(&a.call, &mut a.ride)?;
        let mut f = apply_void(call_key, &mut a.call, ride, reason, now)?;
        // N2: a stale house void (the operator never revealed) slashes the bond inside the void, like settle_call's.
        if a.stream.is_house && reason == void_reason::STALE {
            let bonus = slash_house_withhold(
                call_key, &mut a.call, &a.stream, &a.core_config, &mut a.creator, &a.caller_auth, &a.core_program,
                &a.core_vault_auth, &a.bond_vault, &a.dispute_pool, &a.token_program, &a.escrow,
            )?;
            if let Some((principal, returned)) = f.repay {
                f.repay = Some((principal, math(returned.checked_add(bonus))?));
            }
        }
        run_followups!(a, call_key, mode, f);
        a.call.exposure = 0;
        if a.stream.is_house && reason == void_reason::STALE {
            record_house_resolution(a.stream.key(), &mut a.stream, true, now);
        }
        Ok(())
    }

    // ------------------------------------------------------------ ride

    pub fn start_ride(ctx: Context<StartRide>, question_hash: [u8; 32], survive_side: u8) -> Result<()> {
        let now = now()?;
        let a = &mut *ctx.accounts;
        require!(!a.config.paused, CallsError::Paused);
        require!(is_runner(&a.signer.key(), &a.stream, &a.config), CallsError::Unauthorized);
        require!(survive_side == m::SIDE_YES || survive_side == m::SIDE_NO, CallsError::BadSide);
        require!(a.stream.active_ride == Pubkey::default(), CallsError::RideAlreadyActive);
        let ride_key = a.ride.key();
        let r = &mut a.ride;
        r.stream = a.stream.key();
        r.id = a.stream.next_ride;
        r.survive_side = survive_side;
        r.question_hash = question_hash;
        r.status = ride_status::ACTIVE;
        r.index = m::INDEX_SCALE;
        r.started_at = now;
        r.rent_payer = a.signer.key();
        r.bump = ctx.bumps.ride;
        let (stream, id) = (r.stream, r.id);
        a.stream.active_ride = ride_key;
        a.stream.next_ride = math(a.stream.next_ride.checked_add(1))?;
        emit!(RideStarted { stream, ride: ride_key, id, survive_side, question_hash });
        Ok(())
    }

    /// Ends a ride between rungs. Riders cash out at the final index.
    pub fn end_ride(ctx: Context<EndRide>) -> Result<()> {
        let a = &mut *ctx.accounts;
        require!(is_runner(&a.signer.key(), &a.stream, &a.config), CallsError::Unauthorized);
        let ride_key = a.ride.key();
        let r = &mut a.ride;
        require!(r.status == ride_status::ACTIVE, CallsError::RideNotActive);
        require!(r.rung_call == Pubkey::default(), CallsError::RideLocked);
        r.status = ride_status::ENDED;
        let (index, rungs) = (r.index, r.rungs);
        if a.stream.active_ride == ride_key {
            a.stream.active_ride = Pubkey::default();
        }
        emit!(RideEnded { ride: ride_key, index, rungs });
        Ok(())
    }

    /// Joins the survive side of the ride at the current index. Between rungs the stake waits
    /// in the ride; while a rung is open it goes straight into that rung's survive pool.
    pub fn join_ride(ctx: Context<JoinRide>, stake: u64) -> Result<()> {
        let now = now()?;
        let a = &mut *ctx.accounts;
        require!(!a.config.paused, CallsError::Paused);
        require!(stake > 0, CallsError::ZeroAmount);
        require!(stake >= MIN_RIDE_STAKE, CallsError::RideStakeTooSmall);
        require!(a.ride.status == ride_status::ACTIVE, CallsError::RideNotActive);
        let owner = a.wallet.owner;
        ensure_not_excluded(&a.excluded.to_account_info())?;
        require_keys_neq!(owner, a.stream.authority, CallsError::OwnStream);
        // P1-04: the people who run the stream (its operator, the keeper) cannot ride it.
        require!(!is_staff(&owner, &a.stream, &a.config), CallsError::Excluded);
        // N6: the stream's feed key cannot ride it either. The creator account is now always passed (rung open or not).
        let cr = a.creator.as_ref().ok_or_else(|| error!(CallsError::MissingCoreAccounts))?;
        require_keys_eq!(cr.key(), a.stream.creator, CallsError::MissingCoreAccounts);
        require_keys_neq!(owner, cr.feed_key, CallsError::FeedKeyBarred);
        let via_session = authorize(&a.signer.key(), &owner, &mut a.session, stake, now)?;

        let shares = math(m::ride_shares(stake, a.ride.index))?;
        require!(shares > 0, CallsError::ZeroAmount);
        a.wallet.balance = a.wallet.balance.checked_sub(stake).ok_or_else(|| error!(CallsError::InsufficientBalance))?;

        let ride_key = a.ride.key();
        if a.ride.rung_call != Pubkey::default() {
            let rung = a.ride.rung_call;
            let c = a.rung_call.as_mut().ok_or_else(|| error!(CallsError::BadRide))?;
            require_keys_eq!(c.key(), rung, CallsError::BadRide);
            require!(c.phase == phase::OPEN && now < c.lock_at, CallsError::RideLocked);
            c.rider_pool = math(c.rider_pool.checked_add(stake))?;
            if c.survive_side == m::SIDE_YES {
                c.yes_pool = math(c.yes_pool.checked_add(stake))?;
            } else {
                c.no_pool = math(c.no_pool.checked_add(stake))?;
            }
            // N3 / N4: the rider's holding (current value, this stake included) and the rung's pools stay inside the limits.
            let held = math(m::ride_value(math(a.rider.shares.checked_add(shares))?, a.ride.index))?;
            check_stake_limits(&a.config, &a.stream, c, a.core_config.as_ref().map(|x| &***x), a.creator.as_ref().map(|x| &***x), held, stake)?;
            // P1-03: the house bond backs a house rung's riders' block like a creator's.
            let core = core_accs(&a.stream, &a.core_config, &a.creator, &a.caller_auth, &a.core_program)?;
            exposure_cpi(&core, rung, a.stream.creator, a.stream.mode, stake, true)?;
            if let Some(c) = a.rung_call.as_mut() {
                c.exposure = math(c.exposure.checked_add(stake))?;
                if a.stream.mode == onair_core::constants::MODE_REAL {
                    let total = math(c.total())?;
                    require!(total <= a.config.pot_cap(), CallsError::PotCapExceeded);
                }
            }
        } else {
            // Between rungs the stake waits in the ride and becomes part of the next rung's block (counted at open_call):
            // N3 / N4 keep one wallet's holding, and a house ride's whole block, inside the per-wallet / per-call limits.
            let held = math(m::ride_value(math(a.rider.shares.checked_add(shares))?, a.ride.index))?;
            let block = math(m::ride_value(math(a.ride.total_shares.checked_add(shares))?, a.ride.index))?;
            if a.stream.mode == MODE_REAL {
                require!(held <= a.config.real_wallet_cap(), CallsError::WalletCap);
                require!(block <= a.config.pot_cap(), CallsError::PotCapExceeded);
            }
            if a.stream.is_house {
                let core = a.core_config.as_ref().ok_or_else(|| error!(CallsError::MissingCoreAccounts))?;
                let cap = bond_cap(core, cr_ref(&a.creator)?, a.stream.mode) as u128;
                let part = |bps: u64| (cap * bps as u128 / onair_core::constants::BPS_DENOM as u128) as u64;
                require!(held <= part(a.config.house_wallet_cap_bps()), CallsError::WalletCap);
                require!(block <= part(a.config.house_call_cap_bps()), CallsError::HouseCallCap);
            }
            a.ride.balance = math(a.ride.balance.checked_add(stake))?;
        }

        let index = a.ride.index;
        let rp = &mut a.rider;
        let fresh = rp.ride == Pubkey::default();
        let was_empty = fresh || rp.shares == 0;
        if fresh {
            rp.ride = ride_key;
            rp.owner = owner;
            rp.entry_index = index;
            // P1-08: a session key's rent is the owner's money, so it goes back to the owner.
            rp.rent_payer = if via_session { owner } else { a.signer.key() };
            rp.bump = ctx.bumps.rider;
        } else if rp.cashed_out || rp.shares == 0 {
            rp.entry_index = index;
            rp.cashed_out = false;
        }
        if was_empty {
            a.ride.holders = math(a.ride.holders.checked_add(1))?;
        }
        let rp = &mut a.rider;
        rp.shares = math(rp.shares.checked_add(shares))?;
        rp.stake = math(rp.stake.checked_add(stake))?;
        if fresh {
            a.ride.riders = math(a.ride.riders.checked_add(1))?;
        }
        a.ride.total_shares = math(a.ride.total_shares.checked_add(shares))?;
        emit!(RideJoined { ride: ride_key, owner, stake, shares, index, session: via_session });
        Ok(())
    }

    /// Cashes a rider out at shares x index: between rungs, during an open rung (taken back off
    /// the survive side), or after the ride ended. A busted ride pays zero.
    pub fn cash_out(ctx: Context<CashOut>) -> Result<()> {
        let now = now()?;
        let a = &mut *ctx.accounts;
        let owner = a.rider.owner;
        // cash_out spends nothing, so a session only needs to be live
        let mut session = a.session.take();
        authorize(&a.signer.key(), &owner, &mut session, 0, now)?;
        require!(a.rider.shares > 0, CallsError::NothingToCashOut);
        let shares = a.rider.shares;
        let index = a.ride.index;
        let value = math(m::ride_value(shares, index))?;
        let ride_key = a.ride.key();

        if a.ride.status == ride_status::ACTIVE && a.ride.rung_call != Pubkey::default() {
            let rung = a.ride.rung_call;
            let c = a.rung_call.as_mut().ok_or_else(|| error!(CallsError::RideLocked))?;
            require_keys_eq!(c.key(), rung, CallsError::BadRide);
            require!(c.phase == phase::OPEN && now < c.lock_at, CallsError::RideLocked);
            c.rider_pool = c.rider_pool.checked_sub(value).ok_or_else(|| error!(CallsError::PoolExceeded))?;
            if c.survive_side == m::SIDE_YES {
                c.yes_pool = math(c.yes_pool.checked_sub(value))?;
            } else {
                c.no_pool = math(c.no_pool.checked_sub(value))?;
            }
        } else {
            a.ride.balance = a.ride.balance.checked_sub(value).ok_or_else(|| error!(CallsError::PoolExceeded))?;
        }
        a.ride.total_shares = math(a.ride.total_shares.checked_sub(shares))?;
        a.ride.holders = a.ride.holders.saturating_sub(1);
        a.rider.shares = 0;
        if a.ride.status == ride_status::BUSTED {
            // The block was lost on this verdict; keep the shares on record so an overturn can still pay it.
            a.rider.bust_shares = math(a.rider.bust_shares.checked_add(shares))?;
        }
        a.rider.cashed_out = true;
        a.rider.payout = math(a.rider.payout.checked_add(value))?;
        a.wallet.balance = math(a.wallet.balance.checked_add(value))?;
        // Last rider out of a finished ride: rounding dust goes to the protocol share.
        if a.ride.total_shares == 0 && a.ride.status != ride_status::ACTIVE && a.ride.balance > 0 {
            a.stream.protocol_fees = math(a.stream.protocol_fees.checked_add(a.ride.balance))?;
            a.ride.balance = 0;
        }
        emit!(RideCashedOut { ride: ride_key, owner, shares, index, payout: value });
        Ok(())
    }

    // ------------------------------------------------------------ sessions

    /// Authorizes an ephemeral signer for place_call / join_ride / cash_out until `expires_at`,
    /// up to `spend_cap` total stake. `lamports` funds the signer's fees and rent.
    pub fn create_session(
        ctx: Context<CreateSession>,
        session_signer: Pubkey,
        expires_at: i64,
        spend_cap: u64,
        lamports: u64,
    ) -> Result<()> {
        let now = now()?;
        require!(expires_at > now && expires_at <= now + MAX_SESSION_SECS, CallsError::BadExpiry);
        require_keys_neq!(session_signer, ctx.accounts.owner.key(), CallsError::SessionInvalid);
        if lamports > 0 {
            anchor_lang::system_program::transfer(
                CpiContext::new(
                    anchor_lang::system_program::ID,
                    anchor_lang::system_program::Transfer {
                        from: ctx.accounts.owner.to_account_info(),
                        to: ctx.accounts.session_signer_account.to_account_info(),
                    },
                ),
                lamports,
            )?;
        }
        let s = &mut ctx.accounts.session;
        s.owner = ctx.accounts.owner.key();
        s.session_signer = session_signer;
        s.expires_at = expires_at;
        s.spend_cap = spend_cap;
        s.spent = 0;
        s.bump = ctx.bumps.session;
        emit!(SessionCreated { owner: s.owner, session_signer, expires_at, spend_cap });
        Ok(())
    }

    pub fn revoke_session(ctx: Context<RevokeSession>) -> Result<()> {
        let s = &ctx.accounts.session;
        emit!(SessionRevoked { owner: s.owner, session_signer: s.session_signer });
        Ok(())
    }

    // ------------------------------------------------------------ fees

    /// Moves the creator's 0.8% share into the creator's wallet in the stream's mode.
    pub fn claim_creator_fees(ctx: Context<ClaimCreatorFees>) -> Result<()> {
        let a = &mut *ctx.accounts;
        let amount = a.stream.creator_fees;
        require!(amount > 0, CallsError::NothingToClaim);
        a.stream.creator_fees = 0;
        let mode = a.stream.mode;
        let w = &mut a.wallet;
        if w.owner == Pubkey::default() {
            w.owner = a.authority.key();
            w.mode = mode;
            w.bump = ctx.bumps.wallet;
        }
        w.balance = math(w.balance.checked_add(amount))?;
        emit!(CreatorFeesClaimed { stream: a.stream.key(), authority: a.authority.key(), amount });
        Ok(())
    }

    /// Permissionless: sends the protocol, holder fund and resolver shares to the configured
    /// recipients' token accounts.
    pub fn sweep_fees(ctx: Context<SweepFees>) -> Result<()> {
        let a = &mut *ctx.accounts;
        let (p, h, r) = (a.stream.protocol_fees, a.stream.holder_fees, a.stream.resolver_fees);
        require!(p > 0 || h > 0 || r > 0, CallsError::NothingToClaim);
        a.stream.protocol_fees = 0;
        a.stream.holder_fees = 0;
        a.stream.resolver_fees = 0;
        let bump = [ctx.bumps.grantee_auth];
        let signer: &[&[&[u8]]] = &[&[seeds::GRANTEE_AUTH, &bump]];
        for (amount, to) in [
            (p, a.protocol_token.to_account_info()),
            (h, a.holder_token.to_account_info()),
            (r, a.resolver_token.to_account_info()),
        ] {
            if amount == 0 {
                continue;
            }
            transfer_checked(
                CpiContext::new_with_signer(
                    a.token_program.key(),
                    TransferChecked {
                        from: a.escrow.to_account_info(),
                        mint: a.mint.to_account_info(),
                        to,
                        authority: a.grantee_auth.to_account_info(),
                    },
                    signer,
                ),
                amount,
                a.mint.decimals,
            )?;
        }
        emit!(FeesSwept { stream: a.stream.key(), protocol: p, holder: h, resolver: r });
        Ok(())
    }

    /// Marks a batch boundary. On the base layer it only records the point (event); inside an
    /// ephemeral rollup the `er` build's commit_state instruction commits accounts back.
    pub fn commit_batch(ctx: Context<CommitBatch>) -> Result<()> {
        let a = &ctx.accounts;
        require!(is_runner(&a.signer.key(), &a.stream, &a.config), CallsError::Unauthorized);
        emit!(BatchCommitted { stream: a.stream.key(), next_call: a.stream.next_call, at: now()?, ephemeral: false });
        Ok(())
    }

    // ------------------------------------------------------------ MagicBlock ER (feature `er`)

    /// Delegates a Stream / Call / RideRound (runner) or Wallet / Position / RidePosition (owner).
    #[cfg(feature = "er")]
    pub fn delegate_state(ctx: Context<DelegateState>, account_kind: u8) -> Result<()> {
        er::handle_delegate_state(ctx, account_kind)
    }

    /// Inside the ER: commit the stream and the remaining accounts to the base layer.
    #[cfg(feature = "er")]
    pub fn commit_state<'info>(ctx: Context<'info, CommitState<'info>>) -> Result<()> {
        er::handle_commit_state(ctx)
    }

    /// Inside the ER: commit and undelegate the remaining accounts.
    #[cfg(feature = "er")]
    pub fn undelegate_state<'info>(ctx: Context<'info, CommitState<'info>>) -> Result<()> {
        er::handle_undelegate_state(ctx)
    }

    /// Inside the ER: anyone may commit and undelegate a call that has been delegated for longer than `ER_MAX_SECS`.
    #[cfg(feature = "er")]
    pub fn undelegate_stale_call(ctx: Context<UndelegateStaleCall>) -> Result<()> {
        er::handle_undelegate_stale_call(ctx)
    }
}
