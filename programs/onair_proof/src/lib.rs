//! onair_proof: graded evidence and the dispute layer.
//!
//! - Grade F (feed) and Grade R (replay, house only) settle through `settle_feed`: the creator's feed key signs
//!   the canonical message in [`messages::settle_message`] and that signature must be checked by an Ed25519
//!   precompile instruction in the same transaction (read back through the instructions sysvar).
//! - Grade C (commit) settles through `reveal` against a hash posted with `commit_questions`.
//! - Grade M (moment) is posted by the verdict service key; if the two models disagree or confidence is low it
//!   stays PENDING until a staked resolver panel rules (`draw_panel`, `vote`, `tally_panel`).
//! - Every settled verdict is PROVISIONAL for the dispute window, then `finalize` makes it FINAL. A won dispute
//!   marks it OVERTURNED and slashes the creator's bond through onair_core; winners are never clawed back.
//!
//! Layouts of every hashed or signed byte string live in [`messages`] and docs/build/SIGNED_MESSAGES.md.
use anchor_lang::compat::solana_instructions_sysvar as ix_sysvar;
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount};
use onair_core::program::OnairCore;
use onair_core::{Config as CoreConfig, Creator, Profile};

declare_id!("EaCa2Luz5atGdun6x7AawpwP7Z6zoMEDoYFfjKxywKJ");

pub mod seeds {
    pub const VERDICT: &[u8] = b"verdict";
    pub const PROOF_CONFIG: &[u8] = b"proof_config";
    /// Owner of the resolver stake vault and dispute escrows.
    pub const PROOF_AUTH: &[u8] = b"proof_auth";
    /// This program's CALLER_AUTH PDA; signs CPIs into onair_core (slash_bond, set_dispute_hold, ...).
    pub const CALLER_AUTH: &[u8] = b"onair_caller";
    pub const FRAMES: &[u8] = b"frames";
    pub const COMMIT: &[u8] = b"commit";
    pub const RESOLVER: &[u8] = b"resolver";
    pub const REGISTRY: &[u8] = b"resolvers";
    pub const PANEL: &[u8] = b"panel";
    pub const DISPUTE: &[u8] = b"dispute";
    pub const STAKE_VAULT: &[u8] = b"stake_vault";
    pub const ESCROW: &[u8] = b"escrow";
    /// DrawSnapshot: [b"snapshot", verdict], the registry weights frozen when a panel slot is committed.
    pub const SNAPSHOT: &[u8] = b"snapshot";
    /// DisputerLock: [b"disputer", wallet], one open dispute per wallet.
    pub const DISPUTER_LOCK: &[u8] = b"disputer";
    /// P1-01: the Real-mode resolver pool, staked in wSOL: registry, per-wallet Resolver and stake vault.
    pub const REGISTRY_REAL: &[u8] = b"resolvers_real";
    pub const RESOLVER_REAL: &[u8] = b"resolver_real";
    pub const STAKE_VAULT_REAL: &[u8] = b"stake_vault_real";
    /// P1-09: DisputeFloorShard [b"floor", [shard]].
    pub const FLOOR: &[u8] = b"floor";
}

/// Seed of the resolver registry / per-wallet Resolver / stake vault of a mode (P1-01).
pub fn registry_seed(mode: u8) -> &'static [u8] {
    if mode == 1 { seeds::REGISTRY_REAL } else { seeds::REGISTRY }
}
pub fn resolver_seed(mode: u8) -> &'static [u8] {
    if mode == 1 { seeds::RESOLVER_REAL } else { seeds::RESOLVER }
}
pub fn stake_vault_seed(mode: u8) -> &'static [u8] {
    if mode == 1 { seeds::STAKE_VAULT_REAL } else { seeds::STAKE_VAULT }
}
/// Which of the FLOOR_SHARDS dispute-floor shards a subject writes (P1-09). Subjects are PDA addresses, so a
/// byte of the key is uniformly spread.
pub fn floor_shard_index(subject: &Pubkey) -> u8 {
    subject.as_ref()[0] % params::FLOOR_SHARDS as u8
}

pub mod outcome {
    pub const NONE: u8 = 0;
    pub const YES: u8 = 1;
    pub const NO: u8 = 2;
    pub const VOID: u8 = 3;
}
pub mod grade {
    pub const FEED: u8 = 0; // F
    pub const COMMIT: u8 = 1; // C
    pub const REPLAY: u8 = 2; // R
    pub const MOMENT: u8 = 3; // M
}
pub mod status {
    pub const PENDING: u8 = 0;
    /// Paid out; inside the dispute window.
    pub const PROVISIONAL: u8 = 1;
    pub const FINAL: u8 = 2;
    pub const DISPUTED: u8 = 3;
    pub const OVERTURNED: u8 = 4;
}
/// Commitment kinds (third seed of a Commitment PDA).
pub mod commit_kind {
    /// Grade C: a show question + answer + salt.
    pub const QUESTION: u8 = 0;
    /// House: root of a show/config bundle, published before air. Stored only.
    pub const CONFIG_ROOT: u8 = 1;
    /// House Grade R: hash of the window secret sealed at open, revealed with the drand round.
    pub const WINDOW: u8 = 2;
}
pub mod panel_kind {
    /// Grade M review panel (models disagreed or confidence below the bar).
    pub const REVIEW: u8 = 0;
    /// Dispute panel.
    pub const DISPUTE: u8 = 1;
}
pub mod dispute_status {
    pub const OPEN: u8 = 0;
    pub const UPHELD: u8 = 1;
    pub const OVERTURNED: u8 = 2;
    /// No panel was drawn before the lapse deadline: the verdict stands, the bond went back.
    pub const LAPSED: u8 = 3;
}

pub mod params {
    use onair_core::constants::PTS_UNIT;
    pub const DISPUTE_WINDOW: i64 = 600;
    pub const VOTE_WINDOW: i64 = 60;
    pub const PANEL_SIZE: u8 = 5;
    pub const DISPUTE_PANEL_SIZE: u8 = 11;
    pub const MIN_PANEL: u8 = 3;
    pub const MAX_PANEL: usize = 11;
    pub const MAX_RESOLVERS: usize = 64;
    /// 10,000 points in Play.
    pub const RESOLVER_STAKE: u64 = 10_000 * PTS_UNIT;
    pub const MIN_CONFIDENCE_BPS: u16 = 9_000;
    /// Dispute bond = 10% of pot, clamped to [5, 50] units of the mode.
    pub const DISPUTE_BOND_BPS: u64 = 1_000;
    pub const DISPUTE_MIN_UNITS: u64 = 5;
    pub const DISPUTE_MAX_UNITS: u64 = 50;
    /// One unit per mode in base units: Play = 1 point (6 decimals); Real = the point-equivalent
    /// 0.01 SOL (9 decimals, 1 SOL = 100 points). Admin can change it with update_params.
    pub const DEFAULT_DISPUTE_UNIT: [u64; 2] = [PTS_UNIT, 10_000_000];
    pub const WRONG_PENALTY_BPS: u64 = 500;
    pub const MISSED_PENALTY_BPS: u64 = 100;
    pub const REP_CORRECT: i32 = 10;
    pub const REP_WRONG: i32 = -20;
    pub const REP_MISSED: i32 = -5;
    /// drand quicknet (unchained, BLS on G1, 48-byte signatures, 3 s period).
    pub const DRAND_GENESIS: i64 = 1_692_803_367;
    pub const DRAND_PERIOD: i64 = 3;
    /// A panel draw uses the hash of a slot committed this many slots ahead.
    pub const PANEL_DELAY_SLOTS: u64 = 8;
    /// A dispute or Grade M review with no panel drawn this long after it opened can be lapsed by anyone.
    pub const LAPSE_SECS: i64 = 6 * 3600;
    /// onair_markets MarketLink: byte offset of `lp_deposited` (8-byte discriminator included); the Oracle
    /// liquidity sizes a market dispute bond. Pinned by tests/litesvm/tests/markets.rs.
    pub const MARKET_LINK_LP_OFFSET: usize = 264;
    /// MarketLink `mode`, Call `stream`, Stream `mode` byte offsets (discriminator included), read raw by the
    /// verdict writers to refuse a verdict under the subject's wrong mode. Pinned by the LiteSVM suites.
    pub const MARKET_LINK_MODE_OFFSET: usize = 85;
    pub const CALL_STREAM_OFFSET: usize = 8;
    pub const STREAM_MODE_OFFSET: usize = 112;
    /// Call `lock_at` and MarketLink `end_ts` byte offsets: no verdict on a Call before it locks, or on a
    /// MarketLink before it ends (wave 1f). Pinned by the LiteSVM suites.
    pub const CALL_LOCK_AT_OFFSET: usize = 89;
    pub const MARKET_LINK_END_TS_OFFSET: usize = 248;
    /// Call `watch_ends_at` and Stream `is_house` byte offsets (wave 1g): a creator (non-house) call takes no
    /// verdict before its watch window ends; a house call keeps the `lock_at` gate (its drand-sealed window
    /// decides it). Pinned by the LiteSVM suites.
    pub const CALL_WATCH_ENDS_AT_OFFSET: usize = 105;
    pub const STREAM_IS_HOUSE_OFFSET: usize = 113;
    /// Call `yes_pool` and `no_pool` byte offsets (wave 1g): open_dispute sizes a call's bond from them when no
    /// pot was recorded, so a call delegated to the ER (where record_call_pot cannot run) stays disputable.
    pub const CALL_YES_POOL_OFFSET: usize = 169;
    pub const CALL_NO_POOL_OFFSET: usize = 177;
    /// Real-mode calls and markets open only while at least this many resolvers (weight > 0) are staked, so a
    /// dispute on them can be heard (wave 1f). Play mode is not gated.
    pub const REAL_MIN_RESOLVERS: usize = MIN_PANEL as usize + 3;
    /// A resolver announces its exit (`request_unstake_resolver`) and may take the stake back this long after,
    /// still drawable meanwhile, so the whole registry cannot vanish between a Real call opening and its verdict
    /// (RT-A-4). Same length as the lapse window: a call is long settled and disputed by then.
    pub const EXIT_DELAY_SECS: i64 = 6 * 3600;
    /// Hard cap on the dispute-window floor (RT-A-3): a resolver whose exit was announced can leave this long after
    /// the delay even while verdicts keep the registry at the floor, so a verdict stream cannot lock stakes.
    pub const MAX_FLOOR_LOCK_SECS: i64 = 24 * 3600;
    /// P1-01: minimum Real-mode resolver stake, in wSOL base units (0.5 SOL). Admin can raise it (update_extra_params).
    pub const REAL_RESOLVER_STAKE: u64 = 500_000_000;
    /// P1-01: Real draw weight = (stake / REAL_WEIGHT_UNIT) x max(rep, 1), 0.01 SOL = one weight point (Play: one point).
    pub const REAL_WEIGHT_UNIT: u64 = 10_000_000;
    /// P1-10: seated resolvers get this long to see their seat before the vote window starts counting
    /// (the panel closes `NOTICE_SECS + vote_window` after the draw, so a miss is never penalised sooner).
    pub const NOTICE_SECS: i64 = 120;
    /// P1-11: Verdict / Panel / Dispute accounts close this long after the verdict is final (claims are over).
    pub const CLAIM_GRACE_SECS: i64 = 30 * 24 * 3600;
    /// P1-11: a Dispute stays this long after its ruling: onair_calls reads it to pay the wronged side, ride claims run up
    /// to 90 days and the dispute remainder is swept inside 100 days of the call settling.
    pub const DISPUTE_CLOSE_GRACE_SECS: i64 = 120 * 24 * 3600;
    /// P1-12: the feed key may replace a call's frame root until its watch window ended this long ago.
    pub const FRAME_REPLACE_GRACE_SECS: i64 = 120;
    /// P1-09: dispute-floor shards.
    pub const FLOOR_SHARDS: usize = 16;
    /// P1-15: a Grade M verdict takes the fast path only when the subject's pot is at most this (1,000 points in Play,
    /// 2 SOL in Real, N5); above it the verdict goes to a review panel.
    /// N5: the Real ceiling (2 SOL) sits below onair_calls' default per-call pot cap (5 SOL), so a Real call above 2 SOL always
    /// goes to a review panel; it used to equal 10 SOL, above the cap, so the gate never fired for a Real call.
    pub const DEFAULT_AI_FAST_MAX_POT: [u64; 2] = [1_000 * PTS_UNIT, 2_000_000_000];
    /// P1-02: the longest a Call verdict (other than VOID) may be written after the call's watch window ended:
    /// the house reveal grace plus the stale-void wait. With the dispute window it stays under EXIT_DELAY_SECS.
    pub const VERDICT_LATEST_SECS: i64 = REVEAL_GRACE_MAX_SECS + onair_math::calls::STALE_VOID_SECS;
    /// P1-02 (market subjects): the longest a MarketLink verdict other than VOID may be written after the market's `end_ts`
    /// (2 hours). Beyond it a market can only void (a VOID verdict now, or `void_stale` after 2 days), so open-to-final stays
    /// under EXIT_DELAY_SECS for markets too (it was unbounded for them).
    /// R3-9: this is only the DEFAULT now (3 hours; it was 2): `ProofConfig.market_verdict_secs` (admin: `set_market_verdict_secs`)
    /// replaces it, and a resolver outage that outlasts it still only voids the market (the exit delay is the hard ceiling).
    pub const MARKET_VERDICT_LATEST_SECS: i64 = 3 * 3600;
    /// R3-9: the most a configured market verdict bound may leave for the dispute window and the exit delay: the bound is
    /// refused when `EXIT_DELAY_SECS <= max(VERDICT_LATEST_SECS, bound) + dispute_window + MARKET_VERDICT_MARGIN_SECS`.
    pub const MARKET_VERDICT_MARGIN_SECS: i64 = 900;
    pub const MARKET_VERDICT_MIN_SECS: i64 = 3600;
    /// N8: the longest reveal grace onair_calls lets its admin configure (`CallsConfig.reveal_grace_secs`, default 120 s); the
    /// latest-verdict bound above uses it, so any configured grace keeps open-to-final under EXIT_DELAY_SECS. Pinned equal to
    /// `onair_calls::state::REVEAL_GRACE_MAX_SECS` by a test.
    pub const REVEAL_GRACE_MAX_SECS: i64 = 600;
    /// Call `phase` byte offset (the Call is SETTLED or VOIDED from 2), read raw by close_verdict.
    pub const CALL_PHASE_OFFSET: usize = 80;
}

/// onair_markets program (Anchor.toml). Its MarketLink subjects never delegate, so the owner identifies them.
pub use onair_core::{CALLS_PROGRAM_ID, MARKETS_PROGRAM_ID};
/// sha256("account:MarketLink")[..8].
pub fn market_link_discriminator() -> [u8; 8] {
    account_discriminator(b"MarketLink")
}
// (onair_calls, the owner of Call and Stream subjects: CALLS_PROGRAM_ID, re-exported above; the ids live in onair_core.)
/// MagicBlock delegation program: owner of a Call or Stream while it is delegated to the ER (data kept).
pub const DELEGATION_PROGRAM_ID: Pubkey = pubkey!("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh");
/// Anchor account discriminator: sha256("account:" | name)[..8].
pub fn account_discriminator(name: &[u8]) -> [u8; 8] {
    let h = solana_sha256_hasher::hashv(&[b"account:", name]).to_bytes();
    h[..8].try_into().unwrap()
}

/// What the verdict writers read off a verdict's subject (see `subject_info`).
#[derive(Clone, Copy, Debug)]
pub struct SubjectInfo {
    pub mode: u8,
    /// No verdict before this (a creator call's watch end, a house call's lock, a market's end).
    pub not_before: i64,
    /// A Grade C answer must have been committed before this (a call's `lock_at`, a market's `end_ts`).
    pub commit_by: i64,
    /// P1-02: a Call or MarketLink verdict other than VOID is refused after this (a call's watch end + the largest reveal grace
    /// + the stale-void wait; a market's end + MARKET_VERDICT_LATEST_SECS).
    pub latest: Option<i64>,
    /// When the subject's window ended (a call's `watch_ends_at`, a market's `end_ts`).
    pub window_end: i64,
    /// The subject's pot read raw (a call's pools, a market's Oracle liquidity); None while it is unknowable
    /// (a call delegated to the ER keeps stale pools on the base layer).
    pub pot: Option<u64>,
    /// R3-9: the subject is a MarketLink (its latest-verdict bound is configurable, see `check_subject_mode`).
    pub is_market: bool,
}

/// The mode of a verdict's subject, the time window a verdict on it may be written in, and its pot, read from the
/// trailing (remaining) accounts every verdict writer takes: `[subject]`, plus `[stream]` when the subject is an
/// onair_calls Call. The subject must exist and not be a bare system account (a verdict cannot be written ahead
/// for a predictable Call or MarketLink address that is not open yet). A MarketLink (onair_markets: its mode, not
/// before `end_ts`) or a Call (onair_calls, or the delegation program while on the ER: its Stream's mode, not
/// before `watch_ends_at` on a creator stream or `lock_at` on a house stream) is checked; a subject owned by any
/// other program has neither.
pub fn subject_info(subject: &Pubkey, rem: &[AccountInfo]) -> Result<Option<SubjectInfo>> {
    let s = rem.first().ok_or_else(|| error!(ProofError::WrongSubject))?;
    require_keys_eq!(*s.key, *subject, ProofError::WrongSubject);
    require!(*s.owner != anchor_lang::system_program::ID && !s.data_is_empty(), ProofError::WrongSubject);
    let data = s.try_borrow_data()?;
    let u64_at = |d: &[u8], o: usize| -> Result<u64> {
        let b: [u8; 8] = d.get(o..o + 8).and_then(|x| x.try_into().ok()).ok_or_else(|| error!(ProofError::WrongSubject))?;
        Ok(u64::from_le_bytes(b))
    };
    let i64_at = |d: &[u8], o: usize| -> Result<i64> { Ok(u64_at(d, o)? as i64) };
    let calls_owned = |o: &Pubkey| *o == CALLS_PROGRAM_ID || *o == DELEGATION_PROGRAM_ID;
    if *s.owner == MARKETS_PROGRAM_ID && data.len() > params::MARKET_LINK_MODE_OFFSET && data[..8] == market_link_discriminator() {
        let end_ts = i64_at(&data, params::MARKET_LINK_END_TS_OFFSET)?;
        return Ok(Some(SubjectInfo {
            mode: data[params::MARKET_LINK_MODE_OFFSET],
            not_before: end_ts,
            commit_by: end_ts,
            latest: Some(end_ts.saturating_add(params::MARKET_VERDICT_LATEST_SECS)),
            window_end: end_ts,
            pot: u64_at(&data, params::MARKET_LINK_LP_OFFSET).ok(),
            is_market: true,
        }));
    }
    let so = params::CALL_STREAM_OFFSET;
    if calls_owned(s.owner) && data.len() >= so + 32 && data[..8] == account_discriminator(b"Call") {
        let stream = Pubkey::try_from(&data[so..so + 32]).map_err(|_| error!(ProofError::WrongSubject))?;
        let st = rem.get(1).ok_or_else(|| error!(ProofError::WrongSubject))?;
        require_keys_eq!(*st.key, stream, ProofError::WrongSubject);
        require!(calls_owned(st.owner), ProofError::WrongSubject);
        let sd = st.try_borrow_data()?;
        let (mo, ho) = (params::STREAM_MODE_OFFSET, params::STREAM_IS_HOUSE_OFFSET);
        require!(sd.len() > ho && sd[..8] == account_discriminator(b"Stream"), ProofError::WrongSubject);
        // Wave 1g: a creator call is decided by what happens in its watch window, so no verdict before it ends;
        // a house call keeps lock_at (its verdict must match the drand round sealed for the window anyway).
        let lock_at = i64_at(&data, params::CALL_LOCK_AT_OFFSET)?;
        let watch_ends_at = i64_at(&data, params::CALL_WATCH_ENDS_AT_OFFSET)?;
        let not_before = if sd[ho] != 0 { lock_at } else { watch_ends_at };
        // A call delegated to the ER keeps its delegation-time pools on the base layer: its pot is unknowable here.
        let pot = if *s.owner == DELEGATION_PROGRAM_ID {
            None
        } else {
            u64_at(&data, params::CALL_YES_POOL_OFFSET)?.checked_add(u64_at(&data, params::CALL_NO_POOL_OFFSET)?)
        };
        return Ok(Some(SubjectInfo {
            mode: sd[mo],
            not_before,
            commit_by: lock_at,
            latest: Some(watch_ends_at.saturating_add(params::VERDICT_LATEST_SECS)),
            window_end: watch_ends_at,
            pot,
            is_market: false,
        }));
    }
    Ok(None)
}

pub fn subject_gate(subject: &Pubkey, rem: &[AccountInfo]) -> Result<Option<(u8, i64)>> {
    Ok(subject_info(subject, rem)?.map(|i| (i.mode, i.not_before)))
}

/// `subject_gate` plus the time a Grade C answer must have been committed before: a Call's `lock_at`, a
/// MarketLink's `end_ts` (a commitment made at or after it is not "sealed before air").
pub fn subject_gate_full(subject: &Pubkey, rem: &[AccountInfo]) -> Result<Option<(u8, i64, i64)>> {
    Ok(subject_info(subject, rem)?.map(|i| (i.mode, i.not_before, i.commit_by)))
}

/// The subject's mode (see `subject_gate`).
pub fn subject_mode(subject: &Pubkey, rem: &[AccountInfo]) -> Result<Option<u8>> {
    Ok(subject_gate(subject, rem)?.map(|(m, _)| m))
}

/// Checks mode and readiness (and, P1-02, that a non-VOID Call verdict is not later than `latest`); gives the
/// subject's info when it has one.
fn check_subject_mode(subject: &Pubkey, mode: u8, outcome_: u8, rem: &[AccountInfo], market_secs: i64) -> Result<Option<SubjectInfo>> {
    if let Some(mut i) = subject_info(subject, rem)? {
        // R3-9: a market's bound is the configured one
        if i.is_market {
            i.latest = Some(i.window_end.saturating_add(market_secs));
        }
        require!(i.mode == mode, ProofError::BadMode);
        let t = now()?;
        require!(t >= i.not_before, ProofError::SubjectNotReady);
        // P1-02: bound verdict latency, so open-to-final stays under the resolver exit delay. Past the bound a call
        // can only void (void_forward voids it as stale when no verdict exists).
        if let Some(latest) = i.latest {
            require!(outcome_ == outcome::VOID || t <= latest, ProofError::VerdictTooLate);
        }
        return Ok(Some(i));
    }
    Ok(None)
}

/// Keeps the subject's dispute-floor shard at the latest end of any PROVISIONAL verdict's dispute window
/// (P1-09: one shard per subject hash, not one ProofConfig field). A verdict on a subject with a known zero pot
/// can never be worth disputing, so it does not extend the floor (P1-07).
fn note_window(shard: &mut DisputeFloorShard, v: &Verdict, zero_pot: bool) {
    if !zero_pot && v.status == status::PROVISIONAL && v.dispute_ends_at > shard.until {
        shard.until = v.dispute_ends_at;
    }
}

/// The latest dispute floor over every shard: the 16 shard PDAs must all be passed (in order), so none can be
/// left out; one that was never written reads 0.
fn floor_until(rem: &[AccountInfo]) -> Result<i64> {
    require!(rem.len() >= params::FLOOR_SHARDS, ProofError::BadFloorShards);
    let mut until = 0i64;
    for (i, a) in rem.iter().take(params::FLOOR_SHARDS).enumerate() {
        let want = Pubkey::find_program_address(&[seeds::FLOOR, &[i as u8]], &crate::ID).0;
        require_keys_eq!(*a.key, want, ProofError::BadFloorShards);
        if *a.owner == crate::ID && !a.data_is_empty() {
            let d = a.try_borrow_data()?;
            until = until.max(DisputeFloorShard::try_deserialize(&mut &d[..])?.until);
        }
    }
    Ok(until)
}

/// Resolvers in the registry with weight > 0, for the Real-mode open gate. `info` counts only if it is the Real
/// ResolverRegistry (P1-01: wSOL-staked): owned by this program with its discriminator and `mode == 1`; any other
/// account (including the Play registry) counts 0, so the caller refuses with its own error.
pub fn staked_resolvers(info: &AccountInfo) -> Result<usize> {
    if *info.owner != crate::ID {
        return Ok(0);
    }
    let data = info.try_borrow_data()?;
    Ok(ResolverRegistry::try_deserialize(&mut &data[..])
        .map_or(0, |reg| if reg.mode == 1 { reg.entries.iter().filter(|e| e.weight > 0).count() } else { 0 }))
}

/// P1-01: the wSOL staked in the Real registry (0 for any other account). A Real call or market opens only while this
/// covers the per-call pot cap, so a dispute on the largest pot is heard by a panel with that much at stake.
pub fn real_stake_capacity(info: &AccountInfo) -> Result<u64> {
    if *info.owner != crate::ID {
        return Ok(0);
    }
    let data = info.try_borrow_data()?;
    Ok(ResolverRegistry::try_deserialize(&mut &data[..]).map_or(0, |reg| if reg.mode == 1 { reg.total_stake } else { 0 }))
}

pub const ED25519_PROGRAM_ID: Pubkey = pubkey!("Ed25519SigVerify111111111111111111111111111");
pub const SLOT_HASHES_ID: Pubkey = pubkey!("SysvarS1otHashes111111111111111111111111111");

/// Looks `slot` up in raw SlotHashes sysvar data (u64 count, then (slot u64, hash [32]) entries, newest first).
pub fn slot_hash_at(data: &[u8], slot: u64) -> Option<[u8; 32]> {
    const ENTRY: usize = 40;
    let n = u64::from_le_bytes(data.get(0..8)?.try_into().ok()?) as usize;
    let n = n.min(data.len().saturating_sub(8) / ENTRY);
    let entry = |i: usize| -> (u64, usize) {
        let o = 8 + i * ENTRY;
        (u64::from_le_bytes(data[o..o + 8].try_into().unwrap()), o + 8)
    };
    // Entries are sorted by slot, descending.
    let (mut lo, mut hi) = (0usize, n);
    while lo < hi {
        let mid = (lo + hi) / 2;
        let (s, at) = entry(mid);
        if s == slot {
            return data[at..at + 32].try_into().ok();
        }
        if s > slot {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    None
}

/// Canonical byte strings. The TypeScript side must build identical bytes (see docs/build/SIGNED_MESSAGES.md).
pub mod messages {
    use anchor_lang::prelude::Pubkey;

    pub const SETTLE_DOMAIN: &[u8; 16] = b"ONAIR_SETTLE_V1\0";
    /// P1-14: the 32-byte cluster tag (ProofConfig.cluster_tag, the cluster's genesis hash) closes the message.
    pub const SETTLE_MSG_LEN: usize = 16 + 32 + 1 + 1 + 32 + 1 + 32 + 8 + 32;
    pub const COMMIT_Q_DOMAIN: &[u8; 16] = b"ONAIR_COMMIT_Q1\0";
    pub const WINDOW_DOMAIN: &[u8; 16] = b"ONAIR_WINDOW_V1\0";
    pub const PANEL_DOMAIN: &[u8; 16] = b"ONAIR_PANEL_V2\0\0";

    /// The message a feed key signs for Grade F / Grade R settlement (155 bytes):
    /// domain(16) | proof_program_id(32) | grade(1) | mode(1) | subject(32) | outcome(1) |
    /// evidence_root(32) | drand_round(u64 little-endian, 8) | cluster_tag(32)
    /// The cluster tag (P1-14) binds the signature to one cluster, so the same program ids on two clusters cannot
    /// replay a settle.
    #[allow(clippy::too_many_arguments)]
    pub fn settle_message(
        program_id: &Pubkey,
        grade: u8,
        mode: u8,
        subject: &Pubkey,
        outcome: u8,
        evidence_root: &[u8; 32],
        drand_round: u64,
        cluster_tag: &[u8; 32],
    ) -> [u8; SETTLE_MSG_LEN] {
        let mut m = [0u8; SETTLE_MSG_LEN];
        m[0..16].copy_from_slice(SETTLE_DOMAIN);
        m[16..48].copy_from_slice(program_id.as_ref());
        m[48] = grade;
        m[49] = mode;
        m[50..82].copy_from_slice(subject.as_ref());
        m[82] = outcome;
        m[83..115].copy_from_slice(evidence_root);
        m[115..123].copy_from_slice(&drand_round.to_le_bytes());
        m[123..155].copy_from_slice(cluster_tag);
        m
    }

    /// Grade C commitment: sha256(domain | subject | question_hash | answer | salt).
    pub fn question_commitment(subject: &Pubkey, question_hash: &[u8; 32], answer: u8, salt: &[u8; 32]) -> [u8; 32] {
        solana_sha256_hasher::hashv(&[COMMIT_Q_DOMAIN, subject.as_ref(), question_hash, &[answer], salt]).to_bytes()
    }

    /// Grade R window secret commitment: sha256(domain | subject | secret).
    pub fn window_commitment(subject: &Pubkey, secret: &[u8; 32]) -> [u8; 32] {
        solana_sha256_hasher::hashv(&[WINDOW_DOMAIN, subject.as_ref(), secret]).to_bytes()
    }

    /// Panel draw seed: sha256(domain | subject | evidence_root | kind | draw_slot LE | slot_hash), where draw_slot is
    /// the slot committed when the panel became necessary and slot_hash its SlotHashes entry.
    pub fn panel_seed(subject: &Pubkey, evidence_root: &[u8; 32], kind: u8, slot: u64, slot_hash: &[u8; 32]) -> [u8; 32] {
        solana_sha256_hasher::hashv(&[
            PANEL_DOMAIN,
            subject.as_ref(),
            evidence_root,
            &[kind],
            &slot.to_le_bytes(),
            slot_hash,
        ])
        .to_bytes()
    }

    /// Draw i's random u64: first 8 bytes (LE) of sha256(seed | i).
    pub fn draw_value(seed: &[u8; 32], i: u8) -> u64 {
        let h = solana_sha256_hasher::hashv(&[seed, &[i]]).to_bytes();
        u64::from_le_bytes(h[0..8].try_into().unwrap())
    }
}

/// Weighted draw without replacement. `weights[j] == 0` means not eligible. Gives the chosen indices in draw order.
pub fn draw_weighted(seed: &[u8; 32], weights: &[u64], n: usize) -> Vec<usize> {
    let mut w: Vec<u64> = weights.to_vec();
    let mut total: u128 = w.iter().map(|x| *x as u128).sum();
    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        if total == 0 {
            break;
        }
        let r = (messages::draw_value(seed, i as u8) as u128) % total;
        let mut acc: u128 = 0;
        for (j, wj) in w.iter_mut().enumerate() {
            if *wj == 0 {
                continue;
            }
            acc += *wj as u128;
            if r < acc {
                out.push(j);
                total -= *wj as u128;
                *wj = 0;
                break;
            }
        }
    }
    out
}

/// Majority among cast votes (0 = no vote). Some(o) only when o has more than half of the cast votes.
/// The outcome more than half of ALL seats voted for (wave 1g: seats that did not vote count against every
/// outcome, so a panel decides only with a majority of its whole membership, never of the few votes cast).
pub fn majority(votes: &[u8]) -> Option<u8> {
    let mut count = [0usize; 4];
    for v in votes {
        if (1..=3).contains(v) {
            count[*v as usize] += 1;
        }
    }
    (1..=3u8).find(|o| count[*o as usize] * 2 > votes.len())
}

/// Dispute bond: 10% of pot clamped to [min_units, max_units] * unit.
pub fn dispute_bond(pot: u64, unit: u64) -> Option<u64> {
    let tenth = (pot as u128) * params::DISPUTE_BOND_BPS as u128 / 10_000;
    let lo = (params::DISPUTE_MIN_UNITS as u128) * unit as u128;
    let hi = (params::DISPUTE_MAX_UNITS as u128) * unit as u128;
    u64::try_from(tenth.clamp(lo, hi)).ok()
}

/// Unix time at which a drand quicknet round is published.
pub fn drand_round_time(round: u64) -> Option<i64> {
    let r = i64::try_from(round).ok()?.checked_sub(1)?;
    params::DRAND_GENESIS.checked_add(r.checked_mul(params::DRAND_PERIOD)?)
}

/// True if `data` (an Ed25519 precompile instruction's data) verifies `msg` under `signer`, with every offset
/// pointing inside that same instruction (instruction index u16::MAX).
pub fn ed25519_ix_matches(data: &[u8], signer: &Pubkey, msg: &[u8]) -> bool {
    if data.len() < 2 {
        return false;
    }
    let count = data[0] as usize;
    for s in 0..count {
        let base = 2 + s * 14;
        if data.len() < base + 14 {
            return false;
        }
        let rd = |o: usize| u16::from_le_bytes([data[base + o], data[base + o + 1]]);
        let (sig_off, sig_ix, pk_off, pk_ix, msg_off, msg_len, msg_ix) =
            (rd(0) as usize, rd(2), rd(4) as usize, rd(6), rd(8) as usize, rd(10) as usize, rd(12));
        if sig_ix != u16::MAX || pk_ix != u16::MAX || msg_ix != u16::MAX {
            continue;
        }
        if data.len() < sig_off + 64 || data.len() < pk_off + 32 || data.len() < msg_off + msg_len {
            continue;
        }
        if &data[pk_off..pk_off + 32] == signer.as_ref() && &data[msg_off..msg_off + msg_len] == msg {
            return true;
        }
    }
    false
}

/// Require an Ed25519 precompile instruction somewhere in this transaction that verified `msg` under `signer`.
/// The runtime rejects the whole transaction if any precompile signature is invalid, so finding a matching
/// instruction proves the signature.
pub fn require_ed25519(instructions: &AccountInfo, signer: &Pubkey, msg: &[u8]) -> Result<()> {
    require_keys_eq!(*instructions.key, ix_sysvar::ID, ProofError::BadInstructionsSysvar);
    let n = {
        let data = instructions.try_borrow_data()?;
        require!(data.len() >= 2, ProofError::MissingFeedSignature);
        u16::from_le_bytes([data[0], data[1]]) as usize
    };
    for i in 0..n {
        let ix = ix_sysvar::load_instruction_at_checked(i, instructions)?;
        if ix.program_id == ED25519_PROGRAM_ID && ed25519_ix_matches(&ix.data, signer, msg) {
            return Ok(());
        }
    }
    err!(ProofError::MissingFeedSignature)
}

/// FROZEN INTERFACE (wave 0; seeds changed in wave 1c). One per (creator, subject): a call, a ride rung or a
/// market. PDA seeds: [VERDICT, creator.as_ref(), subject.as_ref()], where `creator` is the onair_core Creator PDA
/// that owns the subject (the stream's creator for a call, the market creator for a market link). Readers derive
/// the PDA from the subject's real owner, so a verdict written by any other creator lands at another address.
#[account]
#[derive(InitSpace)]
pub struct Verdict {
    pub subject: Pubkey,
    pub grade: u8,
    pub outcome: u8,
    pub status: u8,
    pub evidence_root: [u8; 32],
    pub drand_round: u64,
    pub settled_at: i64,
    pub dispute_ends_at: i64,
    pub bump: u8,
    // ---- appended in wave 1 ----
    /// onair_core Creator PDA whose bond backs this verdict.
    pub creator: Pubkey,
    /// 0 play, 1 real: which bond and which dispute escrow.
    pub mode: u8,
    /// Total pool of the subject, recorded by onair_calls (record_pot); sizes the dispute bond and slash.
    pub pot: u64,
    /// Grade M: both models agreed.
    pub models_agree: bool,
    pub confidence_bps: u16,
    /// Grade M: the AI's proposed outcome (outcome stays NONE while a review panel is pending).
    pub ai_outcome: u8,
    /// Outcome before a dispute overturned it.
    pub original_outcome: u8,
    /// Key whose signature (or post) settled this verdict.
    pub settled_by: Pubkey,
    // ---- appended in wave 1c ----
    /// Future slot committed for the next panel draw (set when a review panel is needed or a dispute opens).
    /// `draw_panel` mixes that slot's SlotHashes entry into the seed and refuses to draw before it.
    pub panel_slot: u64,
    // ---- appended in the zero-residual round (P1-11) ----
    /// Who paid this account's rent (the settler); `close_verdict` returns it there.
    pub rent_payer: Pubkey,
}

#[account]
#[derive(InitSpace)]
pub struct ProofConfig {
    pub admin: Pubkey,
    /// Verdict service key allowed to post Grade M verdicts.
    pub verdict_key: Pubkey,
    pub pts_mint: Pubkey,
    pub dispute_unit: [u64; 2],
    pub resolver_stake: u64,
    pub panel_size: u8,
    pub dispute_panel_size: u8,
    pub vote_window: i64,
    pub dispute_window: i64,
    pub min_confidence_bps: u16,
    /// Resolver penalties held in the stake vault, not owed to any resolver.
    pub penalty_pool: u64,
    pub bump: u8,
    pub auth_bump: u8,
    pub caller_bump: u8,
    // ---- appended in the audit fixes ----
    /// Latest `dispute_ends_at` of any PROVISIONAL verdict written. While it is in the future a resolver may not
    /// unstake if that would leave fewer than REAL_MIN_RESOLVERS drawable ones (a dispute needs MIN_PANEL after
    /// the creator authority, feed key and disputer are barred).
    /// Deprecated (P1-09): the floor now lives in 16 DisputeFloorShard PDAs; this field stays 0.
    pub disputable_until: i64,
    // ---- appended in the zero-residual round ----
    /// P1-01: minimum Real-mode resolver stake (wSOL base units).
    pub real_resolver_stake: u64,
    /// P1-01: Real-mode resolver penalties held in the wSOL stake vault, not owed to any resolver.
    pub penalty_pool_real: u64,
    /// P1-10: seconds a seated resolver is given before the vote window counts (panel closes notice + vote_window after the draw).
    pub notice_secs: i64,
    /// P1-15: per mode, the largest pot a Grade M verdict may take the fast path on.
    pub ai_fast_max_pot: [u64; 2],
    /// P1-14: the cluster's genesis hash; closes the settle message.
    pub cluster_tag: [u8; 32],
    // ---- appended (final round 3, R3-9) ----
    /// Seconds after a market's end a non-VOID MarketLink verdict may still be written (0 = `params::MARKET_VERDICT_LATEST_SECS`).
    pub market_verdict_secs: i64,
}

impl ProofConfig {
    /// R3-9: the effective market verdict bound.
    pub fn market_secs(&self) -> i64 {
        if self.market_verdict_secs == 0 { params::MARKET_VERDICT_LATEST_SECS } else { self.market_verdict_secs }
    }
}

/// P1-09: one of FLOOR_SHARDS shards of the dispute floor (the latest `dispute_ends_at` of any PROVISIONAL verdict
/// whose subject hashes to this shard), so verdict writers on different subjects do not write the same account.
/// PDA [FLOOR, [index]]. Created by the first verdict writer that hits it (init_if_needed).
#[account]
#[derive(InitSpace)]
pub struct DisputeFloorShard {
    pub until: i64,
    pub bump: u8,
}

/// One open dispute per wallet: a free-to-spam wallet cannot lock many calls at once. Created by the wallet's
/// first open_dispute, cleared by rule_dispute / lapse_dispute.
#[account]
#[derive(InitSpace)]
pub struct DisputerLock {
    pub wallet: Pubkey,
    pub open: bool,
    pub bump: u8,
}

/// Merkle root of a call's frame hashes (video streams, one frame every 2 s).
#[account]
#[derive(InitSpace)]
pub struct FrameRoot {
    pub subject: Pubkey,
    pub creator: Pubkey,
    pub root: [u8; 32],
    pub frame_count: u32,
    pub first_ts: i64,
    pub last_ts: i64,
    pub committed_at: i64,
    pub bump: u8,
    // ---- appended in the zero-residual round (P1-12) ----
    /// How many times the feed key committed this root (1 = the first commit; replaced until the window closes).
    pub revision: u16,
}

#[account]
#[derive(InitSpace)]
pub struct Commitment {
    pub subject: Pubkey,
    pub creator: Pubkey,
    pub kind: u8,
    pub hash: [u8; 32],
    pub committed_at: i64,
    pub revealed: bool,
    pub revealed_at: i64,
    /// QUESTION: the revealed answer (outcome code).
    pub answer: u8,
    /// WINDOW: the revealed secret.
    pub secret: [u8; 32],
    pub drand_round: u64,
    /// drand BLS signature bytes (48 for quicknet, 96 for the default chain); verified off chain and in the browser.
    pub drand_sig: [u8; 96],
    pub drand_sig_len: u8,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace, Default)]
pub struct RegistryEntry {
    pub wallet: Pubkey,
    /// Draw weight = whole points staked x max(rep, 1).
    pub weight: u64,
    /// Unsettled panel seats plus pending draws whose snapshot includes this entry; unstaking needs 0.
    pub open_seats: u16,
}

#[account]
#[derive(InitSpace)]
pub struct ResolverRegistry {
    #[max_len(64)]
    pub entries: Vec<RegistryEntry>,
    pub bump: u8,
    // ---- appended in the zero-residual round (P1-01) ----
    /// 0 = Play (PTS stake), 1 = Real (wSOL stake). A Real call or market opens against the Real registry only.
    pub mode: u8,
    /// Sum of the stake of every entry, in the mode's mint (the capacity a Real open checks).
    pub total_stake: u64,
}

#[account]
#[derive(InitSpace)]
pub struct Resolver {
    pub wallet: Pubkey,
    pub stake: u64,
    pub joined_at: i64,
    pub votes_correct: u32,
    pub votes_wrong: u32,
    pub votes_missed: u32,
    pub bump: u8,
    // ---- appended in the red-team fixes (RT-A-3 / RT-A-4) ----
    /// When the resolver announced its exit (0 = not leaving).
    pub exit_requested_at: i64,
    // ---- appended in the zero-residual round (P1-01) ----
    /// 0 = Play (PTS stake), 1 = Real (wSOL stake).
    pub mode: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Panel {
    pub verdict: Pubkey,
    pub kind: u8,
    #[max_len(11)]
    pub members: Vec<Pubkey>,
    /// Parallel to members: 0 not voted, else outcome code.
    #[max_len(11)]
    pub votes: Vec<u8>,
    pub seed: [u8; 32],
    pub draw_slot: u64,
    pub opened_at: i64,
    pub closes_at: i64,
    pub tallied: bool,
    pub has_majority: bool,
    pub result: u8,
    /// Bit i set once member i's seat is settled.
    pub settled_mask: u16,
    pub bump: u8,
    // ---- appended in the zero-residual round ----
    /// P1-01: the mode of the verdict (and so of the registry) the panel was drawn from.
    pub mode: u8,
    /// P1-11: who paid this account's rent (the drawer); `close_panel` returns it there.
    pub rent_payer: Pubkey,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, InitSpace)]
pub struct SnapEntry {
    pub wallet: Pubkey,
    /// Draw weight at the snapshot; 0 for barred wallets (creator authority, feed key, disputer).
    pub weight: u64,
}

/// Registry weights frozen when a panel slot is committed (post_ai_verdict PENDING, open_dispute,
/// recommit_panel_slot), so stake, unstake or seat settlement after the slot hash is public cannot change the
/// draw. Closed to `payer` by draw_panel or a lapse.
#[account]
#[derive(InitSpace)]
pub struct DrawSnapshot {
    pub verdict: Pubkey,
    pub payer: Pubkey,
    pub panel_slot: u64,
    /// Wallets never seated on this panel (unused slots are the default key).
    pub barred: [Pubkey; 3],
    #[max_len(64)]
    pub entries: Vec<SnapEntry>,
    pub bump: u8,
}

/// Fills the snapshot from the registry and locks every drawable entry: its `open_seats` counts this pending
/// draw too, so it cannot unstake until the draw runs or the wait lapses (it is never seated stake-free).
/// Entries a draw from this snapshot can seat (weight > 0, barred wallets already 0).
fn snapshot_eligible(snap: &DrawSnapshot) -> usize {
    snap.entries.iter().filter(|x| x.weight > 0).count()
}

/// A snapshot locks its drawable entries only when a panel can be drawn from it (at least MIN_PANEL); a
/// snapshot nobody can draw from never pins resolvers. Entries never change after fill, so release agrees.
fn snapshot_locks(snap: &DrawSnapshot) -> bool {
    snapshot_eligible(snap) >= params::MIN_PANEL as usize
}

fn fill_snapshot(snap: &mut DrawSnapshot, reg: &mut ResolverRegistry, panel_slot: u64) -> Result<()> {
    let barred = snap.barred;
    snap.panel_slot = panel_slot;
    // P1-17: one pass. The snapshot is built in registry order, so the lock pass below zips the two lists.
    let mut entries = Vec::with_capacity(reg.entries.len());
    // P1-17: a barred wallet is found by its first 8 bytes before the full 32 byte compare, so the common case (no match) costs three
    // word compares per entry instead of three slice compares.
    let bars: Vec<(u64, Pubkey)> = barred
        .iter()
        .filter(|b| **b != Pubkey::default())
        .map(|b| (u64::from_le_bytes(b.as_ref()[..8].try_into().unwrap()), *b))
        .collect();
    for e in reg.entries.iter() {
        let head = u64::from_le_bytes(e.wallet.as_ref()[..8].try_into().unwrap());
        let is_barred = bars.iter().any(|(h, b)| *h == head && *b == e.wallet);
        entries.push(SnapEntry { wallet: e.wallet, weight: if is_barred { 0 } else { e.weight } });
    }
    snap.entries = entries;
    if !snapshot_locks(snap) {
        return Ok(());
    }
    for (e, x) in reg.entries.iter_mut().zip(snap.entries.iter()) {
        if x.weight > 0 {
            e.open_seats = e.open_seats.checked_add(1).ok_or(ProofError::MathOverflow)?;
        }
    }
    Ok(())
}

/// Releases the pending-draw locks fill_snapshot took (draw, recommit, lapse). P1-17: single pass over the registry
/// while it is still in snapshot order (drawable entries are locked, so only zero-weight entries can have left and
/// reordered it); a lookup by wallet covers the entries that moved.
fn release_snapshot(snap: &DrawSnapshot, reg: &mut ResolverRegistry) {
    if !snapshot_locks(snap) {
        return;
    }
    let aligned = reg.entries.len() >= snap.entries.len()
        && snap.entries.iter().zip(reg.entries.iter()).all(|(x, e)| x.wallet == e.wallet);
    if aligned {
        for (x, e) in snap.entries.iter().zip(reg.entries.iter_mut()) {
            if x.weight > 0 {
                e.open_seats = e.open_seats.saturating_sub(1);
            }
        }
        return;
    }
    for x in snap.entries.iter().filter(|x| x.weight > 0) {
        if let Some(e) = reg.entries.iter_mut().find(|e| e.wallet == x.wallet) {
            e.open_seats = e.open_seats.saturating_sub(1);
        }
    }
}

#[account]
#[derive(InitSpace)]
pub struct Dispute {
    pub verdict: Pubkey,
    pub disputer: Pubkey,
    pub claimed_outcome: u8,
    pub bond: u64,
    pub mode: u8,
    pub opened_at: i64,
    pub status: u8,
    pub slashed: u64,
    pub reward: u64,
    pub bump: u8,
    // ---- appended in wave 1h ----
    /// The subject is an onair_markets MarketLink. Nothing pays a market's wronged side from the dispute pool
    /// (holders are paid by the overturned resolution itself), so an overturn pays the whole slash to the disputer.
    pub market_subject: bool,
    // ---- appended in the red-team fixes (RT-A-1) ----
    /// Bond (and overturn reward) parked in the escrow because the disputer's associated token account could not
    /// take a transfer (re-owned, frozen, ...): the disputer pulls it with `claim_dispute_refund`. A ruling never
    /// depends on an account the disputer controls.
    pub refund_owed: u64,
    // ---- appended in the zero-residual round (P1-11) ----
    /// When the dispute was ruled or lapsed (0 while open); close_dispute waits CLAIM_GRACE_SECS after it.
    pub ruled_at: i64,
}

/// Does `acc` hold a token account of `mint` that `owner` controls and that can take a transfer?
fn usable_token_account(acc: &AccountInfo, mint: &Pubkey, owner: &Pubkey) -> bool {
    if *acc.owner != token::ID {
        return false;
    }
    let Ok(data) = acc.try_borrow_data() else { return false };
    match TokenAccount::try_deserialize_unchecked(&mut &data[..]) {
        Ok(t) => {
            t.mint == *mint && t.owner == *owner && t.state == anchor_spl::token::spl_token::state::AccountState::Initialized
        }
        Err(_) => false,
    }
}

/// Makes the disputer's associated token account exist when it is missing and `payer` is the disputer themselves
/// (P1-06: a third-party cranker never pays the rent, so a disputer who keeps closing the account cannot farm it),
/// then says whether it can be paid directly. False (missing and not the disputer cranking, re-owned, frozen, wrong
/// mint) parks the money in the escrow for `claim_dispute_refund`, which the disputer pulls into any token account
/// of their own, instead of reverting the ruling.
#[allow(clippy::too_many_arguments)]
fn disputer_payable<'info>(
    ata: &AccountInfo<'info>,
    payer: &AccountInfo<'info>,
    disputer: &AccountInfo<'info>,
    mint: &AccountInfo<'info>,
    system_program: &AccountInfo<'info>,
    token_program: &AccountInfo<'info>,
    ata_program: &AccountInfo<'info>,
) -> Result<bool> {
    if ata.data_is_empty() && *ata.owner == anchor_lang::system_program::ID && payer.key() == disputer.key() {
        anchor_spl::associated_token::create_idempotent(CpiContext::new(
            ata_program.key(),
            anchor_spl::associated_token::Create {
                payer: payer.clone(),
                associated_token: ata.clone(),
                authority: disputer.clone(),
                mint: mint.clone(),
                system_program: system_program.clone(),
                token_program: token_program.clone(),
            },
        ))?;
    }
    Ok(usable_token_account(ata, &mint.key(), &disputer.key()))
}

fn now() -> Result<i64> {
    Ok(Clock::get()?.unix_timestamp)
}

fn valid_outcome(o: u8) -> bool {
    (outcome::YES..=outcome::VOID).contains(&o)
}

#[allow(clippy::too_many_arguments)]
fn write_verdict(
    v: &mut Verdict,
    subject: Pubkey,
    grade_: u8,
    outcome_: u8,
    status_: u8,
    evidence_root: [u8; 32],
    drand_round: u64,
    t: i64,
    dispute_window: i64,
    creator: Pubkey,
    mode: u8,
    settled_by: Pubkey,
    bump: u8,
) -> Result<()> {
    v.subject = subject;
    v.grade = grade_;
    v.outcome = outcome_;
    v.status = status_;
    v.evidence_root = evidence_root;
    v.drand_round = drand_round;
    v.settled_at = t;
    v.dispute_ends_at = if status_ == status::PROVISIONAL {
        t.checked_add(dispute_window).ok_or(ProofError::MathOverflow)?
    } else {
        0
    };
    v.bump = bump;
    v.creator = creator;
    v.mode = mode;
    v.pot = 0;
    v.models_agree = false;
    v.confidence_bps = 0;
    v.ai_outcome = outcome::NONE;
    v.original_outcome = outcome_;
    v.settled_by = settled_by;
    v.panel_slot = 0;
    Ok(())
}

/// The slot a future panel draw will take its randomness from.
fn commit_panel_slot() -> Result<u64> {
    Clock::get()?.slot.checked_add(params::PANEL_DELAY_SLOTS).ok_or_else(|| error!(ProofError::MathOverflow))
}

fn emit_settled(v: &Verdict) {
    emit!(VerdictSettled {
        verdict_subject: v.subject,
        grade: v.grade,
        outcome: v.outcome,
        status: v.status,
        mode: v.mode,
        evidence_root: v.evidence_root,
        drand_round: v.drand_round,
        settled_at: v.settled_at,
        dispute_ends_at: v.dispute_ends_at,
        creator: v.creator,
        settled_by: v.settled_by,
    });
}

#[program]
pub mod onair_proof {
    use super::*;

    /// One-time setup: proof config, the resolver registry and the PTS stake vault.
    pub fn initialize(ctx: Context<Initialize>, verdict_key: Pubkey) -> Result<()> {
        let core = &ctx.accounts.core_config;
        require_keys_eq!(core.proof_program, crate::ID, ProofError::CoreNotLinked);
        require!(core.bond_cooldown >= params::DISPUTE_WINDOW, ProofError::CooldownBelowDisputeWindow);
        let c = &mut ctx.accounts.proof_config;
        c.admin = ctx.accounts.admin.key();
        c.verdict_key = verdict_key;
        c.pts_mint = core.pts_mint;
        c.dispute_unit = params::DEFAULT_DISPUTE_UNIT;
        c.resolver_stake = params::RESOLVER_STAKE;
        c.panel_size = params::PANEL_SIZE;
        c.dispute_panel_size = params::DISPUTE_PANEL_SIZE;
        c.vote_window = params::VOTE_WINDOW;
        c.dispute_window = params::DISPUTE_WINDOW;
        c.min_confidence_bps = params::MIN_CONFIDENCE_BPS;
        c.penalty_pool = 0;
        c.disputable_until = 0;
        c.real_resolver_stake = params::REAL_RESOLVER_STAKE;
        c.penalty_pool_real = 0;
        c.notice_secs = params::NOTICE_SECS;
        c.ai_fast_max_pot = params::DEFAULT_AI_FAST_MAX_POT;
        // N7: the cluster tag is derived here, never zero, so the settle message is always bound to a cluster. It mixes this
        // program, the admin and the clock at init (slot and the epoch's start time differ between clusters); the settler
        // reads it from this account (`clusterTagOf`). R3-8: a live tag is never replaced (`update_extra_params` takes all-zero to keep it and
        // refuses any other value with ClusterTagLive), so it cannot be rotated without a redeploy.
        let clock = Clock::get()?;
        c.cluster_tag = solana_sha256_hasher::hashv(&[
            b"onair_proof_cluster_v1",
            crate::ID.as_ref(),
            ctx.accounts.admin.key().as_ref(),
            &clock.slot.to_le_bytes(),
            &clock.unix_timestamp.to_le_bytes(),
            &clock.epoch_start_timestamp.to_le_bytes(),
            &clock.epoch.to_le_bytes(),
        ])
        .to_bytes();
        c.bump = ctx.bumps.proof_config;
        c.auth_bump = ctx.bumps.proof_auth;
        c.caller_bump = Pubkey::find_program_address(&[seeds::CALLER_AUTH], &crate::ID).1;
        ctx.accounts.registry.bump = ctx.bumps.registry;
        emit!(ProofInitialized { admin: c.admin, verdict_key, pts_mint: c.pts_mint });
        Ok(())
    }

    /// Admin: create the dispute bond escrow for a mode.
    pub fn init_escrow(ctx: Context<InitEscrow>, mode: u8) -> Result<()> {
        emit!(EscrowCreated { mode, escrow: ctx.accounts.escrow.key(), mint: ctx.accounts.mint.key() });
        Ok(())
    }

    /// Admin: create the Real-mode resolver pool (P1-01): the Real registry (mode 1) and its wSOL stake vault.
    pub fn init_real_pool(ctx: Context<InitRealPool>) -> Result<()> {
        ctx.accounts.registry.mode = 1;
        ctx.accounts.registry.total_stake = 0;
        ctx.accounts.registry.bump = ctx.bumps.registry;
        emit!(RealPoolCreated { registry: ctx.accounts.registry.key(), stake_vault: ctx.accounts.stake_vault.key() });
        Ok(())
    }

    /// Admin: the zero-residual round's tunables (kept apart from `update_params` so its signature stays): the Real
    /// resolver stake (P1-01), the notice window (P1-10), the AI fast-path pot ceilings (P1-15) and the cluster tag
    /// the settle message ends with (P1-14; R3-8: an existing non-zero tag is never replaced, all-zero keeps it).
    pub fn update_extra_params(
        ctx: Context<UpdateParams>,
        real_resolver_stake: u64,
        notice_secs: i64,
        ai_fast_max_pot: [u64; 2],
        cluster_tag: [u8; 32],
    ) -> Result<()> {
        require!(real_resolver_stake > 0, ProofError::BadParams);
        require!((0..=3_600).contains(&notice_secs), ProofError::BadParams);
        let c = &mut ctx.accounts.proof_config;
        // R3-8: a live (non-zero) cluster tag is never replaced here: passing a stale or placeholder tag while changing
        // another parameter used to silently re-key the cluster and void every in-flight signed settle message. All-zero
        // means "keep the current tag"; a tag may be set only while none is live (a config that predates N7). Replay
        // protection is still never switched off: all-zero with no tag set is refused.
        if cluster_tag == [0u8; 32] {
            require!(c.cluster_tag != [0u8; 32], ProofError::BadParams);
        } else if c.cluster_tag != [0u8; 32] {
            require!(cluster_tag == c.cluster_tag, ProofError::ClusterTagLive);
        } else {
            c.cluster_tag = cluster_tag;
        }
        c.real_resolver_stake = real_resolver_stake;
        c.notice_secs = notice_secs;
        c.ai_fast_max_pot = ai_fast_max_pot;
        let cluster_tag = c.cluster_tag;
        emit!(ExtraParamsUpdated { real_resolver_stake, notice_secs, ai_fast_max_pot, cluster_tag });
        Ok(())
    }

    /// Admin (R3-9): how long after a market's end a non-VOID verdict may still be written (0 = the 3 h default). A resolver
    /// outage shorter than this just delays the verdict; a longer one voids the market (the holders get their 0.5 refund),
    /// because a verdict later than the exit delay allows could outlive every resolver who could hear its dispute. The
    /// bound is therefore capped so that `EXIT_DELAY_SECS > max(VERDICT_LATEST_SECS, bound) + dispute_window + 15 min`.
    pub fn set_market_verdict_secs(ctx: Context<UpdateParams>, secs: i64) -> Result<()> {
        let c = &mut ctx.accounts.proof_config;
        if secs != 0 {
            require!(secs >= params::MARKET_VERDICT_MIN_SECS, ProofError::BadParams);
            require!(
                params::EXIT_DELAY_SECS
                    > params::VERDICT_LATEST_SECS
                        .max(secs)
                        .saturating_add(c.dispute_window)
                        .saturating_add(params::MARKET_VERDICT_MARGIN_SECS),
                ProofError::DisputeWindowTooLong
            );
        }
        c.market_verdict_secs = secs;
        emit!(MarketVerdictSecsSet { secs: c.market_secs() });
        Ok(())
    }

    /// Admin: rotate the verdict key or tune units and windows.
    pub fn update_params(
        ctx: Context<UpdateParams>,
        verdict_key: Pubkey,
        dispute_unit: [u64; 2],
        vote_window: i64,
        dispute_window: i64,
        min_confidence_bps: u16,
    ) -> Result<()> {
        require!(vote_window > 0 && dispute_window > 0, ProofError::BadParams);
        require!(dispute_unit[0] > 0 && dispute_unit[1] > 0, ProofError::BadParams);
        require!(min_confidence_bps <= 10_000, ProofError::BadParams);
        // The creator's bond must stay locked at least as long as a verdict is disputable (onair_core bond_cooldown).
        require!(ctx.accounts.core_config.bond_cooldown >= dispute_window, ProofError::CooldownBelowDisputeWindow);
        // P1-02: a call is never open-to-final longer than a resolver's exit delay (writers refuse a non-VOID Call
        // verdict after watch end + VERDICT_LATEST_SECS), so no verdict can outlive every resolver who could hear it.
        require!(
            params::EXIT_DELAY_SECS
                > params::VERDICT_LATEST_SECS.max(ctx.accounts.proof_config.market_secs()).saturating_add(dispute_window),
            ProofError::DisputeWindowTooLong
        );
        let c = &mut ctx.accounts.proof_config;
        c.verdict_key = verdict_key;
        c.dispute_unit = dispute_unit;
        c.vote_window = vote_window;
        c.dispute_window = dispute_window;
        c.min_confidence_bps = min_confidence_bps;
        emit!(ParamsUpdated { verdict_key, dispute_unit, vote_window, dispute_window, min_confidence_bps });
        Ok(())
    }

    /// Admin: move resolver penalties (`penalty_pool`, held in the stake vault and owed to nobody) to `to`. Bounded by
    /// the counter, which only grows by penalties taken off a resolver's stake, so staked funds are never touched.
    pub fn sweep_penalty_pool(ctx: Context<SweepPenaltyPool>, amount: u64) -> Result<()> {
        require!(amount > 0 && amount <= ctx.accounts.proof_config.penalty_pool, ProofError::BadParams);
        let bump = [ctx.accounts.proof_config.auth_bump];
        let signer: &[&[&[u8]]] = &[&[seeds::PROOF_AUTH, &bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                token::Transfer {
                    from: ctx.accounts.stake_vault.to_account_info(),
                    to: ctx.accounts.to.to_account_info(),
                    authority: ctx.accounts.proof_auth.to_account_info(),
                },
                signer,
            ),
            amount,
        )?;
        let cfg = &mut ctx.accounts.proof_config;
        cfg.penalty_pool -= amount;
        emit!(PenaltyPoolSwept { to: ctx.accounts.to.key(), amount, penalty_pool: cfg.penalty_pool });
        Ok(())
    }

    /// Admin: the Real-mode twin of `sweep_penalty_pool` (P1-01): wSOL penalties off Real resolvers' stake.
    pub fn sweep_penalty_pool_real(ctx: Context<SweepPenaltyPoolReal>, amount: u64) -> Result<()> {
        require!(amount > 0 && amount <= ctx.accounts.proof_config.penalty_pool_real, ProofError::BadParams);
        let bump = [ctx.accounts.proof_config.auth_bump];
        let signer: &[&[&[u8]]] = &[&[seeds::PROOF_AUTH, &bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                token::Transfer {
                    from: ctx.accounts.stake_vault.to_account_info(),
                    to: ctx.accounts.to.to_account_info(),
                    authority: ctx.accounts.proof_auth.to_account_info(),
                },
                signer,
            ),
            amount,
        )?;
        let cfg = &mut ctx.accounts.proof_config;
        cfg.penalty_pool_real -= amount;
        emit!(PenaltyPoolSwept { to: ctx.accounts.to.key(), amount, penalty_pool: cfg.penalty_pool_real });
        Ok(())
    }

    /// The creator's feed key posts the Merkle root of a call's frame hashes. P1-12: the feed key may replace the
    /// root (same account, `revision` counts the commits) until the subject's window has ended `FRAME_REPLACE_GRACE_SECS`
    /// ago or a verdict exists on it; after that the root is frozen. A replacement passes the subject (and, for a Call,
    /// its Stream) as trailing accounts, like the verdict writers, so the window can be read off it.
    pub fn commit_frames(
        ctx: Context<CommitFrames>,
        subject: Pubkey,
        root: [u8; 32],
        frame_count: u32,
        first_ts: i64,
        last_ts: i64,
    ) -> Result<()> {
        require!(frame_count > 0 && last_ts >= first_ts, ProofError::BadParams);
        let t = now()?;
        let f = &mut ctx.accounts.frames;
        if f.committed_at != 0 {
            let verdict = &ctx.accounts.verdict;
            require!(verdict.data_is_empty() && *verdict.owner != crate::ID, ProofError::FramesFrozen);
            // Only a subject whose window is known can be replaced; any other subject keeps its first root.
            let info = subject_info(&subject, ctx.remaining_accounts)?.ok_or(ProofError::FramesFrozen)?;
            require!(t <= info.window_end.saturating_add(params::FRAME_REPLACE_GRACE_SECS), ProofError::FramesFrozen);
            f.revision = f.revision.checked_add(1).ok_or(ProofError::MathOverflow)?;
        } else {
            f.revision = 1;
        }
        f.subject = subject;
        f.creator = ctx.accounts.creator.key();
        f.root = root;
        f.frame_count = frame_count;
        f.first_ts = first_ts;
        f.last_ts = last_ts;
        f.committed_at = t;
        f.bump = ctx.bumps.frames;
        emit!(FramesCommitted { subject, creator: f.creator, root, frame_count, first_ts, last_ts });
        Ok(())
    }

    /// Post a commitment: a Grade C question hash, a house config root, or a house window secret hash.
    pub fn commit_questions(ctx: Context<CommitQuestions>, subject: Pubkey, kind: u8, hash: [u8; 32]) -> Result<()> {
        require!(kind <= commit_kind::WINDOW, ProofError::BadKind);
        if kind != commit_kind::QUESTION {
            require!(ctx.accounts.creator.is_house, ProofError::HouseOnly);
        }
        let c = &mut ctx.accounts.commitment;
        c.subject = subject;
        c.creator = ctx.accounts.creator.key();
        c.kind = kind;
        c.hash = hash;
        c.committed_at = now()?;
        c.revealed = false;
        c.bump = ctx.bumps.commitment;
        emit!(CommitmentPosted { subject, creator: c.creator, kind, hash, committed_at: c.committed_at });
        Ok(())
    }

    /// Grade C: reveal a show answer + salt. Checks the commitment and settles the verdict as PROVISIONAL.
    /// Trailing accounts: the subject (an existing, non-system account), then its Stream when the subject is a
    /// Call; a Call or MarketLink must match `mode` and be locked (Call) or ended (MarketLink).
    pub fn reveal(
        ctx: Context<Reveal>,
        subject: Pubkey,
        mode: u8,
        question_hash: [u8; 32],
        answer: u8,
        salt: [u8; 32],
    ) -> Result<()> {
        require!(mode <= 1, ProofError::BadMode);
        require!(valid_outcome(answer), ProofError::BadOutcome);
        let info = check_subject_mode(&subject, mode, answer, ctx.remaining_accounts, ctx.accounts.proof_config.market_secs())?;
        let c = &mut ctx.accounts.commitment;
        require!(!c.revealed, ProofError::AlreadyRevealed);
        // Grade C means the answer was sealed before air: a commitment posted at or after the subject's lock (a
        // call) or end (a market) can only be a guess made with the outcome in view.
        if let Some(i) = info {
            require!(c.committed_at < i.commit_by, ProofError::CommitTooLate);
        }
        let expect = messages::question_commitment(&subject, &question_hash, answer, &salt);
        require!(expect == c.hash, ProofError::CommitmentMismatch);
        let t = now()?;
        c.revealed = true;
        c.revealed_at = t;
        c.answer = answer;
        let root = c.hash;
        emit!(Revealed { subject, kind: commit_kind::QUESTION, answer });
        let window = ctx.accounts.proof_config.dispute_window;
        let v = &mut ctx.accounts.verdict;
        write_verdict(
            v,
            subject,
            grade::COMMIT,
            answer,
            status::PROVISIONAL,
            root,
            0,
            t,
            window,
            ctx.accounts.creator.key(),
            mode,
            ctx.accounts.signer.key(),
            ctx.bumps.verdict,
        )?;
        v.rent_payer = ctx.accounts.payer.key();
        let shard = &mut ctx.accounts.floor_shard;
        shard.bump = ctx.bumps.floor_shard;
        note_window(shard, v, info.is_some_and(|i| i.pot == Some(0)));
        emit_settled(v);
        Ok(())
    }

    /// House Grade R: reveal the window secret sealed at open, plus the drand round and its BLS signature
    /// (stored; the BLS check runs off chain and in the browser).
    pub fn reveal_window(
        ctx: Context<RevealWindow>,
        subject: Pubkey,
        secret: [u8; 32],
        drand_round: u64,
        drand_sig: Vec<u8>,
    ) -> Result<()> {
        require!(drand_sig.len() == 48 || drand_sig.len() == 96, ProofError::BadDrandSig);
        let t = now()?;
        let round_at = drand_round_time(drand_round).ok_or(ProofError::BadDrandRound)?;
        require!(drand_round >= 1 && round_at <= t, ProofError::BadDrandRound);
        let c = &mut ctx.accounts.commitment;
        require!(!c.revealed, ProofError::AlreadyRevealed);
        require!(messages::window_commitment(&subject, &secret) == c.hash, ProofError::CommitmentMismatch);
        require!(round_at >= c.committed_at, ProofError::BadDrandRound);
        c.revealed = true;
        c.revealed_at = t;
        c.secret = secret;
        c.drand_round = drand_round;
        c.drand_sig = [0u8; 96];
        c.drand_sig[..drand_sig.len()].copy_from_slice(&drand_sig);
        c.drand_sig_len = drand_sig.len() as u8;
        emit!(WindowRevealed { subject, secret, drand_round, drand_sig });
        Ok(())
    }

    /// Grade F / Grade R: the creator's feed key signed `settle_message`, checked by an Ed25519 precompile
    /// instruction in this transaction. Grade R needs a house creator and a revealed window for the same round.
    /// Trailing accounts: the subject (an existing, non-system account), then its Stream when the subject is a
    /// Call; a Call or MarketLink must match `mode` and be locked (Call) or ended (MarketLink).
    #[allow(clippy::too_many_arguments)]
    pub fn settle_feed(
        ctx: Context<SettleFeed>,
        subject: Pubkey,
        grade_: u8,
        mode: u8,
        outcome_: u8,
        evidence_root: [u8; 32],
        drand_round: u64,
    ) -> Result<()> {
        require!(grade_ == grade::FEED || grade_ == grade::REPLAY, ProofError::BadGrade);
        require!(mode <= 1, ProofError::BadMode);
        require!(valid_outcome(outcome_), ProofError::BadOutcome);
        let info = check_subject_mode(&subject, mode, outcome_, ctx.remaining_accounts, ctx.accounts.proof_config.market_secs())?;
        let creator = &ctx.accounts.creator;
        if grade_ == grade::REPLAY {
            // N2: a drand-derived (replay) outcome is YES or NO, never VOID: a VOID "verdict" would refund a call the house
            // withholds at no cost. (A house call needing a void takes the no-reveal path, which slashes the bond.)
            require!(outcome_ != outcome::VOID, ProofError::BadOutcome);
            require!(creator.is_house, ProofError::HouseOnly);
            let w = ctx.accounts.window.as_ref().ok_or(ProofError::WindowNotRevealed)?;
            require!(w.revealed && w.kind == commit_kind::WINDOW, ProofError::WindowNotRevealed);
            require_keys_eq!(w.creator, creator.key(), ProofError::WindowNotRevealed);
            require!(w.drand_round == drand_round, ProofError::BadDrandRound);
        }
        let msg = messages::settle_message(
            &crate::ID,
            grade_,
            mode,
            &subject,
            outcome_,
            &evidence_root,
            drand_round,
            &ctx.accounts.proof_config.cluster_tag,
        );
        require_ed25519(&ctx.accounts.instructions.to_account_info(), &creator.feed_key, &msg)?;
        let t = now()?;
        let window = ctx.accounts.proof_config.dispute_window;
        let v = &mut ctx.accounts.verdict;
        write_verdict(
            v,
            subject,
            grade_,
            outcome_,
            status::PROVISIONAL,
            evidence_root,
            drand_round,
            t,
            window,
            creator.key(),
            mode,
            creator.feed_key,
            ctx.bumps.verdict,
        )?;
        v.rent_payer = ctx.accounts.payer.key();
        let shard = &mut ctx.accounts.floor_shard;
        shard.bump = ctx.bumps.floor_shard;
        note_window(shard, v, info.is_some_and(|i| i.pot == Some(0)));
        emit_settled(v);
        Ok(())
    }

    /// Grade M: the verdict service posts an outcome and evidence root. With two-model agreement and
    /// confidence at or above the bar it is PROVISIONAL at once; otherwise PENDING for a review panel.
    /// Trailing accounts: the subject (an existing, non-system account), then its Stream when the subject is a
    /// Call; a Call or MarketLink must match `mode` and be locked (Call) or ended (MarketLink).
    #[allow(clippy::too_many_arguments)]
    pub fn post_ai_verdict(
        ctx: Context<PostAiVerdict>,
        subject: Pubkey,
        mode: u8,
        outcome_: u8,
        evidence_root: [u8; 32],
        models_agree: bool,
        confidence_bps: u16,
    ) -> Result<()> {
        require!(mode <= 1, ProofError::BadMode);
        require!(valid_outcome(outcome_), ProofError::BadOutcome);
        require!(confidence_bps <= 10_000, ProofError::BadParams);
        let info = check_subject_mode(&subject, mode, outcome_, ctx.remaining_accounts, ctx.accounts.proof_config.market_secs())?;
        let cfg = &ctx.accounts.proof_config;
        // P1-15: the fast path (a verdict that is PROVISIONAL at once, challengeable only inside the dispute window)
        // is for pots up to ai_fast_max_pot[mode]; a bigger pot, or one that cannot be read (a call delegated to the
        // ER), goes to a review panel like a low-confidence verdict.
        let pot_ok = match info {
            Some(i) => i.pot.is_some_and(|p| p <= cfg.ai_fast_max_pot[mode as usize]),
            None => true,
        };
        let fast = models_agree && confidence_bps >= cfg.min_confidence_bps && pot_ok;
        let (st, out) = if fast { (status::PROVISIONAL, outcome_) } else { (status::PENDING, outcome::NONE) };
        let t = now()?;
        let window = cfg.dispute_window;
        let v = &mut ctx.accounts.verdict;
        write_verdict(
            v,
            subject,
            grade::MOMENT,
            out,
            st,
            evidence_root,
            0,
            t,
            window,
            ctx.accounts.creator.key(),
            mode,
            ctx.accounts.verdict_key.key(),
            ctx.bumps.verdict,
        )?;
        v.rent_payer = ctx.accounts.verdict_key.key();
        v.models_agree = models_agree;
        v.confidence_bps = confidence_bps;
        v.ai_outcome = outcome_;
        if fast {
            require!(ctx.accounts.snapshot.is_none(), ProofError::BadSnapshot);
        } else {
            v.panel_slot = commit_panel_slot()?;
            let verdict_key = v.key();
            let panel_slot = v.panel_slot;
            let snap = ctx.accounts.snapshot.as_mut().ok_or(ProofError::BadSnapshot)?;
            snap.verdict = verdict_key;
            snap.payer = ctx.accounts.verdict_key.key();
            snap.barred = [ctx.accounts.creator.authority, ctx.accounts.creator.feed_key, Pubkey::default()];
            snap.bump = ctx.bumps.snapshot.ok_or(ProofError::BadSnapshot)?;
            fill_snapshot(snap, &mut ctx.accounts.registry, panel_slot)?;
        }
        let v = &ctx.accounts.verdict;
        let shard = &mut ctx.accounts.floor_shard;
        shard.bump = ctx.bumps.floor_shard;
        note_window(shard, v, info.is_some_and(|i| i.pot == Some(0)));
        emit!(AiVerdictPosted { subject, ai_outcome: outcome_, models_agree, confidence_bps, needs_panel: !fast });
        emit_settled(v);
        Ok(())
    }

    /// onair_calls (its CALLER_AUTH PDA) records the subject's total pool once, for dispute sizing.
    pub fn record_pot(ctx: Context<RecordPot>, mode: u8, pot: u64) -> Result<()> {
        require_keys_eq!(
            ctx.accounts.caller_auth.key(),
            ctx.accounts.core_config.calls_caller,
            ProofError::UnauthorizedCaller
        );
        let v = &mut ctx.accounts.verdict;
        // Any mode: a verdict under the wrong mode must stay disputable (its pot is then in the subject's units).
        require!(mode <= 1, ProofError::BadMode);
        require!(v.pot == 0, ProofError::AlreadySet);
        require!(v.status == status::PENDING || v.status == status::PROVISIONAL, ProofError::BadStatus);
        v.pot = pot;
        emit!(PotRecorded { subject: v.subject, mode, pot });
        Ok(())
    }

    /// Join the resolver registry: Silver rep, an eligibility pass, not excluded, and a 10,000-point stake.
    pub fn stake_resolver(ctx: Context<StakeResolver>) -> Result<()> {
        let profile = &ctx.accounts.profile;
        require!(onair_core::is_not_excluded(&ctx.accounts.excluded), ProofError::WalletExcluded);
        require!(profile.eligible, ProofError::NotEligible);
        require!(
            onair_core::tiers::tier_for(profile.rep) >= onair_core::tiers::RESOLVER_MIN_TIER,
            ProofError::RepTooLow
        );
        let stake = ctx.accounts.proof_config.resolver_stake;
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                token::Transfer {
                    from: ctx.accounts.from.to_account_info(),
                    to: ctx.accounts.stake_vault.to_account_info(),
                    authority: ctx.accounts.wallet.to_account_info(),
                },
            ),
            stake,
        )?;
        let wallet = ctx.accounts.wallet.key();
        let r = &mut ctx.accounts.resolver;
        r.wallet = wallet;
        r.stake = stake;
        r.joined_at = now()?;
        r.bump = ctx.bumps.resolver;
        let weight = resolver_weight(stake, profile.rep);
        let reg = &mut ctx.accounts.registry;
        require!(reg.entries.len() < params::MAX_RESOLVERS, ProofError::RegistryFull);
        reg.entries.push(RegistryEntry { wallet, weight, open_seats: 0 });
        reg.total_stake = reg.total_stake.checked_add(stake).ok_or(ProofError::MathOverflow)?;
        emit!(ResolverStaked { wallet, stake, weight, rep: profile.rep });
        Ok(())
    }

    /// P1-01: join the Real-mode resolver pool. Same gate as `stake_resolver` (Silver rep, an eligibility pass, not
    /// excluded) but the stake is wSOL (at least `proof_config.real_resolver_stake`, 0.5 SOL by default) held in the
    /// Real stake vault, so a resolver's risk scales with the SOL pots it hears. Real panels are drawn from this
    /// pool only; penalties are taken off this stake in wSOL.
    pub fn stake_resolver_real(ctx: Context<StakeResolverReal>) -> Result<()> {
        let profile = &ctx.accounts.profile;
        require!(onair_core::is_not_excluded(&ctx.accounts.excluded), ProofError::WalletExcluded);
        require!(profile.eligible, ProofError::NotEligible);
        require!(
            onair_core::tiers::tier_for(profile.rep) >= onair_core::tiers::RESOLVER_MIN_TIER,
            ProofError::RepTooLow
        );
        let stake = ctx.accounts.proof_config.real_resolver_stake;
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                token::Transfer {
                    from: ctx.accounts.from.to_account_info(),
                    to: ctx.accounts.stake_vault.to_account_info(),
                    authority: ctx.accounts.wallet.to_account_info(),
                },
            ),
            stake,
        )?;
        let wallet = ctx.accounts.wallet.key();
        let r = &mut ctx.accounts.resolver;
        r.wallet = wallet;
        r.stake = stake;
        r.joined_at = now()?;
        r.bump = ctx.bumps.resolver;
        r.mode = 1;
        let weight = resolver_weight_mode(1, stake, profile.rep);
        let reg = &mut ctx.accounts.registry;
        require!(reg.entries.len() < params::MAX_RESOLVERS, ProofError::RegistryFull);
        reg.entries.push(RegistryEntry { wallet, weight, open_seats: 0 });
        reg.total_stake = reg.total_stake.checked_add(stake).ok_or(ProofError::MathOverflow)?;
        emit!(ResolverStaked { wallet, stake, weight, rep: profile.rep });
        Ok(())
    }

    /// Announce an exit. The stake can be taken back `EXIT_DELAY_SECS` later (`unstake_resolver`); the resolver stays
    /// drawable meanwhile, so every Real call opened before the announcement can still be heard.
    pub fn request_unstake_resolver(ctx: Context<RequestUnstakeResolver>) -> Result<()> {
        let r = &mut ctx.accounts.resolver;
        require!(r.exit_requested_at == 0, ProofError::ExitAlreadyRequested);
        r.exit_requested_at = now()?;
        emit!(ResolverExitRequested { wallet: r.wallet, at: r.exit_requested_at });
        Ok(())
    }

    /// P1-07: take an announced exit back. The resolver stays staked and drawable (an announced exit never made them
    /// undrawable), and may announce again later.
    pub fn cancel_unstake_resolver(ctx: Context<RequestUnstakeResolver>) -> Result<()> {
        let r = &mut ctx.accounts.resolver;
        require!(r.exit_requested_at != 0, ProofError::ExitNotRequested);
        r.exit_requested_at = 0;
        emit!(ResolverExitCancelled { wallet: r.wallet });
        Ok(())
    }

    /// Leave the registry and take the stake back. Needs a prior `request_unstake_resolver` at least
    /// `EXIT_DELAY_SECS` old. Not while seated on an unsettled panel or included in a pending draw's snapshot
    /// (`open_seats` counts both). While a verdict is still disputable the registry must keep enough drawable
    /// resolvers for a dispute panel, but that floor can hold a resolver for at most `MAX_FLOOR_LOCK_SECS` past
    /// the delay, so a stream of cheap verdicts cannot lock stakes for ever.
    pub fn unstake_resolver(ctx: Context<UnstakeResolver>) -> Result<()> {
        let wallet = ctx.accounts.wallet.key();
        let reg = &mut ctx.accounts.registry;
        let idx = reg.entries.iter().position(|e| e.wallet == wallet).ok_or(ProofError::NotResolver)?;
        require!(reg.entries[idx].open_seats == 0, ProofError::SeatOpen);
        let t = now()?;
        let asked = ctx.accounts.resolver.exit_requested_at;
        require!(asked != 0, ProofError::ExitNotRequested);
        let free_at = asked.checked_add(params::EXIT_DELAY_SECS).ok_or(ProofError::MathOverflow)?;
        require!(t >= free_at, ProofError::ExitTooEarly);
        // A verdict must stay disputable for its whole window: while one is, the registry keeps enough drawable
        // resolvers for a dispute panel (MIN_PANEL left after the creator authority, feed key and disputer are barred).
        // P1-09: the floor is the latest of the 16 DisputeFloorShard PDAs, passed (in order) as trailing accounts.
        let others = reg.entries.iter().enumerate().filter(|(i, e)| *i != idx && e.weight > 0).count();
        let hard_free = free_at.checked_add(params::MAX_FLOOR_LOCK_SECS).ok_or(ProofError::MathOverflow)?;
        // N9: the floor shards matter only while the registry would drop below REAL_MIN_RESOLVERS before the hard release; with
        // enough other resolvers (the usual case) none of the 16 shard accounts has to be passed, so the transaction stays
        // small. In the thin case all 16 are required, in order, as before (they are fixed addresses: put them in a lookup table).
        if others < params::REAL_MIN_RESOLVERS && t < hard_free {
            let floor = floor_until(ctx.remaining_accounts)?;
            require!(t >= floor, ProofError::ResolversNeeded);
        }
        let amount = ctx.accounts.resolver.stake;
        reg.total_stake = reg.total_stake.saturating_sub(amount);
        reg.entries.swap_remove(idx);
        if amount > 0 {
            let bump = [ctx.accounts.proof_config.auth_bump];
            let signer: &[&[&[u8]]] = &[&[seeds::PROOF_AUTH, &bump]];
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.key(),
                    token::Transfer {
                        from: ctx.accounts.stake_vault.to_account_info(),
                        to: ctx.accounts.to.to_account_info(),
                        authority: ctx.accounts.proof_auth.to_account_info(),
                    },
                    signer,
                ),
                amount,
            )?;
        }
        emit!(ResolverUnstaked { wallet, amount });
        Ok(())
    }

    /// The disputer pulls the bond (and overturn reward) that a ruling parked in the escrow because their
    /// associated token account could not take it (RT-A-1). Any token account of the mode's mint will do.
    pub fn claim_dispute_refund(ctx: Context<ClaimDisputeRefund>) -> Result<()> {
        let d = &mut ctx.accounts.dispute;
        require!(d.status != dispute_status::OPEN, ProofError::BadStatus);
        let owed = d.refund_owed;
        require!(owed > 0, ProofError::NothingOwed);
        d.refund_owed = 0;
        let bump = [ctx.accounts.proof_config.auth_bump];
        let signer: &[&[&[u8]]] = &[&[seeds::PROOF_AUTH, &bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                token::Transfer {
                    from: ctx.accounts.escrow.to_account_info(),
                    to: ctx.accounts.to.to_account_info(),
                    authority: ctx.accounts.proof_auth.to_account_info(),
                },
                signer,
            ),
            owed,
        )?;
        emit!(DisputeRefundClaimed { dispute: d.key(), disputer: d.disputer, amount: owed });
        Ok(())
    }

    /// Draw a panel by stake x rep from the DrawSnapshot taken at slot commit, deterministically from
    /// seed = messages::panel_seed(subject, evidence_root, kind, panel_slot, SlotHashes[panel_slot]). `panel_slot` was
    /// committed in the future when the panel became necessary (post_ai_verdict PENDING, open_dispute), so nobody
    /// can pick the slot that seats them. Refused before that slot; if its hash has aged out of SlotHashes,
    /// `recommit_panel_slot` sets a new one. The stream's creator authority and feed key, and the disputer, are
    /// never seated.
    pub fn draw_panel(ctx: Context<DrawPanel>, kind: u8) -> Result<()> {
        let cfg = &ctx.accounts.proof_config;
        let v = &ctx.accounts.verdict;
        let clock = Clock::get()?;
        require!(v.panel_slot != 0 && clock.slot > v.panel_slot, ProofError::DrawTooEarly);
        let slot_hash = {
            let data = ctx.accounts.slot_hashes.try_borrow_data()?;
            slot_hash_at(&data, v.panel_slot).ok_or(ProofError::SlotHashUnavailable)?
        };
        let size = match kind {
            panel_kind::REVIEW => {
                require!(v.grade == grade::MOMENT && v.status == status::PENDING, ProofError::BadStatus);
                cfg.panel_size
            }
            panel_kind::DISPUTE => {
                require!(v.status == status::DISPUTED, ProofError::BadStatus);
                cfg.dispute_panel_size
            }
            _ => return err!(ProofError::BadKind),
        } as usize;
        if kind == panel_kind::DISPUTE {
            let d = ctx.accounts.dispute.as_ref().ok_or(ProofError::NoDispute)?;
            require_keys_eq!(d.verdict, v.key(), ProofError::NoDispute);
        }
        // Weights and order come from the snapshot taken when the slot was committed (barred wallets already 0).
        let snap = &ctx.accounts.snapshot;
        require!(snap.verdict == v.key() && snap.panel_slot == v.panel_slot, ProofError::BadSnapshot);
        let weights: Vec<u64> = snap.entries.iter().map(|e| e.weight).collect();
        let eligible = weights.iter().filter(|w| **w > 0).count();
        let n = size.min(eligible).min(params::MAX_PANEL);
        require!(n >= params::MIN_PANEL as usize, ProofError::NotEnoughResolvers);
        let draw_slot = v.panel_slot;
        let seed = messages::panel_seed(&v.subject, &v.evidence_root, kind, draw_slot, &slot_hash);
        let picks = draw_weighted(&seed, &weights, n);
        // Every pick is seated, so nothing done after the slot hash is public changes the panel. Picks cannot
        // have left the registry: the snapshot locked every drawable entry until now.
        let reg = &mut ctx.accounts.registry;
        release_snapshot(snap, reg);
        let mut members = Vec::with_capacity(n);
        for j in picks {
            let w = snap.entries[j].wallet;
            if let Some(e) = reg.entries.iter_mut().find(|e| e.wallet == w) {
                e.open_seats = e.open_seats.checked_add(1).ok_or(ProofError::MathOverflow)?;
            }
            members.push(w);
        }
        let p = &mut ctx.accounts.panel;
        p.verdict = v.key();
        p.kind = kind;
        p.votes = vec![0u8; members.len()];
        p.members = members.clone();
        p.seed = seed;
        p.draw_slot = draw_slot;
        p.opened_at = clock.unix_timestamp;
        // P1-10: the vote window starts after a notice period, so a disputer who times the permissionless draw cannot
        // catch a resolver off guard; nobody is judged to have missed a vote before `notice_secs + vote_window` is up.
        p.closes_at = clock
            .unix_timestamp
            .checked_add(cfg.vote_window)
            .and_then(|t| t.checked_add(cfg.notice_secs))
            .ok_or(ProofError::MathOverflow)?;
        p.tallied = false;
        p.has_majority = false;
        p.result = outcome::NONE;
        p.settled_mask = 0;
        p.bump = ctx.bumps.panel;
        p.mode = v.mode;
        p.rent_payer = ctx.accounts.payer.key();
        emit!(PanelDrawn { panel: p.key(), verdict: p.verdict, kind, members, seed, draw_slot, closes_at: p.closes_at });
        Ok(())
    }

    /// Permissionless: when the committed panel slot's hash has aged out of SlotHashes before anyone drew the
    /// panel, commit a new future slot. Only for a verdict still waiting on a panel (PENDING Grade M or DISPUTED).
    pub fn recommit_panel_slot(ctx: Context<RecommitPanelSlot>) -> Result<()> {
        let v = &mut ctx.accounts.verdict;
        let waiting = (v.grade == grade::MOMENT && v.status == status::PENDING) || v.status == status::DISPUTED;
        require!(waiting, ProofError::BadStatus);
        let slot = Clock::get()?.slot;
        require!(v.panel_slot != 0 && slot > v.panel_slot, ProofError::DrawTooEarly);
        {
            let data = ctx.accounts.slot_hashes.try_borrow_data()?;
            require!(slot_hash_at(&data, v.panel_slot).is_none(), ProofError::SlotHashAvailable);
        }
        let old = v.panel_slot;
        v.panel_slot = commit_panel_slot()?;
        let snap = &mut ctx.accounts.snapshot;
        release_snapshot(snap, &mut ctx.accounts.registry);
        fill_snapshot(snap, &mut ctx.accounts.registry, v.panel_slot)?;
        emit!(PanelSlotCommitted { verdict: v.key(), old_slot: old, panel_slot: v.panel_slot });
        Ok(())
    }

    /// Permissionless: a Grade M verdict still PENDING LAPSE_SECS after it was posted, with no review panel drawn
    /// (too few resolvers), becomes FINAL VOID: there is no outcome to keep, so everything refunds.
    pub fn lapse_review(ctx: Context<LapseReview>) -> Result<()> {
        let t = now()?;
        let v = &mut ctx.accounts.verdict;
        require!(v.grade == grade::MOMENT && v.status == status::PENDING, ProofError::BadStatus);
        require!(t >= v.settled_at.checked_add(params::LAPSE_SECS).ok_or(ProofError::MathOverflow)?, ProofError::LapseTooEarly);
        require!(ctx.accounts.panel.data_is_empty(), ProofError::PanelDrawn);
        v.outcome = outcome::VOID;
        v.status = status::FINAL;
        release_snapshot(&ctx.accounts.snapshot, &mut ctx.accounts.registry);
        emit!(VerdictLapsed { verdict: v.key(), kind: panel_kind::REVIEW, outcome: v.outcome });
        emit_settled(v);
        Ok(())
    }

    /// Permissionless: a dispute with no panel drawn LAPSE_SECS after it opened (too few resolvers) lapses to
    /// FINAL VOID (`original_outcome` keeps the creator's outcome): nobody heard the dispute, so neither the creator
    /// nor the disputer is proven right and a subject that has not paid out refunds everyone. A call that
    /// already settled on the PROVISIONAL verdict is unaffected (calls never re-read a verdict after settle and
    /// nothing is clawed back), so its winners keep the payout. The disputer's bond goes back in full and the
    /// creator's dispute hold is released. Wave 1g: a MarketLink subject lapses to VOID too, not to
    /// `original_outcome`: a market void is now a fair 0.5 refund for every holder (onair_markets refund_void),
    /// while keeping the creator's outcome would let a wrong verdict win whenever its dispute goes unheard (a draw
    /// is permissionless and only needs MIN_PANEL drawable resolvers, so a lapse means nobody acted for 6 h).
    pub fn lapse_dispute(ctx: Context<LapseDispute>) -> Result<()> {
        let t = now()?;
        require!(ctx.accounts.verdict.status == status::DISPUTED, ProofError::BadStatus);
        let d = &ctx.accounts.dispute;
        require!(d.status == dispute_status::OPEN, ProofError::BadStatus);
        require!(t >= d.opened_at.checked_add(params::LAPSE_SECS).ok_or(ProofError::MathOverflow)?, ProofError::LapseTooEarly);
        require!(ctx.accounts.panel.data_is_empty(), ProofError::PanelDrawn);
        let bond = d.bond;
        let auth_bump = [ctx.accounts.proof_config.auth_bump];
        let auth_signer: &[&[&[u8]]] = &[&[seeds::PROOF_AUTH, &auth_bump]];
        let direct = disputer_payable(
            &ctx.accounts.disputer_token.to_account_info(),
            &ctx.accounts.payer.to_account_info(),
            &ctx.accounts.disputer.to_account_info(),
            &ctx.accounts.mint.to_account_info(),
            &ctx.accounts.system_program.to_account_info(),
            &ctx.accounts.token_program.to_account_info(),
            &ctx.accounts.associated_token_program.to_account_info(),
        )?;
        if direct {
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.key(),
                    token::Transfer {
                        from: ctx.accounts.escrow.to_account_info(),
                        to: ctx.accounts.disputer_token.to_account_info(),
                        authority: ctx.accounts.proof_auth.to_account_info(),
                    },
                    auth_signer,
                ),
                bond,
            )?;
        } else {
            ctx.accounts.dispute.refund_owed = bond;
        }
        let caller_bump = [ctx.accounts.proof_config.caller_bump];
        let caller_signer: &[&[&[u8]]] = &[&[seeds::CALLER_AUTH, &caller_bump]];
        onair_core::cpi::set_dispute_hold(
            CpiContext::new_with_signer(
                onair_core::ID,
                onair_core::cpi::accounts::DisputeHold {
                    config: ctx.accounts.core_config.to_account_info(),
                    creator: ctx.accounts.creator.to_account_info(),
                    caller_auth: ctx.accounts.proof_caller.to_account_info(),
                },
                caller_signer,
            ),
            false,
        )?;
        ctx.accounts.dispute.status = dispute_status::LAPSED;
        ctx.accounts.dispute.ruled_at = t;
        ctx.accounts.disputer_lock.open = false;
        release_snapshot(&ctx.accounts.snapshot, &mut ctx.accounts.registry);
        let v = &mut ctx.accounts.verdict;
        v.original_outcome = v.outcome;
        v.outcome = outcome::VOID;
        v.status = status::FINAL;
        emit!(VerdictLapsed { verdict: v.key(), kind: panel_kind::DISPUTE, outcome: v.outcome });
        emit_settled(v);
        Ok(())
    }

    /// A seated resolver votes YES / NO / VOID before the panel closes.
    pub fn vote(ctx: Context<Vote>, choice: u8) -> Result<()> {
        require!(valid_outcome(choice), ProofError::BadOutcome);
        let p = &mut ctx.accounts.panel;
        require!(!p.tallied, ProofError::PanelClosed);
        require!(now()? < p.closes_at, ProofError::PanelClosed);
        let voter = ctx.accounts.voter.key();
        let i = p.members.iter().position(|m| *m == voter).ok_or(ProofError::NotOnPanel)?;
        require!(p.votes[i] == 0, ProofError::AlreadyVoted);
        p.votes[i] = choice;
        emit!(VoteCast { panel: p.key(), voter, choice });
        Ok(())
    }

    /// Close a Grade M review panel: a majority of all seats sets the outcome and the verdict becomes PROVISIONAL
    /// with a fresh dispute window. Wave 1g: with no majority of all seats (seats that stay silent count against
    /// every outcome) the result is VOID, still PROVISIONAL and disputable: everyone is refunded rather than a few
    /// seats deciding, and a re-draw is not offered because a silent minority could then stall the subject forever.
    pub fn tally_panel(ctx: Context<TallyPanel>) -> Result<()> {
        let t = now()?;
        let p = &mut ctx.accounts.panel;
        require!(p.kind == panel_kind::REVIEW, ProofError::BadKind);
        require!(!p.tallied, ProofError::PanelClosed);
        let all_voted = p.votes.iter().all(|v| *v != 0);
        require!(all_voted || t >= p.closes_at, ProofError::PanelStillOpen);
        let m = majority(&p.votes);
        p.tallied = true;
        p.has_majority = m.is_some();
        p.result = m.unwrap_or(outcome::VOID);
        let window = ctx.accounts.proof_config.dispute_window;
        let v = &mut ctx.accounts.verdict;
        require!(v.status == status::PENDING, ProofError::BadStatus);
        v.outcome = p.result;
        v.original_outcome = p.result;
        v.status = status::PROVISIONAL;
        v.settled_at = t;
        v.dispute_ends_at = t.checked_add(window).ok_or(ProofError::MathOverflow)?;
        // The pot was not known when the verdict was posted PENDING, so a panel verdict always extends the floor.
        note_window(&mut ctx.accounts.floor_shard, v, false);
        emit!(PanelTallied { panel: p.key(), verdict: v.key(), result: p.result, has_majority: p.has_majority });
        emit_settled(v);
        Ok(())
    }

    /// Dispute a PROVISIONAL verdict inside its window. Bond = 10% of pot, clamped to [5, 50] units.
    /// Refused (`NotEnoughResolvers`) when fewer than MIN_PANEL resolvers could be drawn for its panel.
    pub fn open_dispute(ctx: Context<OpenDispute>, claimed_outcome: u8) -> Result<()> {
        require!(valid_outcome(claimed_outcome), ProofError::BadOutcome);
        require!(onair_core::is_not_excluded(&ctx.accounts.excluded), ProofError::WalletExcluded);
        // P1-10: a Real-mode dispute needs the eligibility pass (Play stays open: its bond and the one-open-dispute
        // lock bound the spam), so a free wallet cannot lock a SOL call.
        if ctx.accounts.verdict.mode == onair_core::constants::MODE_REAL {
            let p = ctx.accounts.disputer_profile.as_ref().ok_or(ProofError::NotEligible)?;
            require!(p.eligible, ProofError::NotEligible);
        }
        let t = now()?;
        let lock = &mut ctx.accounts.disputer_lock;
        require!(!lock.open, ProofError::DisputerBusy);
        lock.wallet = ctx.accounts.disputer.key();
        lock.open = true;
        lock.bump = ctx.bumps.disputer_lock;
        let v = &ctx.accounts.verdict;
        require!(v.status == status::PROVISIONAL, ProofError::BadStatus);
        require!(t < v.dispute_ends_at, ProofError::DisputeWindowClosed);
        require!(claimed_outcome != v.outcome, ProofError::SameOutcome);
        // The amount at stake sizes the bond. A market (MarketLink owned by onair_markets, which never delegates)
        // uses its Oracle liquidity; a Call (onair_calls, or the delegation program while on the ER) its pools, so
        // a losing caller cannot hold a call up behind the minimum bond. Any other subject needs its pot recorded.
        let is_market = *ctx.accounts.subject.owner == MARKETS_PROGRAM_ID;
        let stake = {
            let subj = &ctx.accounts.subject;
            let data = subj.try_borrow_data()?;
            let u64_at = |o: usize| data.get(o..o + 8).map(|b| u64::from_le_bytes(b.try_into().unwrap()));
            let is_call = (*subj.owner == CALLS_PROGRAM_ID || *subj.owner == DELEGATION_PROGRAM_ID)
                && data.len() >= 8
                && data[..8] == account_discriminator(b"Call");
            if *subj.owner == MARKETS_PROGRAM_ID {
                let off = params::MARKET_LINK_LP_OFFSET;
                require!(data.len() >= off + 8 && data[..8] == market_link_discriminator(), ProofError::WrongSubject);
                u64_at(off).unwrap()
            } else if is_call {
                // Wave 1g: a Call's pot is read from its own pools (raw, so it also works while the call is
                // delegated to the ER and record_call_pot cannot run there), never below a recorded pot.
                let yes = u64_at(params::CALL_YES_POOL_OFFSET).ok_or(ProofError::WrongSubject)?;
                let no = u64_at(params::CALL_NO_POOL_OFFSET).ok_or(ProofError::WrongSubject)?;
                let pot = yes.checked_add(no).ok_or(ProofError::MathOverflow)?.max(v.pot);
                // RT-A-5: a call delegated to the ER keeps its delegation-time pools (0) on the base layer until the
                // runner commits, and nothing can record its pot meanwhile. Refusing it would let the runner make
                // its own verdict undisputable by not committing, so a delegated call is disputable at the minimum
                // bond; an overturn still slashes on the pot once it is recorded (never below the bond).
                if *subj.owner != DELEGATION_PROGRAM_ID {
                    require!(pot > 0, ProofError::PotNotRecorded);
                }
                pot
            } else {
                require!(v.pot > 0, ProofError::PotNotRecorded);
                v.pot
            }
        };
        let mode = v.mode;
        let unit = ctx.accounts.proof_config.dispute_unit[mode as usize];
        let bond = dispute_bond(stake, unit).ok_or(ProofError::MathOverflow)?;
        // The stake becomes the pot (a market's liquidity, a call's pools), so an overturn slashes on the same
        // figure the bond used.
        if ctx.accounts.verdict.pot < stake {
            ctx.accounts.verdict.pot = stake;
        }
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                token::Transfer {
                    from: ctx.accounts.from.to_account_info(),
                    to: ctx.accounts.escrow.to_account_info(),
                    authority: ctx.accounts.disputer.to_account_info(),
                },
            ),
            bond,
        )?;
        let bump = [ctx.accounts.proof_config.caller_bump];
        let signer: &[&[&[u8]]] = &[&[seeds::CALLER_AUTH, &bump]];
        onair_core::cpi::set_dispute_hold(
            CpiContext::new_with_signer(
                onair_core::ID,
                onair_core::cpi::accounts::DisputeHold {
                    config: ctx.accounts.core_config.to_account_info(),
                    creator: ctx.accounts.creator.to_account_info(),
                    caller_auth: ctx.accounts.proof_caller.to_account_info(),
                },
                signer,
            ),
            true,
        )?;
        let verdict_key = ctx.accounts.verdict.key();
        let d = &mut ctx.accounts.dispute;
        d.verdict = verdict_key;
        d.disputer = ctx.accounts.disputer.key();
        d.claimed_outcome = claimed_outcome;
        d.bond = bond;
        d.mode = mode;
        d.opened_at = t;
        d.status = dispute_status::OPEN;
        d.bump = ctx.bumps.dispute;
        d.market_subject = is_market;
        let panel_slot = commit_panel_slot()?;
        ctx.accounts.verdict.status = status::DISPUTED;
        ctx.accounts.verdict.panel_slot = panel_slot;
        let snap = &mut ctx.accounts.snapshot;
        snap.verdict = verdict_key;
        snap.payer = ctx.accounts.disputer.key();
        snap.barred = [ctx.accounts.creator.authority, ctx.accounts.creator.feed_key, ctx.accounts.disputer.key()];
        snap.bump = ctx.bumps.snapshot;
        fill_snapshot(snap, &mut ctx.accounts.registry, panel_slot)?;
        // No dispute nobody can hear: with fewer than MIN_PANEL drawable resolvers it is refused and the
        // verdict follows its normal path (a lapse to VOID would otherwise be a void for the price of a bond).
        require!(snapshot_eligible(snap) >= params::MIN_PANEL as usize, ProofError::NotEnoughResolvers);
        emit!(DisputeOpened { verdict: verdict_key, disputer: d.disputer, claimed_outcome, bond, mode });
        Ok(())
    }

    /// Rule on a dispute once its panel closes. A majority of all seats against the verdict overturns it: status OVERTURNED,
    /// creator bond slashed into the dispute pool, disputer gets the bond back plus a reward from the pool: the bond
    /// (capped at the slash) for a call, whose wronged side claims the rest through onair_calls; the whole slash for a
    /// market, where nothing else would ever pay it out (wave 1h).
    /// Otherwise the verdict stands FINAL and the disputer's bond goes to the dispute pool.
    pub fn rule_dispute(ctx: Context<RuleDispute>) -> Result<()> {
        let t = now()?;
        let p = &mut ctx.accounts.panel;
        require!(p.kind == panel_kind::DISPUTE, ProofError::BadKind);
        require!(!p.tallied, ProofError::PanelClosed);
        let all_voted = p.votes.iter().all(|v| *v != 0);
        require!(all_voted || t >= p.closes_at, ProofError::PanelStillOpen);
        let v = &ctx.accounts.verdict;
        require!(v.status == status::DISPUTED, ProofError::BadStatus);
        let d = &ctx.accounts.dispute;
        require!(d.status == dispute_status::OPEN, ProofError::BadStatus);
        let m = majority(&p.votes);
        let overturn = matches!(m, Some(o) if o != v.outcome);
        p.tallied = true;
        p.has_majority = m.is_some();
        p.result = if overturn { m.unwrap() } else { v.outcome };

        let mode = d.mode;
        let bond = d.bond;
        let caller_bump = [ctx.accounts.proof_config.caller_bump];
        let caller_signer: &[&[&[u8]]] = &[&[seeds::CALLER_AUTH, &caller_bump]];
        let auth_bump = [ctx.accounts.proof_config.auth_bump];
        let auth_signer: &[&[&[u8]]] = &[&[seeds::PROOF_AUTH, &auth_bump]];
        let tp = ctx.accounts.token_program.key();

        let (slashed, reward) = if overturn {
            let bond_now = ctx.accounts.creator.bond[mode as usize];
            // v.pot is the stake the bond was sized on (a call's recorded pot, a market's liquidity).
            let slash = bond_now.min(v.pot.max(bond));
            onair_core::cpi::slash_bond(
                CpiContext::new_with_signer(
                    onair_core::ID,
                    onair_core::cpi::accounts::SlashBond {
                        config: ctx.accounts.core_config.to_account_info(),
                        creator: ctx.accounts.creator.to_account_info(),
                        caller_auth: ctx.accounts.proof_caller.to_account_info(),
                        vault_auth: ctx.accounts.core_vault_auth.to_account_info(),
                        bond_vault: ctx.accounts.bond_vault.to_account_info(),
                        dispute_pool: ctx.accounts.dispute_pool.to_account_info(),
                        token_program: ctx.accounts.token_program.to_account_info(),
                    },
                    caller_signer,
                ),
                mode,
                slash,
            )?;
            // Bond back to the disputer, or parked in the escrow for a pull-claim when their token account cannot take
            // it (RT-A-1: a ruling never depends on an account the disputer controls).
            let direct = disputer_payable(
                &ctx.accounts.disputer_token.to_account_info(),
                &ctx.accounts.payer.to_account_info(),
                &ctx.accounts.disputer.to_account_info(),
                &ctx.accounts.mint.to_account_info(),
                &ctx.accounts.system_program.to_account_info(),
                &ctx.accounts.token_program.to_account_info(),
                &ctx.accounts.associated_token_program.to_account_info(),
            )?;
            if direct {
                token::transfer(
                    CpiContext::new_with_signer(
                        tp,
                        token::Transfer {
                            from: ctx.accounts.escrow.to_account_info(),
                            to: ctx.accounts.disputer_token.to_account_info(),
                            authority: ctx.accounts.proof_auth.to_account_info(),
                        },
                        auth_signer,
                    ),
                    bond,
                )?;
            }
            // Reward from the dispute pool: the bond (capped at the slash) when the rest is claimed by the wronged side
            // (calls), the whole slash for a market, so none of it is stranded in the pool.
            let reward = if ctx.accounts.dispute.market_subject { slash } else { bond.min(slash) };
            let dest = if direct { ctx.accounts.disputer_token.to_account_info() } else { ctx.accounts.escrow.to_account_info() };
            if !direct {
                ctx.accounts.dispute.refund_owed = bond.checked_add(reward).ok_or(ProofError::MathOverflow)?;
            }
            if reward > 0 {
                onair_core::cpi::dispute_payout(
                    CpiContext::new_with_signer(
                        onair_core::ID,
                        onair_core::cpi::accounts::DisputePayout {
                            config: ctx.accounts.core_config.to_account_info(),
                            caller_auth: ctx.accounts.proof_caller.to_account_info(),
                            vault_auth: ctx.accounts.core_vault_auth.to_account_info(),
                            dispute_pool: ctx.accounts.dispute_pool.to_account_info(),
                            to: dest,
                            token_program: ctx.accounts.token_program.to_account_info(),
                        },
                        caller_signer,
                    ),
                    mode,
                    reward,
                )?;
            }
            (slash, reward)
        } else {
            // Upheld: the bond funds the dispute pool, where core counts it as forfeited (sweepable by the admin).
            token::transfer(
                CpiContext::new_with_signer(
                    tp,
                    token::Transfer {
                        from: ctx.accounts.escrow.to_account_info(),
                        to: ctx.accounts.dispute_pool.to_account_info(),
                        authority: ctx.accounts.proof_auth.to_account_info(),
                    },
                    auth_signer,
                ),
                bond,
            )?;
            onair_core::cpi::record_forfeit(
                CpiContext::new_with_signer(
                    onair_core::ID,
                    onair_core::cpi::accounts::RecordForfeit {
                        config: ctx.accounts.core_config.to_account_info(),
                        caller_auth: ctx.accounts.proof_caller.to_account_info(),
                    },
                    caller_signer,
                ),
                mode,
                bond,
            )?;
            (0, 0)
        };

        onair_core::cpi::set_dispute_hold(
            CpiContext::new_with_signer(
                onair_core::ID,
                onair_core::cpi::accounts::DisputeHold {
                    config: ctx.accounts.core_config.to_account_info(),
                    creator: ctx.accounts.creator.to_account_info(),
                    caller_auth: ctx.accounts.proof_caller.to_account_info(),
                },
                caller_signer,
            ),
            false,
        )?;

        ctx.accounts.disputer_lock.open = false;
        let d = &mut ctx.accounts.dispute;
        d.status = if overturn { dispute_status::OVERTURNED } else { dispute_status::UPHELD };
        d.slashed = slashed;
        d.reward = reward;
        d.ruled_at = t;
        let v = &mut ctx.accounts.verdict;
        if overturn {
            v.original_outcome = v.outcome;
            v.outcome = p.result;
            v.status = status::OVERTURNED;
        } else {
            v.status = status::FINAL;
        }
        emit!(DisputeRuled {
            verdict: v.key(),
            overturned: overturn,
            outcome: v.outcome,
            original_outcome: v.original_outcome,
            slashed,
            reward,
        });
        emit_settled(v);
        Ok(())
    }

    /// After a panel is tallied, settle one seat: correct vote +rep; wrong vote -5% stake and -rep;
    /// missed vote -1% stake and -rep. With no majority only missed votes are penalized.
    pub fn settle_seat(ctx: Context<SettleSeat>) -> Result<()> {
        let p = &mut ctx.accounts.panel;
        require!(p.tallied, ProofError::PanelStillOpen);
        let wallet = ctx.accounts.resolver.wallet;
        let i = p.members.iter().position(|m| *m == wallet).ok_or(ProofError::NotOnPanel)?;
        require!(p.settled_mask & (1u16 << i) == 0, ProofError::SeatSettled);
        p.settled_mask |= 1u16 << i;
        let vote = p.votes[i];
        let r = &mut ctx.accounts.resolver;
        let (penalty_bps, rep_delta) = if vote == 0 {
            r.votes_missed += 1;
            (params::MISSED_PENALTY_BPS, params::REP_MISSED)
        } else if !p.has_majority {
            (0, 0)
        } else if vote == p.result {
            r.votes_correct += 1;
            (0, params::REP_CORRECT)
        } else {
            r.votes_wrong += 1;
            (params::WRONG_PENALTY_BPS, params::REP_WRONG)
        };
        let penalty = ((r.stake as u128) * penalty_bps as u128 / 10_000) as u64;
        r.stake -= penalty;
        let mode = p.mode;
        let cfg = &mut ctx.accounts.proof_config;
        if mode == 1 {
            cfg.penalty_pool_real = cfg.penalty_pool_real.checked_add(penalty).ok_or(ProofError::MathOverflow)?;
        } else {
            cfg.penalty_pool = cfg.penalty_pool.checked_add(penalty).ok_or(ProofError::MathOverflow)?;
        }

        if rep_delta != 0 {
            let bump = [cfg.caller_bump];
            let signer: &[&[&[u8]]] = &[&[seeds::CALLER_AUTH, &bump]];
            onair_core::cpi::update_reputation(
                CpiContext::new_with_signer(
                    onair_core::ID,
                    onair_core::cpi::accounts::UpdateReputation {
                        authority: ctx.accounts.proof_caller.to_account_info(),
                        config: ctx.accounts.core_config.to_account_info(),
                        profile: ctx.accounts.profile.to_account_info(),
                    },
                    signer,
                ),
                rep_delta,
            )?;
            ctx.accounts.profile.reload()?;
        }
        let rep = ctx.accounts.profile.rep;
        let stake = ctx.accounts.resolver.stake;
        let reg = &mut ctx.accounts.registry;
        reg.total_stake = reg.total_stake.saturating_sub(penalty);
        if let Some(e) = reg.entries.iter_mut().find(|e| e.wallet == wallet) {
            e.open_seats = e.open_seats.saturating_sub(1);
            e.weight = resolver_weight_mode(mode, stake, rep);
        }
        emit!(SeatSettled { panel: p.key(), wallet, vote, penalty, rep_delta, rep });
        Ok(())
    }

    /// P1-11: permissionless. Closes a FINAL or OVERTURNED verdict `CLAIM_GRACE_SECS` after it settled and returns the
    /// rent to whoever paid it (the settler), so a settler is not out of pocket for ever. Refused while a dispute account
    /// still exists (close it first), and while the subject could still take a verdict (a call that is not yet SETTLED or
    /// VOIDED, a market): once the subject is gone or finished nothing can write a new verdict on it.
    pub fn close_verdict(ctx: Context<CloseVerdict>) -> Result<()> {
        let v = &ctx.accounts.verdict;
        require!(matches!(v.status, status::FINAL | status::OVERTURNED), ProofError::NotClosable);
        require!(now()? >= v.settled_at.saturating_add(params::CLAIM_GRACE_SECS), ProofError::NotClosable);
        require!(ctx.accounts.dispute.data_is_empty() && *ctx.accounts.dispute.owner != crate::ID, ProofError::NotClosable);
        let s = &ctx.accounts.subject;
        let gone = *s.owner == anchor_lang::system_program::ID && s.data_is_empty();
        let finished_call = (*s.owner == CALLS_PROGRAM_ID || *s.owner == DELEGATION_PROGRAM_ID) && {
            let d = s.try_borrow_data()?;
            d.len() > params::CALL_PHASE_OFFSET
                && d[..8] == account_discriminator(b"Call")
                && d[params::CALL_PHASE_OFFSET] >= 2
        };
        require!(gone || finished_call, ProofError::SubjectStillLive);
        emit!(ProofAccountClosed { account: v.key(), kind: 0, rent_to: v.rent_payer });
        Ok(())
    }

    /// P1-11: permissionless. Closes a tallied panel whose every seat is settled, once its verdict is FINAL or OVERTURNED
    /// and `CLAIM_GRACE_SECS` passed since the panel closed; the rent goes back to whoever drew it.
    pub fn close_panel(ctx: Context<ClosePanel>) -> Result<()> {
        let p = &ctx.accounts.panel;
        require!(matches!(ctx.accounts.verdict.status, status::FINAL | status::OVERTURNED), ProofError::NotClosable);
        require!(p.tallied, ProofError::NotClosable);
        let full: u16 = if p.members.len() >= 16 { u16::MAX } else { (1u16 << p.members.len()) - 1 };
        require!(p.settled_mask & full == full, ProofError::NotClosable);
        require!(now()? >= p.closes_at.saturating_add(params::CLAIM_GRACE_SECS), ProofError::NotClosable);
        emit!(ProofAccountClosed { account: p.key(), kind: 1, rent_to: p.rent_payer });
        Ok(())
    }

    /// P1-11: permissionless. Closes a ruled or lapsed dispute `DISPUTE_CLOSE_GRACE_SECS` (120 days) after it was ruled (the
    /// wronged side's claims on onair_calls read it until then) once the disputer has pulled any parked refund; the rent goes
    /// back to the disputer, who paid it.
    pub fn close_dispute(ctx: Context<CloseDispute>) -> Result<()> {
        let d = &ctx.accounts.dispute;
        require!(d.status != dispute_status::OPEN, ProofError::NotClosable);
        require!(d.refund_owed == 0, ProofError::NotClosable);
        require!(
            d.ruled_at != 0 && now()? >= d.ruled_at.saturating_add(params::DISPUTE_CLOSE_GRACE_SECS),
            ProofError::NotClosable
        );
        emit!(ProofAccountClosed { account: d.key(), kind: 2, rent_to: d.disputer });
        Ok(())
    }

    /// After the dispute window, a PROVISIONAL verdict becomes FINAL. Anyone may call.
    pub fn finalize(ctx: Context<Finalize>) -> Result<()> {
        let v = &mut ctx.accounts.verdict;
        require!(v.status == status::PROVISIONAL, ProofError::BadStatus);
        require!(now()? >= v.dispute_ends_at, ProofError::DisputeWindowOpen);
        v.status = status::FINAL;
        emit!(VerdictFinalized { verdict_subject: v.subject, outcome: v.outcome });
        Ok(())
    }
}

pub fn resolver_weight(stake: u64, rep: u32) -> u64 {
    (stake / onair_core::constants::PTS_UNIT).saturating_mul(rep.max(1) as u64)
}

/// Draw weight of a resolver staked in `mode`: whole stake units (a point in Play, 0.01 SOL in Real) x max(rep, 1).
pub fn resolver_weight_mode(mode: u8, stake: u64, rep: u32) -> u64 {
    let unit = if mode == 1 { params::REAL_WEIGHT_UNIT } else { onair_core::constants::PTS_UNIT };
    (stake / unit).saturating_mul(rep.max(1) as u64)
}

// ---------------------------------------------------------------- accounts

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(
        seeds = [onair_core::seeds::CONFIG], seeds::program = onair_core::ID, bump = core_config.bump,
        constraint = core_config.admin == admin.key() @ ProofError::Unauthorized,
    )]
    pub core_config: Box<Account<'info, CoreConfig>>,
    #[account(init, payer = admin, space = 8 + ProofConfig::INIT_SPACE, seeds = [seeds::PROOF_CONFIG], bump)]
    pub proof_config: Box<Account<'info, ProofConfig>>,
    #[account(init, payer = admin, space = 8 + ResolverRegistry::INIT_SPACE, seeds = [seeds::REGISTRY], bump)]
    pub registry: Box<Account<'info, ResolverRegistry>>,
    /// CHECK: PDA owner of the stake vault and escrows.
    #[account(seeds = [seeds::PROOF_AUTH], bump)]
    pub proof_auth: UncheckedAccount<'info>,
    #[account(address = core_config.pts_mint)]
    pub pts_mint: Box<Account<'info, Mint>>,
    #[account(
        init, payer = admin, seeds = [seeds::STAKE_VAULT], bump,
        token::mint = pts_mint, token::authority = proof_auth,
    )]
    pub stake_vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(mode: u8)]
pub struct InitEscrow<'info> {
    #[account(mut, address = proof_config.admin @ ProofError::Unauthorized)]
    pub admin: Signer<'info>,
    #[account(seeds = [seeds::PROOF_CONFIG], bump = proof_config.bump)]
    pub proof_config: Account<'info, ProofConfig>,
    #[account(seeds = [onair_core::seeds::CONFIG], seeds::program = onair_core::ID, bump = core_config.bump)]
    pub core_config: Box<Account<'info, CoreConfig>>,
    #[account(constraint = Some(mint.key()) == core_config.mint_for(mode) @ ProofError::BadMode)]
    pub mint: Account<'info, Mint>,
    /// CHECK: PDA owner.
    #[account(seeds = [seeds::PROOF_AUTH], bump = proof_config.auth_bump)]
    pub proof_auth: UncheckedAccount<'info>,
    #[account(
        init, payer = admin, seeds = [seeds::ESCROW, &[mode]], bump,
        token::mint = mint, token::authority = proof_auth,
    )]
    pub escrow: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// P1-01: the Real-mode resolver pool: its registry (mode 1) and the wSOL stake vault.
#[derive(Accounts)]
pub struct InitRealPool<'info> {
    #[account(mut, address = proof_config.admin @ ProofError::Unauthorized)]
    pub admin: Signer<'info>,
    #[account(seeds = [seeds::PROOF_CONFIG], bump = proof_config.bump)]
    pub proof_config: Box<Account<'info, ProofConfig>>,
    #[account(address = onair_core::constants::NATIVE_MINT @ ProofError::BadMode)]
    pub mint: Box<Account<'info, Mint>>,
    /// CHECK: PDA owner of the stake vaults and escrows.
    #[account(seeds = [seeds::PROOF_AUTH], bump = proof_config.auth_bump)]
    pub proof_auth: UncheckedAccount<'info>,
    #[account(init, payer = admin, space = 8 + ResolverRegistry::INIT_SPACE, seeds = [seeds::REGISTRY_REAL], bump)]
    pub registry: Box<Account<'info, ResolverRegistry>>,
    #[account(
        init, payer = admin, seeds = [seeds::STAKE_VAULT_REAL], bump,
        token::mint = mint, token::authority = proof_auth,
    )]
    pub stake_vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdateParams<'info> {
    #[account(address = proof_config.admin @ ProofError::Unauthorized)]
    pub admin: Signer<'info>,
    #[account(mut, seeds = [seeds::PROOF_CONFIG], bump = proof_config.bump)]
    pub proof_config: Account<'info, ProofConfig>,
    #[account(seeds = [onair_core::seeds::CONFIG], seeds::program = onair_core::ID, bump = core_config.bump)]
    pub core_config: Box<Account<'info, CoreConfig>>,
}

#[derive(Accounts)]
pub struct SweepPenaltyPool<'info> {
    #[account(address = proof_config.admin @ ProofError::Unauthorized)]
    pub admin: Signer<'info>,
    #[account(mut, seeds = [seeds::PROOF_CONFIG], bump = proof_config.bump)]
    pub proof_config: Box<Account<'info, ProofConfig>>,
    #[account(mut, seeds = [seeds::STAKE_VAULT], bump)]
    pub stake_vault: Box<Account<'info, TokenAccount>>,
    /// CHECK: PDA owner of the stake vault.
    #[account(seeds = [seeds::PROOF_AUTH], bump = proof_config.auth_bump)]
    pub proof_auth: UncheckedAccount<'info>,
    /// The treasury token account that receives the swept penalties (PTS).
    #[account(mut, token::mint = proof_config.pts_mint)]
    pub to: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct SweepPenaltyPoolReal<'info> {
    #[account(address = proof_config.admin @ ProofError::Unauthorized)]
    pub admin: Signer<'info>,
    #[account(mut, seeds = [seeds::PROOF_CONFIG], bump = proof_config.bump)]
    pub proof_config: Box<Account<'info, ProofConfig>>,
    #[account(mut, seeds = [seeds::STAKE_VAULT_REAL], bump)]
    pub stake_vault: Box<Account<'info, TokenAccount>>,
    /// CHECK: PDA owner of the stake vaults.
    #[account(seeds = [seeds::PROOF_AUTH], bump = proof_config.auth_bump)]
    pub proof_auth: UncheckedAccount<'info>,
    /// The treasury token account that receives the swept penalties (wSOL).
    #[account(mut, token::mint = stake_vault.mint)]
    pub to: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
#[instruction(subject: Pubkey)]
pub struct CommitFrames<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(address = creator.feed_key @ ProofError::NotFeedKey)]
    pub feed: Signer<'info>,
    pub creator: Box<Account<'info, Creator>>,
    #[account(init_if_needed, payer = payer, space = 8 + FrameRoot::INIT_SPACE, seeds = [seeds::FRAMES, creator.key().as_ref(), subject.as_ref()], bump)]
    pub frames: Account<'info, FrameRoot>,
    /// CHECK: the verdict PDA of this creator and subject; a root is frozen once a verdict exists on it.
    #[account(seeds = [seeds::VERDICT, creator.key().as_ref(), subject.as_ref()], bump)]
    pub verdict: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(subject: Pubkey, kind: u8)]
pub struct CommitQuestions<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(constraint = signer.key() == creator.feed_key || signer.key() == creator.authority @ ProofError::NotFeedKey)]
    pub signer: Signer<'info>,
    pub creator: Box<Account<'info, Creator>>,
    #[account(
        init, payer = payer, space = 8 + Commitment::INIT_SPACE,
        seeds = [seeds::COMMIT, creator.key().as_ref(), subject.as_ref(), &[kind]], bump,
    )]
    pub commitment: Box<Account<'info, Commitment>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(subject: Pubkey)]
pub struct Reveal<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(constraint = signer.key() == creator.feed_key || signer.key() == creator.authority @ ProofError::NotFeedKey)]
    pub signer: Signer<'info>,
    #[account(seeds = [seeds::PROOF_CONFIG], bump = proof_config.bump)]
    pub proof_config: Box<Account<'info, ProofConfig>>,
    /// P1-09: this subject's dispute-floor shard (created by the first verdict that hits it).
    #[account(
        init_if_needed, payer = payer, space = 8 + DisputeFloorShard::INIT_SPACE,
        seeds = [seeds::FLOOR, &[floor_shard_index(&subject)]], bump,
    )]
    pub floor_shard: Box<Account<'info, DisputeFloorShard>>,
    pub creator: Box<Account<'info, Creator>>,
    #[account(
        mut, seeds = [seeds::COMMIT, creator.key().as_ref(), subject.as_ref(), &[commit_kind::QUESTION]], bump = commitment.bump,
        constraint = commitment.creator == creator.key() @ ProofError::WrongCreator,
    )]
    pub commitment: Box<Account<'info, Commitment>>,
    #[account(init, payer = payer, space = 8 + Verdict::INIT_SPACE, seeds = [seeds::VERDICT, creator.key().as_ref(), subject.as_ref()], bump)]
    pub verdict: Box<Account<'info, Verdict>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(subject: Pubkey)]
pub struct RevealWindow<'info> {
    #[account(address = creator.feed_key @ ProofError::NotFeedKey)]
    pub feed: Signer<'info>,
    #[account(constraint = creator.is_house @ ProofError::HouseOnly)]
    pub creator: Box<Account<'info, Creator>>,
    #[account(
        mut, seeds = [seeds::COMMIT, creator.key().as_ref(), subject.as_ref(), &[commit_kind::WINDOW]], bump = commitment.bump,
        constraint = commitment.creator == creator.key() @ ProofError::WrongCreator,
    )]
    pub commitment: Box<Account<'info, Commitment>>,
}

#[derive(Accounts)]
#[instruction(subject: Pubkey)]
pub struct SettleFeed<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [seeds::PROOF_CONFIG], bump = proof_config.bump)]
    pub proof_config: Box<Account<'info, ProofConfig>>,
    /// P1-09: this subject's dispute-floor shard (created by the first verdict that hits it).
    #[account(
        init_if_needed, payer = payer, space = 8 + DisputeFloorShard::INIT_SPACE,
        seeds = [seeds::FLOOR, &[floor_shard_index(&subject)]], bump,
    )]
    pub floor_shard: Box<Account<'info, DisputeFloorShard>>,
    pub creator: Box<Account<'info, Creator>>,
    #[account(init, payer = payer, space = 8 + Verdict::INIT_SPACE, seeds = [seeds::VERDICT, creator.key().as_ref(), subject.as_ref()], bump)]
    pub verdict: Box<Account<'info, Verdict>>,
    /// Grade R only: the revealed window commitment for this subject.
    #[account(seeds = [seeds::COMMIT, creator.key().as_ref(), subject.as_ref(), &[commit_kind::WINDOW]], bump = window.bump)]
    pub window: Option<Box<Account<'info, Commitment>>>,
    /// CHECK: the instructions sysvar (address checked).
    #[account(address = ix_sysvar::ID @ ProofError::BadInstructionsSysvar)]
    pub instructions: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(subject: Pubkey, mode: u8)]
pub struct PostAiVerdict<'info> {
    #[account(mut, address = proof_config.verdict_key @ ProofError::NotVerdictKey)]
    pub verdict_key: Signer<'info>,
    #[account(seeds = [seeds::PROOF_CONFIG], bump = proof_config.bump)]
    pub proof_config: Box<Account<'info, ProofConfig>>,
    /// P1-09: this subject's dispute-floor shard (created by the first verdict that hits it).
    #[account(
        init_if_needed, payer = verdict_key, space = 8 + DisputeFloorShard::INIT_SPACE,
        seeds = [seeds::FLOOR, &[floor_shard_index(&subject)]], bump,
    )]
    pub floor_shard: Box<Account<'info, DisputeFloorShard>>,
    pub creator: Box<Account<'info, Creator>>,
    #[account(init, payer = verdict_key, space = 8 + Verdict::INIT_SPACE, seeds = [seeds::VERDICT, creator.key().as_ref(), subject.as_ref()], bump)]
    pub verdict: Box<Account<'info, Verdict>>,
    pub system_program: Program<'info, System>,
    /// Writable: a PENDING verdict's snapshot locks the drawable resolvers until the draw (or lapse). The registry of
    /// the verdict's mode (P1-01: Real verdicts are heard by the Real pool).
    #[account(mut, seeds = [registry_seed(mode)], bump = registry.bump)]
    pub registry: Box<Account<'info, ResolverRegistry>>,
    /// Needed exactly when the verdict goes PENDING (not on the fast path).
    #[account(init, payer = verdict_key, space = 8 + DrawSnapshot::INIT_SPACE, seeds = [seeds::SNAPSHOT, verdict.key().as_ref()], bump)]
    pub snapshot: Option<Box<Account<'info, DrawSnapshot>>>,
}

#[derive(Accounts)]
pub struct RecordPot<'info> {
    /// onair_calls' CALLER_AUTH PDA.
    pub caller_auth: Signer<'info>,
    #[account(seeds = [onair_core::seeds::CONFIG], seeds::program = onair_core::ID, bump = core_config.bump)]
    pub core_config: Box<Account<'info, CoreConfig>>,
    #[account(mut, seeds = [seeds::VERDICT, verdict.creator.as_ref(), verdict.subject.as_ref()], bump = verdict.bump)]
    pub verdict: Box<Account<'info, Verdict>>,
}

#[derive(Accounts)]
pub struct StakeResolver<'info> {
    #[account(mut)]
    pub wallet: Signer<'info>,
    #[account(seeds = [seeds::PROOF_CONFIG], bump = proof_config.bump)]
    pub proof_config: Box<Account<'info, ProofConfig>>,
    #[account(
        seeds = [onair_core::seeds::PROFILE, wallet.key().as_ref()], seeds::program = onair_core::ID,
        bump = profile.bump,
    )]
    pub profile: Box<Account<'info, Profile>>,
    /// CHECK: the wallet's onair_core Excluded PDA; must be empty.
    #[account(seeds = [onair_core::seeds::EXCLUDED, wallet.key().as_ref()], seeds::program = onair_core::ID, bump)]
    pub excluded: UncheckedAccount<'info>,
    #[account(init, payer = wallet, space = 8 + Resolver::INIT_SPACE, seeds = [seeds::RESOLVER, wallet.key().as_ref()], bump)]
    pub resolver: Box<Account<'info, Resolver>>,
    #[account(mut, seeds = [seeds::REGISTRY], bump = registry.bump)]
    pub registry: Box<Account<'info, ResolverRegistry>>,
    #[account(mut, token::mint = proof_config.pts_mint, token::authority = wallet)]
    pub from: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [seeds::STAKE_VAULT], bump)]
    pub stake_vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

/// P1-01: stake into the Real-mode resolver pool (wSOL).
#[derive(Accounts)]
pub struct StakeResolverReal<'info> {
    #[account(mut)]
    pub wallet: Signer<'info>,
    #[account(seeds = [seeds::PROOF_CONFIG], bump = proof_config.bump)]
    pub proof_config: Box<Account<'info, ProofConfig>>,
    #[account(
        seeds = [onair_core::seeds::PROFILE, wallet.key().as_ref()], seeds::program = onair_core::ID,
        bump = profile.bump,
    )]
    pub profile: Box<Account<'info, Profile>>,
    /// CHECK: the wallet's onair_core Excluded PDA; must be empty.
    #[account(seeds = [onair_core::seeds::EXCLUDED, wallet.key().as_ref()], seeds::program = onair_core::ID, bump)]
    pub excluded: UncheckedAccount<'info>,
    #[account(init, payer = wallet, space = 8 + Resolver::INIT_SPACE, seeds = [seeds::RESOLVER_REAL, wallet.key().as_ref()], bump)]
    pub resolver: Box<Account<'info, Resolver>>,
    #[account(mut, seeds = [seeds::REGISTRY_REAL], bump = registry.bump)]
    pub registry: Box<Account<'info, ResolverRegistry>>,
    #[account(mut, token::mint = onair_core::constants::NATIVE_MINT, token::authority = wallet)]
    pub from: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [seeds::STAKE_VAULT_REAL], bump)]
    pub stake_vault: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RequestUnstakeResolver<'info> {
    pub wallet: Signer<'info>,
    #[account(mut, seeds = [resolver_seed(resolver.mode), wallet.key().as_ref()], bump = resolver.bump, has_one = wallet @ ProofError::NotResolver)]
    pub resolver: Box<Account<'info, Resolver>>,
}

#[derive(Accounts)]
pub struct ClaimDisputeRefund<'info> {
    #[account(mut)]
    pub disputer: Signer<'info>,
    #[account(seeds = [seeds::PROOF_CONFIG], bump = proof_config.bump)]
    pub proof_config: Box<Account<'info, ProofConfig>>,
    #[account(mut, seeds = [seeds::DISPUTE, dispute.verdict.as_ref()], bump = dispute.bump, has_one = disputer @ ProofError::Unauthorized)]
    pub dispute: Box<Account<'info, Dispute>>,
    #[account(mut, seeds = [seeds::ESCROW, &[dispute.mode]], bump)]
    pub escrow: Box<Account<'info, TokenAccount>>,
    /// CHECK: PDA owner of escrows.
    #[account(seeds = [seeds::PROOF_AUTH], bump = proof_config.auth_bump)]
    pub proof_auth: UncheckedAccount<'info>,
    #[account(mut, constraint = to.mint == escrow.mint @ ProofError::BadMode)]
    pub to: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct UnstakeResolver<'info> {
    #[account(mut)]
    pub wallet: Signer<'info>,
    #[account(seeds = [seeds::PROOF_CONFIG], bump = proof_config.bump)]
    pub proof_config: Box<Account<'info, ProofConfig>>,
    #[account(
        mut, close = wallet, seeds = [resolver_seed(resolver.mode), wallet.key().as_ref()], bump = resolver.bump,
        has_one = wallet @ ProofError::NotResolver,
    )]
    pub resolver: Box<Account<'info, Resolver>>,
    #[account(mut, seeds = [registry_seed(resolver.mode)], bump = registry.bump)]
    pub registry: Box<Account<'info, ResolverRegistry>>,
    /// A token account of the pool's mint (PTS for Play, wSOL for Real).
    #[account(mut, token::mint = stake_vault.mint)]
    pub to: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [stake_vault_seed(resolver.mode)], bump)]
    pub stake_vault: Box<Account<'info, TokenAccount>>,
    /// CHECK: PDA owner of the stake vault.
    #[account(seeds = [seeds::PROOF_AUTH], bump = proof_config.auth_bump)]
    pub proof_auth: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
#[instruction(kind: u8)]
pub struct DrawPanel<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [seeds::PROOF_CONFIG], bump = proof_config.bump)]
    pub proof_config: Box<Account<'info, ProofConfig>>,
    #[account(seeds = [seeds::VERDICT, verdict.creator.as_ref(), verdict.subject.as_ref()], bump = verdict.bump)]
    pub verdict: Box<Account<'info, Verdict>>,
    #[account(address = verdict.creator @ ProofError::WrongCreator)]
    pub creator: Box<Account<'info, Creator>>,
    #[account(mut, seeds = [registry_seed(verdict.mode)], bump = registry.bump)]
    pub registry: Box<Account<'info, ResolverRegistry>>,
    #[account(seeds = [seeds::DISPUTE, verdict.key().as_ref()], bump = dispute.bump)]
    pub dispute: Option<Box<Account<'info, Dispute>>>,
    #[account(
        init, payer = payer, space = 8 + Panel::INIT_SPACE,
        seeds = [seeds::PANEL, verdict.key().as_ref(), &[kind]], bump,
    )]
    pub panel: Box<Account<'info, Panel>>,
    pub system_program: Program<'info, System>,
    /// CHECK: the SlotHashes sysvar (address checked; read raw, it is too large to deserialize).
    #[account(address = SLOT_HASHES_ID @ ProofError::BadSlotHashes)]
    pub slot_hashes: UncheckedAccount<'info>,
    #[account(mut, seeds = [seeds::SNAPSHOT, verdict.key().as_ref()], bump = snapshot.bump, close = snapshot_payer)]
    pub snapshot: Box<Account<'info, DrawSnapshot>>,
    /// CHECK: receives the snapshot's rent; must be who paid for it.
    #[account(mut, address = snapshot.payer @ ProofError::BadSnapshot)]
    pub snapshot_payer: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct LapseReview<'info> {
    #[account(mut, seeds = [seeds::VERDICT, verdict.creator.as_ref(), verdict.subject.as_ref()], bump = verdict.bump)]
    pub verdict: Box<Account<'info, Verdict>>,
    /// CHECK: the review Panel PDA; must still be empty (no panel drawn).
    #[account(seeds = [seeds::PANEL, verdict.key().as_ref(), &[panel_kind::REVIEW]], bump)]
    pub panel: UncheckedAccount<'info>,
    #[account(mut, seeds = [seeds::SNAPSHOT, verdict.key().as_ref()], bump = snapshot.bump, close = snapshot_payer)]
    pub snapshot: Box<Account<'info, DrawSnapshot>>,
    /// CHECK: receives the snapshot's rent; must be who paid for it.
    #[account(mut, address = snapshot.payer @ ProofError::BadSnapshot)]
    pub snapshot_payer: UncheckedAccount<'info>,
    /// Releases the snapshot's pending-draw locks.
    #[account(mut, seeds = [registry_seed(verdict.mode)], bump = registry.bump)]
    pub registry: Box<Account<'info, ResolverRegistry>>,
}

#[derive(Accounts)]
pub struct LapseDispute<'info> {
    #[account(seeds = [seeds::PROOF_CONFIG], bump = proof_config.bump)]
    pub proof_config: Box<Account<'info, ProofConfig>>,
    #[account(mut, seeds = [seeds::VERDICT, verdict.creator.as_ref(), verdict.subject.as_ref()], bump = verdict.bump)]
    pub verdict: Box<Account<'info, Verdict>>,
    #[account(mut, seeds = [seeds::DISPUTE, verdict.key().as_ref()], bump = dispute.bump)]
    pub dispute: Box<Account<'info, Dispute>>,
    /// CHECK: the dispute Panel PDA; must still be empty (no panel drawn).
    #[account(seeds = [seeds::PANEL, verdict.key().as_ref(), &[panel_kind::DISPUTE]], bump)]
    pub panel: UncheckedAccount<'info>,
    #[account(mut, seeds = [seeds::SNAPSHOT, verdict.key().as_ref()], bump = snapshot.bump, close = snapshot_payer)]
    pub snapshot: Box<Account<'info, DrawSnapshot>>,
    /// CHECK: receives the snapshot's rent; must be who paid for it.
    #[account(mut, address = snapshot.payer @ ProofError::BadSnapshot)]
    pub snapshot_payer: UncheckedAccount<'info>,
    #[account(seeds = [onair_core::seeds::CONFIG], seeds::program = onair_core::ID, bump = core_config.bump)]
    pub core_config: Box<Account<'info, CoreConfig>>,
    #[account(mut, address = verdict.creator @ ProofError::WrongCreator)]
    pub creator: Box<Account<'info, Creator>>,
    /// CHECK: this program's CALLER_AUTH PDA.
    #[account(seeds = [seeds::CALLER_AUTH], bump = proof_config.caller_bump)]
    pub proof_caller: UncheckedAccount<'info>,
    /// CHECK: PDA owner of escrows.
    #[account(seeds = [seeds::PROOF_AUTH], bump = proof_config.auth_bump)]
    pub proof_auth: UncheckedAccount<'info>,
    #[account(mut, seeds = [seeds::ESCROW, &[dispute.mode]], bump)]
    pub escrow: Box<Account<'info, TokenAccount>>,
    /// The disputer's associated token account for the mode's mint. Created here when it does not exist (paid by
    /// `payer`), so a disputer who closed their token accounts cannot freeze their own dispute (audit r2).
    /// CHECK: the disputer's associated token account address. Not deserialised by Anchor: when it is missing it is
    /// created, when it is re-owned or frozen the money is parked for `claim_dispute_refund`, so the ruling
    /// cannot be frozen by the disputer (RT-A-1).
    #[account(
        mut,
        address = anchor_spl::associated_token::get_associated_token_address_with_program_id(
            &disputer.key(), &mint.key(), &token_program.key(),
        ) @ ProofError::Unauthorized
    )]
    pub disputer_token: UncheckedAccount<'info>,
    #[account(address = escrow.mint @ ProofError::Unauthorized)]
    pub mint: Box<Account<'info, Mint>>,
    /// CHECK: the disputer's wallet (only the owner of the associated token account).
    #[account(address = dispute.disputer @ ProofError::Unauthorized)]
    pub disputer: UncheckedAccount<'info>,
    /// Whoever cranks; pays the disputer's token account rent when it has to be created.
    #[account(mut)]
    pub payer: Signer<'info>,
    pub associated_token_program: Program<'info, anchor_spl::associated_token::AssociatedToken>,
    pub system_program: Program<'info, System>,
    pub core_program: Program<'info, OnairCore>,
    pub token_program: Program<'info, Token>,
    /// Releases the snapshot's pending-draw locks.
    #[account(mut, seeds = [registry_seed(verdict.mode)], bump = registry.bump)]
    pub registry: Box<Account<'info, ResolverRegistry>>,
    #[account(mut, seeds = [seeds::DISPUTER_LOCK, dispute.disputer.as_ref()], bump = disputer_lock.bump)]
    pub disputer_lock: Box<Account<'info, DisputerLock>>,
}

#[derive(Accounts)]
pub struct RecommitPanelSlot<'info> {
    #[account(mut, seeds = [seeds::VERDICT, verdict.creator.as_ref(), verdict.subject.as_ref()], bump = verdict.bump)]
    pub verdict: Box<Account<'info, Verdict>>,
    /// CHECK: the SlotHashes sysvar (address checked).
    #[account(address = SLOT_HASHES_ID @ ProofError::BadSlotHashes)]
    pub slot_hashes: UncheckedAccount<'info>,
    #[account(mut, seeds = [registry_seed(verdict.mode)], bump = registry.bump)]
    pub registry: Box<Account<'info, ResolverRegistry>>,
    #[account(mut, seeds = [seeds::SNAPSHOT, verdict.key().as_ref()], bump = snapshot.bump)]
    pub snapshot: Box<Account<'info, DrawSnapshot>>,
}

#[derive(Accounts)]
pub struct Vote<'info> {
    pub voter: Signer<'info>,
    #[account(mut, seeds = [seeds::PANEL, panel.verdict.as_ref(), &[panel.kind]], bump = panel.bump)]
    pub panel: Box<Account<'info, Panel>>,
}

#[derive(Accounts)]
pub struct TallyPanel<'info> {
    #[account(seeds = [seeds::PROOF_CONFIG], bump = proof_config.bump)]
    pub proof_config: Box<Account<'info, ProofConfig>>,
    /// P1-09: the verdict subject's dispute-floor shard (post_ai_verdict created it).
    #[account(mut, seeds = [seeds::FLOOR, &[floor_shard_index(&verdict.subject)]], bump = floor_shard.bump)]
    pub floor_shard: Box<Account<'info, DisputeFloorShard>>,
    #[account(mut, seeds = [seeds::PANEL, panel.verdict.as_ref(), &[panel.kind]], bump = panel.bump)]
    pub panel: Box<Account<'info, Panel>>,
    #[account(mut, address = panel.verdict @ ProofError::BadKind)]
    pub verdict: Box<Account<'info, Verdict>>,
}

#[derive(Accounts)]
pub struct OpenDispute<'info> {
    #[account(mut)]
    pub disputer: Signer<'info>,
    #[account(seeds = [seeds::PROOF_CONFIG], bump = proof_config.bump)]
    pub proof_config: Box<Account<'info, ProofConfig>>,
    #[account(mut, seeds = [seeds::VERDICT, verdict.creator.as_ref(), verdict.subject.as_ref()], bump = verdict.bump)]
    pub verdict: Box<Account<'info, Verdict>>,
    /// CHECK: the disputer's onair_core Excluded PDA; must be empty.
    #[account(seeds = [onair_core::seeds::EXCLUDED, disputer.key().as_ref()], seeds::program = onair_core::ID, bump)]
    pub excluded: UncheckedAccount<'info>,
    #[account(init, payer = disputer, space = 8 + Dispute::INIT_SPACE, seeds = [seeds::DISPUTE, verdict.key().as_ref()], bump)]
    pub dispute: Box<Account<'info, Dispute>>,
    #[account(seeds = [onair_core::seeds::CONFIG], seeds::program = onair_core::ID, bump = core_config.bump)]
    pub core_config: Box<Account<'info, CoreConfig>>,
    #[account(mut, address = verdict.creator @ ProofError::WrongCreator)]
    pub creator: Box<Account<'info, Creator>>,
    /// CHECK: this program's CALLER_AUTH PDA.
    #[account(seeds = [seeds::CALLER_AUTH], bump = proof_config.caller_bump)]
    pub proof_caller: UncheckedAccount<'info>,
    #[account(
        mut, token::authority = disputer,
        constraint = Some(from.mint) == core_config.mint_for(verdict.mode) @ ProofError::BadMode,
    )]
    pub from: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [seeds::ESCROW, &[verdict.mode]], bump)]
    pub escrow: Box<Account<'info, TokenAccount>>,
    pub core_program: Program<'info, OnairCore>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
    /// CHECK: the verdict's subject account; its owner and, for a market or a call, its raw stake fields are read.
    #[account(address = verdict.subject @ ProofError::WrongSubject)]
    pub subject: UncheckedAccount<'info>,
    #[account(mut, seeds = [registry_seed(verdict.mode)], bump = registry.bump)]
    pub registry: Box<Account<'info, ResolverRegistry>>,
    #[account(init, payer = disputer, space = 8 + DrawSnapshot::INIT_SPACE, seeds = [seeds::SNAPSHOT, verdict.key().as_ref()], bump)]
    pub snapshot: Box<Account<'info, DrawSnapshot>>,
    #[account(
        init_if_needed, payer = disputer, space = 8 + DisputerLock::INIT_SPACE,
        seeds = [seeds::DISPUTER_LOCK, disputer.key().as_ref()], bump,
    )]
    pub disputer_lock: Box<Account<'info, DisputerLock>>,
    /// P1-10: the disputer's onair_core Profile; required for a Real-mode verdict (it must be `eligible`).
    #[account(
        seeds = [onair_core::seeds::PROFILE, disputer.key().as_ref()], seeds::program = onair_core::ID,
        bump = disputer_profile.bump,
    )]
    pub disputer_profile: Option<Box<Account<'info, Profile>>>,
}

#[derive(Accounts)]
pub struct RuleDispute<'info> {
    #[account(seeds = [seeds::PROOF_CONFIG], bump = proof_config.bump)]
    pub proof_config: Box<Account<'info, ProofConfig>>,
    #[account(mut, seeds = [seeds::VERDICT, verdict.creator.as_ref(), verdict.subject.as_ref()], bump = verdict.bump)]
    pub verdict: Box<Account<'info, Verdict>>,
    #[account(mut, seeds = [seeds::DISPUTE, verdict.key().as_ref()], bump = dispute.bump)]
    pub dispute: Box<Account<'info, Dispute>>,
    #[account(mut, seeds = [seeds::PANEL, verdict.key().as_ref(), &[panel_kind::DISPUTE]], bump = panel.bump)]
    pub panel: Box<Account<'info, Panel>>,
    #[account(mut, seeds = [onair_core::seeds::CONFIG], seeds::program = onair_core::ID, bump = core_config.bump)]
    pub core_config: Box<Account<'info, CoreConfig>>,
    #[account(mut, address = verdict.creator @ ProofError::WrongCreator)]
    pub creator: Box<Account<'info, Creator>>,
    /// CHECK: this program's CALLER_AUTH PDA.
    #[account(seeds = [seeds::CALLER_AUTH], bump = proof_config.caller_bump)]
    pub proof_caller: UncheckedAccount<'info>,
    /// CHECK: PDA owner of escrows.
    #[account(seeds = [seeds::PROOF_AUTH], bump = proof_config.auth_bump)]
    pub proof_auth: UncheckedAccount<'info>,
    /// CHECK: onair_core vault owner PDA (core checks its seeds).
    #[account(seeds = [onair_core::seeds::VAULT_AUTH], seeds::program = onair_core::ID, bump = core_config.vault_auth_bump)]
    pub core_vault_auth: UncheckedAccount<'info>,
    #[account(mut, seeds = [onair_core::seeds::BOND_VAULT, &[dispute.mode]], seeds::program = onair_core::ID, bump)]
    pub bond_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [onair_core::seeds::DISPUTE_POOL, &[dispute.mode]], seeds::program = onair_core::ID, bump)]
    pub dispute_pool: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [seeds::ESCROW, &[dispute.mode]], bump)]
    pub escrow: Box<Account<'info, TokenAccount>>,
    /// The disputer's associated token account for the mode's mint. Created here when it does not exist (paid by
    /// `payer`), so a disputer who closed their token accounts cannot freeze their own dispute (audit r2).
    /// CHECK: the disputer's associated token account address. Not deserialised by Anchor: when it is missing it is
    /// created, when it is re-owned or frozen the money is parked for `claim_dispute_refund`, so the ruling
    /// cannot be frozen by the disputer (RT-A-1).
    #[account(
        mut,
        address = anchor_spl::associated_token::get_associated_token_address_with_program_id(
            &disputer.key(), &mint.key(), &token_program.key(),
        ) @ ProofError::Unauthorized
    )]
    pub disputer_token: UncheckedAccount<'info>,
    #[account(address = escrow.mint @ ProofError::Unauthorized)]
    pub mint: Box<Account<'info, Mint>>,
    /// CHECK: the disputer's wallet (only the owner of the associated token account).
    #[account(address = dispute.disputer @ ProofError::Unauthorized)]
    pub disputer: UncheckedAccount<'info>,
    /// Whoever cranks; pays the disputer's token account rent when it has to be created.
    #[account(mut)]
    pub payer: Signer<'info>,
    pub associated_token_program: Program<'info, anchor_spl::associated_token::AssociatedToken>,
    pub system_program: Program<'info, System>,
    pub core_program: Program<'info, OnairCore>,
    pub token_program: Program<'info, Token>,
    #[account(mut, seeds = [seeds::DISPUTER_LOCK, dispute.disputer.as_ref()], bump = disputer_lock.bump)]
    pub disputer_lock: Box<Account<'info, DisputerLock>>,
}

#[derive(Accounts)]
pub struct SettleSeat<'info> {
    #[account(mut, seeds = [seeds::PROOF_CONFIG], bump = proof_config.bump)]
    pub proof_config: Box<Account<'info, ProofConfig>>,
    #[account(mut, seeds = [seeds::PANEL, panel.verdict.as_ref(), &[panel.kind]], bump = panel.bump)]
    pub panel: Box<Account<'info, Panel>>,
    #[account(mut, seeds = [registry_seed(panel.mode)], bump = registry.bump)]
    pub registry: Box<Account<'info, ResolverRegistry>>,
    #[account(mut, seeds = [resolver_seed(panel.mode), resolver.wallet.as_ref()], bump = resolver.bump)]
    pub resolver: Box<Account<'info, Resolver>>,
    #[account(
        mut, seeds = [onair_core::seeds::PROFILE, resolver.wallet.as_ref()], seeds::program = onair_core::ID,
        bump = profile.bump,
    )]
    pub profile: Box<Account<'info, Profile>>,
    #[account(seeds = [onair_core::seeds::CONFIG], seeds::program = onair_core::ID, bump = core_config.bump)]
    pub core_config: Box<Account<'info, CoreConfig>>,
    /// CHECK: this program's CALLER_AUTH PDA.
    #[account(seeds = [seeds::CALLER_AUTH], bump = proof_config.caller_bump)]
    pub proof_caller: UncheckedAccount<'info>,
    pub core_program: Program<'info, OnairCore>,
}

#[derive(Accounts)]
pub struct Finalize<'info> {
    #[account(mut, seeds = [seeds::VERDICT, verdict.creator.as_ref(), verdict.subject.as_ref()], bump = verdict.bump)]
    pub verdict: Box<Account<'info, Verdict>>,
}

/// P1-11: closes a FINAL / OVERTURNED verdict and refunds its rent to the account that paid it.
#[derive(Accounts)]
pub struct CloseVerdict<'info> {
    #[account(
        mut, close = rent_receiver,
        seeds = [seeds::VERDICT, verdict.creator.as_ref(), verdict.subject.as_ref()], bump = verdict.bump
    )]
    pub verdict: Box<Account<'info, Verdict>>,
    /// CHECK: must be the account that paid the verdict's rent.
    #[account(mut, address = verdict.rent_payer @ ProofError::Unauthorized)]
    pub rent_receiver: UncheckedAccount<'info>,
    /// CHECK: the verdict's subject (checked against the verdict; may be closed).
    #[account(address = verdict.subject @ ProofError::WrongSubject)]
    pub subject: UncheckedAccount<'info>,
    /// CHECK: the verdict's Dispute PDA; must not exist.
    #[account(seeds = [seeds::DISPUTE, verdict.key().as_ref()], bump)]
    pub dispute: UncheckedAccount<'info>,
}

/// P1-11: closes a settled panel and refunds its rent to the account that drew it.
#[derive(Accounts)]
pub struct ClosePanel<'info> {
    #[account(
        mut, close = rent_receiver,
        seeds = [seeds::PANEL, panel.verdict.as_ref(), &[panel.kind]], bump = panel.bump
    )]
    pub panel: Box<Account<'info, Panel>>,
    /// CHECK: must be the account that paid the panel's rent.
    #[account(mut, address = panel.rent_payer @ ProofError::Unauthorized)]
    pub rent_receiver: UncheckedAccount<'info>,
    #[account(seeds = [seeds::VERDICT, verdict.creator.as_ref(), verdict.subject.as_ref()], bump = verdict.bump, address = panel.verdict @ ProofError::BadKind)]
    pub verdict: Box<Account<'info, Verdict>>,
}

/// P1-11: closes a ruled dispute and refunds its rent to the disputer.
#[derive(Accounts)]
pub struct CloseDispute<'info> {
    #[account(
        mut, close = disputer,
        seeds = [seeds::DISPUTE, dispute.verdict.as_ref()], bump = dispute.bump
    )]
    pub dispute: Box<Account<'info, Dispute>>,
    /// CHECK: the disputer, who paid the dispute's rent.
    #[account(mut, address = dispute.disputer @ ProofError::Unauthorized)]
    pub disputer: UncheckedAccount<'info>,
}

// ---------------------------------------------------------------- events

#[event]
pub struct ProofInitialized {
    pub admin: Pubkey,
    pub verdict_key: Pubkey,
    pub pts_mint: Pubkey,
}
#[event]
pub struct EscrowCreated {
    pub mode: u8,
    pub escrow: Pubkey,
    pub mint: Pubkey,
}
#[event]
pub struct ParamsUpdated {
    pub verdict_key: Pubkey,
    pub dispute_unit: [u64; 2],
    pub vote_window: i64,
    pub dispute_window: i64,
    pub min_confidence_bps: u16,
}
#[event]
pub struct PenaltyPoolSwept {
    pub to: Pubkey,
    pub amount: u64,
    pub penalty_pool: u64,
}
#[event]
pub struct FramesCommitted {
    pub subject: Pubkey,
    pub creator: Pubkey,
    pub root: [u8; 32],
    pub frame_count: u32,
    pub first_ts: i64,
    pub last_ts: i64,
}
#[event]
pub struct CommitmentPosted {
    pub subject: Pubkey,
    pub creator: Pubkey,
    pub kind: u8,
    pub hash: [u8; 32],
    pub committed_at: i64,
}
#[event]
pub struct Revealed {
    pub subject: Pubkey,
    pub kind: u8,
    pub answer: u8,
}
#[event]
pub struct WindowRevealed {
    pub subject: Pubkey,
    pub secret: [u8; 32],
    pub drand_round: u64,
    pub drand_sig: Vec<u8>,
}
#[event]
pub struct VerdictSettled {
    pub verdict_subject: Pubkey,
    pub grade: u8,
    pub outcome: u8,
    pub status: u8,
    pub mode: u8,
    pub evidence_root: [u8; 32],
    pub drand_round: u64,
    pub settled_at: i64,
    pub dispute_ends_at: i64,
    pub creator: Pubkey,
    pub settled_by: Pubkey,
}
#[event]
pub struct AiVerdictPosted {
    pub subject: Pubkey,
    pub ai_outcome: u8,
    pub models_agree: bool,
    pub confidence_bps: u16,
    pub needs_panel: bool,
}
#[event]
pub struct PotRecorded {
    pub subject: Pubkey,
    pub mode: u8,
    pub pot: u64,
}
#[event]
pub struct ResolverStaked {
    pub wallet: Pubkey,
    pub stake: u64,
    pub weight: u64,
    pub rep: u32,
}
#[event]
pub struct ResolverUnstaked {
    pub wallet: Pubkey,
    pub amount: u64,
}
#[event]
pub struct PanelDrawn {
    pub panel: Pubkey,
    pub verdict: Pubkey,
    pub kind: u8,
    pub members: Vec<Pubkey>,
    pub seed: [u8; 32],
    pub draw_slot: u64,
    pub closes_at: i64,
}
#[event]
pub struct PanelSlotCommitted {
    pub verdict: Pubkey,
    pub old_slot: u64,
    pub panel_slot: u64,
}
#[event]
pub struct ResolverExitRequested {
    pub wallet: Pubkey,
    pub at: i64,
}
#[event]
pub struct DisputeRefundClaimed {
    pub dispute: Pubkey,
    pub disputer: Pubkey,
    pub amount: u64,
}
#[event]
pub struct VerdictLapsed {
    pub verdict: Pubkey,
    /// panel_kind of the panel that was never drawn.
    pub kind: u8,
    pub outcome: u8,
}
#[event]
pub struct VoteCast {
    pub panel: Pubkey,
    pub voter: Pubkey,
    pub choice: u8,
}
#[event]
pub struct PanelTallied {
    pub panel: Pubkey,
    pub verdict: Pubkey,
    pub result: u8,
    pub has_majority: bool,
}
#[event]
pub struct DisputeOpened {
    pub verdict: Pubkey,
    pub disputer: Pubkey,
    pub claimed_outcome: u8,
    pub bond: u64,
    pub mode: u8,
}
#[event]
pub struct DisputeRuled {
    pub verdict: Pubkey,
    pub overturned: bool,
    pub outcome: u8,
    pub original_outcome: u8,
    pub slashed: u64,
    pub reward: u64,
}
#[event]
pub struct SeatSettled {
    pub panel: Pubkey,
    pub wallet: Pubkey,
    pub vote: u8,
    pub penalty: u64,
    pub rep_delta: i32,
    pub rep: u32,
}
#[event]
pub struct VerdictFinalized {
    pub verdict_subject: Pubkey,
    pub outcome: u8,
}
#[event]
pub struct RealPoolCreated {
    pub registry: Pubkey,
    pub stake_vault: Pubkey,
}
#[event]
pub struct MarketVerdictSecsSet {
    pub secs: i64,
}
#[event]
pub struct ExtraParamsUpdated {
    pub real_resolver_stake: u64,
    pub notice_secs: i64,
    pub ai_fast_max_pot: [u64; 2],
    pub cluster_tag: [u8; 32],
}
#[event]
pub struct ResolverExitCancelled {
    pub wallet: Pubkey,
}
/// kind: 0 verdict, 1 panel, 2 dispute.
#[event]
pub struct ProofAccountClosed {
    pub account: Pubkey,
    pub kind: u8,
    pub rent_to: Pubkey,
}

// ---------------------------------------------------------------- errors

#[error_code]
pub enum ProofError {
    #[msg("Signer is not allowed to do this")]
    Unauthorized,
    #[msg("Caller PDA is not the configured program's CALLER_AUTH")]
    UnauthorizedCaller,
    #[msg("onair_core config does not point at this program")]
    CoreNotLinked,
    #[msg("Bad parameters")]
    BadParams,
    #[msg("Mode must be 0 or 1, with that mode's mint")]
    BadMode,
    #[msg("Grade must be F or R for settle_feed")]
    BadGrade,
    #[msg("Outcome must be YES (1), NO (2) or VOID (3)")]
    BadOutcome,
    #[msg("Unknown kind")]
    BadKind,
    #[msg("Verdict status does not allow this")]
    BadStatus,
    #[msg("House creators only")]
    HouseOnly,
    #[msg("Signer is not the creator's feed key")]
    NotFeedKey,
    #[msg("Signer is not the verdict service key")]
    NotVerdictKey,
    #[msg("Account belongs to another creator")]
    WrongCreator,
    #[msg("No Ed25519 instruction in this transaction verified the canonical message under the feed key")]
    MissingFeedSignature,
    #[msg("Not the instructions sysvar")]
    BadInstructionsSysvar,
    #[msg("Already revealed")]
    AlreadyRevealed,
    #[msg("Reveal does not match the commitment")]
    CommitmentMismatch,
    #[msg("Grade R needs the window secret revealed for the same drand round")]
    WindowNotRevealed,
    #[msg("drand round is not valid here")]
    BadDrandRound,
    #[msg("drand signature must be 48 or 96 bytes")]
    BadDrandSig,
    #[msg("Already set")]
    AlreadySet,
    #[msg("Wallet is on the excluded list")]
    WalletExcluded,
    #[msg("Wallet has no active eligibility pass")]
    NotEligible,
    #[msg("Resolvers need Silver reputation")]
    RepTooLow,
    #[msg("Resolver registry is full")]
    RegistryFull,
    #[msg("Not a resolver")]
    NotResolver,
    #[msg("Resolver is seated on an unsettled panel")]
    SeatOpen,
    #[msg("Not enough eligible resolvers to draw a panel")]
    NotEnoughResolvers,
    #[msg("No dispute for this verdict")]
    NoDispute,
    #[msg("Panel is closed")]
    PanelClosed,
    #[msg("Panel is still open")]
    PanelStillOpen,
    #[msg("Signer is not on this panel")]
    NotOnPanel,
    #[msg("Already voted")]
    AlreadyVoted,
    #[msg("Seat already settled")]
    SeatSettled,
    #[msg("Dispute window has closed")]
    DisputeWindowClosed,
    #[msg("Dispute window is still open")]
    DisputeWindowOpen,
    #[msg("Claimed outcome equals the verdict")]
    SameOutcome,
    #[msg("Math overflow")]
    MathOverflow,
    #[msg("Panel draw slot not reached (or none committed)")]
    DrawTooEarly,
    #[msg("Committed panel slot hash is not in SlotHashes; recommit_panel_slot")]
    SlotHashUnavailable,
    #[msg("Committed panel slot hash is still available; draw the panel")]
    SlotHashAvailable,
    #[msg("Not the SlotHashes sysvar")]
    BadSlotHashes,
    #[msg("Record the call's pot before disputing (onair_calls record_call_pot)")]
    PotNotRecorded,
    #[msg("Subject account does not match the verdict")]
    WrongSubject,
    #[msg("Draw snapshot missing, unexpected or stale")]
    BadSnapshot,
    #[msg("Lapse deadline not reached")]
    LapseTooEarly,
    #[msg("A panel was drawn; rule or tally it instead")]
    PanelDrawn,
    #[msg("Subject not ready for a verdict (a call before it locks, a market before it ends)")]
    SubjectNotReady,
    #[msg("Grade C answers must be committed before the call locks (or the market ends)")]
    CommitTooLate,
    #[msg("Too few drawable resolvers would remain while a verdict is still disputable")]
    ResolversNeeded,
    #[msg("This wallet already has a dispute open")]
    DisputerBusy,
    #[msg("onair_core bond_cooldown must be at least the dispute window")]
    CooldownBelowDisputeWindow,
    #[msg("Announce the exit first (request_unstake_resolver)")]
    ExitNotRequested,
    #[msg("The exit was announced less than EXIT_DELAY_SECS ago")]
    ExitTooEarly,
    #[msg("This resolver already announced its exit")]
    ExitAlreadyRequested,
    #[msg("Nothing is owed")]
    NothingOwed,
    // ---- appended in the zero-residual round ----
    #[msg("A call verdict other than VOID is too late: past watch end + reveal grace + stale-void wait")]
    VerdictTooLate,
    #[msg("The frame root is frozen: the window closed or a verdict exists")]
    FramesFrozen,
    #[msg("All 16 dispute-floor shard accounts must be passed, in order")]
    BadFloorShards,
    #[msg("The account cannot be closed yet")]
    NotClosable,
    #[msg("The verdict's subject could still take a verdict")]
    SubjectStillLive,
    #[msg("The dispute window is too long for the resolver exit delay")]
    DisputeWindowTooLong,
    #[msg("A live cluster tag cannot be replaced")]
    ClusterTagLive,
}
