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

/// The stream's operator or the global keeper: people who run the stream may not bet or ride on it (P1-04).
pub fn is_staff(owner: &Pubkey, stream: &Stream, config: &CallsConfig) -> bool {
    *owner == config.keeper || (stream.operator != Pubkey::default() && *owner == stream.operator)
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
    call.void_reason = reason;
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
                r.bust_call = call_key;
                // P1-05: every rider holding shares now may claim compensation if this verdict is overturned.
                call.ride_claims_open = r.holders;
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
///
/// `dispute_void`: the verdict's VOID came from the dispute system (`lapse_dispute`, or a panel majority for VOID: FINAL or
/// OVERTURNED), not from the operator, whose own verdict was YES or NO. That VOID is accepted here (the caller voids the
/// call without a slash: an honest operator is never punished for what a dispute did to a valid reveal); every other check
/// still applies, so a verdict that was wrong in its grade, round or window is still treated as a withheld reveal.
pub fn house_verdict_check(
    v: &onair_proof::Verdict,
    call: &Call,
    window: Option<&onair_proof::Commitment>,
    dispute_void: bool,
) -> Result<()> {
    require!(v.grade == onair_proof::grade::REPLAY, CallsError::HouseNeedsReplay);
    // N2: a drand-derived house outcome is always YES or NO. A VOID "verdict" written by the operator would refund everyone
    // with no penalty and no record, a free way to withhold a losing outcome (onair_proof refuses one); it settles nothing,
    // so it voids the call as NO_REVEAL (and the bond is slashed) like a withheld reveal. A VOID the dispute system made of a
    // valid YES / NO verdict is the exception (`dispute_void`, R3-1).
    require!(
        v.outcome == onair_proof::outcome::YES || v.outcome == onair_proof::outcome::NO || (dispute_void && v.outcome == onair_proof::outcome::VOID),
        CallsError::HouseNeedsReplay
    );
    require!(v.drand_round != 0 && v.drand_round == call.drand_round, CallsError::DrandMismatch);
    let w = window.ok_or_else(|| error!(CallsError::WindowMismatch))?;
    require_keys_eq!(w.creator, v.creator, CallsError::WindowMismatch);
    require!(w.kind == onair_proof::commit_kind::WINDOW, CallsError::WindowMismatch);
    require!(w.hash == call.secret_hash && w.revealed, CallsError::WindowMismatch);
    require!(w.committed_at <= call.lock_at, CallsError::WindowMismatch);
    require!(w.drand_round == v.drand_round, CallsError::DrandMismatch);
    Ok(())
}

/// R3-1 / R4 (NF-A): a house verdict whose VOID a PANEL produced from the operator's own YES / NO verdict: it is OVERTURNED
/// (a panel majority for VOID) with `outcome` VOID and the original outcome YES or NO. Only that VOID voids a house call
/// without a slash (onair_proof's overturn already slashed the creator for it). onair_proof refuses a fresh Grade R VOID
/// verdict, so no other VOID verdict can reach a house call.
pub fn dispute_made_void(v: &onair_proof::Verdict) -> bool {
    use onair_proof::{outcome as o, status as st};
    v.outcome == o::VOID && v.status == st::OVERTURNED && (v.original_outcome == o::YES || v.original_outcome == o::NO)
}

/// R4 (NF-A): a dispute that LAPSED (`lapse_dispute`: nobody drew a panel in `LAPSE_SECS`) leaves the verdict FINAL with
/// `outcome` VOID and `original_outcome` YES / NO. A lapse proves nothing about the operator's reveal: a Grade R outcome is
/// deterministic and already chain-checked (`house_verdict_check`), so a house call settles on that original outcome. Voiding
/// it would let an operator (or its crony) escape a losing result without a slash by disputing its own reveal and letting
/// the dispute lapse.
pub fn dispute_lapsed(v: &onair_proof::Verdict) -> bool {
    use onair_proof::{outcome as o, status as st};
    v.outcome == o::VOID && v.status == st::FINAL && (v.original_outcome == o::YES || v.original_outcome == o::NO)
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

/// True when the call settled on a verdict that busted its ride: the riders' block sat on the
/// survive side, the outcome was the other side, and the call actually settled (not voided).
pub fn rider_block_lost(call: &Call) -> bool {
    call.phase == phase::SETTLED
        && call.ride != Pubkey::default()
        && call.rider_pool > 0
        && call.outcome != call.survive_side
}

/// What the Sentinel seed (a house call's `seed_each` on both sides) is owed after a dispute moved the outcome to
/// `corrected`: what it would have received under the corrected outcome minus what it received (P1-03). Winners keep
/// their payout, nothing is clawed back.
pub fn seed_owed(call: &Call, corrected: u8) -> Result<u64> {
    use onair_proof::outcome as o;
    if call.seed_each == 0 {
        return Ok(0);
    }
    let both = math(call.seed_each.checked_mul(2))?;
    let received = match call.phase {
        phase::SETTLED => math(m::payout(call.seed_each, call.pool(call.outcome), call.pool(other(call.outcome))))?,
        phase::VOIDED => both,
        _ => return err!(CallsError::WrongPhase),
    };
    let entitled = match corrected {
        o::YES | o::NO => math(m::payout(call.seed_each, call.pool(corrected), call.pool(other(corrected))))?,
        o::VOID => both,
        _ => return err!(CallsError::BadVerdict),
    };
    Ok(entitled.saturating_sub(received))
}

/// Upper bound on what every claimant of the dispute budget (user positions, the Sentinel seed and, when the ride
/// busted on a wrong verdict, the riders) can be owed after the outcome moved to `corrected`.
pub fn dispute_cap(call: &Call, corrected: u8) -> Result<u64> {
    math(dispute_cap_users(call, corrected)?.checked_add(seed_owed(call, corrected)?))
}

fn dispute_cap_users(call: &Call, corrected: u8) -> Result<u64> {
    use onair_proof::outcome as o;
    let riders_lost = rider_block_lost(call);
    match corrected {
        o::YES | o::NO => {
            let (w, l) = (call.pool(corrected), call.pool(other(corrected)));
            let mut u = user_stake(call, corrected)?;
            if riders_lost && call.survive_side == corrected {
                u = math(u.checked_add(call.rider_pool))?;
            }
            let all = math(m::payout(u, w, l))?;
            Ok(if call.phase == phase::VOIDED { math(all.checked_sub(u))? } else { all })
        }
        o::VOID => {
            require!(call.phase == phase::SETTLED, CallsError::NotOverturned);
            let lose = other(call.outcome);
            let mut u = user_stake(call, lose)?;
            if riders_lost && call.survive_side == lose {
                u = math(u.checked_add(call.rider_pool))?;
            }
            Ok(u)
        }
        _ => err!(CallsError::BadVerdict),
    }
}

/// What a position is owed after a dispute moved the outcome from `call.outcome` to `corrected`:
/// what it would have received under the corrected outcome minus what it receives under the
/// original (winners keep their payout; nothing is clawed back). Also gives `cap`, an upper bound
/// on the sum owed to every claimant (positions and busted riders), so the dispute budget is shared pro rata.
pub fn dispute_owed(call: &Call, p: &Position, corrected: u8) -> Result<(u64, u64)> {
    use onair_proof::outcome as o;
    let both = math(p.yes_amount.checked_add(p.no_amount))?;
    let received = match call.phase {
        phase::SETTLED => math(m::payout(stake_on(p, call.outcome), call.pool(call.outcome), call.pool(other(call.outcome))))?,
        phase::VOIDED => both,
        _ => return err!(CallsError::WrongPhase),
    };
    let cap = dispute_cap(call, corrected)?;
    let entitled = match corrected {
        o::YES | o::NO => math(m::payout(stake_on(p, corrected), call.pool(corrected), call.pool(other(corrected))))?,
        _ => both,
    };
    Ok((entitled.saturating_sub(received), cap))
}

/// What a rider whose block was lost to a wrong verdict is owed after the dispute moved the outcome
/// to `corrected`: their part of the block (shares x rider_index) as a winner of the corrected
/// outcome (or refunded on a void). Riders were paid nothing under the original, so owed = entitled.
/// A rider is only owed when the ride busted on this call and the corrected outcome is the survive
/// side or a void; otherwise (the block would have lost anyway) nothing.
pub fn rider_dispute_owed(call: &Call, shares: u64, corrected: u8) -> Result<(u64, u64)> {
    use onair_proof::outcome as o;
    require!(rider_block_lost(call), CallsError::NotOverturned);
    let v = math(m::mul_div(shares, call.rider_index, m::INDEX_SCALE))?;
    let cap = dispute_cap(call, corrected)?;
    let owed = match corrected {
        c if c == call.survive_side => math(m::payout(v, call.pool(c), call.pool(other(c))))?,
        o::VOID => v,
        _ => 0,
    };
    Ok((owed, cap))
}

/// No dispute payout can still be claimed on this call: its verdict is FINAL, or the verdict is
/// OVERTURNED (or missing) and the long grace after settling has passed. Anything still in flight
/// keeps the accounts open.
pub fn claims_over(verdict: &Option<onair_proof::Verdict>, call: &Call, now: i64) -> Result<bool> {
    let grace = now > math(call.settled_at.checked_add(CLOSE_GRACE_SECS))?;
    Ok(match verdict {
        Some(v) if v.status == onair_proof::status::FINAL => true,
        Some(v) if v.status == onair_proof::status::OVERTURNED => grace,
        Some(_) => false,
        None => grace,
    })
}

/// P1-04: books a resolved house call into the stream's rolling record of no-reveal voids (the low HOUSE_VOID_WINDOW bits,
/// newest in bit 0). `open_call` refuses a house stream once HOUSE_VOID_CAP of its last HOUSE_VOID_WINDOW calls voided for
/// no reveal, until HOUSE_VOID_COOLOFF_SECS pass since the last one.
pub fn record_house_resolution(stream_key: Pubkey, stream: &mut Stream, voided_no_reveal: bool, now: i64) {
    let mask = (1u32 << HOUSE_VOID_WINDOW) - 1;
    stream.void_bits = ((stream.void_bits << 1) | voided_no_reveal as u32) & mask;
    if voided_no_reveal {
        stream.last_void_at = now;
    }
    emit!(HouseVoidRecorded { stream: stream_key, voided: voided_no_reveal, void_bits: stream.void_bits });
}

/// `open_call` on a house stream: refused while the record holds HOUSE_VOID_CAP no-reveal voids and the cooloff since the
/// last one has not passed; once it has, the record starts over.
pub fn house_void_gate(stream: &mut Stream, now: i64) -> Result<()> {
    let mask = (1u32 << HOUSE_VOID_WINDOW) - 1;
    if (stream.void_bits & mask).count_ones() >= HOUSE_VOID_CAP {
        if now >= math(stream.last_void_at.checked_add(HOUSE_VOID_COOLOFF_SECS))? {
            stream.void_bits = 0;
        } else {
            return err!(CallsError::HouseVoidRate);
        }
    }
    Ok(())
}

/// A house call that voided because its operator withheld the reveal (no verdict by the deadline, or none at all).
pub fn is_withhold_void(call: &Call) -> bool {
    call.phase == phase::VOIDED && (call.void_reason == void_reason::NO_REVEAL || call.void_reason == void_reason::STALE)
}

/// What the players of a call put in: everything except the Sentinel's seeds (positions and the riders' block).
pub fn players_total(call: &Call) -> Result<u64> {
    math(math(call.total())?.checked_sub(math(call.seed_each.checked_mul(2))?))
}

/// A player's share of a house no-reveal void penalty: `void_penalty` pro rata to `stake` over everything the players put in
/// (P1-04).
pub fn void_penalty_share(call: &Call, stake: u64) -> Result<u64> {
    let total = players_total(call)?;
    if total == 0 {
        return Ok(0);
    }
    math(m::mul_div(call.void_penalty, stake, total))
}

/// P1-05: the busting call's riders no longer hold it open: nobody still has an overturn claim to make, or the verdict was
/// not overturned (nothing to claim), or RIDE_CLAIM_ESCAPE_SECS have passed since it settled.
pub fn ride_claims_done(verdict: &Option<onair_proof::Verdict>, call: &Call, now: i64) -> Result<bool> {
    let owed = matches!(verdict, Some(v) if v.status == onair_proof::status::OVERTURNED
        && call.outcome == v.original_outcome && v.outcome != v.original_outcome)
        && rider_block_lost(call);
    Ok(!owed || call.ride_claims_open == 0 || now > math(call.settled_at.checked_add(RIDE_CLAIM_ESCAPE_SECS))?)
}

/// P1-11: a dispute budget (an overturned verdict's slash less the reward) or a house void penalty that is still owed to
/// someone, so the call must not close before `sweep_dispute_remainder` ran. Only while the Dispute account is still
/// there to sweep from (SWEEP_WINDOW_SECS after settling).
pub fn remainder_pending(verdict: &Option<onair_proof::Verdict>, call: &Call, is_house: bool, now: i64) -> Result<bool> {
    if now > math(call.settled_at.checked_add(SWEEP_WINDOW_SECS))? {
        return Ok(false);
    }
    // R3-2: an overturned verdict's budget is pending whether the call settled on the original outcome (claimable by the
    // wronged side) or on the corrected one after the ruling (nobody to pay: the whole budget is forfeited).
    let overturn = matches!(verdict, Some(v) if v.status == onair_proof::status::OVERTURNED && v.outcome != v.original_outcome);
    let penalty = is_house
        && is_withhold_void(call)
        && (!call.void_penalty_set || call.void_penalty > call.void_penalty_paid || call.retained_forfeit > 0);
    Ok(overturn || penalty)
}

// ---------------------------------------------------------------- N3 / N4: stake limits

/// The house bond's exposure cap in a mode (what `add_exposure` allows): bond x exposure_cap_bps.
pub fn bond_cap(core: &onair_core::Config, creator: &onair_core::Creator, mode: u8) -> u64 {
    ((creator.bond[mode as usize] as u128) * (core.exposure_cap_bps as u128) / onair_core::constants::BPS_DENOM as u128) as u64
}

pub fn cr_ref<'a, 'info>(creator: &'a Option<Box<Account<'info, onair_core::Creator>>>) -> Result<&'a onair_core::Creator> {
    creator.as_ref().map(|c| &***c).ok_or_else(|| error!(CallsError::MissingCoreAccounts))
}

/// N3 / N4: limits on a stake that was just added to `call` (the call already holds it), checked before the exposure
/// CPI so `creator.exposure` is still the old value. `wallet_total` is everything this wallet has on the call (a rider's
/// block counts at its current value). Real mode: one wallet may hold at most `real_wallet_cap` of the pot cap (N4).
/// House stream: the players of one call hold at most `house_call_cap_bps` of the bond's exposure cap, one wallet at most
/// `house_wallet_cap_bps`, and the top `house_reserve_bps` of the cap stays free for the next seed (N3), so no bettor can
/// fill the bond and make the next open_call (whose seed is exposure too) fail.
/// R3-7: `total_after` players' stake against `cap`: below the open part (cap less the entry reserve) anything goes; inside
/// the reserve only a wallet whose whole position stays within ENTRY_WALLET_BPS of `cap`. `cap` itself is never exceeded.
pub fn within_cap_with_reserve(total_after: u64, cap: u64, wallet_total: u64) -> bool {
    if total_after > cap {
        return false;
    }
    let open = (cap as u128 * (10_000 - ENTRY_RESERVE_BPS) as u128 / 10_000) as u64;
    total_after <= open || wallet_total <= (cap as u128 * ENTRY_WALLET_BPS as u128 / 10_000) as u64
}

pub fn check_stake_limits(
    cfg: &CallsConfig,
    stream: &Stream,
    call: &Call,
    core: Option<&onair_core::Config>,
    creator: Option<&onair_core::Creator>,
    wallet_total: u64,
    added: u64,
) -> Result<()> {
    if stream.mode == MODE_REAL {
        require!(wallet_total <= cfg.real_wallet_cap(), CallsError::WalletCap);
        // R3-7: the Real pot cap keeps an entry reserve too (the whole pot counts, seeds and the riders' block included)
        require!(within_cap_with_reserve(math(call.total())?, cfg.pot_cap(), wallet_total), CallsError::PotCapExceeded);
    }
    if stream.is_house {
        let core = core.ok_or_else(|| error!(CallsError::MissingCoreAccounts))?;
        let creator = creator.ok_or_else(|| error!(CallsError::MissingCoreAccounts))?;
        let cap = bond_cap(core, creator, stream.mode) as u128;
        let part = |bps: u64| (cap * bps as u128 / onair_core::constants::BPS_DENOM as u128) as u64;
        require!(wallet_total <= part(cfg.house_wallet_cap_bps()), CallsError::WalletCap);
        require!(
            within_cap_with_reserve(players_total(call)?, part(cfg.house_call_cap_bps()), wallet_total),
            CallsError::HouseCallCap
        );
        let after = math(creator.exposure[stream.mode as usize].checked_add(added))?;
        require!(after <= (cap as u64).saturating_sub(part(cfg.house_reserve_bps())), CallsError::HouseHeadroom);
    }
    Ok(())
}

// ---------------------------------------------------------------- N2: atomic house no-reveal penalty

/// N2: a house call that voids with no reveal slashes `HOUSE_VOID_PENALTY_BPS` of its players' stake off the house bond into
/// the dispute pool in the same instruction as the void, before the call's exposure is released, so the penalty is always
/// collectible and nobody has to crank it (and nothing can race it by withdrawing the bond). Players claim it with
/// `claim_void_penalty` / `claim_void_penalty_ride`. Needs the core accounts (the creator, config, caller_auth, program) and
/// the pool accounts whenever the players put anything in.
///
/// R3-3 (the penalty must not return to the colluders): that pro-rata share goes back to the players, so an operator whose
/// cronies hold (nearly) the whole players' pool would lose nothing by withholding a losing outcome. A call that carries a
/// Sentinel seed therefore also slashes `min(2 x seed_each, players' stake)` (taken after the players' share, clamped to the bond)
/// and pays it to the Sentinel vault at once, in the same transaction: the seed is the only counterparty such a group can
/// beat, and against it a group staking S wins less than S x seed_each / (S + seed_each) < min(S, seed_each), so withholding costs the
/// group more than winning could ever pay. Returns the seed bonus slashed and paid into
/// the mode escrow (the caller adds it to the seed's repayment, which books it as a vault gain).
#[allow(clippy::too_many_arguments)]
pub fn slash_house_withhold<'info>(
    call_key: Pubkey,
    call: &mut Call,
    stream: &Stream,
    config: &Option<Box<Account<'info, onair_core::Config>>>,
    creator: &mut Option<Box<Account<'info, onair_core::Creator>>>,
    caller_auth: &Option<UncheckedAccount<'info>>,
    core_program: &Option<Program<'info, OnairCore>>,
    vault_auth: &Option<UncheckedAccount<'info>>,
    bond_vault: &Option<UncheckedAccount<'info>>,
    dispute_pool: &Option<UncheckedAccount<'info>>,
    token_program: &Option<Interface<'info, TokenInterface>>,
    escrow: &Option<UncheckedAccount<'info>>,
) -> Result<u64> {
    let players = players_total(call)?;
    let players_part = math(m::mul_div(players, HOUSE_VOID_PENALTY_BPS, 10_000))?;
    // the most a group holding the players' pool can win from the seed is under min(seed_each, its stake) (it takes the loser pool
    // seed_each, diluted by its own stake): twice the smaller of the seed block and the players' stake is always above it
    // R4 (NF-D): a call that carries no Sentinel seed has no counterparty to compensate, but the free option is the same, so the
    // bonus is still taken (a virtual seed of the whole players' stake) and simply stays in the dispute pool: nobody in a crony
    // group gets it back, so withholding a losing outcome costs the operator an extra stake-sized slash on every house call.
    let seed_bonus_wanted = if call.seed_each > 0 { math(call.seed_each.checked_mul(2))?.min(players) } else { players };
    let requested = math(players_part.checked_add(seed_bonus_wanted))?;
    let mut slashed = 0u64;
    if requested > 0 {
        let core = core_accs(stream, config, creator, caller_auth, core_program)?;
        let miss = || error!(CallsError::MissingCoreAccounts);
        let vault_auth = vault_auth.as_ref().ok_or_else(miss)?;
        let bond_vault = bond_vault.as_ref().ok_or_else(miss)?;
        let dispute_pool = dispute_pool.as_ref().ok_or_else(miss)?;
        let token_program = token_program.as_ref().ok_or_else(miss)?;
        let mode = stream.mode;
        let cr = creator.as_mut().ok_or_else(miss)?;
        let before = cr.bond[mode as usize];
        let bump = [core.bump];
        let signer: &[&[&[u8]]] = &[&[seeds::CALLER_AUTH, &bump]];
        onair_core::cpi::slash_house_bond(
            CpiContext::new_with_signer(
                onair_core::ID,
                onair_core::cpi::accounts::SlashBond {
                    config: core.config.clone(),
                    creator: core.creator.clone(),
                    caller_auth: core.caller_auth.clone(),
                    vault_auth: vault_auth.to_account_info(),
                    bond_vault: bond_vault.to_account_info(),
                    dispute_pool: dispute_pool.to_account_info(),
                    token_program: token_program.to_account_info(),
                },
                signer,
            ),
            mode,
            requested,
        )?;
        cr.reload()?;
        slashed = before.saturating_sub(cr.bond[mode as usize]);
    }
    // the players' share comes first when the bond cannot cover both
    let players_slashed = slashed.min(players_part);
    let bonus = slashed - players_slashed;
    // seeded: the bonus rides the seed repayment into the Sentinel vault; unseeded: it stays in the dispute pool (see above)
    let (retained, bonus) = if call.seed_each > 0 { (0, bonus) } else { (bonus, 0) };
    if bonus > 0 {
        let miss = || error!(CallsError::MissingCoreAccounts);
        let escrow = escrow.as_ref().ok_or_else(|| error!(CallsError::MissingSentinelAccounts))?;
        dispute_pool_payout(
            config.as_ref().ok_or_else(miss)?.to_account_info(),
            caller_auth.as_ref().ok_or_else(miss)?.to_account_info(),
            vault_auth.as_ref().ok_or_else(miss)?.to_account_info(),
            dispute_pool.as_ref().ok_or_else(miss)?.to_account_info(),
            escrow.to_account_info(),
            token_program.as_ref().ok_or_else(miss)?.to_account_info(),
            stream.caller_bump,
            stream.mode,
            bonus,
        )?;
    }
    call.void_penalty = players_slashed;
    call.void_penalty_set = true;
    call.retained_forfeit = retained;
    emit!(HouseVoidPenalized { call: call_key, requested: players_part, slashed: players_slashed, players_stake: players, seed_bonus: bonus + retained });
    Ok(bonus)
}

/// Pays `amount` out of the onair_core dispute pool into the mode escrow (the caller credits the
/// owner's wallet). Signed by this program's CALLER_AUTH.
#[allow(clippy::too_many_arguments)]
pub fn dispute_pool_payout<'info>(
    config: AccountInfo<'info>,
    caller_auth: AccountInfo<'info>,
    vault_auth: AccountInfo<'info>,
    dispute_pool: AccountInfo<'info>,
    to: AccountInfo<'info>,
    token_program: AccountInfo<'info>,
    caller_bump: u8,
    mode: u8,
    amount: u64,
) -> Result<()> {
    let bump = [caller_bump];
    let signer: &[&[&[u8]]] = &[&[seeds::CALLER_AUTH, &bump]];
    onair_core::cpi::dispute_payout(
        CpiContext::new_with_signer(
            onair_core::ID,
            onair_core::cpi::accounts::DisputePayout { config, caller_auth, vault_auth, dispute_pool, to, token_program },
            signer,
        ),
        mode,
        amount,
    )
}

/// bpf_loader_upgradeable program id.
pub const LOADER_UPGRADEABLE: Pubkey = pubkey!("BPFLoaderUpgradeab1e11111111111111111111111");

/// Only the program's upgrade authority may initialize it: the program account must link to its
/// ProgramData PDA, and that account's upgrade_authority_address must be `admin`.
/// UpgradeableLoaderState (bincode): Program = tag 2 + programdata address; ProgramData = tag 3,
/// slot u64, Option<Pubkey>.
pub fn require_upgrade_authority(program: &AccountInfo, program_data: &AccountInfo, admin: &Pubkey) -> Result<()> {
    let bad = || error!(CallsError::NotUpgradeAuthority);
    require!(*program.owner == LOADER_UPGRADEABLE && *program_data.owner == LOADER_UPGRADEABLE, CallsError::NotUpgradeAuthority);
    let expected = Pubkey::find_program_address(&[crate::ID.as_ref()], &LOADER_UPGRADEABLE).0;
    require_keys_eq!(program_data.key(), expected, CallsError::NotUpgradeAuthority);
    {
        let d = program.try_borrow_data()?;
        require!(d.len() >= 36 && d[..4] == 2u32.to_le_bytes(), CallsError::NotUpgradeAuthority);
        require!(d[4..36] == *program_data.key.as_ref(), CallsError::NotUpgradeAuthority);
    }
    let d = program_data.try_borrow_data()?;
    require!(d.len() >= 45 && d[..4] == 3u32.to_le_bytes(), CallsError::NotUpgradeAuthority);
    if d[12] != 1 {
        return Err(bad());
    }
    require!(d[13..45] == *admin.as_ref(), CallsError::NotUpgradeAuthority);
    Ok(())
}
