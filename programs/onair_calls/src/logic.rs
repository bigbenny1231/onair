//! Shared state transitions and CPI helpers for onair_calls.
use anchor_lang::prelude::*;
use anchor_spl::token_interface::TokenInterface;
use onair_core::program::OnairCore;
use onair_math::calls as m;
use quorum_vaults::program::QuorumVaults;

use crate::errors::CallsError;
use crate::events::*;
use crate::state::*;

pub fn math<T>(v: Option<T>) -> Result<T> {
    v.ok_or_else(|| error!(CallsError::MathOverflow))
}

pub fn now() -> Result<i64> {
    Ok(Clock::get()?.unix_timestamp)
}

/// Stream authority, its operator, or the global keeper.
pub fn is_runner(signer: &Pubkey, stream: &Stream, config: &CallsConfig) -> bool {
    *signer == stream.authority
        || (stream.operator != Pubkey::default() && *signer == stream.operator)
        || *signer == config.keeper
}

/// The onair_core Excluded PDA exists (owned by core with data) means the wallet may not trade.
pub fn ensure_not_excluded(excluded: &AccountInfo) -> Result<()> {
    let barred = excluded.owner == &onair_core::ID && excluded.lamports() > 0 && !excluded.data_is_empty();
    require!(!barred, CallsError::Excluded);
    Ok(())
}

/// The signer is the owner, or a live session for the owner with room under its cap.
/// Gives true when a session signed. `spend` counts toward the cap.
pub fn authorize(
    signer: &Pubkey,
    owner: &Pubkey,
    session: &mut Option<Box<Account<SessionToken>>>,
    spend: u64,
    now: i64,
) -> Result<bool> {
    if signer == owner {
        return Ok(false);
    }
    let s = session.as_mut().ok_or_else(|| error!(CallsError::SessionInvalid))?;
    require_keys_eq!(s.owner, *owner, CallsError::SessionInvalid);
    require_keys_eq!(s.session_signer, *signer, CallsError::SessionInvalid);
    require!(now < s.expires_at, CallsError::SessionExpired);
    let spent = math(s.spent.checked_add(spend))?;
    require!(spent <= s.spend_cap, CallsError::SessionCapExceeded);
    s.spent = spent;
    Ok(true)
}

// ---------------------------------------------------------------- onair_core exposure

pub struct CoreAccs<'info> {
    pub config: AccountInfo<'info>,
    pub creator: AccountInfo<'info>,
    pub caller_auth: AccountInfo<'info>,
    pub bump: u8,
}

pub fn core_accs<'info>(
    stream: &Stream,
    config: &Option<Box<Account<'info, onair_core::Config>>>,
    creator: &Option<Box<Account<'info, onair_core::Creator>>>,
    caller_auth: &Option<UncheckedAccount<'info>>,
    program: &Option<Program<'info, OnairCore>>,
) -> Result<CoreAccs<'info>> {
    let config = config.as_ref().ok_or_else(|| error!(CallsError::MissingCoreAccounts))?;
    let creator = creator.as_ref().ok_or_else(|| error!(CallsError::MissingCoreAccounts))?;
    let caller_auth = caller_auth.as_ref().ok_or_else(|| error!(CallsError::MissingCoreAccounts))?;
    program.as_ref().ok_or_else(|| error!(CallsError::MissingCoreAccounts))?;
    // core Config is a singleton PDA; Account<> already checked owner and discriminator.
    require_keys_eq!(creator.key(), stream.creator, CallsError::MissingCoreAccounts);
    let _ = config;
    Ok(CoreAccs {
        config: config.to_account_info(),
        creator: creator.to_account_info(),
        caller_auth: caller_auth.to_account_info(),
        bump: stream.caller_bump,
    })
}

pub fn exposure_cpi(core: &CoreAccs, call: Pubkey, creator: Pubkey, mode: u8, amount: u64, add: bool) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let bump = [core.bump];
    let signer: &[&[&[u8]]] = &[&[seeds::CALLER_AUTH, &bump]];
    let accs = onair_core::cpi::accounts::Exposure {
        config: core.config.clone(),
        creator: core.creator.clone(),
        caller_auth: core.caller_auth.clone(),
    };
    let ctx = CpiContext::new_with_signer(onair_core::ID, accs, signer);
    if add {
        onair_core::cpi::add_exposure(ctx, mode, amount)?;
    } else {
        onair_core::cpi::release_exposure(ctx, mode, amount)?;
    }
    emit!(CallExposureChanged { call, creator, amount, added: add });
    Ok(())
}

// ---------------------------------------------------------------- Sentinel seeds

pub struct SentinelAccs<'info> {
    pub vault: AccountInfo<'info>,
    pub allowance: AccountInfo<'info>,
    pub vault_treasury: AccountInfo<'info>,
    pub escrow: AccountInfo<'info>,
    pub grantee_auth: AccountInfo<'info>,
    pub token_program: AccountInfo<'info>,
    pub bump: u8,
}

#[allow(clippy::too_many_arguments)]
pub fn sentinel_accs<'info>(
    stream: &Stream,
    treasury: &Option<Box<Account<'info, Treasury>>>,
    vault: &Option<Box<Account<'info, quorum_vaults::Vault>>>,
    allowance: &Option<Box<Account<'info, quorum_vaults::Allowance>>>,
    vault_treasury: &Option<UncheckedAccount<'info>>,
    escrow: &Option<UncheckedAccount<'info>>,
    grantee_auth: &Option<UncheckedAccount<'info>>,
    token_program: &Option<Interface<'info, TokenInterface>>,
    program: &Option<Program<'info, QuorumVaults>>,
) -> Result<SentinelAccs<'info>> {
    let miss = || error!(CallsError::MissingSentinelAccounts);
    let treasury = treasury.as_ref().ok_or_else(miss)?;
    let vault = vault.as_ref().ok_or_else(miss)?;
    let allowance = allowance.as_ref().ok_or_else(miss)?;
    let vault_treasury = vault_treasury.as_ref().ok_or_else(miss)?;
    let escrow = escrow.as_ref().ok_or_else(miss)?;
    let grantee_auth = grantee_auth.as_ref().ok_or_else(miss)?;
    let token_program = token_program.as_ref().ok_or_else(miss)?;
    program.as_ref().ok_or_else(miss)?;
    let mode = stream.mode;
    require!(treasury.mode == mode, CallsError::BadSentinel);
    require!(vault.kind == quorum_vaults::kind::SENTINEL && vault.mode == mode, CallsError::BadSentinel);
    require_keys_eq!(vault.mint, treasury.mint, CallsError::BadSentinel);
    require_keys_eq!(vault.treasury, vault_treasury.key(), CallsError::BadSentinel);
    require_keys_eq!(allowance.vault, vault.key(), CallsError::BadSentinel);
    require_keys_eq!(allowance.grantee_program, crate::ID, CallsError::BadSentinel);
    require_keys_eq!(escrow.key(), treasury.escrow, CallsError::BadEscrow);
    require_keys_eq!(token_program.key(), treasury.token_program, CallsError::BadSentinel);
    Ok(SentinelAccs {
        vault: vault.to_account_info(),
        allowance: allowance.to_account_info(),
        vault_treasury: vault_treasury.to_account_info(),
        escrow: escrow.to_account_info(),
        grantee_auth: grantee_auth.to_account_info(),
        token_program: token_program.to_account_info(),
        bump: stream.grantee_bump,
    })
}

pub fn sentinel_draw(s: &SentinelAccs, amount: u64) -> Result<()> {
    let bump = [s.bump];
    let signer: &[&[&[u8]]] = &[&[seeds::GRANTEE_AUTH, &bump]];
    let accs = quorum_vaults::cpi::accounts::Draw {
        vault: s.vault.clone(),
        allowance: s.allowance.clone(),
        treasury: s.vault_treasury.clone(),
        destination: s.escrow.clone(),
        grantee_auth: s.grantee_auth.clone(),
        token_program: s.token_program.clone(),
    };
    quorum_vaults::cpi::draw(CpiContext::new_with_signer(quorum_vaults::ID, accs, signer), amount)
}

/// Close a Sentinel seed draw under the vault repay rule (INTERFACES.md): `principal` is what this
/// call drew (both seeds), `returned` the tokens the seeds came back with. A shortfall is
/// `repay(returned, principal - returned)`; otherwise `repay(principal, 0)` closes the principal
/// exactly and the rest is booked with `book_gain`, so it never closes another call's draw.
/// Gives back (loss, gain).
pub fn sentinel_repay(s: &SentinelAccs, principal: u64, returned: u64) -> Result<(u64, u64)> {
    let bump = [s.bump];
    let signer: &[&[&[u8]]] = &[&[seeds::GRANTEE_AUTH, &bump]];
    let accs = || quorum_vaults::cpi::accounts::Repay {
        vault: s.vault.clone(),
        allowance: s.allowance.clone(),
        source: s.escrow.clone(),
        treasury: s.vault_treasury.clone(),
        grantee_auth: s.grantee_auth.clone(),
        token_program: s.token_program.clone(),
    };
    let back = returned.min(principal);
    let loss = principal - back;
    let gain = returned - back;
    if principal > 0 {
        quorum_vaults::cpi::repay(CpiContext::new_with_signer(quorum_vaults::ID, accs(), signer), back, loss)?;
    }
    if gain > 0 {
        quorum_vaults::cpi::book_gain(CpiContext::new_with_signer(quorum_vaults::ID, accs(), signer), gain)?;
    }
    Ok((loss, gain))
}

// ---------------------------------------------------------------- settle / void transitions

/// What the handler still has to do through CPIs after a settle or void.
pub struct Followups {
    /// (principal drawn, tokens returned) for the Sentinel seed (None when no seed).
    pub repay: Option<(u64, u64)>,
    /// Exposure to release in onair_core.
    pub release: u64,
}

pub fn ride_for<'a, 'info>(
    call: &Call,
    ride: &'a mut Option<Box<Account<'info, RideRound>>>,
) -> Result<Option<&'a mut Box<Account<'info, RideRound>>>> {
    if call.ride == Pubkey::default() {
        return Ok(None);
    }
    let r = ride.as_mut().ok_or_else(|| error!(CallsError::BadRide))?;
    require_keys_eq!(r.key(), call.ride, CallsError::BadRide);
    Ok(Some(r))
}

/// Void a call: every position refunds, the seed goes back whole, the riders' block goes back
/// to the ride at the unchanged index.
pub fn apply_void(
    call_key: Pubkey,
    call: &mut Call,
    ride: Option<&mut Box<Account<RideRound>>>,
    reason: u8,
    now: i64,
) -> Result<Followups> {
    require!(call.phase == phase::OPEN || call.phase == phase::LOCKED, CallsError::WrongPhase);
    call.phase = phase::VOIDED;
    call.outcome = onair_proof::outcome::VOID;
    call.settled_at = now;
    let mut repay = None;
    if call.seed_each > 0 {
        let both = math(call.seed_each.checked_mul(2))?;
        call.paid_out = math(call.paid_out.checked_add(both))?;
        repay = Some((both, both));
    }
    if let Some(r) = ride {
        if r.rung_call == call_key {
            r.balance = math(r.balance.checked_add(call.rider_pool))?;
            call.paid_out = math(call.paid_out.checked_add(call.rider_pool))?;
            r.rung_call = Pubkey::default();
            emit!(RideRungVoided { ride: r.key(), call: call_key, returned: call.rider_pool });
        }
    }
    emit!(CallVoided { call: call_key, reason, refunded_pool: math(call.total())?, at: now });
    Ok(Followups { repay, release: call.exposure })
}

/// Settle a YES/NO outcome: take the 2% from the losing pool, pay the seed and the riders'
/// block, step or bust the ride. Positions claim afterwards.
pub fn apply_outcome(
    call_key: Pubkey,
    call: &mut Call,
    stream: &mut Stream,
    ride: Option<&mut Box<Account<RideRound>>>,
    outcome: u8,
    grade: u8,
    verdict_status: u8,
    now: i64,
) -> Result<Followups> {
    require!(call.phase == phase::LOCKED, CallsError::WrongPhase);
    let both_seeds = math(call.seed_each.checked_mul(2))?;
    let user_total = math(math(call.total())?.checked_sub(both_seeds))?;
    let winning = call.pool(outcome);
    let losing = call.pool(if outcome == m::SIDE_YES { m::SIDE_NO } else { m::SIDE_YES });
    if user_total == 0 {
        return apply_void(call_key, call, ride, void_reason::NO_CALLERS, now);
    }
    if winning == 0 {
        return apply_void(call_key, call, ride, void_reason::NO_WINNERS, now);
    }
    let fees = math(m::fee_split(losing))?;
    stream.creator_fees = math(stream.creator_fees.checked_add(fees.creator))?;
    stream.protocol_fees = math(stream.protocol_fees.checked_add(fees.protocol))?;
    stream.holder_fees = math(stream.holder_fees.checked_add(fees.holder))?;
    stream.resolver_fees = math(stream.resolver_fees.checked_add(fees.resolver))?;

    call.phase = phase::SETTLED;
    call.outcome = outcome;
    call.winning_pool = winning;
    call.losing_pool = losing;
    call.fee_total = fees.total;
    call.settled_at = now;

    let mut repay = None;
    if call.seed_each > 0 {
        let back = math(m::payout(call.seed_each, winning, losing))?;
        call.paid_out = math(call.paid_out.checked_add(back))?;
        repay = Some((both_seeds, back));
    }

    if let Some(r) = ride {
        if r.rung_call == call_key {
            r.rung_call = Pubkey::default();
            if outcome == call.survive_side {
                let p = math(m::payout(call.rider_pool, winning, losing))?;
                call.paid_out = math(call.paid_out.checked_add(p))?;
                r.balance = math(r.balance.checked_add(p))?;
                let old = r.index;
                r.index = math(m::index_after_survive(r.total_shares, p, old))?;
                r.rungs = math(r.rungs.checked_add(1))?;
                emit!(RideStepped { ride: r.key(), call: call_key, old_index: old, new_index: r.index, rider_payout: p, rungs: r.rungs });
            } else {
                r.index = 0;
                r.status = ride_status::BUSTED;
                if stream.active_ride == r.key() {
                    stream.active_ride = Pubkey::default();
                }
                emit!(RideBusted { ride: r.key(), call: call_key, rungs: r.rungs, lost: call.rider_pool });
            }
        }
    }
    require!(
        math(call.paid_out.checked_add(call.fee_total))? <= math(call.total())?,
        CallsError::PoolExceeded
    );
    emit!(CallSettled {
        call: call_key,
        outcome,
        winning_pool: winning,
        losing_pool: losing,
        fee_total: fees.total,
        creator_fee: fees.creator,
        protocol_fee: fees.protocol,
        holder_fee: fees.holder,
        resolver_fee: fees.resolver,
        grade,
        verdict_status,
        settled_at: now,
    });
    Ok(Followups { repay, release: call.exposure })
}

// ---------------------------------------------------------------- onair_proof pot and disputes

/// onair_proof record_pot signed by this program's CALLER_AUTH PDA: the call's total pool sizes the
/// dispute bond and the slash.
pub fn record_pot_cpi<'info>(
    core_config: AccountInfo<'info>,
    caller_auth: AccountInfo<'info>,
    verdict: AccountInfo<'info>,
    caller_bump: u8,
    mode: u8,
    pot: u64,
) -> Result<()> {
    let bump = [caller_bump];
    let signer: &[&[&[u8]]] = &[&[seeds::CALLER_AUTH, &bump]];
    onair_proof::cpi::record_pot(
        CpiContext::new_with_signer(
            onair_proof::ID,
            onair_proof::cpi::accounts::RecordPot { caller_auth, core_config, verdict },
            signer,
        ),
        mode,
        pot,
    )
}

/// House calls settle only on a Grade R verdict for the call's own drand round, revealed from the
/// window commitment sealed (hash == call.secret_hash) at or before lock.
pub fn house_verdict_check(v: &onair_proof::Verdict, call: &Call, window: Option<&onair_proof::Commitment>) -> Result<()> {
    require!(v.grade == onair_proof::grade::REPLAY, CallsError::HouseNeedsReplay);
    require!(v.drand_round != 0 && v.drand_round == call.drand_round, CallsError::DrandMismatch);
    let w = window.ok_or_else(|| error!(CallsError::WindowMismatch))?;
    require_keys_eq!(w.creator, v.creator, CallsError::WindowMismatch);
    require!(w.kind == onair_proof::commit_kind::WINDOW, CallsError::WindowMismatch);
    require!(w.hash == call.secret_hash && w.revealed, CallsError::WindowMismatch);
    require!(w.committed_at <= call.lock_at, CallsError::WindowMismatch);
    require!(w.drand_round == v.drand_round, CallsError::DrandMismatch);
    Ok(())
}

/// Reads the window Commitment PDA if it exists (owned by onair_proof with data).
pub fn read_commitment(info: &AccountInfo) -> Result<Option<onair_proof::Commitment>> {
    if info.owner == &onair_proof::ID && !info.data_is_empty() {
        let data = info.try_borrow_data()?;
        let mut slice: &[u8] = &data;
        Ok(Some(onair_proof::Commitment::try_deserialize(&mut slice)?))
    } else {
        Ok(None)
    }
}

/// Reads the Verdict PDA if it exists (owned by onair_proof with data).
pub fn read_verdict(info: &AccountInfo) -> Result<Option<onair_proof::Verdict>> {
    if info.owner == &onair_proof::ID && !info.data_is_empty() {
        let data = info.try_borrow_data()?;
        let mut slice: &[u8] = &data;
        Ok(Some(onair_proof::Verdict::try_deserialize(&mut slice)?))
    } else {
        Ok(None)
    }
}

fn other(side: u8) -> u8 {
    if side == m::SIDE_YES { m::SIDE_NO } else { m::SIDE_YES }
}

fn stake_on(p: &Position, side: u8) -> u64 {
    if side == m::SIDE_YES { p.yes_amount } else { p.no_amount }
}

/// The part of a side's pool that belongs to user positions (no Sentinel seed, no riders' block).
fn user_stake(call: &Call, side: u8) -> Result<u64> {
    let mut u = math(call.pool(side).checked_sub(call.seed_each))?;
    if call.ride != Pubkey::default() && call.survive_side == side {
        u = math(u.checked_sub(call.rider_pool))?;
    }
    Ok(u)
}

/// What a position is owed after a dispute moved the outcome from `call.outcome` to `corrected`:
/// what it would have received under the corrected outcome minus what it receives under the
/// original (winners keep their payout; nothing is clawed back). Also gives `cap`, an upper bound
/// on the sum owed to every user position, so the dispute budget is shared pro rata.
pub fn dispute_owed(call: &Call, p: &Position, corrected: u8) -> Result<(u64, u64)> {
    use onair_proof::outcome as o;
    let both = math(p.yes_amount.checked_add(p.no_amount))?;
    let received = match call.phase {
        phase::SETTLED => math(m::payout(stake_on(p, call.outcome), call.pool(call.outcome), call.pool(other(call.outcome))))?,
        phase::VOIDED => both,
        _ => return err!(CallsError::WrongPhase),
    };
    let (entitled, cap) = match corrected {
        o::YES | o::NO => {
            let (w, l) = (call.pool(corrected), call.pool(other(corrected)));
            let entitled = math(m::payout(stake_on(p, corrected), w, l))?;
            let u = user_stake(call, corrected)?;
            let all = math(m::payout(u, w, l))?;
            let cap = if call.phase == phase::VOIDED { math(all.checked_sub(u))? } else { all };
            (entitled, cap)
        }
        o::VOID => {
            require!(call.phase == phase::SETTLED, CallsError::NotOverturned);
            (both, user_stake(call, other(call.outcome))?)
        }
        _ => return err!(CallsError::BadVerdict),
    };
    Ok((entitled.saturating_sub(received), cap))
}
