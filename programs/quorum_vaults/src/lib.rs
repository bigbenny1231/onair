//! quorum_vaults: four agent-run vaults (Sentinel, Oracle, Tempo, Herald) per mode.
//!
//! A quorum of agent keys (M of N per kind) signs every discretionary move through propose / approve /
//! execute, each carrying the hash of the agent's Claude review. Routine moves run inside standing
//! allowances the quorum signed: a grantee program (onair_calls for Sentinel seeds, onair_perps for
//! Tempo reserves) draws and repays by CPI. The policy key is held by a Squads v4 multisig off chain;
//! this program only stores its pubkey.
//!
//! Accounting: `free + reserved` always equals what the treasury holds for the vault, `outstanding`
//! always equals the sum of every allowance's outstanding, and NAV = free + reserved + outstanding +
//! deployed + nav_adjust.
#![allow(deprecated)]
use anchor_lang::prelude::*;
use anchor_spl::token_interface::{
    self, Burn, Mint, MintTo, TokenAccount, TokenInterface, TransferChecked,
};
use onair_math::vault as vm;

pub mod events;
pub use events::*;

declare_id!("4szJ8jCMEZ9uLws3ioQfxgvgrsdFH5VVMaRAC26w4Jug");

pub mod seeds {
    pub const VAULT: &[u8] = b"vault";
    pub const ALLOWANCE: &[u8] = b"allowance";
    /// Seeds a grantee program signs with when it draws: [GRANTEE_AUTH].
    pub const GRANTEE_AUTH: &[u8] = b"onair_grantee";
    /// [REGISTRY]: who may create vaults.
    pub const REGISTRY: &[u8] = b"registry";
    /// [TREASURY, vault]: token account holding the vault's free + reserved funds.
    pub const TREASURY: &[u8] = b"treasury";
    /// [SHARES, vault]: share mint.
    pub const SHARES: &[u8] = b"shares";
    /// [ESCROW, vault]: share account holding shares queued for withdrawal.
    pub const ESCROW: &[u8] = b"escrow";
    /// [PROPOSAL, vault, id u64 le].
    pub const PROPOSAL: &[u8] = b"proposal";
    /// [WITHDRAW, vault, seq u64 le].
    pub const WITHDRAW: &[u8] = b"withdraw";
}

pub mod kind {
    pub const SENTINEL: u8 = 0;
    pub const ORACLE: u8 = 1;
    pub const TEMPO: u8 = 2;
    pub const HERALD: u8 = 3;

    /// (threshold, signers) per kind: Sentinel 3-of-5, Oracle 4-of-7, Tempo 3-of-4, Herald 2-of-3.
    pub fn quorum(kind: u8) -> Option<(u8, u8)> {
        match kind {
            SENTINEL => Some((3, 5)),
            ORACLE => Some((4, 7)),
            TEMPO => Some((3, 4)),
            HERALD => Some((2, 3)),
            _ => None,
        }
    }
}

pub mod action {
    /// Move `amount` from the treasury to `target` (a token account), counted as deployed.
    pub const TRANSFER: u8 = 0;
    pub const UNPAUSE: u8 = 1;
    /// Set nav_adjust to `adjust` with no step limit.
    pub const MARK_NAV: u8 = 2;
    /// Standing allowance for grantee program `target`: max_per_draw = amount, max_outstanding = param.
    pub const SET_ALLOWANCE: u8 = 3;
}

pub mod status {
    pub const OPEN: u8 = 0;
    pub const APPROVED: u8 = 1;
    pub const EXECUTED: u8 = 2;
    pub const CANCELLED: u8 = 3;
}

pub const MAX_SIGNERS: usize = 7;
/// Floor on withdraw_delay: the pause window that lets agents stop a rogue mark before it is cashed out.
pub const MIN_WITHDRAW_DELAY: i64 = 3_600;
/// Minimum seconds between two NAV marks (single-signer or quorum).
pub const MIN_MARK_INTERVAL: i64 = 300;
/// A single signer may hold nav_adjust within +/- (deployed * this / 10_000). Larger moves need a quorum MarkNav.
pub const MAX_SOLO_ADJUST_BPS: u128 = 5_000;
/// RT-B-1: one signer's marks move nav_adjust at most `max_mark_step_bps` of base NAV away from the value it had at
/// the start of this window, however many marks it makes (300 s apart they used to walk NAV up 2% every 5 minutes).
pub const SOLO_DRIFT_WINDOW: i64 = 86_400;
/// RT-B-7: a withdrawal request must be at least this many bps of the share supply (or the owner's whole balance).
pub const MIN_REQUEST_SHARES_BPS: u128 = 1;
/// P2-01: an allowance's `outstanding` is priced at `10_000 - exit_haircut_bps` of par for withdrawals (deposits and the
/// NAV shown to the UI stay at par), so an LP cannot leave at par just before a lent-out loss is realized. The haircut
/// stays in the vault for the remaining LPs. New allowances start at the default; a SetAllowance proposal's `adjust`
/// (1..=MAX) sets it, 0 keeps the current value.
pub const DEFAULT_EXIT_HAIRCUT_BPS: u16 = 1_000;
pub const MAX_EXIT_HAIRCUT_BPS: u16 = 5_000;
/// P2-01: a withdrawal waits (stays queued) while paying it would leave free funds under this share of NAV.
pub const MIN_FREE_BPS: u128 = 2_000;
/// P2-02: one quorum MarkNav moves nav_adjust at most this share of base NAV.
pub const QUORUM_MAX_STEP_BPS: u16 = 2_500;
/// P2-02: while withdrawals are queued, a solo mark may raise NAV at most this share of base NAV per drift window.
pub const SOLO_UP_QUEUED_BPS: u16 = 50;
/// P2-02: after a mark-down, deposits are priced at the pre-mark NAV for this long (no buying in at a rogue low mark).
/// The premium over NAV that the anchor charges decays linearly to zero over this long (NF-3), and a further
/// mark-down re-anchors from the decayed value, so slow drift never keeps deposits priced at a stale high NAV.
pub const DEPOSIT_ANCHOR_SECS: i64 = 86_400;
/// NF-4 / R3-4: quorum marks are also bounded cumulatively: nav_adjust stays within QUORUM_WINDOW_BPS of base
/// NAV of where it was when the window began (per-step cap alone allowed +/-25% every 300 s).
pub const QUORUM_DRIFT_WINDOW: i64 = 86_400;
pub const QUORUM_WINDOW_BPS: u16 = 2_500;
pub const MODE_PLAY: u8 = 0;
pub const MODE_REAL: u8 = 1;
/// Native mint (wrapped SOL), the only mint a Real-mode vault takes.
pub const NATIVE_MINT: Pubkey = pubkey!("So11111111111111111111111111111111111111112");

/// FROZEN INTERFACE (wave 0). PDA seeds: [VAULT, &[kind], &[mode]]. Fields after `bump` appended in wave 1.
#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub kind: u8,
    pub mode: u8,
    pub mint: Pubkey,
    /// Token account owned by this vault PDA.
    pub treasury: Pubkey,
    pub share_mint: Pubkey,
    /// Free, reserved for open obligations, and lent out to grantees, in mint base units.
    pub free: u64,
    pub reserved: u64,
    pub outstanding: u64,
    pub paused: bool,
    pub bump: u8,
    // ---- appended (wave 1) ----
    /// Policy key, held by a Squads v4 multisig.
    pub admin: Pubkey,
    pub threshold: u8,
    pub signer_count: u8,
    pub signers: [Pubkey; MAX_SIGNERS],
    /// Bumps on every signer change; approvals from an older set stop counting.
    pub signer_epoch: u32,
    /// Cost basis of funds moved out by Transfer proposals (strategy positions).
    pub deployed: u64,
    /// Marked value change of deployed funds.
    pub nav_adjust: i64,
    pub nav_marked_at: i64,
    /// Seconds a withdrawal request waits before it can be processed (the epoch).
    pub withdraw_delay: i64,
    /// Max NAV after a deposit; 0 means no cap.
    pub deposit_cap: u64,
    /// Max NAV change one agent may make in one mark_nav or return_funds.
    pub max_mark_step_bps: u16,
    pub proposal_ttl: i64,
    pub next_proposal: u64,
    pub queue_head: u64,
    pub queue_tail: u64,
    pub queued_shares: u64,
    pub treasury_bump: u8,
    pub share_bump: u8,
    pub escrow_bump: u8,
    pub total_gain: u64,
    pub total_loss: u64,
    // ---- appended (red-team fixes) ----
    /// nav_adjust when the current solo-drift window started, and when it started (RT-B-1).
    pub solo_anchor_adjust: i64,
    pub solo_anchor_at: i64,
    // ---- appended (zero-residual round, P2-01 / P2-02) ----
    /// Sum over allowances of floor(outstanding * exit_haircut_bps / 10_000): what withdrawals do not pay on lent funds.
    pub exit_discount: u64,
    /// NAV before the latest mark-down and when it happened: deposits within `DEPOSIT_ANCHOR_SECS` pay max(nav, this).
    pub nav_anchor: u64,
    pub nav_anchor_at: i64,
    // ---- appended (P2/P3 round 2, NF-4) ----
    /// nav_adjust when the current quorum-mark window started, and when it started.
    pub quorum_anchor_adjust: i64,
    pub quorum_anchor_at: i64,
}

/// R3-4: the reference the quorum-mark window cap is measured from at `now`: the stored anchor moved toward the live
/// `nav_adjust` by QUORUM_WINDOW_BPS of base NAV per QUORUM_DRIFT_WINDOW (never past it). A vault that never had a quorum
/// mark (`quorum_anchor_at == 0`) starts from its current `nav_adjust`.
pub fn vault_quorum_anchor(v: &Vault, base: u64, now: i64) -> i64 {
    if v.quorum_anchor_at == 0 {
        return v.nav_adjust;
    }
    let elapsed = now.saturating_sub(v.quorum_anchor_at).clamp(0, QUORUM_DRIFT_WINDOW) as i128;
    let allowance = base as i128 * QUORUM_WINDOW_BPS as i128 / vm::BPS as i128;
    let catch_up = allowance * elapsed / QUORUM_DRIFT_WINDOW as i128;
    let gap = v.nav_adjust as i128 - v.quorum_anchor_adjust as i128;
    (v.quorum_anchor_adjust as i128 + gap.clamp(-catch_up, catch_up)) as i64
}

impl Vault {
    pub fn nav(&self) -> Result<u64> {
        vm::nav(self.free, self.reserved, self.outstanding, self.deployed, self.nav_adjust)
            .ok_or_else(|| error!(VaultError::MathOverflow))
    }
    /// NAV that withdrawals are priced at: lent-out funds count at (1 - haircut).
    pub fn exit_nav(&self) -> Result<u64> {
        Ok(self.nav()?.saturating_sub(self.exit_discount))
    }
    /// NAV that deposits are priced at: after a mark-down, the pre-mark NAV, with the premium over the current NAV
    /// decaying linearly to zero over `DEPOSIT_ANCHOR_SECS` (NF-3).
    pub fn deposit_nav(&self, now: i64) -> Result<u64> {
        Ok(self.anchored_nav(now, self.nav()?))
    }
    fn anchored_nav(&self, now: i64, nav: u64) -> u64 {
        let el = now.saturating_sub(self.nav_anchor_at);
        if self.nav_anchor_at > 0 && el < DEPOSIT_ANCHOR_SECS && self.nav_anchor > nav {
            let premium = (self.nav_anchor - nav) as u128;
            nav + (premium * (DEPOSIT_ANCHOR_SECS - el.max(0)) as u128 / DEPOSIT_ANCHOR_SECS as u128) as u64
        } else {
            nav
        }
    }
    /// Remember the NAV before a mark that lowered it. A further mark-down re-anchors from the decayed premium (it
    /// never extends an older, higher anchor), so only recent, rapid marks accumulate.
    fn note_mark(&mut self, nav_before: u64, nav_after: u64, now: i64) {
        if nav_after < nav_before {
            self.nav_anchor = self.anchored_nav(now, nav_before);
            self.nav_anchor_at = now;
        }
    }
    pub fn signer_index(&self, key: &Pubkey) -> Option<usize> {
        self.signers[..self.signer_count as usize].iter().position(|s| s == key)
    }
}

/// FROZEN INTERFACE (wave 0). Standing allowance the quorum signed for a grantee program.
/// PDA seeds: [ALLOWANCE, vault.as_ref(), grantee_program.as_ref()]. Fields after `bump` appended in wave 1.
#[account]
#[derive(InitSpace)]
pub struct Allowance {
    pub vault: Pubkey,
    pub grantee_program: Pubkey,
    pub max_per_draw: u64,
    pub max_outstanding: u64,
    pub outstanding: u64,
    pub bump: u8,
    // ---- appended (wave 1) ----
    /// PDA [GRANTEE_AUTH] of grantee_program, the only key that may draw or repay.
    pub grantee_auth: Pubkey,
    pub total_drawn: u64,
    pub total_repaid: u64,
    pub total_loss: u64,
    pub proposal: u64,
    pub updated_at: i64,
    // ---- appended (zero-residual round, P2-01) ----
    /// Withdrawals price this allowance's outstanding at (10_000 - this) bps of par.
    pub exit_haircut_bps: u16,
}

fn discount_of(outstanding: u64, bps: u16) -> u64 {
    ((outstanding as u128) * (bps as u128) / (vm::BPS as u128)) as u64
}

/// Sets an allowance's outstanding and/or haircut and keeps the vault's exit_discount equal to the sum of its allowances'.
fn reprice(v: &mut Vault, a: &mut Allowance, outstanding: u64, bps: u16) -> Result<()> {
    let old = discount_of(a.outstanding, a.exit_haircut_bps);
    a.outstanding = outstanding;
    a.exit_haircut_bps = bps;
    let new = discount_of(outstanding, bps);
    v.exit_discount = add(sub(v.exit_discount, old)?, new)?;
    Ok(())
}

/// Who may create vaults. Seeds [REGISTRY].
#[account]
#[derive(InitSpace)]
pub struct Registry {
    pub admin: Pubkey,
    pub vault_count: u8,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Proposal {
    pub vault: Pubkey,
    pub id: u64,
    pub proposer: Pubkey,
    pub action: u8,
    pub amount: u64,
    pub target: Pubkey,
    pub param: u64,
    pub adjust: i64,
    /// Hash of the full rationale (the agent's Claude review), stored off chain.
    pub rationale_hash: [u8; 32],
    /// Bit i set when signers[i] approved.
    pub approvals: u8,
    pub approval_count: u8,
    pub signer_epoch: u32,
    pub status: u8,
    pub created_at: i64,
    pub expires_at: i64,
    pub executed_at: i64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct WithdrawRequest {
    pub vault: Pubkey,
    pub owner: Pubkey,
    pub seq: u64,
    pub shares: u64,
    pub requested_at: i64,
    pub ready_at: i64,
    pub bump: u8,
    // ---- appended (red-team fixes) ----
    /// What the shares were worth when requested: the payout is min(this, their worth at processing), so a NAV
    /// raised after the request cannot be cashed out by it (RT-B-1).
    pub assets_cap: u64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub struct Policy {
    pub withdraw_delay: i64,
    pub deposit_cap: u64,
    pub max_mark_step_bps: u16,
    pub proposal_ttl: i64,
}

impl Policy {
    fn validate(&self) -> Result<()> {
        require!((MIN_WITHDRAW_DELAY..=30 * 86_400).contains(&self.withdraw_delay), VaultError::BadPolicy);
        require!((60..=30 * 86_400).contains(&self.proposal_ttl), VaultError::BadPolicy);
        require!(self.max_mark_step_bps <= 2_000, VaultError::BadPolicy);
        Ok(())
    }
    fn apply(&self, v: &mut Vault) {
        v.withdraw_delay = self.withdraw_delay;
        v.deposit_cap = self.deposit_cap;
        v.max_mark_step_bps = self.max_mark_step_bps;
        v.proposal_ttl = self.proposal_ttl;
    }
}

fn set_signers(v: &mut Vault, signers: &[Pubkey]) -> Result<()> {
    let (threshold, count) = kind::quorum(v.kind).ok_or(VaultError::BadKind)?;
    require!(signers.len() == count as usize, VaultError::BadSignerSet);
    for (i, s) in signers.iter().enumerate() {
        require!(*s != Pubkey::default(), VaultError::BadSignerSet);
        require!(!signers[..i].contains(s), VaultError::BadSignerSet);
    }
    v.threshold = threshold;
    v.signer_count = count;
    v.signers = [Pubkey::default(); MAX_SIGNERS];
    v.signers[..signers.len()].copy_from_slice(signers);
    v.signer_epoch = v.signer_epoch.checked_add(1).ok_or(VaultError::MathOverflow)?;
    Ok(())
}

fn add(a: u64, b: u64) -> Result<u64> {
    a.checked_add(b).ok_or_else(|| error!(VaultError::MathOverflow))
}
fn sub(a: u64, b: u64) -> Result<u64> {
    a.checked_sub(b).ok_or_else(|| error!(VaultError::MathOverflow))
}

/// Reads an SPL / Token-2022 token account from an unchecked account and checks its owner program.
fn read_token_account(ai: &AccountInfo, token_program: &Pubkey) -> Result<TokenAccount> {
    require_keys_eq!(*ai.owner, *token_program, VaultError::BadTokenAccount);
    let data = ai.try_borrow_data()?;
    TokenAccount::try_deserialize(&mut &data[..]).map_err(|_| error!(VaultError::BadTokenAccount))
}

fn check_token_program(key: &Pubkey) -> Result<()> {
    require!(
        *key == anchor_spl::token::ID || *key == anchor_spl::token_2022::ID,
        VaultError::BadTokenProgram
    );
    Ok(())
}

macro_rules! vault_seeds {
    ($v:expr) => {
        &[seeds::VAULT, &[$v.kind], &[$v.mode], &[$v.bump]]
    };
}

#[program]
pub mod quorum_vaults {
    use super::*;

    /// One-time: records the admin (Squads-held policy key) allowed to create vaults.
    pub fn init_registry(ctx: Context<InitRegistry>) -> Result<()> {
        let r = &mut ctx.accounts.registry;
        r.admin = ctx.accounts.admin.key();
        r.vault_count = 0;
        r.bump = ctx.bumps.registry;
        emit!(RegistryInitialized { admin: r.admin });
        Ok(())
    }

    /// Creates the vault for (kind, mode) with its treasury, share mint and withdrawal escrow.
    pub fn initialize_vault(
        ctx: Context<InitializeVault>,
        vault_kind: u8,
        mode: u8,
        signers: Vec<Pubkey>,
        policy: Policy,
    ) -> Result<()> {
        require!(mode <= MODE_REAL, VaultError::BadMode);
        let mint = ctx.accounts.mint.key();
        if mode == MODE_REAL {
            require_keys_eq!(mint, NATIVE_MINT, VaultError::BadMint);
        } else {
            require_keys_neq!(mint, NATIVE_MINT, VaultError::BadMint);
        }
        policy.validate()?;
        let admin = ctx.accounts.registry.admin;
        let v = &mut ctx.accounts.vault;
        v.kind = vault_kind;
        v.mode = mode;
        set_signers(v, &signers)?;
        v.mint = mint;
        v.treasury = ctx.accounts.treasury.key();
        v.share_mint = ctx.accounts.share_mint.key();
        v.free = 0;
        v.reserved = 0;
        v.outstanding = 0;
        v.paused = false;
        v.bump = ctx.bumps.vault;
        v.admin = admin;
        v.treasury_bump = ctx.bumps.treasury;
        v.share_bump = ctx.bumps.share_mint;
        v.escrow_bump = ctx.bumps.escrow;
        policy.apply(v);
        let threshold = v.threshold;
        let vault = v.key();
        let r = &mut ctx.accounts.registry;
        r.vault_count = r.vault_count.checked_add(1).ok_or(VaultError::MathOverflow)?;
        emit!(VaultInitialized { vault, kind: vault_kind, mode, mint, admin, threshold, signers });
        Ok(())
    }

    /// Deposit `amount` of the vault's mint for shares at NAV (floor).
    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        require!(amount > 0, VaultError::ZeroAmount);
        let v = &ctx.accounts.vault;
        require!(!v.paused, VaultError::Paused);
        let now = Clock::get()?.unix_timestamp;
        require!(now > v.nav_marked_at, VaultError::NavJustMarked);
        let nav = v.nav()?;
        if v.deposit_cap > 0 {
            require!(add(nav, amount)? <= v.deposit_cap, VaultError::DepositCap);
        }
        let supply = ctx.accounts.share_mint.supply;
        // P2-02: priced at the pre-mark-down NAV for a day after a mark-down
        let shares = vm::shares_for_deposit(amount, supply, v.deposit_nav(now)?).ok_or(VaultError::MathOverflow)?;
        require!(shares > 0, VaultError::ZeroShares);
        token_interface::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.source.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.treasury.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            ),
            amount,
            ctx.accounts.mint.decimals,
        )?;
        let v = &ctx.accounts.vault;
        token_interface::mint_to(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                MintTo {
                    mint: ctx.accounts.share_mint.to_account_info(),
                    to: ctx.accounts.share_account.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                &[vault_seeds!(v)],
            ),
            shares,
        )?;
        let v = &mut ctx.accounts.vault;
        v.free = add(v.free, amount)?;
        let nav_after = v.nav()?;
        emit!(Deposited {
            vault: v.key(),
            owner: ctx.accounts.owner.key(),
            amount,
            shares,
            nav_after,
            share_price_e9: vm::share_price_e9(add(supply, shares)?, nav_after),
        });
        Ok(())
    }

    /// Queue `shares` for withdrawal. Shares move to the vault's escrow; assets are priced at NAV when
    /// the request is processed, after `withdraw_delay`.
    pub fn request_withdraw(ctx: Context<RequestWithdraw>, shares: u64) -> Result<()> {
        require!(shares > 0, VaultError::ZeroAmount);
        let supply = ctx.accounts.share_mint.supply;
        // RT-B-7: no 1-share slot spam; a remainder smaller than the minimum may still leave as a whole.
        require!(
            (shares as u128) * 10_000 >= (supply as u128) * MIN_REQUEST_SHARES_BPS
                || shares == ctx.accounts.share_account.amount,
            VaultError::RequestTooSmall
        );
        let assets_cap = vm::assets_for_shares(shares, supply, ctx.accounts.vault.exit_nav()?).ok_or(VaultError::MathOverflow)?;
        token_interface::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.share_account.to_account_info(),
                    mint: ctx.accounts.share_mint.to_account_info(),
                    to: ctx.accounts.escrow.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            ),
            shares,
            ctx.accounts.share_mint.decimals,
        )?;
        let now = Clock::get()?.unix_timestamp;
        let v = &mut ctx.accounts.vault;
        let seq = v.queue_tail;
        let ready_at = now.checked_add(v.withdraw_delay).ok_or(VaultError::MathOverflow)?;
        v.queue_tail = add(v.queue_tail, 1)?;
        v.queued_shares = add(v.queued_shares, shares)?;
        let vault = v.key();
        let r = &mut ctx.accounts.request;
        r.vault = vault;
        r.owner = ctx.accounts.owner.key();
        r.seq = seq;
        r.shares = shares;
        r.requested_at = now;
        r.ready_at = ready_at;
        r.bump = ctx.bumps.request;
        r.assets_cap = assets_cap;
        emit!(WithdrawRequested { vault, owner: r.owner, seq, shares, ready_at });
        Ok(())
    }

    /// Process up to `max` queued withdrawals in order. remaining_accounts: triples of
    /// [request (mut), owner's token account for the vault mint (mut), owner (mut, rent back)].
    /// Stops at the first request that is not ready or that free funds cannot cover.
    pub fn process_withdrawals<'info>(
        ctx: Context<'info, ProcessWithdrawals<'info>>,
        max: u8,
    ) -> Result<()> {
        require!(!ctx.accounts.vault.paused, VaultError::Paused);
        let now = Clock::get()?.unix_timestamp;
        let rem = ctx.remaining_accounts;
        require!(rem.len() % 3 == 0, VaultError::BadRemainingAccounts);
        require!(now > ctx.accounts.vault.nav_marked_at, VaultError::NavJustMarked);
        let mut done: u8 = 0;
        let token_program = ctx.accounts.token_program.key();
        for chunk in rem.chunks(3) {
            if done >= max {
                break;
            }
            let (req_ai, dest_ai, owner_ai) = (&chunk[0], &chunk[1], &chunk[2]);
            require_keys_eq!(*req_ai.owner, crate::ID, VaultError::BadRemainingAccounts);
            let req = {
                let data = req_ai.try_borrow_data()?;
                WithdrawRequest::try_deserialize(&mut &data[..])?
            };
            let v = &ctx.accounts.vault;
            require_keys_eq!(req.vault, v.key(), VaultError::BadRemainingAccounts);
            require!(req.seq == v.queue_head, VaultError::OutOfOrder);
            if now < req.ready_at {
                break;
            }
            require_keys_eq!(*owner_ai.key, req.owner, VaultError::BadRemainingAccounts);
            // a cancelled slot (shares == 0) pays nothing, so it needs no destination: it must not be
            // clogged by an owner who never created a collateral token account
            if req.shares > 0 {
                let dest = read_token_account(dest_ai, &token_program)?;
                require_keys_eq!(dest.mint, v.mint, VaultError::BadTokenAccount);
                require_keys_eq!(dest.owner, req.owner, VaultError::BadTokenAccount);
            }
            let supply = ctx.accounts.share_mint.supply;
            let nav = v.nav()?;
            // min(worth at request, worth now): a mark that raised NAV after the request cannot be cashed out by it.
            // P2-01: lent-out funds are priced with the exit haircut; the haircut stays in the vault.
            let assets = vm::assets_for_shares(req.shares, supply, v.exit_nav()?).ok_or(VaultError::MathOverflow)?.min(req.assets_cap);
            // P2-01 / NF-5: the most this crank can pay without taking free funds under MIN_FREE_BPS of the remaining NAV:
            // free - a >= MIN_FREE * (nav - a)  <=>  a <= (free*BPS - nav*MIN_FREE) / (BPS - MIN_FREE).
            let headroom = {
                let num = (v.free as u128) * (vm::BPS as u128);
                let sub_ = (nav as u128) * MIN_FREE_BPS;
                if num <= sub_ { 0u128 } else { ((num - sub_) / (vm::BPS as u128 - MIN_FREE_BPS)).min(v.free as u128) }
            };
            if req.shares > 0 && (assets as u128) > headroom {
                // Partial fill: pay the share of the head request that fits, leave the rest queued (so an oversized
                // request cannot freeze the queue: it drains as funds come back, and cancel stays the owner's).
                let part = ((req.shares as u128) * headroom / (assets as u128)) as u64;
                let part_assets = if part == 0 { 0 } else { (((assets as u128) * (part as u128)) / (req.shares as u128)) as u64 };
                if part == 0 || part_assets == 0 {
                    break;
                }
                let signer: &[&[&[u8]]] = &[vault_seeds!(v)];
                token_interface::burn(
                    CpiContext::new_with_signer(
                        token_program,
                        Burn {
                            mint: ctx.accounts.share_mint.to_account_info(),
                            from: ctx.accounts.escrow.to_account_info(),
                            authority: ctx.accounts.vault.to_account_info(),
                        },
                        signer,
                    ),
                    part,
                )?;
                token_interface::transfer_checked(
                    CpiContext::new_with_signer(
                        token_program,
                        TransferChecked {
                            from: ctx.accounts.treasury.to_account_info(),
                            mint: ctx.accounts.mint.to_account_info(),
                            to: dest_ai.clone(),
                            authority: ctx.accounts.vault.to_account_info(),
                        },
                        signer,
                    ),
                    part_assets,
                    ctx.accounts.mint.decimals,
                )?;
                ctx.accounts.share_mint.reload()?;
                // rewrite the request with the remaining shares and a proportionally reduced cap
                let mut left = req.clone();
                left.shares = req.shares - part;
                left.assets_cap = req.assets_cap - ((req.assets_cap as u128) * (part as u128) / (req.shares as u128)) as u64;
                {
                    let mut data = req_ai.try_borrow_mut_data()?;
                    let mut w: &mut [u8] = &mut data[..];
                    left.try_serialize(&mut w)?;
                }
                let v = &mut ctx.accounts.vault;
                v.free = sub(v.free, part_assets)?;
                v.queued_shares = sub(v.queued_shares, part)?;
                emit!(WithdrawPartiallyProcessed {
                    vault: v.key(),
                    owner: req.owner,
                    seq: req.seq,
                    shares: part,
                    assets: part_assets,
                    remaining_shares: left.shares,
                    nav_after: v.nav()?,
                });
                done += 1;
                break;
            }
            if assets > v.free {
                break;
            }
            let signer: &[&[&[u8]]] = &[vault_seeds!(v)];
            // a cancelled request has shares == 0: nothing to burn or pay, it only frees the queue slot
            if req.shares > 0 {
                token_interface::burn(
                    CpiContext::new_with_signer(
                        token_program,
                        Burn {
                            mint: ctx.accounts.share_mint.to_account_info(),
                            from: ctx.accounts.escrow.to_account_info(),
                            authority: ctx.accounts.vault.to_account_info(),
                        },
                        signer,
                    ),
                    req.shares,
                )?;
            }
            if assets > 0 {
                token_interface::transfer_checked(
                    CpiContext::new_with_signer(
                        token_program,
                        TransferChecked {
                            from: ctx.accounts.treasury.to_account_info(),
                            mint: ctx.accounts.mint.to_account_info(),
                            to: dest_ai.clone(),
                            authority: ctx.accounts.vault.to_account_info(),
                        },
                        signer,
                    ),
                    assets,
                    ctx.accounts.mint.decimals,
                )?;
            }
            ctx.accounts.share_mint.reload()?;
            // close the request, rent back to its owner
            let lamports = req_ai.lamports();
            **owner_ai.try_borrow_mut_lamports()? =
                owner_ai.lamports().checked_add(lamports).ok_or(VaultError::MathOverflow)?;
            **req_ai.try_borrow_mut_lamports()? = 0;
            req_ai.assign(&anchor_lang::system_program::ID);
            req_ai.resize(0)?;
            let v = &mut ctx.accounts.vault;
            v.free = sub(v.free, assets)?;
            v.queue_head = add(v.queue_head, 1)?;
            v.queued_shares = sub(v.queued_shares, req.shares)?;
            emit!(WithdrawProcessed {
                vault: v.key(),
                owner: req.owner,
                seq: req.seq,
                shares: req.shares,
                assets,
                nav_after: v.nav()?,
            });
            done += 1;
        }
        let v = &ctx.accounts.vault;
        emit!(WithdrawalsCranked { vault: v.key(), processed: done, queue_head: v.queue_head });
        Ok(())
    }

    /// The owner takes back a request that has not been served: the escrowed shares return to the owner's
    /// share account at once. The request stays in the queue as an empty (0 share) slot that the next
    /// crank closes and skips, so queue order never breaks. Works while paused.
    pub fn cancel_withdraw(ctx: Context<CancelWithdraw>) -> Result<()> {
        let r = &mut ctx.accounts.request;
        let shares = r.shares;
        require!(shares > 0, VaultError::ZeroAmount);
        let v = &ctx.accounts.vault;
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.escrow.to_account_info(),
                    mint: ctx.accounts.share_mint.to_account_info(),
                    to: ctx.accounts.share_account.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                &[vault_seeds!(v)],
            ),
            shares,
            ctx.accounts.share_mint.decimals,
        )?;
        r.shares = 0;
        r.ready_at = 0;
        let (vault, owner, seq) = (r.vault, r.owner, r.seq);
        let v = &mut ctx.accounts.vault;
        v.queued_shares = sub(v.queued_shares, shares)?;
        emit!(WithdrawCancelled { vault, owner, seq, shares });
        Ok(())
    }

    /// A quorum signer proposes a move; the proposer's approval counts at once.
    #[allow(clippy::too_many_arguments)]
    pub fn propose(
        ctx: Context<Propose>,
        action_kind: u8,
        amount: u64,
        target: Pubkey,
        param: u64,
        adjust: i64,
        rationale_hash: [u8; 32],
    ) -> Result<()> {
        require!(action_kind <= action::SET_ALLOWANCE, VaultError::BadAction);
        require!(rationale_hash != [0u8; 32], VaultError::MissingRationale);
        if action_kind == action::TRANSFER {
            require!(amount > 0, VaultError::ZeroAmount);
        }
        if action_kind == action::SET_ALLOWANCE {
            require!(target != Pubkey::default(), VaultError::BadAction);
            require!(amount <= param, VaultError::BadAction);
            // `adjust` carries the exit haircut in bps (0 = default for a new allowance, unchanged for an existing one)
            require!((0..=MAX_EXIT_HAIRCUT_BPS as i64).contains(&adjust), VaultError::BadAction);
        }
        let now = Clock::get()?.unix_timestamp;
        let v = &mut ctx.accounts.vault;
        let idx = v.signer_index(&ctx.accounts.proposer.key()).ok_or(VaultError::NotSigner)?;
        let id = v.next_proposal;
        v.next_proposal = add(id, 1)?;
        let p = &mut ctx.accounts.proposal;
        p.vault = v.key();
        p.id = id;
        p.proposer = ctx.accounts.proposer.key();
        p.action = action_kind;
        p.amount = amount;
        p.target = target;
        p.param = param;
        p.adjust = adjust;
        p.rationale_hash = rationale_hash;
        p.approvals = 1u8 << idx;
        p.approval_count = 1;
        p.signer_epoch = v.signer_epoch;
        p.status = status::OPEN;
        p.created_at = now;
        p.expires_at = now.checked_add(v.proposal_ttl).ok_or(VaultError::MathOverflow)?;
        p.executed_at = 0;
        p.bump = ctx.bumps.proposal;
        emit!(Proposed {
            vault: v.key(),
            id,
            proposer: p.proposer,
            action: action_kind,
            amount,
            target,
            param,
            adjust,
            rationale_hash,
            expires_at: p.expires_at,
        });
        let vault = v.key();
        maybe_approve(vault, v, p)
    }

    /// Another signer approves. At the threshold the proposal is Approved (a transfer reserves its funds).
    pub fn approve(ctx: Context<Approve>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let v = &mut ctx.accounts.vault;
        let p = &mut ctx.accounts.proposal;
        require!(p.status == status::OPEN, VaultError::NotOpen);
        require!(now < p.expires_at, VaultError::Expired);
        require!(p.signer_epoch == v.signer_epoch, VaultError::StaleSignerSet);
        let idx = v.signer_index(&ctx.accounts.signer.key()).ok_or(VaultError::NotSigner)?;
        require!(p.approvals & (1u8 << idx) == 0, VaultError::AlreadyApproved);
        p.approvals |= 1u8 << idx;
        p.approval_count += 1;
        emit!(ApprovalAdded {
            vault: v.key(),
            id: p.id,
            signer: ctx.accounts.signer.key(),
            approvals: p.approval_count,
            threshold: v.threshold,
        });
        let vault = v.key();
        maybe_approve(vault, v, p)
    }

    /// Executes an Approved Unpause or MarkNav proposal. Any signer may crank it.
    pub fn execute(ctx: Context<Execute>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let v = &mut ctx.accounts.vault;
        let p = &mut ctx.accounts.proposal;
        let by = ctx.accounts.signer.key();
        require!(v.signer_index(&by).is_some(), VaultError::NotSigner);
        require!(p.status == status::APPROVED, VaultError::NotApproved);
        require!(now < p.expires_at, VaultError::Expired);
        require!(p.signer_epoch == v.signer_epoch, VaultError::StaleSignerSet);
        match p.action {
            action::UNPAUSE => {
                v.paused = false;
                emit!(Unpaused { vault: v.key(), proposal: p.id });
            }
            action::MARK_NAV => {
                require!(!v.paused, VaultError::Paused);
                // P2-02: a quorum mark is spaced like a solo one and moves NAV at most QUORUM_MAX_STEP_BPS of base NAV
                require!(now.saturating_sub(v.nav_marked_at) >= MIN_MARK_INTERVAL, VaultError::MarkTooSoon);
                let base = vm::nav(v.free, v.reserved, v.outstanding, v.deployed, 0).ok_or(VaultError::MathOverflow)?;
                require!(vm::mark_within(base, v.nav_adjust, p.adjust, QUORUM_MAX_STEP_BPS), VaultError::MarkTooLarge);
                // NF-4 / R3-4: and within QUORUM_WINDOW_BPS of a reference that catches up with nav_adjust at that many bps per
                // QUORUM_DRIFT_WINDOW, linearly (carry-over accounting, not a fixed window that restarts all at once: two
                // 25% marks 300 s apart across a window boundary used to move NAV about +56%). A quorum that has just spent
                // its allowance regains it only as time passes, so any interval of T seconds moves NAV at most
                // QUORUM_WINDOW_BPS x (1 + T / 24 h) of base NAV, about +0.35% more than one window's cap at a 300 s spacing.
                let anchor = vault_quorum_anchor(v, base, now);
                require!(vm::mark_within(base, anchor, p.adjust, QUORUM_WINDOW_BPS), VaultError::MarkTooLarge);
                v.quorum_anchor_adjust = anchor;
                v.quorum_anchor_at = now;
                let nav_after = vm::nav(v.free, v.reserved, v.outstanding, v.deployed, p.adjust).ok_or(VaultError::NegativeNav)?;
                let nav_before = v.nav()?;
                v.note_mark(nav_before, nav_after, now);
                v.nav_adjust = p.adjust;
                v.nav_marked_at = now;
                v.solo_anchor_adjust = p.adjust;
                v.solo_anchor_at = now;
                emit!(NavMarked {
                    vault: v.key(),
                    nav_adjust: v.nav_adjust,
                    nav: v.nav()?,
                    by,
                    proposal: Some(p.id),
                    rationale_hash: p.rationale_hash,
                });
            }
            _ => return err!(VaultError::BadAction),
        }
        p.status = status::EXECUTED;
        p.executed_at = now;
        emit!(Executed { vault: v.key(), id: p.id, action: p.action, by });
        Ok(())
    }

    /// Executes an Approved Transfer: reserved funds leave the treasury for `target` and count as deployed.
    pub fn execute_transfer(ctx: Context<ExecuteTransfer>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let v = &ctx.accounts.vault;
        let p = &ctx.accounts.proposal;
        require!(v.signer_index(&ctx.accounts.signer.key()).is_some(), VaultError::NotSigner);
        require!(!v.paused, VaultError::Paused);
        require!(p.status == status::APPROVED && p.action == action::TRANSFER, VaultError::NotApproved);
        require!(now < p.expires_at, VaultError::Expired);
        require!(p.signer_epoch == v.signer_epoch, VaultError::StaleSignerSet);
        require_keys_eq!(ctx.accounts.destination.key(), p.target, VaultError::BadTokenAccount);
        let amount = p.amount;
        token_interface::transfer_checked(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.treasury.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.destination.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                &[vault_seeds!(v)],
            ),
            amount,
            ctx.accounts.mint.decimals,
        )?;
        let v = &mut ctx.accounts.vault;
        v.reserved = sub(v.reserved, amount)?;
        v.deployed = add(v.deployed, amount)?;
        let p = &mut ctx.accounts.proposal;
        p.status = status::EXECUTED;
        p.executed_at = now;
        emit!(Transferred {
            vault: v.key(),
            id: p.id,
            destination: p.target,
            amount,
            deployed: v.deployed,
            rationale_hash: p.rationale_hash,
        });
        emit!(Executed { vault: v.key(), id: p.id, action: p.action, by: ctx.accounts.signer.key() });
        Ok(())
    }

    /// Executes an Approved SetAllowance proposal: creates or updates the grantee's standing allowance.
    pub fn set_allowance(ctx: Context<SetAllowance>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let v = &mut ctx.accounts.vault;
        let p = &mut ctx.accounts.proposal;
        require!(v.signer_index(&ctx.accounts.signer.key()).is_some(), VaultError::NotSigner);
        require!(p.status == status::APPROVED && p.action == action::SET_ALLOWANCE, VaultError::NotApproved);
        require!(now < p.expires_at, VaultError::Expired);
        require!(p.signer_epoch == v.signer_epoch, VaultError::StaleSignerSet);
        require_keys_eq!(ctx.accounts.grantee_program.key(), p.target, VaultError::BadAction);
        let a = &mut ctx.accounts.allowance;
        if a.vault == Pubkey::default() {
            a.vault = v.key();
            a.grantee_program = p.target;
            a.bump = ctx.bumps.allowance;
            a.grantee_auth = Pubkey::find_program_address(&[seeds::GRANTEE_AUTH], &p.target).0;
            a.exit_haircut_bps = DEFAULT_EXIT_HAIRCUT_BPS;
        }
        if p.adjust > 0 {
            let (out, bps) = (a.outstanding, p.adjust as u16);
            reprice(v, a, out, bps)?;
        }
        a.max_per_draw = p.amount;
        a.max_outstanding = p.param;
        a.proposal = p.id;
        a.updated_at = now;
        p.status = status::EXECUTED;
        p.executed_at = now;
        emit!(AllowanceSet {
            vault: v.key(),
            grantee_program: a.grantee_program,
            grantee_auth: a.grantee_auth,
            max_per_draw: a.max_per_draw,
            max_outstanding: a.max_outstanding,
            outstanding: a.outstanding,
            proposal: p.id,
            exit_haircut_bps: a.exit_haircut_bps,
        });
        emit!(Executed { vault: v.key(), id: p.id, action: p.action, by: ctx.accounts.signer.key() });
        Ok(())
    }

    /// The proposer, the admin, or anyone after expiry cancels an open or approved proposal.
    /// A cancelled transfer's reserved funds go back to free.
    pub fn cancel(ctx: Context<Cancel>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let v = &mut ctx.accounts.vault;
        let p = &mut ctx.accounts.proposal;
        require!(p.status == status::OPEN || p.status == status::APPROVED, VaultError::NotOpen);
        let who = ctx.accounts.signer.key();
        require!(who == p.proposer || who == v.admin || now >= p.expires_at || p.signer_epoch != v.signer_epoch, VaultError::Unauthorized);
        if p.status == status::APPROVED && p.action == action::TRANSFER {
            v.reserved = sub(v.reserved, p.amount)?;
            v.free = add(v.free, p.amount)?;
        }
        p.status = status::CANCELLED;
        emit!(Cancelled { vault: v.key(), id: p.id, by: who });
        Ok(())
    }

    /// Any one agent (or the admin) can pause. Unpausing needs the quorum (an Unpause proposal).
    pub fn pause(ctx: Context<Pause>, reason_hash: [u8; 32]) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        let who = ctx.accounts.signer.key();
        require!(v.signer_index(&who).is_some() || who == v.admin, VaultError::NotSigner);
        v.paused = true;
        emit!(Paused { vault: v.key(), by: who, reason_hash });
        Ok(())
    }

    /// One agent marks deployed funds to market, within max_mark_step_bps of NAV per call.
    pub fn mark_nav(ctx: Context<MarkNav>, nav_adjust: i64, rationale_hash: [u8; 32]) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let v = &mut ctx.accounts.vault;
        let by = ctx.accounts.signer.key();
        require!(!v.paused, VaultError::Paused);
        require!(v.signer_index(&by).is_some(), VaultError::NotSigner);
        require!(now.saturating_sub(v.nav_marked_at) >= MIN_MARK_INTERVAL, VaultError::MarkTooSoon);
        // nothing deployed means nothing to mark; otherwise one signer stays within a fraction of deployed
        require!(
            (nav_adjust as i128).unsigned_abs() <= (v.deployed as u128) * MAX_SOLO_ADJUST_BPS / (vm::BPS as u128),
            VaultError::MarkTooLarge
        );
        // step is measured against NAV without the mark, so repeated marks do not compound
        let base = vm::nav(v.free, v.reserved, v.outstanding, v.deployed, 0).ok_or(VaultError::MathOverflow)?;
        // P2-02: while withdrawals are queued a solo mark may raise NAV only SOLO_UP_QUEUED_BPS of base NAV per window
        let step_bps = v.max_mark_step_bps;
        let up_bps = if v.queued_shares > 0 { step_bps.min(SOLO_UP_QUEUED_BPS) } else { step_bps };
        let bps_vs = |from: i64| if nav_adjust > from { up_bps } else { step_bps };
        require!(vm::mark_within(base, v.nav_adjust, nav_adjust, bps_vs(v.nav_adjust)), VaultError::MarkTooLarge);
        // RT-B-1: and within one step of where the window started, so solo marks cannot walk NAV up
        if now.saturating_sub(v.solo_anchor_at) >= SOLO_DRIFT_WINDOW {
            v.solo_anchor_adjust = v.nav_adjust;
            v.solo_anchor_at = now;
        }
        require!(vm::mark_within(base, v.solo_anchor_adjust, nav_adjust, bps_vs(v.solo_anchor_adjust)), VaultError::MarkTooLarge);
        let nav_after = vm::nav(v.free, v.reserved, v.outstanding, v.deployed, nav_adjust).ok_or(VaultError::NegativeNav)?;
        let nav_before = v.nav()?;
        v.note_mark(nav_before, nav_after, now);
        v.nav_adjust = nav_adjust;
        v.nav_marked_at = now;
        emit!(NavMarked { vault: v.key(), nav_adjust, nav: v.nav()?, by, proposal: None, rationale_hash });
        Ok(())
    }

    /// Admin only (the Squads-held key): policy, and optionally a new signer set or a new admin.
    pub fn set_policy(
        ctx: Context<SetPolicy>,
        policy: Policy,
        new_signers: Option<Vec<Pubkey>>,
        new_admin: Option<Pubkey>,
    ) -> Result<()> {
        policy.validate()?;
        let v = &mut ctx.accounts.vault;
        policy.apply(v);
        if let Some(s) = new_signers {
            set_signers(v, &s)?;
        }
        if let Some(a) = new_admin {
            require!(a != Pubkey::default(), VaultError::Unauthorized);
            v.admin = a;
        }
        emit!(PolicySet {
            vault: v.key(),
            policy,
            admin: v.admin,
            signer_epoch: v.signer_epoch,
            signers: v.signers[..v.signer_count as usize].to_vec(),
        });
        Ok(())
    }

    /// A signer hands deployed funds (plus any gain) to the treasury, closing `basis` of deployed cost.
    /// nav_adjust absorbs the realized difference; the NAV change must stay within one agent's mark limit.
    pub fn return_funds(ctx: Context<ReturnFunds>, amount: u64, basis: u64) -> Result<()> {
        let v = &ctx.accounts.vault;
        require!(v.signer_index(&ctx.accounts.signer.key()).is_some(), VaultError::NotSigner);
        require!(basis <= v.deployed, VaultError::MathOverflow);
        require!(amount > 0 || basis > 0, VaultError::ZeroAmount);
        let nav_before = v.nav()?;
        if amount > 0 {
            token_interface::transfer_checked(
                CpiContext::new(
                    ctx.accounts.token_program.key(),
                    TransferChecked {
                        from: ctx.accounts.source.to_account_info(),
                        mint: ctx.accounts.mint.to_account_info(),
                        to: ctx.accounts.treasury.to_account_info(),
                        authority: ctx.accounts.signer.to_account_info(),
                    },
                ),
                amount,
                ctx.accounts.mint.decimals,
            )?;
        }
        let v = &mut ctx.accounts.vault;
        let realized = (amount as i128) - (basis as i128);
        v.deployed = sub(v.deployed, basis)?;
        v.free = add(v.free, amount)?;
        let adj = (v.nav_adjust as i128).checked_sub(realized).ok_or(VaultError::MathOverflow)?;
        let new_adjust = if v.deployed == 0 { 0 } else { i64::try_from(adj).map_err(|_| VaultError::MathOverflow)? };
        // Keep the solo-drift anchor the same distance from nav_adjust: this move is a realized return, not a mark, so
        // it must neither spend nor refill the one-step budget (a legitimate re-mark would otherwise be refused).
        let shifted = (v.solo_anchor_adjust as i128) + (new_adjust as i128) - (v.nav_adjust as i128);
        v.solo_anchor_adjust = if v.deployed == 0 { 0 } else { i64::try_from(shifted).map_err(|_| VaultError::MathOverflow)? };
        v.nav_adjust = new_adjust;
        let nav_after = v.nav()?;
        let step = (nav_after as i128 - nav_before as i128).unsigned_abs();
        require!(
            step <= (nav_before as u128) * (v.max_mark_step_bps as u128) / (vm::BPS as u128),
            VaultError::MarkTooLarge
        );
        if realized > 0 {
            v.total_gain = add(v.total_gain, realized as u64)?;
        } else {
            v.total_loss = add(v.total_loss, (-realized) as u64)?;
        }
        emit!(FundsReturned { vault: v.key(), by: ctx.accounts.signer.key(), amount, basis, deployed: v.deployed, nav_after });
        Ok(())
    }

    /// FROZEN CPI: grantee draws `amount` from the vault treasury into `destination`
    /// (e.g. Sentinel seeds for a call pool, Tempo reserve for a perp's max gain).
    /// Signed by the grantee program's PDA [GRANTEE_AUTH]. Limits: the allowance's max_per_draw and
    /// max_outstanding, and the vault's free funds.
    pub fn draw(ctx: Context<Draw>, amount: u64) -> Result<()> {
        require!(amount > 0, VaultError::ZeroAmount);
        let now = Clock::get()?.unix_timestamp;
        let v = &ctx.accounts.vault;
        let a = &ctx.accounts.allowance;
        require!(!v.paused, VaultError::Paused);
        require_keys_eq!(a.vault, v.key(), VaultError::BadAllowance);
        require_keys_eq!(ctx.accounts.grantee_auth.key(), a.grantee_auth, VaultError::BadGrantee);
        require!(amount <= a.max_per_draw, VaultError::OverMaxDraw);
        require!(add(a.outstanding, amount)? <= a.max_outstanding, VaultError::OverMaxOutstanding);
        require!(amount <= v.free, VaultError::InsufficientFree);
        let tp = ctx.accounts.token_program.key();
        check_token_program(&tp)?;
        require_keys_eq!(ctx.accounts.treasury.key(), v.treasury, VaultError::BadTokenAccount);
        let dest = read_token_account(&ctx.accounts.destination, &tp)?;
        require_keys_eq!(dest.mint, v.mint, VaultError::BadTokenAccount);
        token_interface::transfer(
            CpiContext::new_with_signer(
                tp,
                token_interface::Transfer {
                    from: ctx.accounts.treasury.to_account_info(),
                    to: ctx.accounts.destination.to_account_info(),
                    authority: ctx.accounts.vault.to_account_info(),
                },
                &[vault_seeds!(v)],
            ),
            amount,
        )?;
        let v = &mut ctx.accounts.vault;
        let a = &mut ctx.accounts.allowance;
        v.free = sub(v.free, amount)?;
        v.outstanding = add(v.outstanding, amount)?;
        let (out, bps) = (add(a.outstanding, amount)?, a.exit_haircut_bps);
        reprice(v, a, out, bps)?;
        a.total_drawn = add(a.total_drawn, amount)?;
        a.updated_at = now;
        emit!(Drawn {
            vault: v.key(),
            grantee_program: a.grantee_program,
            destination: ctx.accounts.destination.key(),
            amount,
            allowance_outstanding: a.outstanding,
            vault_free: v.free,
            vault_outstanding: v.outstanding,
        });
        Ok(())
    }

    /// FROZEN CPI: grantee closes one draw. Rule (docs/build/INTERFACES.md, "Vault repay rule"):
    /// `amount + loss` is exactly the principal being closed, `amount` the tokens of it returned and
    /// `loss` the part written off. Income above principal goes through `book_gain`, never here.
    /// (If a grantee still sends more than the allowance's whole outstanding, the excess counts as gain.)
    pub fn repay(ctx: Context<Repay>, amount: u64, loss: u64) -> Result<()> {
        require!(amount > 0 || loss > 0, VaultError::ZeroAmount);
        let now = Clock::get()?.unix_timestamp;
        let v = &ctx.accounts.vault;
        let a = &ctx.accounts.allowance;
        require_keys_eq!(a.vault, v.key(), VaultError::BadAllowance);
        require_keys_eq!(ctx.accounts.grantee_auth.key(), a.grantee_auth, VaultError::BadGrantee);
        let tp = ctx.accounts.token_program.key();
        check_token_program(&tp)?;
        require_keys_eq!(ctx.accounts.treasury.key(), v.treasury, VaultError::BadTokenAccount);
        let src = read_token_account(&ctx.accounts.source, &tp)?;
        require_keys_eq!(src.mint, v.mint, VaultError::BadTokenAccount);
        if amount > 0 {
            token_interface::transfer(
                CpiContext::new(
                    tp,
                    token_interface::Transfer {
                        from: ctx.accounts.source.to_account_info(),
                        to: ctx.accounts.treasury.to_account_info(),
                        authority: ctx.accounts.grantee_auth.to_account_info(),
                    },
                ),
                amount,
            )?;
        }
        let split = vm::repay_split(amount, loss, a.outstanding);
        let v = &mut ctx.accounts.vault;
        let a = &mut ctx.accounts.allowance;
        let (out, bps) = (sub(a.outstanding, split.principal_closed)?, a.exit_haircut_bps);
        reprice(v, a, out, bps)?;
        a.total_repaid = add(a.total_repaid, amount)?;
        a.total_loss = add(a.total_loss, split.loss_applied)?;
        a.updated_at = now;
        v.outstanding = sub(v.outstanding, split.principal_closed)?;
        v.free = add(v.free, amount)?;
        v.total_gain = add(v.total_gain, split.gain)?;
        v.total_loss = add(v.total_loss, split.loss_applied)?;
        emit!(Repaid {
            vault: v.key(),
            grantee_program: a.grantee_program,
            amount,
            loss: split.loss_applied,
            gain: split.gain,
            principal_closed: split.principal_closed,
            allowance_outstanding: a.outstanding,
            vault_free: v.free,
            vault_outstanding: v.outstanding,
        });
        Ok(())
    }

    /// Grantee books `amount` tokens of income with no principal attached: the part of a closed draw
    /// above its principal, or a fee owed to the vault. Moves `amount` from the grantee-owned source to
    /// the treasury and adds it to free and total_gain. Never touches outstanding, so it cannot close
    /// another draw's principal. Same signer and accounts as repay.
    pub fn book_gain(ctx: Context<Repay>, amount: u64) -> Result<()> {
        require!(amount > 0, VaultError::ZeroAmount);
        let v = &ctx.accounts.vault;
        let a = &ctx.accounts.allowance;
        require_keys_eq!(a.vault, v.key(), VaultError::BadAllowance);
        require_keys_eq!(ctx.accounts.grantee_auth.key(), a.grantee_auth, VaultError::BadGrantee);
        let tp = ctx.accounts.token_program.key();
        check_token_program(&tp)?;
        require_keys_eq!(ctx.accounts.treasury.key(), v.treasury, VaultError::BadTokenAccount);
        let src = read_token_account(&ctx.accounts.source, &tp)?;
        require_keys_eq!(src.mint, v.mint, VaultError::BadTokenAccount);
        token_interface::transfer(
            CpiContext::new(
                tp,
                token_interface::Transfer {
                    from: ctx.accounts.source.to_account_info(),
                    to: ctx.accounts.treasury.to_account_info(),
                    authority: ctx.accounts.grantee_auth.to_account_info(),
                },
            ),
            amount,
        )?;
        let v = &mut ctx.accounts.vault;
        let a = &mut ctx.accounts.allowance;
        a.total_repaid = add(a.total_repaid, amount)?;
        a.updated_at = Clock::get()?.unix_timestamp;
        v.free = add(v.free, amount)?;
        v.total_gain = add(v.total_gain, amount)?;
        emit!(GainBooked {
            vault: v.key(),
            grantee_program: a.grantee_program,
            amount,
            vault_free: v.free,
            total_gain: v.total_gain,
        });
        Ok(())
    }
}

/// At the threshold: Open -> Approved. A transfer moves its amount from free to reserved.
fn maybe_approve(vault: Pubkey, v: &mut Vault, p: &mut Proposal) -> Result<()> {
    if p.status != status::OPEN || p.approval_count < v.threshold {
        return Ok(());
    }
    if p.action == action::TRANSFER {
        require!(p.amount <= v.free, VaultError::InsufficientFree);
        v.free = sub(v.free, p.amount)?;
        v.reserved = add(v.reserved, p.amount)?;
    }
    p.status = status::APPROVED;
    emit!(ProposalApproved { vault, id: p.id, action: p.action, approvals: p.approval_count });
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------------------------

#[derive(Accounts)]
pub struct InitRegistry<'info> {
    #[account(init, payer = admin, space = 8 + Registry::INIT_SPACE, seeds = [seeds::REGISTRY], bump)]
    pub registry: Account<'info, Registry>,
    #[account(mut)]
    pub admin: Signer<'info>,
    pub system_program: Program<'info, System>,
    /// This program; init is gated on its upgrade authority so nobody can front-run the deployer.
    #[account(address = crate::ID)]
    pub program: Program<'info, crate::program::QuorumVaults>,
    #[account(constraint = program.programdata_address()? == Some(program_data.key()) @ VaultError::NotUpgradeAuthority,
        constraint = program_data.upgrade_authority_address == Some(admin.key()) @ VaultError::NotUpgradeAuthority)]
    pub program_data: Account<'info, ProgramData>,
}

#[derive(Accounts)]
#[instruction(vault_kind: u8, mode: u8)]
pub struct InitializeVault<'info> {
    #[account(mut, seeds = [seeds::REGISTRY], bump = registry.bump, has_one = admin)]
    pub registry: Box<Account<'info, Registry>>,
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Vault::INIT_SPACE, seeds = [seeds::VAULT, &[vault_kind], &[mode]], bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mint::token_program = token_program)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(init, payer = admin, seeds = [seeds::TREASURY, vault.key().as_ref()], bump,
        token::mint = mint, token::authority = vault, token::token_program = token_program)]
    pub treasury: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(init, payer = admin, seeds = [seeds::SHARES, vault.key().as_ref()], bump,
        mint::decimals = mint.decimals, mint::authority = vault, mint::token_program = token_program)]
    pub share_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(init, payer = admin, seeds = [seeds::ESCROW, vault.key().as_ref()], bump,
        token::mint = share_mint, token::authority = vault, token::token_program = token_program)]
    pub escrow: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(mut, has_one = mint, has_one = treasury, has_one = share_mint)]
    pub vault: Box<Account<'info, Vault>>,
    pub owner: Signer<'info>,
    #[account(mint::token_program = token_program)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, token::mint = mint, token::authority = owner, token::token_program = token_program)]
    pub source: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub treasury: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub share_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, token::mint = share_mint, token::token_program = token_program)]
    pub share_account: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct RequestWithdraw<'info> {
    #[account(mut, has_one = share_mint)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut)]
    pub owner: Signer<'info>,
    pub share_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, token::mint = share_mint, token::authority = owner, token::token_program = token_program)]
    pub share_account: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, seeds = [seeds::ESCROW, vault.key().as_ref()], bump = vault.escrow_bump)]
    pub escrow: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(init, payer = owner, space = 8 + WithdrawRequest::INIT_SPACE,
        seeds = [seeds::WITHDRAW, vault.key().as_ref(), &vault.queue_tail.to_le_bytes()], bump)]
    pub request: Box<Account<'info, WithdrawRequest>>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CancelWithdraw<'info> {
    #[account(mut, has_one = share_mint)]
    pub vault: Box<Account<'info, Vault>>,
    pub owner: Signer<'info>,
    pub share_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, token::mint = share_mint, token::authority = owner, token::token_program = token_program)]
    pub share_account: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, seeds = [seeds::ESCROW, vault.key().as_ref()], bump = vault.escrow_bump)]
    pub escrow: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, has_one = vault, has_one = owner,
        seeds = [seeds::WITHDRAW, vault.key().as_ref(), &request.seq.to_le_bytes()], bump = request.bump)]
    pub request: Box<Account<'info, WithdrawRequest>>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct ProcessWithdrawals<'info> {
    #[account(mut, has_one = mint, has_one = treasury, has_one = share_mint)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mint::token_program = token_program)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub treasury: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub share_mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, seeds = [seeds::ESCROW, vault.key().as_ref()], bump = vault.escrow_bump)]
    pub escrow: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct Propose<'info> {
    #[account(mut)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut)]
    pub proposer: Signer<'info>,
    #[account(init, payer = proposer, space = 8 + Proposal::INIT_SPACE,
        seeds = [seeds::PROPOSAL, vault.key().as_ref(), &vault.next_proposal.to_le_bytes()], bump)]
    pub proposal: Box<Account<'info, Proposal>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Approve<'info> {
    #[account(mut)]
    pub vault: Box<Account<'info, Vault>>,
    pub signer: Signer<'info>,
    #[account(mut, has_one = vault, seeds = [seeds::PROPOSAL, vault.key().as_ref(), &proposal.id.to_le_bytes()], bump = proposal.bump)]
    pub proposal: Box<Account<'info, Proposal>>,
}

#[derive(Accounts)]
pub struct Execute<'info> {
    #[account(mut)]
    pub vault: Box<Account<'info, Vault>>,
    pub signer: Signer<'info>,
    #[account(mut, has_one = vault, seeds = [seeds::PROPOSAL, vault.key().as_ref(), &proposal.id.to_le_bytes()], bump = proposal.bump)]
    pub proposal: Box<Account<'info, Proposal>>,
}

#[derive(Accounts)]
pub struct ExecuteTransfer<'info> {
    #[account(mut, has_one = mint, has_one = treasury)]
    pub vault: Box<Account<'info, Vault>>,
    pub signer: Signer<'info>,
    #[account(mut, has_one = vault, seeds = [seeds::PROPOSAL, vault.key().as_ref(), &proposal.id.to_le_bytes()], bump = proposal.bump)]
    pub proposal: Box<Account<'info, Proposal>>,
    #[account(mint::token_program = token_program)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut)]
    pub treasury: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = mint, token::token_program = token_program)]
    pub destination: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct SetAllowance<'info> {
    #[account(mut)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut)]
    pub signer: Signer<'info>,
    #[account(mut, has_one = vault, seeds = [seeds::PROPOSAL, vault.key().as_ref(), &proposal.id.to_le_bytes()], bump = proposal.bump)]
    pub proposal: Box<Account<'info, Proposal>>,
    /// CHECK: only its key is used, checked against the proposal's target.
    pub grantee_program: UncheckedAccount<'info>,
    #[account(init_if_needed, payer = signer, space = 8 + Allowance::INIT_SPACE,
        seeds = [seeds::ALLOWANCE, vault.key().as_ref(), grantee_program.key().as_ref()], bump)]
    pub allowance: Box<Account<'info, Allowance>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Cancel<'info> {
    #[account(mut)]
    pub vault: Box<Account<'info, Vault>>,
    pub signer: Signer<'info>,
    #[account(mut, has_one = vault, seeds = [seeds::PROPOSAL, vault.key().as_ref(), &proposal.id.to_le_bytes()], bump = proposal.bump)]
    pub proposal: Box<Account<'info, Proposal>>,
}

#[derive(Accounts)]
pub struct Pause<'info> {
    #[account(mut)]
    pub vault: Box<Account<'info, Vault>>,
    pub signer: Signer<'info>,
}

#[derive(Accounts)]
pub struct MarkNav<'info> {
    #[account(mut)]
    pub vault: Box<Account<'info, Vault>>,
    pub signer: Signer<'info>,
}

#[derive(Accounts)]
pub struct SetPolicy<'info> {
    #[account(mut, has_one = admin)]
    pub vault: Box<Account<'info, Vault>>,
    pub admin: Signer<'info>,
}

#[derive(Accounts)]
pub struct ReturnFunds<'info> {
    #[account(mut, has_one = mint, has_one = treasury)]
    pub vault: Box<Account<'info, Vault>>,
    pub signer: Signer<'info>,
    #[account(mint::token_program = token_program)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, token::mint = mint, token::authority = signer, token::token_program = token_program)]
    pub source: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut)]
    pub treasury: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct Draw<'info> {
    #[account(mut)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub allowance: Account<'info, Allowance>,
    /// CHECK: vault treasury token account, checked against vault.treasury
    #[account(mut)]
    pub treasury: UncheckedAccount<'info>,
    /// CHECK: destination token account owned by the grantee
    #[account(mut)]
    pub destination: UncheckedAccount<'info>,
    pub grantee_auth: Signer<'info>,
    /// CHECK: token program
    pub token_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Repay<'info> {
    #[account(mut)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub allowance: Account<'info, Allowance>,
    /// CHECK: source token account owned by grantee
    #[account(mut)]
    pub source: UncheckedAccount<'info>,
    /// CHECK: vault treasury
    #[account(mut)]
    pub treasury: UncheckedAccount<'info>,
    pub grantee_auth: Signer<'info>,
    /// CHECK: token program
    pub token_program: UncheckedAccount<'info>,
}

#[error_code]
pub enum VaultError {
    #[msg("Arithmetic overflow")]
    MathOverflow,
    #[msg("Unknown vault kind")]
    BadKind,
    #[msg("Mode must be 0 (Play) or 1 (Real)")]
    BadMode,
    #[msg("Real vaults take the native mint; Play vaults take the points mint")]
    BadMint,
    #[msg("Signer set must match the kind's quorum size with unique, non-default keys")]
    BadSignerSet,
    #[msg("Policy out of range")]
    BadPolicy,
    #[msg("Vault is paused")]
    Paused,
    #[msg("Amount must be positive")]
    ZeroAmount,
    #[msg("Deposit too small to mint a share")]
    ZeroShares,
    #[msg("Deposit would pass the vault cap")]
    DepositCap,
    #[msg("Not a quorum signer of this vault")]
    NotSigner,
    #[msg("Unknown or malformed proposal action")]
    BadAction,
    #[msg("A rationale hash is required")]
    MissingRationale,
    #[msg("Proposal is not open")]
    NotOpen,
    #[msg("Proposal is not approved")]
    NotApproved,
    #[msg("Proposal expired")]
    Expired,
    #[msg("Signer already approved")]
    AlreadyApproved,
    #[msg("Signer set changed since this proposal was made")]
    StaleSignerSet,
    #[msg("Not allowed")]
    Unauthorized,
    #[msg("Not enough free funds")]
    InsufficientFree,
    #[msg("Change is over the single-agent mark limit; use a MarkNav proposal")]
    MarkTooLarge,
    #[msg("NAV cannot go negative")]
    NegativeNav,
    #[msg("Token account does not match")]
    BadTokenAccount,
    #[msg("Token program must be SPL Token or Token-2022")]
    BadTokenProgram,
    #[msg("Allowance does not belong to this vault")]
    BadAllowance,
    #[msg("Signer is not the allowance's grantee authority")]
    BadGrantee,
    #[msg("Draw is over the allowance's max per draw")]
    OverMaxDraw,
    #[msg("Draw would pass the allowance's max outstanding")]
    OverMaxOutstanding,
    #[msg("Remaining accounts malformed")]
    BadRemainingAccounts,
    #[msg("Withdrawals must be processed in queue order")]
    OutOfOrder,
    #[msg("NAV was marked in this second; try again after it")]
    NavJustMarked,
    #[msg("Too soon after the last NAV mark")]
    MarkTooSoon,
    #[msg("Not the program's upgrade authority")]
    NotUpgradeAuthority,
    #[msg("Withdrawal request is below the minimum size (0.01% of shares, or your whole balance)")]
    RequestTooSmall,
}
