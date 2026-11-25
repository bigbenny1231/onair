//! onair_perps: bounded turbo perps on a pm-AMM probability mark, with the Tempo vault as
//! counterparty (decision 5). Math lives in `onair_math::perps`.
//!
//! * The mark is a 15 s time-weighted average of pm-AMM spot prices kept in a 256-point ring,
//!   with 32 min/max buckets of mark history for knock-out evidence.
//! * `open` reserves the position's max gain from Tempo with a `draw` signed by this program's
//!   grantee PDA, so the vault never owes more than it reserved and nobody loses more than
//!   collateral. The 0.10% open fee goes to Tempo as booked income (`book_gain`).
//! * Every exit (`close`, `knockout`, `settle_cut`, `settle_outcome`) pays the trader from escrow,
//!   then gives back the reserve: `repay(amount, loss)` with `amount + loss == reserve` (the vault
//!   pulls `amount` from the escrow, which the grantee PDA owns), and any collateral the trader
//!   lost plus borrow fees go to Tempo with `book_gain` (vault repay rule, INTERFACES.md).
use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};
use onair_math::perps::{self as pm, Side};

declare_id!("D7WbCCyyMBotsKHwyCjoTfk4cNELMXqK25BpkxAFFUyC");

use onair_core::Config as CoreConfig;
use onair_markets::pm_amm::accounts::Market as PmMarket;
use onair_markets::MarketLink;
use onair_proof::Verdict;
use quorum_vaults::{Allowance, Vault};

pub mod seeds {
    pub const MARKET: &[u8] = b"perp";
    pub const ESCROW: &[u8] = b"escrow";
    pub const POSITION: &[u8] = b"position";
    /// ZR5 (L1): `[DELISTED, market_link]`, a 1-byte marker the admin's `delist_market` leaves behind: from then on only the
    /// Onair admin may list that market again (a creator that was delisted cannot re-squat the slot first).
    pub const DELISTED: &[u8] = b"delisted";
}

pub mod kind {
    /// K = 3, up to 20x.
    pub const CONTINUOUS: u8 = 0;
    /// K = 2, up to 5x.
    pub const MOMENT: u8 = 1;
}

pub mod settle_kind {
    pub const NONE: u8 = 0;
    /// Scheduled end reached: settled at the average mark.
    pub const CUT: u8 = 1;
    /// A Verdict landed with Yes or No: settled at 1.0 or 0.
    pub const OUTCOME: u8 = 2;
    /// A Verdict landed void: collateral back, no pnl, no borrow.
    pub const VOID: u8 = 3;
}

pub mod exit {
    pub const CLOSE: u8 = 0;
    pub const KNOCKOUT: u8 = 1;
    pub const CUT: u8 = 2;
    pub const OUTCOME: u8 = 3;
    pub const VOID: u8 = 4;
}

pub const RING_LEN: usize = 256;
pub const BUCKETS: usize = 32;
pub const TWAP_WINDOW_SECS: u32 = 15;
pub const MAX_STALENESS_SECS: u32 = 30;
/// Audit PMP-3: `open` and `close` trade only at a mark at most this old (clients bundle `poke_mark` in front of
/// them), so a pool that moved against the trader cannot be ignored for up to `MAX_STALENESS_SECS`.
pub const TRADE_MAX_AGE_SECS: i64 = 5;
/// Audit PMP-6: entries kept per side of the persistent knock-out evidence (see `PerpMarket::lows`).
pub const EXTREMES: usize = 32;
pub const BUCKET_SECS: u32 = 30;
/// Opens stop this long before the scheduled cut (close-only near the end).
pub const CLOSE_ONLY_SECS: u32 = 60;
/// A single freeze can reach at most this far ahead (one watch window plus slack).
pub const MAX_FREEZE_SECS: i64 = 120;
/// Wave 1h: the cut sits at least this long before the pm-AMM end (pm-AMM's own minimum duration), and at least
/// a quarter of the time left at listing (`CUT_GAP_DIVISOR`). pm-AMM depth is L0 x sqrt(T - t), so at the cut the
/// pool keeps at least half the depth it had when the perp was listed, instead of the near-zero depth of the last
/// seconds that made a push cheap.
pub const MIN_CUT_GAP_SECS: i64 = 300;
pub const CUT_GAP_DIVISOR: i64 = 4;
/// Wave 1h: the settlement mark averages this long before the cut (eight 15 s windows), from samples clamped to
/// within `MAX_SPOT_STEP_PPM` of the mark one window earlier, so moving it means holding a pushed pool for minutes.
pub const CUT_TWAP_SECS: u32 = 120;
/// Wave 1h / P2-07: after this long past the cut, settle_cut takes a partial-weight average (at least
/// `CUT_MIN_PARTIAL_SECS` of the TWAP window) so one missed poke never strands a perp or delays it by more than 5 minutes.
pub const CUT_GRACE_SECS: i64 = 300;
/// P2-07: the least TWAP weight a post-grace settle_cut accepts (seconds of the `CUT_TWAP_SECS` window).
pub const CUT_MIN_PARTIAL_SECS: u64 = 60;
/// P2-05: one perp market may hold at most this share (bps) of the Tempo allowance's `max_outstanding` as reserve.
pub const PER_MARKET_DRAW_BPS: u64 = 2_500;
/// Wave 1h: open notional per side is capped at this share (bps) of the pm-AMM pool's depth at the cut
/// (L0 x sqrt(end - cut), in collateral units), scaled by the side's entry price (`oi_fits`). Measured on the real
/// pm-AMM (pool fees about 2% each way): holding a push that moves the cut mark costs more than it gains on any
/// notional under about 2.6% of that depth at a 50% price, so 1% leaves a margin of more than 2.5x.
pub const OI_CAP_BPS: u64 = 100;

/// Wave 1h: the cap from the pool depth at the cut (l_zero is an I80F48 bit pattern in collateral base units).
pub fn oi_cap_for(l_zero_bits: u128, end_ts: i64, cut_ts: i64) -> u64 {
    let secs = end_ts.saturating_sub(cut_ts).max(0) as u128;
    let root = {
        // integer square root
        let mut x = secs;
        let mut y = (x + 1) / 2;
        while y < x {
            x = y;
            y = (x + secs / x) / 2;
        }
        x
    };
    let depth = (l_zero_bits >> 48).saturating_mul(root);
    (depth.saturating_mul(OI_CAP_BPS as u128) / 10_000).min(u64::MAX as u128) as u64
}

/// RT-B-3: the part of the pool depth that is the Oracle's own: `l_zero` x (Oracle LP shares / all LP shares), read
/// from the market authority's pm-AMM LpPosition. Anyone can add liquidity to a pm-AMM before a perp is listed and
/// take it out after positions opened, so the cap is sized from the Oracle's share alone. Rounds down.
pub fn oracle_l_zero(pmk: &PmMarket, oracle_lp_shares: u128) -> u128 {
    let total = pmk.total_lp_shares;
    if total == 0 || oracle_lp_shares == 0 {
        return 0;
    }
    let share = oracle_lp_shares.min(total);
    // ratio in ppm without overflowing u128: scale both down until the total fits 64 bits
    let (mut s, mut t) = (share, total);
    while t > u64::MAX as u128 {
        s >>= 1;
        t >>= 1;
    }
    let ppm = s * 1_000_000 / t.max(1);
    (pmk.l_zero / 1_000_000).saturating_mul(ppm)
}

/// Wave 1h: a side's open notional fits the cap at the current entry. The gain from a mark move is the move over
/// the entry price of the side (YES price for longs, NO price for shorts), so the cap shrinks with it and a 50%
/// price is the most a side may carry.
pub fn oi_fits(side_oi: u64, oi_cap: u64, side: Side, entry: u64) -> bool {
    let price = match side {
        Side::Long => entry,
        Side::Short => pm::ONE.saturating_sub(entry),
    };
    (side_oi as u128) * (pm::ONE as u128) <= (oi_cap as u128) * 2 * (price as u128)
}

/// Latest cut a perp listed at `now` on a market ending at `end_ts` may use (wave 1h).
pub fn latest_cut(now: i64, end_ts: i64) -> i64 {
    end_ts.saturating_sub(MIN_CUT_GAP_SECS.max(end_ts.saturating_sub(now) / CUT_GAP_DIVISOR))
}
/// Audit PMP-4: pm-AMM's spot price in ppm now. The stored reserves are valid for `end_ts - last_accrual_ts` (pm-AMM
/// rescales them at constant price whenever it accrues, and nothing here cranks accrue), so the price is read at
/// that time base: exactly what pm-AMM's own accrue would leave, without a CPI.
pub fn live_spot_ppm(pmk: &PmMarket, now: i64) -> Option<u64> {
    let from = if pmk.last_accrual_ts <= 0 { now } else { pmk.last_accrual_ts.min(now) };
    let secs = pmk.end_ts.checked_sub(from)?;
    if secs <= 0 {
        return None;
    }
    pm::pm_amm_price_ppm(pmk.reserve_yes, pmk.reserve_no, pmk.l_zero, secs as u64)
}

/// Audit PMP-2: the cap only ever ratchets down to what the pool's live depth supports (third parties can
/// withdraw liquidity at any time).
fn ratchet_cap(m: &mut PerpMarket, pmk: &PmMarket) {
    let live = oi_cap_for(pmk.l_zero, pmk.end_ts, m.cut_ts);
    if live < m.oi_cap {
        m.oi_cap = live;
    }
}
const NATIVE_MINT: Pubkey = pubkey!("So11111111111111111111111111111111111111112");

#[zero_copy]
#[derive(Default, Debug)]
pub struct MarkSample {
    pub ts: i64,
    /// pm-AMM spot, ppm.
    pub spot: u32,
    /// TWAP mark at this sample, ppm.
    pub mark: u32,
}

#[zero_copy]
#[derive(Default, Debug)]
pub struct MarkBucket {
    /// Aligned bucket start; 0 = empty.
    pub start: i64,
    pub min: u32,
    pub max: u32,
}

/// Audit PMP-6: one step of a monotone staircase of recorded marks (see `PerpMarket::lows`).
#[zero_copy]
#[derive(Default, Debug)]
pub struct Extreme {
    pub ts: i64,
    pub mark: u32,
    pub _pad: u32,
}

/// Insert `(ts, mark)` into a monotone staircase: `low` keeps rising marks (the running minimum since each entry's
/// time), else falling marks (the running maximum). Dominated entries are dropped. When full, the entry whose loss
/// costs the least evidence is dropped: the one whose mark is closest to its successor's (the new mark counts as the
/// last successor). Timestamps are NEVER moved (RT-B-2: the old merge re-stamped the surviving extreme with its
/// successor's time, so an old dip drifted forward and knocked out positions opened after it). Dropping entry `i`
/// only changes the answer for positions opened in (ts[i-1], ts[i]], and only by the gap between the two marks, in
/// the trader's favour (never a false knock-out). Returns that gap (0 when nothing was dropped for room).
fn push_extreme(arr: &mut [Extreme; EXTREMES], len: &mut u32, ts: i64, mark: u32, low: bool) -> u32 {
    let mut n = *len as usize;
    while n > 0 && (if low { arr[n - 1].mark >= mark } else { arr[n - 1].mark <= mark }) {
        n -= 1;
    }
    let mut cost = 0u32;
    if n == EXTREMES {
        let gap = |a: u32, b: u32| if low { b.saturating_sub(a) } else { a.saturating_sub(b) };
        let mut best = 0usize;
        let mut best_gap = u32::MAX;
        for i in 0..n {
            let next = if i + 1 < n { arr[i + 1].mark } else { mark };
            let g = gap(arr[i].mark, next);
            if g <= best_gap {
                best_gap = g;
                best = i;
            }
        }
        for i in best..n - 1 {
            arr[i] = arr[i + 1];
        }
        n -= 1;
        cost = best_gap;
    }
    arr[n] = Extreme { ts, mark, _pad: 0 };
    *len = (n + 1) as u32;
    cost
}

/// The extreme mark recorded at or after `since` (the first staircase entry that old), if any.
fn extreme_since(arr: &[Extreme; EXTREMES], len: u32, since: i64) -> Option<u32> {
    arr[..len as usize].iter().find(|e| e.ts >= since).map(|e| e.mark)
}

/// One per perp. PDA seeds: [MARKET, market_link]. Zero-copy (about 6 KB).
#[account(zero_copy)]
pub struct PerpMarket {
    pub keeper: Pubkey,
    pub mint: Pubkey,
    pub escrow: Pubkey,
    pub tempo_vault: Pubkey,
    pub pm_market: Pubkey,
    pub market_link: Pubkey,
    /// onair_proof Verdict subject for settle_outcome (the market link).
    pub subject: Pubkey,
    pub cut_ts: i64,
    pub frozen_until: i64,
    pub last_mark_ts: i64,
    pub settled_at: i64,
    pub last_mark: u64,
    pub settle_mark: u64,
    /// Open notional per side.
    pub oi_long: u64,
    pub oi_short: u64,
    pub total_collateral: u64,
    pub total_reserved: u64,
    pub fees_collected: u64,
    pub next_position_id: u64,
    pub twap_window_secs: u32,
    pub max_staleness_secs: u32,
    pub bucket_secs: u32,
    pub close_only_secs: u32,
    pub open_positions: u32,
    pub ring_head: u16,
    pub ring_len: u16,
    pub open_fee_bps: u16,
    pub borrow_bps_hour: u16,
    pub sym: [u8; 16],
    pub mode: u8,
    pub kind: u8,
    pub settle_kind: u8,
    pub is_house: u8,
    pub max_leverage: u8,
    pub gain_cap_k: u8,
    pub bump: u8,
    pub escrow_bump: u8,
    /// Seconds of the TWAP window the last mark covered (wave 1c; carved from the old padding).
    /// Opens need it at the full window, so a fresh or same-second mark cannot price a trade.
    pub mark_weight_secs: u32,
    /// Wave 1h (was padding): open notional cap per side at a 50% price, `OI_CAP_BPS` of the pool depth at the cut.
    pub oi_cap: u64,
    pub ring: [MarkSample; RING_LEN],
    pub buckets: [MarkBucket; BUCKETS],
    /// Audit PMP-6 (appended): knock-out evidence that outlives the ring and the buckets. `lows` is a staircase of
    /// rising marks (entry i is the lowest mark recorded from its time on), `highs` of falling marks; every poke
    /// feeds both. A long was knocked if the lowest mark since it opened reached its trigger, a short the highest.
    pub lows: [Extreme; EXTREMES],
    pub highs: [Extreme; EXTREMES],
    pub lows_len: u32,
    pub highs_len: u32,
}

impl PerpMarket {
    pub const SIZE: usize = core::mem::size_of::<PerpMarket>();

    fn newest_first(&self) -> impl Iterator<Item = &MarkSample> + '_ {
        let len = self.ring_len as usize;
        let head = self.ring_head as usize;
        (0..len).map(move |i| &self.ring[(head + RING_LEN - i) % RING_LEN])
    }

    /// Wave 1h: the mark one averaging window before `now` (the newest sample at least a window old, else the
    /// oldest kept): every sample in the window is clamped to within `MAX_SPOT_STEP_PPM` of it, so pushing the pool
    /// moves the mark at most 10 points per window however often it is poked.
    fn anchor(&self, now: i64) -> Option<u64> {
        let edge = now - self.twap_window_secs as i64;
        let mut last = None;
        for s in self.newest_first() {
            last = Some(s.mark as u64);
            if s.ts <= edge {
                return last;
            }
        }
        last
    }

    /// Record a spot sample; a second sample in the same second overwrites the first. Wave 1h: clamped to within
    /// `MAX_SPOT_STEP_PPM` of the window's anchor mark (not the previous sample). Gives back whether it was clamped.
    fn push_spot(&mut self, now: i64, spot: u32) -> bool {
        let step = pm::MAX_SPOT_STEP_PPM;
        let same_second = self.ring_len > 0 && self.ring[self.ring_head as usize].ts == now;
        if same_second && self.ring_len < 2 {
            return false; // the creation sample: nothing earlier to clamp against, and it has no weight yet
        }
        let (spot, clamped) = match self.anchor(now) {
            Some(a) if !(same_second && self.ring_len < 2) => {
                let c = pm::clamp_step(a, spot as u64, step) as u32;
                (c, c != spot)
            }
            _ => (spot, false),
        };
        if same_second {
            self.ring[self.ring_head as usize].spot = spot;
            return clamped;
        }
        if self.ring_len > 0 {
            self.ring_head = ((self.ring_head as usize + 1) % RING_LEN) as u16;
        }
        if (self.ring_len as usize) < RING_LEN {
            self.ring_len += 1;
        }
        self.ring[self.ring_head as usize] = MarkSample { ts: now, spot, mark: spot };
        clamped
    }

    /// Wave 1g: each sample is believed for at most a third of the window, so one sample never carries it.
    fn twap(&self, now: i64) -> Option<(u64, u64)> {
        self.twap_over(now, self.twap_window_secs as i64)
    }

    /// Average over `window` seconds before `now`; each sample still counts for at most a third of the normal
    /// window, so a longer average needs pokes as often (wave 1h: the cut averages `CUT_TWAP_SECS`).
    fn twap_over(&self, now: i64, window: i64) -> Option<(u64, u64)> {
        let hold = pm::max_sample_hold(self.twap_window_secs as i64);
        pm::twap_capped(self.newest_first().map(|s| (s.ts, s.spot as u64)), now, window, hold)
    }

    /// Wave 1h: the newest sample sits on the clamp's edge, so the pool is away from the mark and the mark is
    /// still catching up: no open or close trades at it until a poke lands inside the band.
    fn lagging(&self) -> bool {
        if self.ring_len < 2 {
            return false;
        }
        let head = &self.ring[self.ring_head as usize];
        match self.anchor(head.ts) {
            Some(a) => (head.spot as u64).abs_diff(a) >= pm::MAX_SPOT_STEP_PPM,
            None => false,
        }
    }

    fn record_mark(&mut self, now: i64, mark: u32) {
        let head = self.ring_head as usize;
        self.ring[head].mark = mark;
        let w = self.bucket_secs as i64;
        let start = now - now.rem_euclid(w);
        let idx = (now.div_euclid(w) as usize) % BUCKETS;
        let b = &mut self.buckets[idx];
        if b.start != start {
            *b = MarkBucket { start, min: mark, max: mark };
        } else {
            b.min = b.min.min(mark);
            b.max = b.max.max(mark);
        }
        let _ = push_extreme(&mut self.lows, &mut self.lows_len, now, mark, true);
        let _ = push_extreme(&mut self.highs, &mut self.highs_len, now, mark, false);
        self.last_mark = mark as u64;
        self.last_mark_ts = now;
    }

    /// Mark-history evidence that `ko_yes` was reached at or after `since`.
    pub fn crossed_since(&self, side: Side, ko_yes: u64, since: i64) -> bool {
        // Audit PMP-6: the persistent staircase first (it outlives the ring and the buckets).
        let ext = match side {
            Side::Long => extreme_since(&self.lows, self.lows_len, since),
            Side::Short => extreme_since(&self.highs, self.highs_len, since),
        };
        if let Some(e) = ext {
            if pm::is_knocked(side, ko_yes, e as u64) {
                return true;
            }
        }
        for s in self.newest_first() {
            if s.ts < since {
                break;
            }
            if pm::is_knocked(side, ko_yes, s.mark as u64) {
                return true;
            }
        }
        self.buckets
            .iter()
            .any(|b| b.start != 0 && b.start > since && pm::range_crossed(side, ko_yes, b.min as u64, b.max as u64))
    }

    /// A fresh mark that also covers its whole window: what opens trade at.
    fn warm_mark(&self, now: i64) -> Result<u64> {
        let mark = self.trade_mark(now)?;
        require!(!self.lagging(), PerpsError::MarkLagging);
        let need = (self.twap_window_secs as u64).max(pm::MIN_MARK_WEIGHT_SECS);
        require!(self.mark_weight_secs as u64 >= need, PerpsError::MarkWarmingUp);
        Ok(mark)
    }

    /// Audit PMP-3: the mark a trade (open or close) prices at must be at most `TRADE_MAX_AGE_SECS` old.
    fn trade_mark(&self, now: i64) -> Result<u64> {
        require!(
            self.last_mark_ts > 0 && now - self.last_mark_ts <= TRADE_MAX_AGE_SECS.min(self.max_staleness_secs as i64),
            PerpsError::StaleMark
        );
        Ok(self.last_mark)
    }

    fn fresh_mark(&self, now: i64) -> Result<u64> {
        require!(
            self.last_mark_ts > 0 && now - self.last_mark_ts <= self.max_staleness_secs as i64,
            PerpsError::StaleMark
        );
        Ok(self.last_mark)
    }
}

/// PDA seeds: [POSITION, perp_market, owner, id (u64 le)]. Closed (rent to owner) on exit.
#[account]
#[derive(InitSpace)]
pub struct PerpPosition {
    pub market: Pubkey,
    pub owner: Pubkey,
    pub id: u64,
    pub side: u8,
    pub leverage: u8,
    pub bump: u8,
    /// Collateral at risk (the open fee was paid on top).
    pub collateral: u64,
    pub notional: u64,
    /// Entry mark, YES ppm.
    pub entry: u64,
    /// Knock-out trigger, YES ppm.
    pub ko_yes: u64,
    /// Max gain, reserved from Tempo.
    pub reserve: u64,
    pub open_fee: u64,
    pub borrow_bps_hour: u16,
    pub opened_at: i64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug)]
pub struct CreatePerpArgs {
    pub sym: [u8; 16],
    pub kind: u8,
    pub mode: u8,
    /// Scheduled end; close-only from cut_ts - 60 s, settle at the average mark after it.
    pub cut_ts: i64,
    /// Signs freeze_moment on house channels.
    pub keeper: Pubkey,
    pub is_house: bool,
    pub borrow_bps_hour: u16,
}

#[event]
pub struct PerpMarketDelisted {
    pub perp: Pubkey,
    pub market_link: Pubkey,
    /// ZR5 (M1): stray tokens somebody sent to the escrow to block this, swept to the admin's `dust_to` before the escrow closed.
    pub swept: u64,
}
#[event]
pub struct PerpMarketCreated {
    pub perp: Pubkey,
    pub sym: [u8; 16],
    pub market_link: Pubkey,
    pub pm_market: Pubkey,
    pub mode: u8,
    pub kind: u8,
    pub max_leverage: u8,
    pub gain_cap_k: u8,
    pub cut_ts: i64,
    pub is_house: bool,
}
#[event]
pub struct MarkPoked {
    pub perp: Pubkey,
    pub ts: i64,
    pub spot: u64,
    pub mark: u64,
}
#[event]
pub struct PositionOpened {
    pub perp: Pubkey,
    pub position: Pubkey,
    pub owner: Pubkey,
    pub id: u64,
    pub side: u8,
    pub leverage: u8,
    pub collateral: u64,
    pub notional: u64,
    pub entry: u64,
    pub ko_yes: u64,
    pub reserve: u64,
    pub open_fee: u64,
    pub mode: u8,
}
#[event]
pub struct PositionClosed {
    pub perp: Pubkey,
    pub position: Pubkey,
    pub owner: Pubkey,
    pub id: u64,
    /// See `exit`.
    pub reason: u8,
    pub mark: u64,
    pub payout: u64,
    /// payout - collateral, before borrow (borrow reported apart).
    pub pnl: i64,
    pub borrow_fee: u64,
    pub vault_repaid: u64,
    pub vault_loss: u64,
    pub vault_income: u64,
    pub mode: u8,
}
#[event]
pub struct MomentFrozen {
    pub perp: Pubkey,
    pub until: i64,
}
#[event]
pub struct PerpSettled {
    pub perp: Pubkey,
    pub kind: u8,
    pub settle_mark: u64,
    pub at: i64,
}

#[error_code]
pub enum PerpsError {
    #[msg("only the Onair admin may do this")]
    NotAdmin,
    #[msg("unknown mode")]
    BadMode,
    #[msg("unknown perp kind")]
    BadKind,
    #[msg("mint does not match the mode or the vault")]
    WrongMint,
    #[msg("market link does not match")]
    WrongLink,
    #[msg("cut time must be in the future and leave the gap before the pm-AMM end (latest_cut)")]
    BadCut,
    #[msg("pm-AMM market has no live price")]
    MarkUnavailable,
    #[msg("mark is stale; poke it first")]
    StaleMark,
    #[msg("unknown side")]
    BadSide,
    #[msg("leverage out of range for this market")]
    BadLeverage,
    #[msg("leverage too high this close to an edge")]
    LeverageTooHighHere,
    #[msg("zero collateral")]
    ZeroCollateral,
    #[msg("mark moved past your limit")]
    Slippage,
    #[msg("trades are close-only right now")]
    CloseOnly,
    #[msg("wallet is excluded from trading")]
    Excluded,
    #[msg("Onair is paused")]
    Paused,
    #[msg("market already settled; use settle")]
    AlreadySettled,
    #[msg("market past its cut; use settle_cut")]
    PastCut,
    #[msg("not past the cut yet")]
    BeforeCut,
    #[msg("position is not knocked out")]
    NotKnocked,
    #[msg("only the position owner may close")]
    NotOwner,
    #[msg("only the keeper may freeze")]
    NotKeeper,
    #[msg("freeze is only for house channels")]
    NotHouse,
    #[msg("freeze too long")]
    FreezeTooLong,
    #[msg("verdict is not usable yet")]
    VerdictNotReady,
    #[msg("escrow does not cover open obligations")]
    EscrowShort,
    #[msg("token account does not match")]
    WrongTokenAccount,
    #[msg("vault does not match")]
    WrongVault,
    #[msg("math overflow")]
    Overflow,
    #[msg("verdict was not written by the market creator, or is for another mode")]
    WrongVerdict,
    #[msg("the average mark does not cover its window yet; poke again later")]
    MarkWarmingUp,
    #[msg("the pool is away from the mark and the mark is still catching up; poke again later")]
    MarkLagging,
    #[msg("open interest on this side is at its cap for the pool's depth")]
    OpenInterestCap,
    #[msg("this market already holds its share of the Tempo allowance; try a smaller position or wait for exits")]
    MarketDrawCap,
    #[msg("a creator may list a perp only on a market it funded itself (the Onair admin lists the others)")]
    CreatorNotFunded,
    #[msg("a creator lists a continuous or moment perp with the standard borrow fee; house channels are listed by the Onair admin")]
    CreatorPerpTerms,
    #[msg("the market is not open")]
    MarketNotOpen,
    #[msg("only a perp nobody has traded can be delisted")]
    PerpInUse,
    #[msg("this market was delisted by the Onair admin: only the admin may list it again")]
    RelistLocked,
    #[msg("the dust sweep account must be a token account of the escrow's mint, not the escrow itself")]
    BadSweepAccount,
}

fn map_quote_err(e: pm::PerpError) -> Error {
    match e {
        pm::PerpError::BadMark => PerpsError::MarkUnavailable.into(),
        pm::PerpError::BadLeverage => PerpsError::BadLeverage.into(),
        pm::PerpError::LeverageTooHighHere => PerpsError::LeverageTooHighHere.into(),
        pm::PerpError::ZeroCollateral => PerpsError::ZeroCollateral.into(),
        pm::PerpError::Overflow => PerpsError::Overflow.into(),
    }
}

/// Accounts every exit needs to pay the trader and square up with Tempo.
#[derive(Clone)]
struct ExitAccounts<'info> {
    perp_key: Pubkey,
    position_key: Pubkey,
    owner_token: AccountInfo<'info>,
    escrow: AccountInfo<'info>,
    tempo_vault: AccountInfo<'info>,
    allowance: AccountInfo<'info>,
    tempo_treasury: AccountInfo<'info>,
    grantee_auth: AccountInfo<'info>,
    grantee_bump: u8,
    qv_program: Pubkey,
    token_program: AccountInfo<'info>,
}

impl<'info> ExitAccounts<'info> {
    fn grantee_transfer(&self, to: &AccountInfo<'info>, amount: u64) -> Result<()> {
        if amount == 0 {
            return Ok(());
        }
        let signer: &[&[&[u8]]] = &[&[quorum_vaults::seeds::GRANTEE_AUTH, &[self.grantee_bump]]];
        token::transfer(
            CpiContext::new_with_signer(
                self.token_program.key(),
                Transfer { from: self.escrow.clone(), to: to.clone(), authority: self.grantee_auth.clone() },
                signer,
            ),
            amount,
        )
    }
}

/// Pay out a settlement, square up with Tempo and update market totals.
fn finish_exit(x: &ExitAccounts, m: &mut PerpMarket, p: &PerpPosition, s: pm::Settlement, reason: u8, mark: u64) -> Result<()> {
    x.grantee_transfer(&x.owner_token, s.payout)?;
    let back = core::cmp::min(s.to_vault, p.reserve);
    let loss = p.reserve - back;
    let income = s.to_vault - back;
    // Vault repay rule (INTERFACES.md): repay closes exactly this position's reserve
    // (back + loss == reserve); income above it (lost collateral, borrow) is book_gain.
    let signer: &[&[&[u8]]] = &[&[quorum_vaults::seeds::GRANTEE_AUTH, &[x.grantee_bump]]];
    let accs = || quorum_vaults::cpi::accounts::Repay {
        vault: x.tempo_vault.clone(),
        allowance: x.allowance.clone(),
        source: x.escrow.clone(),
        treasury: x.tempo_treasury.clone(),
        grantee_auth: x.grantee_auth.clone(),
        token_program: x.token_program.clone(),
    };
    if p.reserve > 0 {
        quorum_vaults::cpi::repay(CpiContext::new_with_signer(x.qv_program, accs(), signer), back, loss)?;
    }
    if income > 0 {
        quorum_vaults::cpi::book_gain(CpiContext::new_with_signer(x.qv_program, accs(), signer), income)?;
    }

    m.total_collateral = m.total_collateral.checked_sub(p.collateral).ok_or(PerpsError::Overflow)?;
    m.total_reserved = m.total_reserved.checked_sub(p.reserve).ok_or(PerpsError::Overflow)?;
    match Side::from_u8(p.side) {
        Some(Side::Long) => m.oi_long = m.oi_long.saturating_sub(p.notional),
        _ => m.oi_short = m.oi_short.saturating_sub(p.notional),
    }
    m.open_positions = m.open_positions.saturating_sub(1);
    m.fees_collected = m.fees_collected.saturating_add(s.borrow);
    let pnl = s.payout as i128 + s.borrow as i128 - p.collateral as i128;
    emit!(PositionClosed {
        perp: x.perp_key,
        position: x.position_key,
        owner: p.owner,
        id: p.id,
        reason,
        mark,
        payout: s.payout,
        pnl: pnl as i64,
        borrow_fee: s.borrow,
        vault_repaid: back,
        vault_loss: loss,
        vault_income: income,
        mode: m.mode,
    });
    Ok(())
}

fn borrow_due(p: &PerpPosition, until: i64) -> Result<u64> {
    let elapsed = until.saturating_sub(p.opened_at).max(0) as u64;
    pm::borrow_fee(p.notional, p.borrow_bps_hour, elapsed).ok_or_else(|| PerpsError::Overflow.into())
}

fn settle_at(p: &PerpPosition, mark: u64, borrow: u64, knocked_before: bool) -> Result<pm::Settlement> {
    let side = Side::from_u8(p.side).ok_or(PerpsError::BadSide)?;
    pm::settle(side, p.entry, p.ko_yes, mark, p.collateral, p.leverage, p.reserve, borrow, knocked_before)
        .ok_or_else(|| PerpsError::Overflow.into())
}

/// Settle one position at the latched result (cut mark, outcome or void).
fn settle_latched(x: &ExitAccounts, m: &mut PerpMarket, p: &PerpPosition) -> Result<()> {
    let side = Side::from_u8(p.side).ok_or(PerpsError::BadSide)?;
    let (s, reason) = if m.settle_kind == settle_kind::VOID {
        (pm::settle_void(p.collateral, p.reserve).ok_or(PerpsError::Overflow)?, exit::VOID)
    } else {
        let evidence = m.crossed_since(side, p.ko_yes, p.opened_at);
        // borrow runs until the latch (or the cut, whichever came first)
        let until = m.settled_at.min(m.cut_ts);
        let s = settle_at(p, m.settle_mark, borrow_due(p, until)?, evidence)?;
        let r = if s.knocked {
            exit::KNOCKOUT
        } else if m.settle_kind == settle_kind::CUT {
            exit::CUT
        } else {
            exit::OUTCOME
        };
        (s, r)
    };
    let mark = m.settle_mark;
    finish_exit(x, m, p, s, reason, mark)
}

fn close_inner(ctx: Context<Exit>, min_payout: u64) -> Result<()> {
        require_keys_eq!(ctx.accounts.signer.key(), ctx.accounts.position.owner, PerpsError::NotOwner);
        let now = Clock::get()?.unix_timestamp;
        let p: PerpPosition = (**ctx.accounts.position).clone();
        let x = ctx.accounts.exit_accounts(ctx.bumps.grantee_auth);
        let mut m = ctx.accounts.perp_market.load_mut()?;
        require!(m.settle_kind == settle_kind::NONE, PerpsError::AlreadySettled);
        require!(now < m.cut_ts, PerpsError::PastCut);
        let mark = m.trade_mark(now)?;
        // Wave 1h: no close at a mark that is still catching up with the pool (either way).
        require!(!m.lagging(), PerpsError::MarkLagging);
        let side = Side::from_u8(p.side).ok_or(PerpsError::BadSide)?;
        let evidence = m.crossed_since(side, p.ko_yes, p.opened_at);
        let s = settle_at(&p, mark, borrow_due(&p, now)?, evidence)?;
        let reason = if s.knocked { exit::KNOCKOUT } else { exit::CLOSE };
        require!(s.payout >= min_payout, PerpsError::Slippage);
        finish_exit(&x, &mut m, &p, s, reason, mark)
}

#[program]
pub mod onair_perps {
    use super::*;

    /// The Onair admin lists a perp on a pm-AMM market linked by onair_markets (any terms). Fin-chain: the market's
    /// own creator may list one too, on a market it funded itself (`creator_deposits > 0`; admin-funded and house
    /// markets stay admin-listed), while the market is open, with the standard terms (not a house channel, the
    /// default borrow fee; the keeper is the creator, who has no house freeze). Everything that bounds the Tempo
    /// exposure applies unchanged: the per-market 25% reserve cap (P2-05), the allowance's `max_per_draw`, the open
    /// interest cap sized from the Oracle LP's depth (RT-B-3) and the cut gap; the creator's bond already carries
    /// the market's liquidity as exposure (onair_markets deposit_liquidity). The creator pays the rent.
    pub fn create_market(ctx: Context<CreatePerpMarket>, args: CreatePerpArgs) -> Result<()> {
        let mut args = args;
        let now = Clock::get()?.unix_timestamp;
        if ctx.accounts.admin.key() != ctx.accounts.core_config.admin {
            let link = &ctx.accounts.market_link;
            require!(link.creator_deposits > 0 && link.lp_deposited > 0, PerpsError::CreatorNotFunded);
            // ZR5 (L1): after an admin delist the slot is admin-only (the marker is a program-owned account the delist created)
            require!(ctx.accounts.delist_marker.data_is_empty(), PerpsError::RelistLocked);
            require!(link.status == onair_markets::status::OPEN, PerpsError::MarketNotOpen);
            require!(!args.is_house && args.borrow_bps_hour == pm::DEFAULT_BORROW_BPS_PER_HOUR, PerpsError::CreatorPerpTerms);
            args.keeper = link.creator;
            // R4 (NF-E): a house operator that funded its own market lists a HOUSE perp (keeper = the operator, who signs
            // freeze_moment under the house guard): it cannot get a creator perp without that guard
            args.is_house = link.is_house;
            // R4 (NF-F): the symbol of a creator's perp is the market's own name (first 16 bytes, zero padded), never free text, so
            // a listing cannot impersonate another market in a UI
            let mut sym = [0u8; 16];
            let name = &ctx.accounts.pm_market.name;
            let n = name.iter().position(|b| *b == 0).unwrap_or(name.len()).min(16);
            sym[..n].copy_from_slice(&name[..n]);
            args.sym = sym;
        }
        let mint = ctx.accounts.mint.key();
        let expected = match args.mode {
            0 => ctx.accounts.core_config.pts_mint,
            1 => NATIVE_MINT,
            _ => return err!(PerpsError::BadMode),
        };
        require_keys_eq!(mint, expected, PerpsError::WrongMint);
        require_keys_eq!(ctx.accounts.tempo_vault.mint, mint, PerpsError::WrongMint);
        let link = &ctx.accounts.market_link;
        require_keys_eq!(link.mint, mint, PerpsError::WrongMint);
        require!(link.mode == args.mode, PerpsError::WrongLink);
        require!(args.cut_ts > now && args.cut_ts <= latest_cut(now, link.end_ts), PerpsError::BadCut);
        // Wave 1h: open interest is sized from the pool's depth at the cut; none means no price to trade on.
        let oracle_shares = {
            let lp = &ctx.accounts.oracle_lp;
            require!(lp.owner == &onair_markets::pm_amm::ID && !lp.data_is_empty(), PerpsError::WrongLink);
            let data = lp.try_borrow_data()?;
            let mut slice: &[u8] = &data;
            onair_markets::pm_amm::accounts::LpPosition::try_deserialize(&mut slice)?.shares
        };
        let oracle_l0 = oracle_l_zero(&ctx.accounts.pm_market, oracle_shares);
        let oi_cap = oi_cap_for(oracle_l0, ctx.accounts.pm_market.end_ts, args.cut_ts);
        require!(oi_cap > 0, PerpsError::MarkUnavailable);
        let (max_lev, k) = match args.kind {
            kind::CONTINUOUS => (pm::MAX_LEVERAGE, pm::K_CONTINUOUS),
            kind::MOMENT => (pm::MOMENT_MAX_LEVERAGE, pm::K_MOMENT),
            _ => return err!(PerpsError::BadKind),
        };
        let mut m = ctx.accounts.perp_market.load_init()?;
        m.keeper = args.keeper;
        m.mint = mint;
        m.escrow = ctx.accounts.escrow.key();
        m.tempo_vault = ctx.accounts.tempo_vault.key();
        m.pm_market = link.pm_market;
        m.market_link = link.key();
        m.subject = link.key();
        m.cut_ts = args.cut_ts;
        m.oi_cap = oi_cap;
        m.twap_window_secs = TWAP_WINDOW_SECS;
        m.max_staleness_secs = MAX_STALENESS_SECS;
        m.bucket_secs = BUCKET_SECS;
        m.close_only_secs = CLOSE_ONLY_SECS;
        m.open_fee_bps = pm::OPEN_FEE_BPS;
        m.borrow_bps_hour = args.borrow_bps_hour;
        m.sym = args.sym;
        m.mode = args.mode;
        m.kind = args.kind;
        m.settle_kind = settle_kind::NONE;
        m.is_house = args.is_house as u8;
        m.max_leverage = max_lev;
        m.gain_cap_k = k;
        m.bump = ctx.bumps.perp_market;
        m.escrow_bump = ctx.bumps.escrow;
        // Seed the mark from the pool at creation (when it already has liquidity) so the first poke
        // averages against it. Opens still wait until the average covers its whole window.
        let pmk = &ctx.accounts.pm_market;
        require!(!pmk.resolved && pmk.end_ts > now, PerpsError::MarkUnavailable);
        if let Some(spot) = live_spot_ppm(pmk, now) {
            m.push_spot(now, spot as u32);
            m.record_mark(now, spot as u32);
        }
        m.mark_weight_secs = 0;
        emit!(PerpMarketCreated {
            perp: ctx.accounts.perp_market.key(),
            sym: args.sym,
            market_link: link.key(),
            pm_market: link.pm_market,
            mode: args.mode,
            kind: args.kind,
            max_leverage: max_lev,
            gain_cap_k: k,
            cut_ts: args.cut_ts,
            is_house: args.is_house,
        });
        Ok(())
    }

    /// R4 (NF-F): the Onair admin delists a perp nobody has traded (so a creator's squatted listing, with its own cut or
    /// terms, can be replaced by the admin's): never opened (`next_position_id == 0`), no collateral, no positions, no
    /// reserve, fees or open interest, not settled. ZR5 (M1): tokens a squatter sent to the escrow to block this are no
    /// position state, so whatever sits in the escrow is swept to the admin's `dust_to` token account (same mint) before the
    /// escrow closes. The perp and its escrow close and the rent goes to the market's creator wallet. ZR5 (L1): a marker
    /// (`[DELISTED, market_link]`) is left so only the admin can list the market again.
    pub fn delist_market(ctx: Context<DelistPerpMarket>) -> Result<()> {
        {
            let m = ctx.accounts.perp_market.load()?;
            require!(
                m.next_position_id == 0
                    && m.open_positions == 0
                    && m.total_collateral == 0
                    && m.total_reserved == 0
                    && m.fees_collected == 0
                    && m.oi_long == 0
                    && m.oi_short == 0
                    && m.settle_kind == settle_kind::NONE,
                PerpsError::PerpInUse
            );
        }
        require!(
            ctx.accounts.dust_to.mint == ctx.accounts.escrow.mint && ctx.accounts.dust_to.key() != ctx.accounts.escrow.key(),
            PerpsError::BadSweepAccount
        );
        let signer: &[&[&[u8]]] = &[&[quorum_vaults::seeds::GRANTEE_AUTH, &[ctx.bumps.grantee_auth]]];
        let swept = ctx.accounts.escrow.amount;
        if swept > 0 {
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.key(),
                    Transfer {
                        from: ctx.accounts.escrow.to_account_info(),
                        to: ctx.accounts.dust_to.to_account_info(),
                        authority: ctx.accounts.grantee_auth.to_account_info(),
                    },
                    signer,
                ),
                swept,
            )?;
        }
        token::close_account(CpiContext::new_with_signer(
            ctx.accounts.token_program.key(),
            token::CloseAccount {
                account: ctx.accounts.escrow.to_account_info(),
                destination: ctx.accounts.rent_to.to_account_info(),
                authority: ctx.accounts.grantee_auth.to_account_info(),
            },
            signer,
        ))?;
        // the relist lock (L1): create the 1-byte marker unless a previous delist already did
        let marker = ctx.accounts.delist_marker.to_account_info();
        if marker.data_is_empty() {
            let link_key = ctx.accounts.market_link.key();
            let mseeds: &[&[&[u8]]] = &[&[seeds::DELISTED, link_key.as_ref(), &[ctx.bumps.delist_marker]]];
            let need = Rent::get()?.minimum_balance(1).saturating_sub(marker.lamports());
            if need > 0 {
                anchor_lang::system_program::transfer(
                    CpiContext::new(
                        ctx.accounts.system_program.key(),
                        anchor_lang::system_program::Transfer { from: ctx.accounts.admin.to_account_info(), to: marker.clone() },
                    ),
                    need,
                )?;
            }
            anchor_lang::system_program::allocate(
                CpiContext::new_with_signer(
                    ctx.accounts.system_program.key(),
                    anchor_lang::system_program::Allocate { account_to_allocate: marker.clone() },
                    mseeds,
                ),
                1,
            )?;
            anchor_lang::system_program::assign(
                CpiContext::new_with_signer(
                    ctx.accounts.system_program.key(),
                    anchor_lang::system_program::Assign { account_to_assign: marker.clone() },
                    mseeds,
                ),
                &crate::ID,
            )?;
        }
        emit!(PerpMarketDelisted { perp: ctx.accounts.perp_market.key(), market_link: ctx.accounts.market_link.key(), swept });
        Ok(())
    }

    /// Read the pm-AMM pool, record a spot sample and update the 15 s average mark.
    /// Permissionless; clients bundle it in front of open and close. Wave 1g: refused at or after the cut
    /// (`PastCut`); each sample counts for at most 5 s of the 15 s average, so a full-weight mark needs a poke at
    /// least every 5 s. Wave 1h: each sample moves at most 10 points from the mark one window (15 s) earlier.
    pub fn poke_mark(ctx: Context<PokeMark>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let pmk = &ctx.accounts.pm_market;
        require!(!pmk.resolved && pmk.end_ts > now, PerpsError::MarkUnavailable);
        let spot = live_spot_ppm(pmk, now).ok_or(PerpsError::MarkUnavailable)?;
        let mut m = ctx.accounts.perp_market.load_mut()?;
        require!(m.settle_kind == settle_kind::NONE, PerpsError::AlreadySettled);
        ratchet_cap(&mut m, pmk);
        // Wave 1g: no sample at or after the cut. settle_cut averages the samples taken before it, so nothing
        // done once trading has stopped (close is refused after the cut) can move the settlement mark.
        require!(now < m.cut_ts, PerpsError::PastCut);
        m.push_spot(now, spot as u32);
        let (mark, weight) = m.twap(now).ok_or(PerpsError::MarkUnavailable)?;
        m.record_mark(now, mark as u32);
        m.mark_weight_secs = weight as u32;
        emit!(MarkPoked { perp: ctx.accounts.perp_market.key(), ts: now, spot, mark });
        Ok(())
    }

    /// Open a long (YES) or short (NO) at the current mark. `limit_mark` bounds slippage:
    /// longs need mark <= limit, shorts mark >= limit. Pays collateral plus the 0.10% fee.
    pub fn open(ctx: Context<Open>, side: u8, collateral: u64, leverage: u8, limit_mark: u64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        require!(!ctx.accounts.core_config.paused, PerpsError::Paused);
        require!(ctx.accounts.excluded.data_is_empty(), PerpsError::Excluded);
        let side_e = Side::from_u8(side).ok_or(PerpsError::BadSide)?;
        let perp_key = ctx.accounts.perp_market.key();
        let (quote, entry, id, borrow_bps, mode) = {
            let m = ctx.accounts.perp_market.load()?;
            require!(m.settle_kind == settle_kind::NONE, PerpsError::AlreadySettled);
            require!(now < m.cut_ts - m.close_only_secs as i64, PerpsError::CloseOnly);
            require!(now >= m.frozen_until, PerpsError::CloseOnly);
            let entry = m.warm_mark(now)?;
            match side_e {
                Side::Long => require!(entry <= limit_mark, PerpsError::Slippage),
                Side::Short => require!(entry >= limit_mark, PerpsError::Slippage),
            }
            let q = pm::quote_open(side_e, entry, collateral, leverage, m.gain_cap_k, m.open_fee_bps, m.max_leverage)
                .map_err(map_quote_err)?;
            // P2-05: one market cannot reserve more than its share of the allowance and starve the other perps
            let cap = (ctx.accounts.allowance.max_outstanding as u128) * (PER_MARKET_DRAW_BPS as u128) / 10_000;
            require!(
                (m.total_reserved as u128).checked_add(q.reserve as u128).ok_or(PerpsError::Overflow)? <= cap,
                PerpsError::MarketDrawCap
            );
            (q, entry, m.next_position_id, m.borrow_bps_hour, m.mode)
        };

        // collateral and fee to escrow; the fee then goes to Tempo as booked income (book_gain)
        let tp = ctx.accounts.token_program.key();
        token::transfer(
            CpiContext::new(
                tp,
                Transfer {
                    from: ctx.accounts.owner_token.to_account_info(),
                    to: ctx.accounts.escrow.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            ),
            quote.collateral.checked_add(quote.fee).ok_or(PerpsError::Overflow)?,
        )?;
        let signer: &[&[&[u8]]] = &[&[quorum_vaults::seeds::GRANTEE_AUTH, &[ctx.bumps.grantee_auth]]];
        if quote.fee > 0 {
            quorum_vaults::cpi::book_gain(
                CpiContext::new_with_signer(
                    ctx.accounts.quorum_vaults_program.key(),
                    quorum_vaults::cpi::accounts::Repay {
                        vault: ctx.accounts.tempo_vault.to_account_info(),
                        allowance: ctx.accounts.allowance.to_account_info(),
                        source: ctx.accounts.escrow.to_account_info(),
                        treasury: ctx.accounts.tempo_treasury.to_account_info(),
                        grantee_auth: ctx.accounts.grantee_auth.to_account_info(),
                        token_program: ctx.accounts.token_program.to_account_info(),
                    },
                    signer,
                ),
                quote.fee,
            )?;
        }
        // reserve the max gain from Tempo
        if quote.reserve > 0 {
            quorum_vaults::cpi::draw(
                CpiContext::new_with_signer(
                    ctx.accounts.quorum_vaults_program.key(),
                    quorum_vaults::cpi::accounts::Draw {
                        vault: ctx.accounts.tempo_vault.to_account_info(),
                        allowance: ctx.accounts.allowance.to_account_info(),
                        treasury: ctx.accounts.tempo_treasury.to_account_info(),
                        destination: ctx.accounts.escrow.to_account_info(),
                        grantee_auth: ctx.accounts.grantee_auth.to_account_info(),
                        token_program: ctx.accounts.token_program.to_account_info(),
                    },
                    signer,
                ),
                quote.reserve,
            )?;
        }

        {
            let mut m = ctx.accounts.perp_market.load_mut()?;
            m.total_collateral = m.total_collateral.checked_add(quote.collateral).ok_or(PerpsError::Overflow)?;
            m.total_reserved = m.total_reserved.checked_add(quote.reserve).ok_or(PerpsError::Overflow)?;
            match side_e {
                Side::Long => m.oi_long = m.oi_long.checked_add(quote.notional).ok_or(PerpsError::Overflow)?,
                Side::Short => m.oi_short = m.oi_short.checked_add(quote.notional).ok_or(PerpsError::Overflow)?,
            }
            // Wave 1h: the side's open notional stays within the cap set from the pool's depth. Audit PMP-2: the
            // cap follows the pool's live depth (it only goes down).
            ratchet_cap(&mut m, &ctx.accounts.pm_market);
            let side_oi = if side_e == Side::Long { m.oi_long } else { m.oi_short };
            require!(oi_fits(side_oi, m.oi_cap, side_e, entry), PerpsError::OpenInterestCap);
            m.open_positions += 1;
            m.next_position_id += 1;
            m.fees_collected = m.fees_collected.saturating_add(quote.fee);
            // solvency: escrow holds every open position's collateral plus reserved gain
            ctx.accounts.escrow.reload()?;
            let owed = m.total_collateral.checked_add(m.total_reserved).ok_or(PerpsError::Overflow)?;
            require!(ctx.accounts.escrow.amount >= owed, PerpsError::EscrowShort);
        }

        let p = &mut ctx.accounts.position;
        p.market = perp_key;
        p.owner = ctx.accounts.owner.key();
        p.id = id;
        p.side = side;
        p.leverage = leverage;
        p.bump = ctx.bumps.position;
        p.collateral = quote.collateral;
        p.notional = quote.notional;
        p.entry = entry;
        p.ko_yes = quote.ko_yes;
        p.reserve = quote.reserve;
        p.open_fee = quote.fee;
        p.borrow_bps_hour = borrow_bps;
        p.opened_at = now;
        emit!(PositionOpened {
            perp: perp_key,
            position: p.key(),
            owner: p.owner,
            id,
            side,
            leverage,
            collateral: quote.collateral,
            notional: quote.notional,
            entry,
            ko_yes: quote.ko_yes,
            reserve: quote.reserve,
            open_fee: quote.fee,
            mode,
        });
        Ok(())
    }

    /// Owner closes at the current mark (allowed while frozen; not after the cut).
    pub fn close(ctx: Context<Exit>) -> Result<()> {
        close_inner(ctx, 0)
    }

    /// P2-03: `close` with an on-chain floor: reverts with `Slippage` when the payout (after borrow, knock-out and
    /// the mark at send time) is below `min_payout`, so a price move between the client's dry run and the send cannot
    /// cost the trader more than they accepted.
    pub fn close_with_limit(ctx: Context<Exit>, min_payout: u64) -> Result<()> {
        close_inner(ctx, min_payout)
    }

    /// Keeper knocks out a position whose mark history reached its trigger, or whose equity
    /// (collateral + pnl - borrow) is gone. The trader loses the collateral, nothing more.
    pub fn knockout(ctx: Context<Exit>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let p: PerpPosition = (**ctx.accounts.position).clone();
        let x = ctx.accounts.exit_accounts(ctx.bumps.grantee_auth);
        let mut m = ctx.accounts.perp_market.load_mut()?;
        // Once a result is latched (cut, outcome or void) settle_cut / settle_outcome settle every
        // position, knock-out evidence included; a void must give collateral back.
        require!(m.settle_kind == settle_kind::NONE, PerpsError::AlreadySettled);
        let side = Side::from_u8(p.side).ok_or(PerpsError::BadSide)?;
        let mut knocked = m.crossed_since(side, p.ko_yes, p.opened_at);
        let mut mark = m.last_mark;
        if !knocked {
            if let Ok(fresh) = m.fresh_mark(now) {
                mark = fresh;
                knocked = settle_at(&p, fresh, borrow_due(&p, now)?, false)?.knocked;
            }
        }
        require!(knocked, PerpsError::NotKnocked);
        let s = settle_at(&p, mark, 0, true)?;
        finish_exit(&x, &mut m, &p, s, exit::KNOCKOUT, mark)
    }

    /// House channels: the keeper makes the perp close-only until `until` (each watch window),
    /// so nobody trades on a faster replay.
    pub fn freeze_moment(ctx: Context<FreezeMoment>, until: i64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let mut m = ctx.accounts.perp_market.load_mut()?;
        require_keys_eq!(ctx.accounts.keeper.key(), m.keeper, PerpsError::NotKeeper);
        require!(m.is_house == 1, PerpsError::NotHouse);
        require!(until <= now + MAX_FREEZE_SECS, PerpsError::FreezeTooLong);
        m.frozen_until = m.frozen_until.max(until);
        emit!(MomentFrozen { perp: ctx.accounts.perp_market.key(), until: m.frozen_until });
        Ok(())
    }

    /// After the scheduled cut: latch the average mark at the cut (if nothing settled the perp yet) and
    /// settle one position at the latched result. Permissionless. Wave 1g: the average is taken at `cut_ts` from
    /// the samples poked before it. Wave 1h: over `CUT_TWAP_SECS`, covering it all (`StaleMark` otherwise) until
    /// `CUT_GRACE_SECS` after the cut, then at any weight; the market's outcome or void can settle it first.
    pub fn settle_cut(ctx: Context<Exit>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let perp_key = ctx.accounts.perp_market.key();
        let p: PerpPosition = (**ctx.accounts.position).clone();
        let x = ctx.accounts.exit_accounts(ctx.bumps.grantee_auth);
        let mut m = ctx.accounts.perp_market.load_mut()?;
        if m.settle_kind == settle_kind::NONE {
            require!(now >= m.cut_ts, PerpsError::BeforeCut);
            // Wave 1g: latch the average AT the cut from the samples taken before it (poke refuses any at or
            // after the cut). Wave 1h: over `CUT_TWAP_SECS`, and it must cover that whole window, unless
            // `CUT_GRACE_SECS` have passed since the cut: then any weight will do, so a missed poke never strands
            // the perp (with no sample at all in the window, settle_outcome decides).
            let cut = m.cut_ts;
            let (mark, weight) = m.twap_over(cut, CUT_TWAP_SECS as i64).ok_or(PerpsError::StaleMark)?;
            let grace_over = now >= cut.checked_add(CUT_GRACE_SECS).ok_or(PerpsError::Overflow)?;
            if grace_over {
                require!(weight >= CUT_MIN_PARTIAL_SECS, PerpsError::StaleMark);
            } else {
                require!(
                    m.last_mark_ts > 0 && m.last_mark_ts >= cut - m.max_staleness_secs as i64,
                    PerpsError::StaleMark
                );
                require!(weight >= CUT_TWAP_SECS as u64, PerpsError::StaleMark);
            }
            m.settle_kind = settle_kind::CUT;
            m.settle_mark = mark;
            m.settled_at = now;
            emit!(PerpSettled { perp: perp_key, kind: settle_kind::CUT, settle_mark: m.settle_mark, at: now });
        }
        settle_latched(&x, &mut m, &p)
    }

    /// When the market's Verdict (subject = market link, written under the market creator) is
    /// FINAL (past its dispute window, like onair_markets resolve): latch 1.0 for Yes, 0 for No, or
    /// void (collateral back), then settle one position. Permissionless. A verdict written before the
    /// link's `end_ts` never latches (`VerdictNotReady`); settle_cut handles the perp at its cut.
    pub fn settle_outcome(ctx: Context<SettleOutcome>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let perp_key = ctx.accounts.exit.perp_market.key();
        let p: PerpPosition = (**ctx.accounts.exit.position).clone();
        let x = ctx.accounts.exit.exit_accounts(ctx.bumps.exit.grantee_auth);
        let mut m = ctx.accounts.exit.perp_market.load_mut()?;
        if m.settle_kind == settle_kind::NONE {
            let link = &ctx.accounts.market_link;
            // Wave 1h: a voided market (a void verdict, an early or wrong-mode verdict, or onair_markets void_stale
            // with no verdict at all) voids the perp, verdict or not, so no perp is ever left without a way out.
            let link_void = link.outcome == onair_proof::outcome::VOID
                && (link.status == onair_markets::status::VOID || link.status == onair_markets::status::COLLECTED);
            let (k, mark) = if link_void {
                (settle_kind::VOID, 0)
            } else {
                let v = ctx.accounts.verdict.as_ref().ok_or(PerpsError::VerdictNotReady)?;
                latch_verdict(v, link, &m)?
            };
            m.settle_kind = k;
            m.settle_mark = mark;
            m.settled_at = now;
            emit!(PerpSettled { perp: perp_key, kind: k, settle_mark: mark, at: now });
        }
        settle_latched(&x, &mut m, &p)
    }
}

/// What a market verdict latches: 1.0 for Yes, 0 for No, or void (a wrong mode voids).
fn latch_verdict(v: &Verdict, link: &MarketLink, m: &PerpMarket) -> Result<(u8, u64)> {
    require_keys_eq!(v.subject, m.subject, PerpsError::VerdictNotReady);
    require_keys_eq!(v.creator, onair_markets::creator_pda(&link.creator), PerpsError::WrongVerdict);
    // Only a verdict past its dispute window (FINAL) or overturned latches. A wrong mode (onair_proof
    // refuses one when the link is passed; this is a backstop) then voids (collateral back).
    require!(
        v.status == onair_proof::status::FINAL || v.status == onair_proof::status::OVERTURNED,
        PerpsError::VerdictNotReady
    );
    // A verdict written before the market's end never latches (onair_proof refuses one when the link is
    // passed; this is a backstop): the perp then settles at its cut on the average mark instead.
    require!(v.settled_at >= link.end_ts, PerpsError::VerdictNotReady);
    let outcome = if v.mode != m.mode { onair_proof::outcome::VOID } else { v.outcome };
    match outcome {
        onair_proof::outcome::YES => Ok((settle_kind::OUTCOME, pm::ONE)),
        onair_proof::outcome::NO => Ok((settle_kind::OUTCOME, 0)),
        onair_proof::outcome::VOID => Ok((settle_kind::VOID, 0)),
        _ => err!(PerpsError::VerdictNotReady),
    }
}

#[derive(Accounts)]
#[instruction(args: CreatePerpArgs)]
pub struct CreatePerpMarket<'info> {
    /// The Onair admin (any market, unchanged) or, fin-chain, the market's own creator wallet (`market_link.creator`)
    /// on a creator-funded market (see `create_market`). Named `admin` for IDL compatibility.
    #[account(mut, constraint = admin.key() == core_config.admin || admin.key() == market_link.creator @ PerpsError::NotAdmin)]
    pub admin: Signer<'info>,
    #[account(seeds = [onair_core::seeds::CONFIG], bump = core_config.bump, seeds::program = onair_core::ID)]
    pub core_config: Box<Account<'info, CoreConfig>>,
    #[account(init, payer = admin, space = 8 + PerpMarket::SIZE, seeds = [seeds::MARKET, market_link.key().as_ref()], bump)]
    pub perp_market: AccountLoader<'info, PerpMarket>,
    pub market_link: Box<Account<'info, MarketLink>>,
    pub mint: Box<Account<'info, Mint>>,
    #[account(init, payer = admin, seeds = [seeds::ESCROW, perp_market.key().as_ref()], bump, token::mint = mint, token::authority = grantee_auth)]
    pub escrow: Box<Account<'info, TokenAccount>>,
    #[account(seeds = [quorum_vaults::seeds::VAULT, &[quorum_vaults::kind::TEMPO], &[args.mode]], bump = tempo_vault.bump, seeds::program = quorum_vaults::ID)]
    pub tempo_vault: Box<Account<'info, Vault>>,
    /// CHECK: this program's grantee PDA; owns every escrow.
    #[account(seeds = [quorum_vaults::seeds::GRANTEE_AUTH], bump)]
    pub grantee_auth: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    /// The link's pm-AMM market: seeds the mark at creation.
    #[account(address = market_link.pm_market @ PerpsError::WrongLink)]
    pub pm_market: Box<Account<'info, PmMarket>>,
    /// CHECK: the Oracle's pm-AMM LP position [lp, pm_market, market authority]: the cap is sized from its share of
    /// the depth only (RT-B-3).
    #[account(seeds = [b"lp", pm_market.key().as_ref(), market_link.authority.as_ref()], bump, seeds::program = onair_markets::pm_amm::ID)]
    pub oracle_lp: UncheckedAccount<'info>,
    /// CHECK: ZR5 (L1) the relist lock marker `[DELISTED, market_link]`: it must be empty for a creator listing (the admin
    /// ignores it). Only the PDA address is checked here.
    #[account(seeds = [seeds::DELISTED, market_link.key().as_ref()], bump)]
    pub delist_marker: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct DelistPerpMarket<'info> {
    #[account(mut, address = core_config.admin @ PerpsError::NotAdmin)]
    pub admin: Signer<'info>,
    #[account(seeds = [onair_core::seeds::CONFIG], bump = core_config.bump, seeds::program = onair_core::ID)]
    pub core_config: Box<Account<'info, CoreConfig>>,
    #[account(mut, close = rent_to, constraint = perp_market.load()?.market_link == market_link.key() @ PerpsError::WrongLink)]
    pub perp_market: AccountLoader<'info, PerpMarket>,
    pub market_link: Box<Account<'info, MarketLink>>,
    #[account(mut, constraint = escrow.key() == perp_market.load()?.escrow @ PerpsError::WrongLink)]
    pub escrow: Box<Account<'info, TokenAccount>>,
    /// CHECK: this program's grantee PDA; owns every escrow.
    #[account(seeds = [quorum_vaults::seeds::GRANTEE_AUTH], bump)]
    pub grantee_auth: UncheckedAccount<'info>,
    /// CHECK: receives the rent of the perp and its escrow: the market's creator wallet.
    #[account(mut, address = market_link.creator @ PerpsError::WrongLink)]
    pub rent_to: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    /// ZR5 (M1): the admin's token account (escrow mint) that receives any stray tokens sitting in the escrow.
    #[account(mut)]
    pub dust_to: Box<Account<'info, TokenAccount>>,
    /// CHECK: ZR5 (L1) the relist lock marker `[DELISTED, market_link]`, created here.
    #[account(mut, seeds = [seeds::DELISTED, market_link.key().as_ref()], bump)]
    pub delist_marker: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct PokeMark<'info> {
    #[account(mut)]
    pub perp_market: AccountLoader<'info, PerpMarket>,
    #[account(constraint = pm_market.key() == perp_market.load()?.pm_market @ PerpsError::WrongLink)]
    pub pm_market: Box<Account<'info, PmMarket>>,
}

#[derive(Accounts)]
pub struct Open<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [onair_core::seeds::CONFIG], bump = core_config.bump, seeds::program = onair_core::ID)]
    pub core_config: Box<Account<'info, CoreConfig>>,
    /// CHECK: onair_core Excluded PDA for the owner; must not exist.
    #[account(seeds = [onair_core::seeds::EXCLUDED, owner.key().as_ref()], bump, seeds::program = onair_core::ID)]
    pub excluded: UncheckedAccount<'info>,
    #[account(mut)]
    pub perp_market: AccountLoader<'info, PerpMarket>,
    #[account(
        init, payer = owner, space = 8 + PerpPosition::INIT_SPACE,
        seeds = [seeds::POSITION, perp_market.key().as_ref(), owner.key().as_ref(), &perp_market.load()?.next_position_id.to_le_bytes()],
        bump
    )]
    pub position: Box<Account<'info, PerpPosition>>,
    #[account(mut, constraint = owner_token.owner == owner.key() @ PerpsError::WrongTokenAccount,
        constraint = owner_token.mint == perp_market.load()?.mint @ PerpsError::WrongTokenAccount)]
    pub owner_token: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = perp_market.load()?.escrow @ PerpsError::WrongTokenAccount)]
    pub escrow: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = perp_market.load()?.tempo_vault @ PerpsError::WrongVault)]
    pub tempo_vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [quorum_vaults::seeds::ALLOWANCE, tempo_vault.key().as_ref(), crate::ID.as_ref()], bump = allowance.bump, seeds::program = quorum_vaults::ID)]
    pub allowance: Box<Account<'info, Allowance>>,
    /// CHECK: Tempo treasury, matched to the vault.
    #[account(mut, address = tempo_vault.treasury @ PerpsError::WrongVault)]
    pub tempo_treasury: UncheckedAccount<'info>,
    /// CHECK: this program's grantee PDA, signs the draw.
    #[account(seeds = [quorum_vaults::seeds::GRANTEE_AUTH], bump)]
    pub grantee_auth: UncheckedAccount<'info>,
    pub quorum_vaults_program: Program<'info, quorum_vaults::program::QuorumVaults>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    /// Audit PMP-2: the perp's pm-AMM market, for the live depth the open interest cap follows.
    #[account(constraint = pm_market.key() == perp_market.load()?.pm_market @ PerpsError::WrongLink)]
    pub pm_market: Box<Account<'info, PmMarket>>,
}

/// Shared by close, knockout and settle_cut (and embedded in settle_outcome).
#[derive(Accounts)]
pub struct Exit<'info> {
    #[account(mut)]
    pub signer: Signer<'info>,
    #[account(mut)]
    pub perp_market: AccountLoader<'info, PerpMarket>,
    #[account(mut, close = owner, constraint = position.market == perp_market.key() @ PerpsError::WrongLink)]
    pub position: Box<Account<'info, PerpPosition>>,
    /// CHECK: receives the position's rent; must be the position owner.
    #[account(mut, address = position.owner @ PerpsError::NotOwner)]
    pub owner: UncheckedAccount<'info>,
    #[account(mut, constraint = owner_token.owner == position.owner @ PerpsError::WrongTokenAccount,
        constraint = owner_token.mint == perp_market.load()?.mint @ PerpsError::WrongTokenAccount)]
    pub owner_token: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = perp_market.load()?.escrow @ PerpsError::WrongTokenAccount)]
    pub escrow: Box<Account<'info, TokenAccount>>,
    #[account(mut, address = perp_market.load()?.tempo_vault @ PerpsError::WrongVault)]
    pub tempo_vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [quorum_vaults::seeds::ALLOWANCE, tempo_vault.key().as_ref(), crate::ID.as_ref()], bump = allowance.bump, seeds::program = quorum_vaults::ID)]
    pub allowance: Box<Account<'info, Allowance>>,
    /// CHECK: Tempo treasury.
    #[account(mut, address = tempo_vault.treasury @ PerpsError::WrongVault)]
    pub tempo_treasury: UncheckedAccount<'info>,
    /// CHECK: this program's grantee PDA.
    #[account(seeds = [quorum_vaults::seeds::GRANTEE_AUTH], bump)]
    pub grantee_auth: UncheckedAccount<'info>,
    pub quorum_vaults_program: Program<'info, quorum_vaults::program::QuorumVaults>,
    pub token_program: Program<'info, Token>,
}

impl<'info> Exit<'info> {
    fn exit_accounts(&self, grantee_bump: u8) -> ExitAccounts<'info> {
        ExitAccounts {
            perp_key: self.perp_market.key(),
            position_key: self.position.key(),
            owner_token: self.owner_token.to_account_info(),
            escrow: self.escrow.to_account_info(),
            tempo_vault: self.tempo_vault.to_account_info(),
            allowance: self.allowance.to_account_info(),
            tempo_treasury: self.tempo_treasury.to_account_info(),
            grantee_auth: self.grantee_auth.to_account_info(),
            grantee_bump,
            qv_program: self.quorum_vaults_program.key(),
            token_program: self.token_program.to_account_info(),
        }
    }
}

#[derive(Accounts)]
pub struct SettleOutcome<'info> {
    pub exit: Exit<'info>,
    /// The market's verdict; optional (wave 1h): a voided market settles without one.
    #[account(seeds = [onair_proof::seeds::VERDICT, verdict.creator.as_ref(), exit.perp_market.load()?.subject.as_ref()], bump = verdict.bump, seeds::program = onair_proof::ID)]
    pub verdict: Option<Box<Account<'info, Verdict>>>,
    /// The perp's market link: its creator's onair_core Creator PDA must have written the verdict.
    #[account(address = exit.perp_market.load()?.market_link @ PerpsError::WrongLink)]
    pub market_link: Box<Account<'info, MarketLink>>,
}

#[derive(Accounts)]
pub struct FreezeMoment<'info> {
    pub keeper: Signer<'info>,
    #[account(mut)]
    pub perp_market: AccountLoader<'info, PerpMarket>,
}

#[cfg(test)]
mod staircase_tests {
    use super::*;

    fn rng(state: &mut u64) -> u64 {
        *state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        *state >> 33
    }

    /// Property (RT-B-2, replaces the round-2 "never lose a breach"): against the full history the staircase never
    /// reports a MORE extreme value than the truth (no false knock-out: a dip before a position opened never
    /// reaches it) and never a LESS extreme one by more than the total gap of the entries it had to drop. Random
    /// walks far longer than its 32 entries, both directions.
    #[test]
    fn random_walks_never_invent_a_breach_and_lose_at_most_the_dropped_gaps() {
        for seed in 1..200u64 {
            for low in [true, false] {
                let mut st = seed * 7919;
                let mut arr = [Extreme::default(); EXTREMES];
                let mut len = 0u32;
                let mut hist: Vec<(i64, u32)> = vec![];
                let mut lost = 0u64;
                let mut m: i64 = 500_000;
                let mut t: i64 = 1000;
                let steps = 100 + (rng(&mut st) % 700) as i64;
                for _ in 0..steps {
                    t += 1 + (rng(&mut st) % 40) as i64;
                    let r = rng(&mut st) % 100;
                    let d = if r < 60 { (rng(&mut st) % 3000) as i64 } else { (rng(&mut st) % 60000) as i64 };
                    m += if rng(&mut st) % 2 == 0 { d } else { -d };
                    m = m.clamp(1_000, 999_000);
                    // Hover just above/below a trigger sometimes (the marginal breach case).
                    if rng(&mut st) % 9 == 0 {
                        m = if low { 400_001 } else { 600_001 };
                    }
                    lost += push_extreme(&mut arr, &mut len, t, m as u32, low) as u64;
                    hist.push((t, m as u32));
                }
                for &since in hist.iter().map(|(ts, _)| ts).step_by(7) {
                    let truth = hist.iter().filter(|(ts, _)| *ts >= since).map(|(_, mk)| *mk);
                    let truth = if low { truth.min() } else { truth.max() }.unwrap();
                    let got = extreme_since(&arr, len, since).unwrap();
                    if low {
                        assert!(got >= truth, "false low breach seed {seed} since {since}: got {got} truth {truth}");
                        assert!((got - truth) as u64 <= lost, "lost too much seed {seed} since {since}: got {got} truth {truth} lost {lost}");
                    } else {
                        assert!(got <= truth, "false high breach seed {seed} since {since}: got {got} truth {truth}");
                        assert!((truth - got) as u64 <= lost, "lost too much seed {seed} since {since}: got {got} truth {truth} lost {lost}");
                    }
                }
            }
        }
    }

    /// Adversarial walks: a dip, a hover just above it, then a long monotone ladder of distinct marks that forces
    /// many evictions. The dip stays visible up to the dropped gaps (a 2 ppm gap here), and never grows.
    #[test]
    fn ladder_after_dip_keeps_the_dip_up_to_the_dropped_gap() {
        for seed in 1..300u64 {
            for low in [true, false] {
                let mut st = seed * 104729;
                let mut arr = [Extreme::default(); EXTREMES];
                let mut len = 0u32;
                let mut lost = 0u64;
                let (base, dip, hover): (i64, i64, i64) = if low { (500_000, 399_999, 400_001) } else { (500_000, 600_001, 599_999) };
                let mut t = 100i64;
                lost += push_extreme(&mut arr, &mut len, t, base as u32, low) as u64;
                t += 1 + (rng(&mut st) % 30) as i64;
                let dip_t = t;
                lost += push_extreme(&mut arr, &mut len, t, dip as u32, low) as u64;
                t += 1 + (rng(&mut st) % 30) as i64;
                lost += push_extreme(&mut arr, &mut len, t, hover as u32, low) as u64;
                let mut m = hover;
                for _ in 0..(40 + rng(&mut st) % 200) {
                    t += 1 + (rng(&mut st) % 60) as i64;
                    let step = 1 + (rng(&mut st) % 4000) as i64;
                    m = if low { (m + step).min(999_000) } else { (m - step).max(1_000) };
                    lost += push_extreme(&mut arr, &mut len, t, m as u32, low) as u64;
                }
                let got = extreme_since(&arr, len, dip_t).unwrap() as i64;
                if low {
                    assert!(got >= dip && got - dip <= lost as i64, "dip seed {seed}: {got} lost {lost}");
                } else {
                    assert!(got <= dip && dip - got <= lost as i64, "spike seed {seed}: {got} lost {lost}");
                }
            }
        }
    }

    #[test]
    fn judge_repro_keeps_the_breach_up_to_the_dropped_gap() {
        let mut arr = [Extreme::default(); EXTREMES];
        let mut len = 0u32;
        let mut lost = 0u64;
        lost += push_extreme(&mut arr, &mut len, 1, 500_000, true) as u64;
        lost += push_extreme(&mut arr, &mut len, 10, 399_999, true) as u64;
        lost += push_extreme(&mut arr, &mut len, 11, 400_001, true) as u64;
        for i in 0..40u32 {
            lost += push_extreme(&mut arr, &mut len, 20 + i as i64 * 30, 420_000 + i * 20_000 / 2, true) as u64;
        }
        assert!(extreme_since(&arr, len, 5).unwrap() as u64 <= 399_999 + lost);
    }

    /// RT-B-2 (attacker unit test from the red team): a long opened after a dip is never knocked out by it, however
    /// long keepers keep poking a recovering market.
    #[test]
    fn merge_does_not_walk_an_old_dip_into_the_future() {
        let mut arr = [Extreme::default(); EXTREMES];
        let mut len = 0u32;
        let dip_t = 1_000i64;
        let dip = 480_000u32;
        push_extreme(&mut arr, &mut len, dip_t, dip, true);
        let open_t = dip_t + 45;
        let entry = 507_000u64;
        let ko = pm::knockout_yes(Side::Long, entry, 20).unwrap(); // 481_650
        for i in 1..400u32 {
            let t = dip_t + 5 * i as i64;
            push_extreme(&mut arr, &mut len, t, dip + 3_000 * i, true);
            if t >= open_t {
                if let Some(e) = extreme_since(&arr, len, open_t) {
                    assert!(e as u64 > ko, "position opened after the dip is reported knocked by the dip: t {t} evidence {e}");
                }
            }
        }
    }

    /// R2: with equal gaps the NEWEST entry is dropped, so a steady one-directional recovery never forgets the oldest
    /// (most valuable) extreme: a position opened before the dip still sees it after thousands of pokes.
    #[test]
    fn uniform_ramp_keeps_the_oldest_extreme() {
        let mut arr = [Extreme::default(); EXTREMES];
        let mut len = 0u32;
        push_extreme(&mut arr, &mut len, 1_000, 480_000, true);
        for i in 1..3_000u32 {
            push_extreme(&mut arr, &mut len, 1_000 + 5 * i as i64, 480_000 + 1_700 * i, true);
        }
        assert_eq!(extreme_since(&arr, len, 1_000), Some(480_000), "the dip survives a uniform ramp");
        // and no false knock-out: a position opened later never sees a mark below the true minimum after its open
        let open_t = 1_000 + 5 * 1_500;
        let e = extreme_since(&arr, len, open_t).unwrap();
        assert!(e >= 480_000 + 1_700 * 1_500, "evidence after open is never more extreme than the real history: {e}");
    }

    /// RT-B-2: a position opened BEFORE the dip still sees it while the dip is in the staircase.
    #[test]
    fn a_dip_after_open_is_still_seen() {
        let mut arr = [Extreme::default(); EXTREMES];
        let mut len = 0u32;
        push_extreme(&mut arr, &mut len, 100, 505_000, true);
        push_extreme(&mut arr, &mut len, 150, 480_000, true);
        for i in 1..20u32 {
            push_extreme(&mut arr, &mut len, 150 + 5 * i as i64, 480_000 + 3_000 * i, true);
        }
        assert_eq!(extreme_since(&arr, len, 120), Some(480_000));
    }
}
