//! Helpers for the P1 zero-residual tests (tests/zr_p1.rs): Real-mode (wSOL) flows, the new onair_calls / onair_proof
//! instructions and the raw account tweaks a test needs. Built on `calls_helpers::Env` (which it extends with more
//! `impl Env` methods) and the shared `stack`.
#![allow(dead_code)]

use super::calls_helpers::stack::{self, h};
use super::calls_helpers::*;
use anchor_lang::prelude::Pubkey;
use anchor_lang::{AccountSerialize, InstructionData, ToAccountMetas};
use onair_calls::state as st;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_signer::Signer;

pub const SOL: u64 = 1_000_000_000;
pub const YES: u8 = 1;
pub const NO: u8 = 2;
pub const NATIVE: Pubkey = onair_core::constants::NATIVE_MINT;

pub fn real_wallet(owner: &Pubkey) -> Pubkey {
    wallet_pda(owner, 1)
}

impl Env {
    // ------------------------------------------------------------ Real mode (wSOL)

    /// The native mint and the Real-mode calls treasury / escrow.
    pub fn real_init(&mut self) {
        if !self.exists(&NATIVE) {
            self.put_mint(&NATIVE, 9);
        }
        if !self.exists(&treasury_pda(1)) {
            let admin = self.admin.insecure_clone();
            let ix = self.ix_init_treasury(1, NATIVE);
            ok(self.send(&[ix], &admin, &[]));
        }
    }

    /// `n` Real-pool resolvers (0.5 SOL of wSOL each, Silver, with a pass).
    pub fn real_resolvers(&mut self, n: usize) -> Vec<Keypair> {
        self.real_init();
        (0..n).map(|_| self.stack.resolver_real(&mut self.svm)).collect()
    }

    /// A Real-mode stream of `creator` (mode 1).
    pub fn real_stream(&mut self, creator: &Keypair, id: u64) -> Pubkey {
        self.real_init();
        let auth = kp(creator);
        let stream = stream_pda(&auth, id);
        let ix = calls_ix(
            onair_calls::accounts::CreateStream {
                authority: auth,
                config: config_pda(),
                creator: creator_pda(&auth),
                treasury: treasury_pda(1),
                stream,
                system_program: anchor_lang::system_program::ID,
            },
            onair_calls::instruction::CreateStream { id, mode: 1, coin_mint: None, label: String::new() },
        );
        ok(self.send(&[ix], creator, &[]));
        self.streams.push(stream);
        stream
    }

    /// A funded user with `lamports` of wSOL deposited into their Real wallet.
    pub fn real_user(&mut self, lamports: u64) -> Keypair {
        self.real_init();
        let k = Keypair::new();
        self.svm.airdrop(&k.pubkey(), 10_000_000_000).unwrap();
        let owner = kp(&k);
        let ta = token_addr(&owner, &NATIVE);
        h::set_token_account(&mut self.svm, &ta, &NATIVE, &owner, lamports * 2 + SOL);
        if lamports > 0 {
            ok(self.deposit_real(&k, lamports));
        }
        k
    }

    pub fn deposit_real(&mut self, user: &Keypair, lamports: u64) -> TxResult {
        let owner = kp(user);
        let ix = calls_ix(
            onair_calls::accounts::Deposit {
                owner,
                treasury: treasury_pda(1),
                wallet: real_wallet(&owner),
                mint: NATIVE,
                user_token: token_addr(&owner, &NATIVE),
                escrow: escrow_pda(1),
                token_program: anchor_spl::token::spl_token::ID,
                system_program: anchor_lang::system_program::ID,
            },
            onair_calls::instruction::Deposit { mode: 1, amount: lamports },
        );
        self.send(&[ix], user, &[])
    }

    pub fn real_balance(&self, owner: &Pubkey) -> u64 {
        self.get::<st::Wallet>(&real_wallet(owner)).balance
    }

    /// open_call on a Real stream with the Real resolver registry as the first trailing account.
    pub fn open_real(&mut self, signer: &Keypair, stream: &Pubkey) -> (TxResult, Pubkey) {
        let args = self.args(stream);
        let (mut ix, call) = self.ix_open(&kp(signer), stream, args);
        ix.accounts.push(AccountMeta::new_readonly(h::p::registry_real(), false));
        let r = self.send(&[ix], signer, &[]);
        if r.is_ok() {
            self.calls.push(call);
        }
        (r, call)
    }

    pub fn place_real(&mut self, user: &Keypair, call: &Pubkey, side: u8, amount: u64) -> TxResult {
        let u = kp(user);
        let mut ix = self.ix_place(&u, &u, call, side, amount, false, None);
        // ix_place builds the Play wallet; the Real wallet is the same PDA with mode 1.
        let play = wallet_pda(&u, 0);
        for m in ix.accounts.iter_mut() {
            if m.pubkey == play {
                m.pubkey = real_wallet(&u);
            }
        }
        self.send(&[ix], user, &[])
    }

    // ------------------------------------------------------------ onair_calls admin / new instructions

    pub fn set_extra_config(&mut self, real_pot_cap: u64, er_validator: Pubkey) -> TxResult {
        let admin = self.admin.insecure_clone();
        let ix = calls_ix(
            onair_calls::accounts::SetConfig { admin: kp(&admin), config: config_pda() },
            onair_calls::instruction::SetExtraConfig { real_pot_cap, er_validator },
        );
        self.send(&[ix], &admin, &[])
    }

    /// The dispute-pool accounts every payout out of onair_core needs.
    fn pool(&self, mode: u8) -> (Pubkey, Pubkey, Pubkey, Pubkey, Pubkey) {
        (core_config_pda(), caller_auth(), h::p::vault_auth(), h::p::dispute_pool(mode), escrow_pda(mode))
    }

    pub fn penalize_house_void(&mut self, call: &Pubkey) -> TxResult {
        let c = self.call(call);
        let s = self.stream(&c.stream);
        let ix = calls_ix(
            onair_calls::accounts::PenalizeHouseVoid {
                stream: c.stream,
                call: *call,
                core_config: core_config_pda(),
                creator: s.creator,
                caller_auth: caller_auth(),
                core_vault_auth: h::p::vault_auth(),
                bond_vault: h::p::bond_vault(s.mode),
                dispute_pool: h::p::dispute_pool(s.mode),
                token_program: anchor_spl::token::spl_token::ID,
                core_program: onair_core::ID,
            },
            onair_calls::instruction::PenalizeHouseVoid {},
        );
        let k = self.keeper.insecure_clone();
        self.send(&[ix], &k, &[])
    }

    pub fn claim_void_penalty(&mut self, call: &Pubkey, owner: &Pubkey) -> TxResult {
        let c = self.call(call);
        let s = self.stream(&c.stream);
        let (cfg, auth, vault_auth, pool, escrow) = self.pool(s.mode);
        let ix = calls_ix(
            onair_calls::accounts::ClaimVoidPenalty {
                stream: c.stream,
                call: *call,
                position: position_pda(call, owner),
                wallet: wallet_pda(owner, s.mode),
                core_config: cfg,
                caller_auth: auth,
                core_vault_auth: vault_auth,
                dispute_pool: pool,
                treasury: treasury_pda(s.mode),
                escrow,
                token_program: anchor_spl::token::spl_token::ID,
                core_program: onair_core::ID,
            },
            onair_calls::instruction::ClaimVoidPenalty {},
        );
        let k = self.keeper.insecure_clone();
        self.send(&[ix], &k, &[])
    }

    pub fn claim_void_penalty_ride(&mut self, call: &Pubkey, ride: &Pubkey) -> TxResult {
        let c = self.call(call);
        let s = self.stream(&c.stream);
        let (cfg, auth, vault_auth, pool, escrow) = self.pool(s.mode);
        let ix = calls_ix(
            onair_calls::accounts::ClaimVoidPenaltyRide {
                stream: c.stream,
                call: *call,
                ride: *ride,
                core_config: cfg,
                caller_auth: auth,
                core_vault_auth: vault_auth,
                dispute_pool: pool,
                treasury: treasury_pda(s.mode),
                escrow,
                token_program: anchor_spl::token::spl_token::ID,
                core_program: onair_core::ID,
            },
            onair_calls::instruction::ClaimVoidPenaltyRide {},
        );
        let k = self.keeper.insecure_clone();
        self.send(&[ix], &k, &[])
    }

    pub fn claim_seed_dispute(&mut self, call: &Pubkey) -> TxResult {
        let c = self.call(call);
        let s = self.stream(&c.stream);
        let (cfg, auth, vault_auth, pool, escrow) = self.pool(s.mode);
        let verdict = self.vpda(call);
        let vault = vault_pda(0);
        let ix = calls_ix(
            onair_calls::accounts::ClaimSeedDispute {
                stream: c.stream,
                call: *call,
                verdict,
                dispute: h::p::dispute(&verdict),
                core_config: cfg,
                caller_auth: auth,
                core_vault_auth: vault_auth,
                dispute_pool: pool,
                treasury: treasury_pda(s.mode),
                escrow,
                sentinel_vault: vault,
                sentinel_allowance: allowance_pda(&vault),
                sentinel_treasury: self.sentinel_treasury(),
                grantee_auth: grantee_auth(),
                token_program: anchor_spl::token::spl_token::ID,
                vaults_program: quorum_vaults::ID,
                core_program: onair_core::ID,
            },
            onair_calls::instruction::ClaimSeedDispute {},
        );
        let k = self.keeper.insecure_clone();
        self.send(&[ix], &k, &[])
    }

    /// A position's claim on an overturned call's dispute budget (permissionless crank).
    pub fn claim_dispute_payout(&mut self, call: &Pubkey, owner: &Pubkey) -> TxResult {
        let c = self.call(call);
        let s = self.stream(&c.stream);
        let verdict = self.vpda(call);
        let ix = calls_ix(
            onair_calls::accounts::ClaimDisputePayout {
                stream: c.stream,
                call: *call,
                position: position_pda(call, owner),
                wallet: wallet_pda(owner, s.mode),
                verdict,
                dispute: h::p::dispute(&verdict),
                core_config: core_config_pda(),
                caller_auth: caller_auth(),
                core_vault_auth: h::p::vault_auth(),
                dispute_pool: h::p::dispute_pool(s.mode),
                treasury: treasury_pda(s.mode),
                escrow: escrow_pda(s.mode),
                token_program: anchor_spl::token::spl_token::ID,
                core_program: onair_core::ID,
            },
            onair_calls::instruction::ClaimDisputePayout {},
        );
        let k = self.keeper.insecure_clone();
        self.send(&[ix], &k, &[])
    }

    /// sweep_dispute_remainder with the Dispute account left out, whatever the call had.
    pub fn sweep_dispute_remainder_omit_dispute(&mut self, call: &Pubkey) -> TxResult {
        let c = self.call(call);
        let verdict = self.vpda(call);
        let ix = calls_ix(
            onair_calls::accounts::SweepDisputeRemainder {
                stream: c.stream,
                call: *call,
                verdict,
                dispute: None,
                core_config: core_config_pda(),
                caller_auth: caller_auth(),
                core_program: onair_core::ID,
            },
            onair_calls::instruction::SweepDisputeRemainder {},
        );
        let k = self.keeper.insecure_clone();
        self.send(&[ix], &k, &[])
    }

    /// Admin: the round-2 stake limits and the reveal grace (0 = default).
    pub fn set_house_params(&mut self, call_cap: u16, wallet_cap: u16, reserve: u16, real_wallet_cap: u16, grace: i64) -> TxResult {
        let admin = self.admin.insecure_clone();
        let ix = calls_ix(
            onair_calls::accounts::SetConfig { admin: kp(&admin), config: config_pda() },
            onair_calls::instruction::SetHouseParams {
                house_call_cap_bps: call_cap,
                house_wallet_cap_bps: wallet_cap,
                house_reserve_bps: reserve,
                real_wallet_cap_bps: real_wallet_cap,
                reveal_grace_secs: grace,
            },
        );
        self.send(&[ix], &admin, &[])
    }

    /// core sweep_dispute_pool (the core admin) of `amount` into a fresh token account of the mode's mint.
    pub fn admin_sweep_pool(&mut self, mode: u8, amount: u64) -> TxResult {
        let admin = self.stack.core.admin.insecure_clone();
        let mint = if mode == 0 { self.pts_mint } else { NATIVE };
        let to = h::token_account(&mut self.svm, &mint, &admin.pubkey(), 0);
        let ix = h::ix(
            h::CORE_ID,
            onair_core::accounts::SweepDisputePool {
                admin: admin.pubkey(),
                config: h::p::config(),
                vault_auth: h::p::vault_auth(),
                dispute_pool: h::p::dispute_pool(mode),
                to,
                token_program: h::TOKEN_ID,
            },
            onair_core::instruction::SweepDisputePool { mode, amount },
        );
        h::send(&mut self.svm, &[ix], &admin, &[])
    }

    pub fn sweep_dispute_remainder(&mut self, call: &Pubkey) -> TxResult {
        let c = self.call(call);
        let verdict = self.vpda(call);
        let dispute = h::p::dispute(&verdict);
        let ix = calls_ix(
            onair_calls::accounts::SweepDisputeRemainder {
                stream: c.stream,
                call: *call,
                verdict,
                dispute: self.exists(&dispute).then_some(dispute),
                core_config: core_config_pda(),
                caller_auth: caller_auth(),
                core_program: onair_core::ID,
            },
            onair_calls::instruction::SweepDisputeRemainder {},
        );
        let k = self.keeper.insecure_clone();
        self.send(&[ix], &k, &[])
    }

    // ------------------------------------------------------------ actors

    /// Funds `k` and deposits `points` into its Play wallet (the body of `Env::user`, for a key the test already holds).
    pub fn user_for(&mut self, k: &Keypair, points: u64) {
        self.svm.airdrop(&k.pubkey(), 10_000_000_000).unwrap();
        let owner = kp(k);
        let mint = self.pts_mint;
        let ta = token_addr(&owner, &mint);
        self.put_token(&ta, &mint, &owner, points * UNIT * 10 + UNIT);
        if points > 0 {
            ok(self.deposit(k, points));
        }
        self.wallets.push(wallet_pda(&owner, 0));
    }

    pub fn set_operator(&mut self, creator: &Keypair, stream: &Pubkey, operator: Pubkey) -> TxResult {
        let ix = calls_ix(
            onair_calls::accounts::SetStream { authority: kp(creator), stream: *stream },
            onair_calls::instruction::SetStream { operator, coin_mint: None },
        );
        self.send(&[ix], creator, &[])
    }

    // ------------------------------------------------------------ tokens
    pub fn pool_balance(&self, mode: u8) -> u64 {
        h::token_balance(&self.svm, &h::p::dispute_pool(mode))
    }

    pub fn core_cfg(&self) -> onair_core::Config {
        self.get(&core_config_pda())
    }

    pub fn creator_acct(&self, stream: &Pubkey) -> onair_core::Creator {
        self.get(&self.stream(stream).creator)
    }

    pub fn proof_cfg(&self) -> onair_proof::ProofConfig {
        self.get(&h::p::proof_config())
    }

    /// Rewrites an account that onair_proof owns with a serialized value (a fixture tweak, e.g. an emptied registry).
    pub fn put_proof<T: AccountSerialize>(&mut self, addr: &Pubkey, v: &T) {
        self.put(addr, &onair_proof::ID, v);
    }
}

/// onair_proof settle_seat for the seat of `wallet` on the dispute (or review) panel of `verdict`, in `mode`'s pool.
pub fn settle_seat_ix(verdict: &Pubkey, kind: u8, wallet: &Pubkey, mode: u8) -> Instruction {
    h::ix(
        onair_proof::ID,
        onair_proof::accounts::SettleSeat {
            proof_config: h::p::proof_config(),
            panel: h::p::panel(verdict, kind),
            registry: h::p::registry_of(mode),
            resolver: h::p::resolver_of(mode, wallet),
            profile: h::p::profile(wallet),
            core_config: h::p::config(),
            proof_caller: h::p::proof_caller(),
            core_program: onair_core::ID,
        },
        onair_proof::instruction::SettleSeat {},
    )
}

/// The proof program's `update_extra_params` (admin).
pub fn update_extra_params_ix(env: &Env, real_resolver_stake: u64, notice_secs: i64, ai_fast_max_pot: [u64; 2], cluster_tag: [u8; 32]) -> Instruction {
    h::ix(
        onair_proof::ID,
        onair_proof::accounts::UpdateParams {
            admin: env.stack.core.admin.pubkey(),
            proof_config: h::p::proof_config(),
            core_config: h::p::config(),
        },
        onair_proof::instruction::UpdateExtraParams { real_resolver_stake, notice_secs, ai_fast_max_pot, cluster_tag },
    )
}

/// The 16 dispute-floor shard accounts `unstake_resolver` takes as trailing accounts.
pub fn floor_metas() -> Vec<AccountMeta> {
    h::p::all_floors().into_iter().map(|k| AccountMeta::new_readonly(k, false)).collect()
}

/// unstake_resolver for `wallet` in `mode`'s pool (the 16 shards ride along).
pub fn unstake_ix(wallet: &Pubkey, to: &Pubkey, mode: u8) -> Instruction {
    let mut i = h::ix(
        onair_proof::ID,
        onair_proof::accounts::UnstakeResolver {
            wallet: *wallet,
            proof_config: h::p::proof_config(),
            resolver: h::p::resolver_of(mode, wallet),
            registry: h::p::registry_of(mode),
            to: *to,
            stake_vault: h::p::stake_vault_of(mode),
            proof_auth: h::p::proof_auth(),
            token_program: h::TOKEN_ID,
        },
        onair_proof::instruction::UnstakeResolver {},
    );
    i.accounts.extend(floor_metas());
    i
}

pub fn request_unstake(wallet: &Pubkey, mode: u8) -> Instruction {
    h::ix(
        onair_proof::ID,
        onair_proof::accounts::RequestUnstakeResolver { wallet: *wallet, resolver: h::p::resolver_of(mode, wallet) },
        onair_proof::instruction::RequestUnstakeResolver {},
    )
}

pub fn cancel_unstake(wallet: &Pubkey, mode: u8) -> Instruction {
    h::ix(
        onair_proof::ID,
        onair_proof::accounts::RequestUnstakeResolver { wallet: *wallet, resolver: h::p::resolver_of(mode, wallet) },
        onair_proof::instruction::CancelUnstakeResolver {},
    )
}

pub fn proof_err(e: onair_proof::ProofError) -> u32 {
    u32::from(e)
}
