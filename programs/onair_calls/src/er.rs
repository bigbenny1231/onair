//! MagicBlock ephemeral rollup support (cargo feature `er`, ephemeral-rollups-sdk 0.18.0).
//!
//! Flow: on the base layer the runner delegates the Stream, its open Call and RideRound, and
//! each active caller delegates their Wallet (`delegate_state`). place_call, lock_call,
//! settle_call, claim, join_ride and cash_out then run inside the ER with no fees; `commit_state`
//! commits the given accounts back every few calls and `undelegate_state` commits and hands
//! them back (for example before a withdraw). The delegation program calls back into the
//! `process_undelegation` handler that `#[ephemeral]` adds to the program.
//!
//! P1-13 hardening: every delegation pins the validator (`CallsConfig.er_validator`, set by the upgrade authority through
//! `set_extra_config`; a delegation with none pinned is refused), so a runner cannot hand the stream or a user's accounts to a
//! validator of its choosing. A delegated Call records `delegated_at`; `undelegate_stale_call` lets anyone pull a call back
//! once it has sat on the ER longer than `ER_MAX_SECS`, so a stuck runner cannot hold it for ever.
//!
//! Accounts must exist before they are delegated, so Call, Position and RidePosition PDAs are
//! created on the base layer first (the house runner opens calls there, then delegates them).
use anchor_lang::prelude::*;
use ephemeral_rollups_sdk::anchor::{commit, delegate};
use ephemeral_rollups_sdk::cpi::DelegateConfig;
use ephemeral_rollups_sdk::ephem::{commit_accounts, commit_and_undelegate_accounts};

use crate::errors::CallsError;
use crate::logic::is_runner;
use crate::state::*;

pub mod delegate_kind {
    pub const STREAM: u8 = 0;
    pub const CALL: u8 = 1;
    pub const RIDE: u8 = 2;
    pub const WALLET: u8 = 3;
    pub const POSITION: u8 = 4;
    pub const RIDER: u8 = 5;
}

#[delegate]
#[derive(Accounts)]
pub struct DelegateState<'info> {
    #[account(mut)]
    pub signer: Signer<'info>,
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, CallsConfig>>,
    /// The stream the account belongs to (for the runner check). For a wallet, any stream.
    pub stream: Box<Account<'info, Stream>>,
    /// CHECK: the PDA to delegate; its type and seeds are checked in the handler.
    #[account(mut, del)]
    pub pda: UncheckedAccount<'info>,
    /// A live session the position's owner authorized for the signer (Position / RidePosition only).
    pub session: Option<Box<Account<'info, SessionToken>>>,
}

#[commit]
#[derive(Accounts)]
pub struct CommitState<'info> {
    #[account(mut)]
    pub signer: Signer<'info>,
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, CallsConfig>>,
    pub stream: Box<Account<'info, Stream>>,
}

fn load<T: AccountDeserialize>(info: &AccountInfo) -> Result<T> {
    require_keys_eq!(*info.owner, crate::ID, CallsError::Unauthorized);
    let data = info.try_borrow_data()?;
    let mut slice: &[u8] = &data;
    T::try_deserialize(&mut slice)
}

/// The stream runner may act on a Position / RidePosition only when its parent Call / RideRound,
/// passed as the first remaining account, belongs to the runner's own stream.
fn parent_on_stream(remaining: &[AccountInfo], parent: &Pubkey, stream: &Pubkey, is_call: bool) -> Result<()> {
    let info = remaining.iter().find(|i| i.key() == *parent).ok_or_else(|| error!(CallsError::Unauthorized))?;
    let owner_stream = if is_call { load::<Call>(info)?.stream } else { load::<RideRound>(info)?.stream };
    require_keys_eq!(owner_stream, *stream, CallsError::Unauthorized);
    Ok(())
}

/// Delegating a user's Position / RidePosition moves it under the delegation program, so it needs the
/// owner's own say: the owner signs, or a live session the owner created for the signer (no spend).
fn owner_or_session(owner: &Pubkey, signer: &Pubkey, session: &Option<Box<Account<SessionToken>>>) -> Result<()> {
    if owner == signer {
        return Ok(());
    }
    let s = session.as_ref().ok_or_else(|| error!(CallsError::Unauthorized))?;
    require_keys_eq!(s.owner, *owner, CallsError::SessionInvalid);
    require_keys_eq!(s.session_signer, *signer, CallsError::SessionInvalid);
    require!(crate::logic::now()? < s.expires_at, CallsError::SessionExpired);
    Ok(())
}

/// Delegates one of this program's accounts to the ER. Stream, Call and RideRound: the stream's
/// own runner. Wallet, Position, RidePosition: their owner (Position / RidePosition: or a live
/// session of the owner). The runner can no longer delegate a user's accounts.
pub fn handle_delegate_state(ctx: Context<DelegateState>, account_kind: u8) -> Result<()> {
    let a = &ctx.accounts;
    let signer = a.signer.key();
    let stream_key = a.stream.key();
    let runner = is_runner(&signer, &a.stream, &a.config);
    let info = a.pda.to_account_info();
    // P1-13: the validator is pinned by the config, never chosen by the caller.
    let validator = a.config.er_validator;
    require!(validator != Pubkey::default(), CallsError::BadValidator);
    let config = DelegateConfig { validator: Some(validator.to_bytes().into()), ..DelegateConfig::default() };
    macro_rules! go {
        ($($s:expr),+) => {{
            let seeds: &[&[u8]] = &[$($s),+];
            a.delegate_pda(&a.signer, seeds, config).map_err(Into::into)
        }};
    }
    match account_kind {
        delegate_kind::STREAM => {
            let s: Stream = load(&info)?;
            require_keys_eq!(info.key(), stream_key, CallsError::Unauthorized);
            require!(runner, CallsError::Unauthorized);
            go!(seeds::STREAM, s.authority.as_ref(), &s.id.to_le_bytes())
        }
        delegate_kind::CALL => {
            let mut c: Call = load(&info)?;
            require_keys_eq!(c.stream, stream_key, CallsError::Unauthorized);
            require!(runner, CallsError::Unauthorized);
            // when it went to the ER, so `undelegate_stale_call` can tell how long it has been there (the delegation
            // program copies the account after this write)
            c.delegated_at = crate::logic::now()?;
            {
                let mut data = info.try_borrow_mut_data()?;
                let mut w: &mut [u8] = &mut data;
                c.try_serialize(&mut w)?;
            }
            go!(seeds::CALL, c.stream.as_ref(), &c.index.to_le_bytes())
        }
        delegate_kind::RIDE => {
            let r: RideRound = load(&info)?;
            require_keys_eq!(r.stream, stream_key, CallsError::Unauthorized);
            require!(runner, CallsError::Unauthorized);
            go!(seeds::RIDE, r.stream.as_ref(), &r.id.to_le_bytes())
        }
        delegate_kind::WALLET => {
            let w: Wallet = load(&info)?;
            require_keys_eq!(w.owner, signer, CallsError::Unauthorized);
            go!(seeds::WALLET, w.owner.as_ref(), &[w.mode])
        }
        delegate_kind::POSITION => {
            let p: Position = load(&info)?;
            owner_or_session(&p.owner, &signer, &a.session)?;
            go!(seeds::POSITION, p.call.as_ref(), p.owner.as_ref())
        }
        delegate_kind::RIDER => {
            let p: RidePosition = load(&info)?;
            owner_or_session(&p.owner, &signer, &a.session)?;
            go!(seeds::RIDER, p.ride.as_ref(), p.owner.as_ref())
        }
        _ => err!(CallsError::Unauthorized),
    }
}

fn disc_is<T: Discriminator>(info: &AccountInfo) -> bool {
    info.try_borrow_data().map(|d| d.len() >= T::DISCRIMINATOR.len() && &d[..T::DISCRIMINATOR.len()] == T::DISCRIMINATOR).unwrap_or(false)
}

/// Every account in the set must be this stream's own (Stream / Call / RideRound, runner only), or
/// the signer's own Wallet / Position / RidePosition, or a Position / RidePosition whose Call /
/// RideRound of this stream is in the same set (runner only).
fn check_commit_set<'info>(ctx: &Context<'info, CommitState<'info>>) -> Result<()> {
    let a = &ctx.accounts;
    let signer = a.signer.key();
    let stream_key = a.stream.key();
    let runner = is_runner(&signer, &a.stream, &a.config);
    let rem = ctx.remaining_accounts;
    for info in rem.iter() {
        if disc_is::<Wallet>(info) {
            require_keys_eq!(load::<Wallet>(info)?.owner, signer, CallsError::Unauthorized);
        } else if disc_is::<Position>(info) {
            let p: Position = load(info)?;
            if p.owner != signer {
                require!(runner, CallsError::Unauthorized);
                parent_on_stream(rem, &p.call, &stream_key, true)?;
            }
        } else if disc_is::<RidePosition>(info) {
            let p: RidePosition = load(info)?;
            if p.owner != signer {
                require!(runner, CallsError::Unauthorized);
                parent_on_stream(rem, &p.ride, &stream_key, false)?;
            }
        } else if disc_is::<Call>(info) {
            require!(runner, CallsError::Unauthorized);
            require_keys_eq!(load::<Call>(info)?.stream, stream_key, CallsError::Unauthorized);
        } else if disc_is::<RideRound>(info) {
            require!(runner, CallsError::Unauthorized);
            require_keys_eq!(load::<RideRound>(info)?.stream, stream_key, CallsError::Unauthorized);
        } else if disc_is::<Stream>(info) {
            require!(runner, CallsError::Unauthorized);
            require_keys_eq!(info.key(), stream_key, CallsError::Unauthorized);
        } else {
            return err!(CallsError::Unauthorized);
        }
    }
    Ok(())
}

/// Inside the ER: commits the stream plus the remaining accounts back to the base layer.
pub fn handle_commit_state<'info>(ctx: Context<'info, CommitState<'info>>) -> Result<()> {
    check_commit_set(&ctx)?;
    let a = &ctx.accounts;
    let mut infos: Vec<&AccountInfo> = ctx.remaining_accounts.iter().collect();
    // RT-A-6: the stream is committed only on the runner's say-so; any wallet owner may commit its own accounts but
    // not choose when the runner's stream goes back to the base layer.
    let stream_info = a.stream.to_account_info();
    if is_runner(&a.signer.key(), &a.stream, &a.config) {
        infos.push(&stream_info);
    }
    commit_accounts(&a.signer.to_account_info(), infos, &a.magic_context.to_account_info(), &a.magic_program.to_account_info(), None)?;
    emit!(crate::events::BatchCommitted { stream: a.stream.key(), next_call: a.stream.next_call, at: crate::logic::now()?, ephemeral: true });
    Ok(())
}

/// Inside the ER: commits the remaining accounts and hands them back to the base layer.
pub fn handle_undelegate_state<'info>(ctx: Context<'info, CommitState<'info>>) -> Result<()> {
    check_commit_set(&ctx)?;
    let a = &ctx.accounts;
    let infos: Vec<&AccountInfo> = ctx.remaining_accounts.iter().collect();
    commit_and_undelegate_accounts(&a.signer.to_account_info(), infos, &a.magic_context.to_account_info(), &a.magic_program.to_account_info(), None)?;
    emit!(crate::events::BatchCommitted { stream: a.stream.key(), next_call: a.stream.next_call, at: crate::logic::now()?, ephemeral: true });
    Ok(())
}

/// Inside the ER: commit and undelegate one call that has been delegated for longer than `ER_MAX_SECS`. Permissionless.
#[commit]
#[derive(Accounts)]
pub struct UndelegateStaleCall<'info> {
    #[account(mut)]
    pub signer: Signer<'info>,
    #[account(mut)]
    pub call: Box<Account<'info, Call>>,
}

pub fn handle_undelegate_stale_call(ctx: Context<UndelegateStaleCall>) -> Result<()> {
    let a = &ctx.accounts;
    let now = crate::logic::now()?;
    require!(a.call.delegated_at != 0, CallsError::NotStale);
    require!(now > a.call.delegated_at.checked_add(ER_MAX_SECS).ok_or_else(|| error!(CallsError::MathOverflow))?, CallsError::NotStale);
    let call = a.call.to_account_info();
    commit_and_undelegate_accounts(&a.signer.to_account_info(), vec![&call], &a.magic_context.to_account_info(), &a.magic_program.to_account_info(), None)?;
    emit!(crate::events::StaleCallUndelegated { call: a.call.key(), delegated_at: a.call.delegated_at, at: now });
    Ok(())
}
