//! LiteSVM helpers for the onair_calls tests (included from tests/calls.rs with #[path]).
//!
//! Everything runs against the real stack (see stack.rs): onair_core is initialized with the real
//! calls / proof IDs, creators register and post bonds through core, exclusions go through core
//! set_excluded, verdicts come from onair_proof (settle_feed with an Ed25519 precompile signature by
//! the creator's feed key, the house window commit / reveal for Grade R, post_ai_verdict, finalize,
//! open_dispute) and the Sentinel vault is a real quorum_vaults vault whose allowance for onair_calls
//! was approved by its 3-of-5 quorum. Fixtures written directly: SPL token balances of test wallets,
//! the coin mint of holder-gated streams (tests/e2e.rs uses a DBC-registered coin instead).
#![allow(dead_code)]

#[path = "stack.rs"]
pub mod stack;
use stack::{h, Stack, VaultH};

use anchor_lang::prelude::Pubkey;
use anchor_lang::solana_program::program_option::COption;
use anchor_lang::solana_program::program_pack::Pack;
use anchor_lang::{AccountDeserialize, AccountSerialize, AnchorDeserialize, Discriminator, InstructionData, ToAccountMetas};
use anchor_spl::token::spl_token;
use litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use litesvm::LiteSVM;
use onair_calls::state::{self as st, seeds};
use onair_calls::OpenCallArgs;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;

pub type Addr = solana_pubkey::Pubkey;
pub type TxResult = Result<TransactionMetadata, FailedTransactionMetadata>;

pub const T0: i64 = 1_790_000_000;
pub const UNIT: u64 = 1_000_000; // 1 point (6 decimals)

pub fn a(p: &Pubkey) -> Addr {
    Addr::new_from_array(p.to_bytes())
}
pub fn pk(x: &Addr) -> Pubkey {
    Pubkey::new_from_array(x.to_bytes())
}
pub fn kp(k: &Keypair) -> Pubkey {
    pk(&k.pubkey())
}

pub fn pda(seeds: &[&[u8]], program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(seeds, program).0
}
pub fn pda_bump(seeds: &[&[u8]], program: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(seeds, program)
}

pub fn calls_ix(accounts: impl ToAccountMetas, data: impl InstructionData) -> Instruction {
    Instruction {
        program_id: a(&onair_calls::ID),
        accounts: accounts
            .to_account_metas(None)
            .into_iter()
            .map(|m| AccountMeta { pubkey: a(&m.pubkey), is_signer: m.is_signer, is_writable: m.is_writable })
            .collect(),
        data: data.data(),
    }
}

// ------------------------------------------------------------------ PDAs
pub fn config_pda() -> Pubkey { pda(&[seeds::CONFIG], &onair_calls::ID) }
pub fn treasury_pda(mode: u8) -> Pubkey { pda(&[seeds::TREASURY, &[mode]], &onair_calls::ID) }
pub fn escrow_pda(mode: u8) -> Pubkey { pda(&[seeds::ESCROW, &[mode]], &onair_calls::ID) }
pub fn grantee_auth() -> Pubkey { pda(&[seeds::GRANTEE_AUTH], &onair_calls::ID) }
pub fn caller_auth() -> Pubkey { pda(&[seeds::CALLER_AUTH], &onair_calls::ID) }
pub fn wallet_pda(owner: &Pubkey, mode: u8) -> Pubkey { pda(&[seeds::WALLET, owner.as_ref(), &[mode]], &onair_calls::ID) }
pub fn stream_pda(auth: &Pubkey, id: u64) -> Pubkey { pda(&[seeds::STREAM, auth.as_ref(), &id.to_le_bytes()], &onair_calls::ID) }
pub fn call_pda(stream: &Pubkey, idx: u64) -> Pubkey { pda(&[seeds::CALL, stream.as_ref(), &idx.to_le_bytes()], &onair_calls::ID) }
pub fn program_data_pda() -> Pubkey { pda(&[onair_calls::ID.as_ref()], &stack::LOADER_V3) }
pub fn position_pda(call: &Pubkey, owner: &Pubkey) -> Pubkey { pda(&[seeds::POSITION, call.as_ref(), owner.as_ref()], &onair_calls::ID) }
pub fn ride_pda(stream: &Pubkey, id: u64) -> Pubkey { pda(&[seeds::RIDE, stream.as_ref(), &id.to_le_bytes()], &onair_calls::ID) }
pub fn rider_pda(ride: &Pubkey, owner: &Pubkey) -> Pubkey { pda(&[seeds::RIDER, ride.as_ref(), owner.as_ref()], &onair_calls::ID) }
pub fn session_pda(owner: &Pubkey, signer: &Pubkey) -> Pubkey { pda(&[seeds::SESSION, owner.as_ref(), signer.as_ref()], &onair_calls::ID) }
pub fn excluded_pda(w: &Pubkey) -> Pubkey { pda(&[b"excluded", w.as_ref()], &onair_core::ID) }
pub fn creator_pda(auth: &Pubkey) -> Pubkey { pda(&[b"creator", auth.as_ref()], &onair_core::ID) }
pub fn core_config_pda() -> Pubkey { pda(&[b"config"], &onair_core::ID) }
/// Verdict PDA of a call under its stream's creator (the onair_core Creator PDA).
pub fn verdict_pda(creator: &Pubkey, call: &Pubkey) -> Pubkey {
    pda(&[b"verdict", creator.as_ref(), call.as_ref()], &onair_proof::ID)
}
pub fn vault_pda(mode: u8) -> Pubkey { pda(&[b"vault", &[0u8], &[mode]], &quorum_vaults::ID) }
pub fn allowance_pda(vault: &Pubkey) -> Pubkey { pda(&[b"allowance", vault.as_ref(), onair_calls::ID.as_ref()], &quorum_vaults::ID) }
pub fn token_addr(owner: &Pubkey, mint: &Pubkey) -> Pubkey { pda(&[b"ta", owner.as_ref(), mint.as_ref()], &spl_token::ID) }

/// The house window secret for a call (revealed after the watch window) and its commitment.
pub fn window_secret(call: &Pubkey) -> [u8; 32] {
    let mut s = call.to_bytes();
    s[0] ^= 0xC3;
    s
}
pub fn window_hash(call: &Pubkey) -> [u8; 32] {
    onair_proof::messages::window_commitment(call, &window_secret(call))
}

/// Decode every Anchor event of type T from a transaction's logs.
pub fn events<T: AnchorDeserialize + Discriminator>(logs: &[String]) -> Vec<T> {
    use anchor_lang::__private::base64::{engine::general_purpose::STANDARD, Engine};
    logs.iter()
        .filter_map(|l| l.strip_prefix("Program data: "))
        .filter_map(|b| STANDARD.decode(b).ok())
        .filter(|d| d.len() >= 8 && &d[..8] == T::DISCRIMINATOR)
        .map(|d| T::try_from_slice(&d[8..]).unwrap())
        .collect()
}

/// The Anchor error code of a failed transaction, if any (6000 + index for CallsError).
pub fn err_code(r: &TxResult) -> Option<u32> {
    let e = r.as_ref().err()?;
    let s = format!("{:?}", e.err);
    let i = s.find("Custom(")?;
    s[i + 7..].split(')').next()?.parse().ok()
}
pub fn code(e: onair_calls::errors::CallsError) -> u32 {
    6000 + e as u32
}
#[track_caller]
pub fn assert_err(r: TxResult, e: onair_calls::errors::CallsError) {
    let got = err_code(&r);
    assert_eq!(got, Some(code(e)), "expected {:?}, got {:?}\n{:#?}", e, got, r.err().map(|f| f.meta.logs));
}
#[track_caller]
pub fn ok(r: TxResult) -> TransactionMetadata {
    match r {
        Ok(m) => m,
        Err(f) => panic!("tx failed: {:?}\n{:#?}", f.err, f.meta.logs),
    }
}

pub struct Env {
    pub svm: LiteSVM,
    pub admin: Keypair,
    pub keeper: Keypair,
    pub recipients: [Keypair; 3],
    pub pts_mint: Pubkey,
    pub coin_mint: Pubkey,
    /// The deployed core + proof stack (admin, verdict key, creator feed keys).
    pub stack: Stack,
    /// The real Sentinel vault once `setup_sentinel` ran.
    pub sentinel: Option<VaultH>,
    /// Staked resolvers (onair_proof) drawn for Grade M review panels.
    pub resolvers: Vec<Keypair>,
    /// Every call/ride/stream/wallet the test touched (for conservation checks).
    pub calls: Vec<Pubkey>,
    pub rides: Vec<Pubkey>,
    pub streams: Vec<Pubkey>,
    pub wallets: Vec<Pubkey>,
}

impl Env {
    pub fn new() -> Self {
        let mut svm = stack::svm_with(&[("onair_calls", onair_calls::ID), ("quorum_vaults", quorum_vaults::ID)]);
        let st = stack::init_core_proof(&mut svm);
        let admin = st.core.admin.insecure_clone();
        // init_config is gated on the upgrade authority: deploy onair_calls upgradeable under the admin.
        stack::deploy_upgradeable(&mut svm, onair_calls::ID, "onair_calls", Some(admin.pubkey()));
        let keeper = Keypair::new();
        let recipients = [Keypair::new(), Keypair::new(), Keypair::new()];
        svm.airdrop(&keeper.pubkey(), 100_000_000_000).unwrap();
        let pts_mint = h::p::pts_mint();
        let coin_mint = kp(&Keypair::new());
        let mut env = Env {
            svm,
            admin,
            keeper,
            recipients,
            pts_mint,
            coin_mint,
            stack: st,
            sentinel: None,
            resolvers: vec![],
            calls: vec![],
            rides: vec![],
            streams: vec![],
            wallets: vec![],
        };
        env.set_time(T0);
        env.put_mint(&coin_mint, 6);
        let recips = [kp(&env.recipients[0]), kp(&env.recipients[1]), kp(&env.recipients[2])];
        let ix = calls_ix(
            onair_calls::accounts::InitConfig {
                admin: kp(&env.admin),
                program: onair_calls::ID,
                program_data: program_data_pda(),
                config: config_pda(),
                system_program: anchor_lang::system_program::ID,
            },
            onair_calls::instruction::InitConfig { keeper: kp(&env.keeper), fee_recipients: recips },
        );
        let admin = env.admin.insecure_clone();
        ok(env.send(&[ix], &admin, &[]));
        let ix = env.ix_init_treasury(0, pts_mint);
        ok(env.send(&[ix], &admin, &[]));
        env
    }

    pub fn ix_init_treasury(&self, mode: u8, mint: Pubkey) -> Instruction {
        calls_ix(
            onair_calls::accounts::InitTreasury {
                admin: kp(&self.admin),
                config: config_pda(),
                core_config: core_config_pda(),
                mint,
                treasury: treasury_pda(mode),
                grantee_auth: grantee_auth(),
                escrow: escrow_pda(mode),
                token_program: spl_token::ID,
                system_program: anchor_lang::system_program::ID,
            },
            onair_calls::instruction::InitTreasury { mode },
        )
    }

    // ------------------------------------------------------------ raw svm
    pub fn send(&mut self, ixs: &[Instruction], payer: &Keypair, extra: &[&Keypair]) -> TxResult {
        let mut signers: Vec<&Keypair> = vec![payer];
        signers.extend_from_slice(extra);
        let msg = Message::new(ixs, Some(&payer.pubkey()));
        let tx = Transaction::new(&signers, msg, self.svm.latest_blockhash());
        let r = self.svm.send_transaction(tx);
        self.svm.expire_blockhash();
        r
    }
    pub fn put_raw(&mut self, addr: &Pubkey, owner: &Pubkey, data: Vec<u8>) {
        let lamports = self.svm.minimum_balance_for_rent_exemption(data.len());
        self.svm
            .set_account(a(addr), solana_account::Account { lamports, data, owner: a(owner), executable: false, rent_epoch: 0 })
            .unwrap();
    }
    pub fn put<T: AccountSerialize>(&mut self, addr: &Pubkey, owner: &Pubkey, v: &T) {
        let mut d = Vec::new();
        v.try_serialize(&mut d).unwrap();
        self.put_raw(addr, owner, d);
    }
    pub fn get<T: AccountDeserialize>(&self, addr: &Pubkey) -> T {
        let acc = self.svm.get_account(&a(addr)).unwrap_or_else(|| panic!("missing account {addr}"));
        T::try_deserialize(&mut acc.data.as_slice()).unwrap()
    }
    pub fn exists(&self, addr: &Pubkey) -> bool {
        self.svm.get_account(&a(addr)).map(|x| x.lamports > 0).unwrap_or(false)
    }
    pub fn put_mint(&mut self, addr: &Pubkey, decimals: u8) {
        let m = spl_token::state::Mint {
            mint_authority: COption::None,
            supply: u64::MAX / 2,
            decimals,
            is_initialized: true,
            freeze_authority: COption::None,
        };
        let mut d = vec![0u8; spl_token::state::Mint::LEN];
        spl_token::state::Mint::pack(m, &mut d).unwrap();
        self.put_raw(addr, &spl_token::ID, d);
    }
    pub fn put_token(&mut self, addr: &Pubkey, mint: &Pubkey, owner: &Pubkey, amount: u64) {
        let t = spl_token::state::Account {
            mint: *mint,
            owner: *owner,
            amount,
            delegate: COption::None,
            state: spl_token::state::AccountState::Initialized,
            is_native: COption::None,
            delegated_amount: 0,
            close_authority: COption::None,
        };
        let mut d = vec![0u8; spl_token::state::Account::LEN];
        spl_token::state::Account::pack(t, &mut d).unwrap();
        self.put_raw(addr, &spl_token::ID, d);
    }
    pub fn token_amount(&self, addr: &Pubkey) -> u64 {
        let acc = self.svm.get_account(&a(addr)).unwrap();
        spl_token::state::Account::unpack(&acc.data).unwrap().amount
    }
    pub fn now(&self) -> i64 {
        self.svm.get_sysvar::<solana_clock::Clock>().unix_timestamp
    }
    pub fn set_time(&mut self, ts: i64) {
        let mut c = self.svm.get_sysvar::<solana_clock::Clock>();
        c.unix_timestamp = ts;
        c.slot += 1;
        self.svm.set_sysvar(&c);
    }
    pub fn warp(&mut self, secs: i64) {
        let t = self.now() + secs;
        self.set_time(t);
    }

    // ------------------------------------------------------------ actors
    /// A creator registered through onair_core (house: register_house_creator by the admin); creator
    /// streams post a 1,000,000-point bond so the 80% exposure cap never binds in these tests.
    pub fn creator(&mut self, is_house: bool) -> Keypair {
        // P1-03: the house creator has a bond too (house calls count exposure on it).
        let bond = 1_000_000 * UNIT;
        self.stack.creator(&mut self.svm, is_house, bond)
    }

    /// A funded user with `points` deposited into their Play wallet.
    pub fn user(&mut self, points: u64) -> Keypair {
        let k = Keypair::new();
        self.svm.airdrop(&k.pubkey(), 10_000_000_000).unwrap();
        let owner = kp(&k);
        let mint = self.pts_mint;
        let ta = token_addr(&owner, &mint);
        self.put_token(&ta, &mint, &owner, points * UNIT * 10 + UNIT);
        if points > 0 {
            ok(self.deposit(&k, points));
        }
        self.wallets.push(wallet_pda(&owner, 0));
        k
    }

    pub fn deposit(&mut self, user: &Keypair, points: u64) -> TxResult {
        let owner = kp(user);
        let ix = calls_ix(
            onair_calls::accounts::Deposit {
                owner,
                treasury: treasury_pda(0),
                wallet: wallet_pda(&owner, 0),
                mint: self.pts_mint,
                user_token: token_addr(&owner, &self.pts_mint),
                escrow: escrow_pda(0),
                token_program: spl_token::ID,
                system_program: anchor_lang::system_program::ID,
            },
            onair_calls::instruction::Deposit { mode: 0, amount: points * UNIT },
        );
        self.send(&[ix], user, &[])
    }

    pub fn withdraw(&mut self, user: &Keypair, amount: u64) -> TxResult {
        let owner = kp(user);
        let ix = calls_ix(
            onair_calls::accounts::Withdraw {
                owner,
                treasury: treasury_pda(0),
                wallet: wallet_pda(&owner, 0),
                mint: self.pts_mint,
                user_token: token_addr(&owner, &self.pts_mint),
                escrow: escrow_pda(0),
                grantee_auth: grantee_auth(),
                token_program: spl_token::ID,
            },
            onair_calls::instruction::Withdraw { mode: 0, amount },
        );
        self.send(&[ix], user, &[])
    }

    pub fn balance(&self, owner: &Pubkey) -> u64 {
        self.get::<st::Wallet>(&wallet_pda(owner, 0)).balance
    }

    /// onair_core set_excluded by the admin (no-op when already excluded, e.g. a house authority).
    pub fn exclude(&mut self, wallet: &Pubkey, reason: u8) {
        self.stack.exclude(&mut self.svm, wallet, reason);
    }

    pub fn create_stream(&mut self, creator: &Keypair, id: u64, coin: Option<Pubkey>) -> Pubkey {
        let auth = kp(creator);
        let stream = stream_pda(&auth, id);
        let ix = calls_ix(
            onair_calls::accounts::CreateStream {
                authority: auth,
                config: config_pda(),
                creator: creator_pda(&auth),
                treasury: treasury_pda(0),
                stream,
                system_program: anchor_lang::system_program::ID,
            },
            onair_calls::instruction::CreateStream { id, mode: 0, coin_mint: coin, label: String::new() },
        );
        ok(self.send(&[ix], creator, &[]));
        self.streams.push(stream);
        stream
    }

    pub fn stream(&self, s: &Pubkey) -> st::Stream { self.get(s) }
    pub fn call(&self, c: &Pubkey) -> st::Call { self.get(c) }
    /// The call's verdict PDA (under its stream's creator).
    pub fn vpda(&self, call: &Pubkey) -> Pubkey {
        let c = self.call(call);
        verdict_pda(&self.stream(&c.stream).creator, call)
    }
    /// The call's house window commitment PDA (under its stream's creator).
    pub fn wpda(&self, call: &Pubkey) -> Pubkey {
        let c = self.call(call);
        h::p::commit(&self.stream(&c.stream).creator, call, onair_proof::commit_kind::WINDOW)
    }
    /// onair_calls record_call_pot (permissionless).
    pub fn record_pot(&mut self, call: &Pubkey) -> TxResult {
        let c = self.call(call);
        let ix = calls_ix(
            onair_calls::accounts::RecordCallPot {
                stream: c.stream,
                call: *call,
                verdict: self.vpda(call),
                core_config: core_config_pda(),
                caller_auth: caller_auth(),
                proof_program: onair_proof::ID,
            },
            onair_calls::instruction::RecordCallPot {},
        );
        let k = self.keeper.insecure_clone();
        self.send(&[ix], &k, &[])
    }
    pub fn ride(&self, r: &Pubkey) -> st::RideRound { self.get(r) }

    // ------------------------------------------------------------ Sentinel vault
    /// A real Sentinel (kind 0, 3-of-5) Play vault holding 1,000,000,000 points from one depositor,
    /// with a standing allowance for onair_calls (10,000 per draw, 1,000,000 outstanding) approved by
    /// its quorum.
    pub fn setup_sentinel(&mut self) -> Pubkey {
        let v = self.stack.vault(&mut self.svm, 0, 0, self.pts_mint, 1_000_000_000 * UNIT);
        v.allow(&mut self.svm, &onair_calls::ID, 10_000 * UNIT, 1_000_000 * UNIT);
        let key = v.vault;
        assert_eq!(key, vault_pda(0));
        self.sentinel = Some(v);
        key
    }

    pub fn sentinel_treasury(&self) -> Pubkey {
        pda(&[quorum_vaults::seeds::TREASURY, vault_pda(0).as_ref()], &quorum_vaults::ID)
    }

    /// The onair_core accounts exposure runs through. P1-03: house streams count exposure on the house bond like creator
    /// streams do, so they pass them too.
    fn core_group(&self, stream: &st::Stream) -> (Option<Pubkey>, Option<Pubkey>, Option<Pubkey>, Option<Pubkey>) {
        (Some(core_config_pda()), Some(stream.creator), Some(caller_auth()), Some(onair_core::ID))
    }

    // ------------------------------------------------------------ calls
    pub fn ix_open(&self, signer: &Pubkey, stream: &Pubkey, mut args: OpenCallArgs) -> (Instruction, Pubkey) {
        let s = self.stream(stream);
        let call = call_pda(stream, s.next_call);
        // House args are reused across opens in some tests: the sealed secret is always this call's.
        if s.is_house && args.secret_hash != [0u8; 32] {
            args.secret_hash = window_hash(&call);
        }
        let ride = if args.ride_rung && s.active_ride != Pubkey::default() { Some(s.active_ride) } else { None };
        let core = if args.ride_rung || s.is_house { self.core_group(&s) } else { (None, None, None, None) };
        let seeded = args.seed_each > 0;
        let vault = vault_pda(0);
        let ix = calls_ix(
            onair_calls::accounts::OpenCall {
                signer: *signer,
                config: config_pda(),
                stream: *stream,
                call,
                ride,
                core_config: core.0,
                creator: core.1,
                caller_auth: core.2,
                core_program: core.3,
                treasury: seeded.then(|| treasury_pda(0)),
                sentinel_vault: seeded.then_some(vault),
                sentinel_allowance: seeded.then(|| allowance_pda(&vault)),
                sentinel_treasury: seeded.then(|| self.sentinel_treasury()),
                escrow: seeded.then(|| escrow_pda(0)),
                grantee_auth: seeded.then(grantee_auth),
                token_program: seeded.then_some(spl_token::ID),
                vaults_program: seeded.then_some(quorum_vaults::ID),
                system_program: anchor_lang::system_program::ID,
            },
            onair_calls::instruction::OpenCall { args },
        );
        (ix, call)
    }

    pub fn try_open(&mut self, signer: &Keypair, stream: &Pubkey, args: OpenCallArgs) -> (TxResult, Pubkey) {
        let (ix, call) = self.ix_open(&kp(signer), stream, args);
        let r = self.send(&[ix], signer, &[]);
        if r.is_ok() {
            self.calls.push(call);
            self.seal_window(&call);
        }
        (r, call)
    }

    /// The house seals the call's window on onair_proof (commit_questions kind WINDOW) in the same
    /// second the call opens, so committed_at <= lock_at. No-op for creator streams.
    pub fn seal_window(&mut self, call: &Pubkey) {
        let c = self.call(call);
        let s = self.stream(&c.stream);
        if s.is_house && c.secret_hash != [0u8; 32] {
            let auth = self.creator_authority(&s);
            h::ok(self.stack.commit_window(&mut self.svm, &auth, call, c.secret_hash));
        }
    }

    pub fn open(&mut self, signer: &Keypair, stream: &Pubkey, args: OpenCallArgs) -> Pubkey {
        let (r, call) = self.try_open(signer, stream, args);
        ok(r);
        call
    }

    /// Plain creator-stream call args (house streams get a secret).
    pub fn args(&self, stream: &Pubkey) -> OpenCallArgs {
        let s = self.stream(stream);
        OpenCallArgs {
            question_hash: [7u8; 32],
            secret_hash: if s.is_house { window_hash(&call_pda(stream, s.next_call)) } else { [0u8; 32] },
            ..Default::default()
        }
    }

    pub fn ix_place(
        &self,
        signer: &Pubkey,
        owner: &Pubkey,
        call: &Pubkey,
        side: u8,
        amount: u64,
        session: bool,
        holder_token: Option<Pubkey>,
    ) -> Instruction {
        let c = self.call(call);
        let s = self.stream(&c.stream);
        let core = self.core_group(&s);
        calls_ix(
            onair_calls::accounts::PlaceCall {
                signer: *signer,
                config: config_pda(),
                stream: c.stream,
                call: *call,
                wallet: wallet_pda(owner, 0),
                position: position_pda(call, owner),
                session: session.then(|| session_pda(owner, signer)),
                excluded: excluded_pda(owner),
                holder_token,
                core_config: core.0,
                creator: core.1,
                caller_auth: core.2,
                core_program: core.3,
                system_program: anchor_lang::system_program::ID,
            },
            onair_calls::instruction::PlaceCall { side, amount },
        )
    }

    pub fn place(&mut self, user: &Keypair, call: &Pubkey, side: u8, amount: u64) -> TxResult {
        let u = kp(user);
        let ix = self.ix_place(&u, &u, call, side, amount, false, None);
        self.send(&[ix], user, &[])
    }

    pub fn lock(&mut self, call: &Pubkey) -> TxResult {
        let c = self.call(call);
        let ix = calls_ix(onair_calls::accounts::LockCall { stream: c.stream, call: *call }, onair_calls::instruction::LockCall {});
        let k = self.keeper.insecure_clone();
        self.send(&[ix], &k, &[])
    }

    /// Produces a real onair_proof verdict for `call` in the wanted state:
    /// - PENDING: post_ai_verdict with the models disagreeing (Grade M, waits for a review panel);
    ///   asking for PROVISIONAL on a PENDING verdict draws a review panel of staked resolvers, every
    ///   seat votes `outcome` and tally_panel makes it PROVISIONAL;
    /// - PROVISIONAL: settle_feed signed by the stream creator's feed key. A house call whose
    ///   `drand_round` is its own lock round goes through Grade R: the house reveals the window sealed at
    ///   open for that round first. Any other round is a Grade F verdict naming that round;
    /// - FINAL: PROVISIONAL, then the dispute window passes (clock moves on) and finalize runs;
    /// - DISPUTED: PROVISIONAL, then a fresh wallet opens a dispute claiming the other side.
    pub fn set_verdict(&mut self, call: &Pubkey, outcome: u8, status: u8, drand_round: u64) {
        use onair_proof::{grade, outcome as o, status as st};
        let c = self.call(call);
        let s = self.stream(&c.stream);
        let creator = self.creator_authority(&s);
        match status {
            st::PENDING => {
                let out = if outcome == o::NONE { o::YES } else { outcome };
                h::ok(self.stack.ai_verdict(&mut self.svm, &creator, call, s.mode, out, false, 5_000));
            }
            st::PROVISIONAL if self.exists(&self.vpda(call)) => {
                // A Grade M verdict waiting on review: a resolver panel votes `outcome` and tallies.
                assert_eq!(self.get::<onair_proof::Verdict>(&self.vpda(call)).status, st::PENDING);
                while self.resolvers.len() < 3 {
                    let r = self.stack.resolver(&mut self.svm);
                    self.resolvers.push(r);
                }
                h::ok(self.stack.draw_panel(&mut self.svm, call, &creator, onair_proof::panel_kind::REVIEW));
                let rs: Vec<Keypair> = self.resolvers.iter().map(|k| k.insecure_clone()).collect();
                self.stack.vote_all(&mut self.svm, call, onair_proof::panel_kind::REVIEW, &rs, |_| outcome);
                h::ok(self.stack.tally_review(&mut self.svm, call));
            }
            st::PROVISIONAL | st::FINAL | st::DISPUTED => {
                let replay = s.is_house && drand_round != 0 && drand_round == c.drand_round;
                if replay {
                    let w = self.wpda(call);
                    if !self.get::<onair_proof::Commitment>(&w).revealed {
                        h::ok(self.stack.reveal_window(&mut self.svm, &creator, call, window_secret(call), drand_round));
                    }
                }
                let g = if replay { grade::REPLAY } else { grade::FEED };
                h::ok(self.stack.settle_feed(&mut self.svm, &creator, call, g, s.mode, outcome, drand_round));
                if status == st::FINAL {
                    let v: onair_proof::Verdict = self.get(&self.vpda(call));
                    self.set_time(v.dispute_ends_at);
                    h::ok(self.stack.finalize(&mut self.svm, call));
                } else if status == st::DISPUTED {
                    let other = if outcome == o::YES { o::NO } else { o::YES };
                    if self.call(call).phase != onair_calls::state::phase::OPEN {
                        ok(self.record_pot(call));
                    }
                    let (_, _, r) = self.stack.open_dispute(&mut self.svm, call, &creator, s.mode, other, 100 * UNIT);
                    h::ok(r);
                }
            }
            _ => panic!("set_verdict: unsupported status {status}"),
        }
        let v: onair_proof::Verdict = self.get(&self.vpda(call));
        assert_eq!(v.status, status, "verdict status");
    }

    /// The creator authority behind a stream (core Creator.authority).
    pub fn creator_authority(&self, s: &st::Stream) -> Pubkey {
        self.get::<onair_core::Creator>(&s.creator).authority
    }

    fn settle_like_accounts(&self, call: &Pubkey) -> (st::Call, st::Stream, Option<Pubkey>, [Option<Pubkey>; 4], [Option<Pubkey>; 8]) {
        let c = self.call(call);
        let s = self.stream(&c.stream);
        let ride = (c.ride != Pubkey::default()).then_some(c.ride);
        let core = if c.exposure > 0 { self.core_group(&s) } else { (None, None, None, None) };
        let seeded = c.seed_each > 0;
        let vault = vault_pda(0);
        let sentinel = [
            seeded.then(|| treasury_pda(0)),
            seeded.then_some(vault),
            seeded.then(|| allowance_pda(&vault)),
            seeded.then(|| self.sentinel_treasury()),
            seeded.then(|| escrow_pda(0)),
            seeded.then(grantee_auth),
            seeded.then_some(spl_token::ID),
            seeded.then_some(quorum_vaults::ID),
        ];
        (c, s, ride, [core.0, core.1, core.2, core.3], sentinel)
    }

    /// N2: the onair_core vault owner / bond vault / dispute pool a house call's no-reveal void slashes through (settle_call and
    /// void_forward carry them whenever the house call has anything staked).
    pub fn house_pool_accounts(&self, s: &st::Stream, c: &st::Call) -> Option<(Pubkey, Pubkey, Pubkey)> {
        (s.is_house && c.exposure > 0).then(|| (h::p::vault_auth(), h::p::bond_vault(s.mode), h::p::dispute_pool(s.mode)))
    }

    pub fn ix_settle(&self, call: &Pubkey) -> Instruction {
        let (c, s, ride, core, sn) = self.settle_like_accounts(call);
        let house_pool = self.house_pool_accounts(&s, &c);
        let window_pda = self.wpda(call);
        calls_ix(
            onair_calls::accounts::SettleCall {
                stream: c.stream,
                call: *call,
                verdict: self.vpda(call),
                window: Some(window_pda),
                proof_program: Some(onair_proof::ID),
                ride,
                // core_config + caller_auth always ride along so settle can record the pot on the verdict.
                core_config: Some(core_config_pda()),
                creator: core[1],
                caller_auth: Some(caller_auth()),
                core_program: core[3],
                treasury: sn[0],
                sentinel_vault: sn[1],
                sentinel_allowance: sn[2],
                sentinel_treasury: sn[3],
                escrow: sn[4],
                grantee_auth: sn[5],
                token_program: sn[6].or(house_pool.is_some().then_some(spl_token::ID)),
                vaults_program: sn[7],
                core_vault_auth: house_pool.map(|p| p.0),
                bond_vault: house_pool.map(|p| p.1),
                dispute_pool: house_pool.map(|p| p.2),
            },
            onair_calls::instruction::SettleCall {},
        )
    }

    pub fn settle(&mut self, call: &Pubkey) -> TxResult {
        let ix = self.ix_settle(call);
        let k = self.keeper.insecure_clone();
        let r = self.send(&[ix], &k, &[]);
        r
    }

    /// RT-A-2: permissionless release of the exposure `settle_call` kept on a call while its verdict was disputable.
    pub fn ix_release_exposure(&self, call: &Pubkey) -> Instruction {
        let c = self.call(call);
        let s = self.stream(&c.stream);
        let core = self.core_group(&s);
        calls_ix(
            onair_calls::accounts::ReleaseCallExposure {
                stream: c.stream,
                call: *call,
                verdict: self.vpda(call),
                core_config: core.0.unwrap(),
                creator: core.1.unwrap(),
                caller_auth: core.2.unwrap(),
                core_program: core.3.unwrap(),
            },
            onair_calls::instruction::ReleaseCallExposure {},
        )
    }

    pub fn release_exposure(&mut self, call: &Pubkey) -> TxResult {
        let ix = self.ix_release_exposure(call);
        let k = self.keeper.insecure_clone();
        self.send(&[ix], &k, &[])
    }

    pub fn void_forward(&mut self, signer: &Keypair, call: &Pubkey) -> TxResult {
        let (c, s, ride, core, sn) = self.settle_like_accounts(call);
        let house_pool = self.house_pool_accounts(&s, &c);
        let ix = calls_ix(
            onair_calls::accounts::VoidForward {
                signer: kp(signer),
                config: config_pda(),
                stream: c.stream,
                call: *call,
                ride,
                core_config: core[0],
                creator: core[1],
                caller_auth: core[2],
                core_program: core[3],
                treasury: sn[0],
                sentinel_vault: sn[1],
                sentinel_allowance: sn[2],
                sentinel_treasury: sn[3],
                escrow: sn[4],
                grantee_auth: sn[5],
                token_program: sn[6].or(house_pool.is_some().then_some(spl_token::ID)),
                vaults_program: sn[7],
                verdict: self.vpda(call),
                core_vault_auth: house_pool.map(|p| p.0),
                bond_vault: house_pool.map(|p| p.1),
                dispute_pool: house_pool.map(|p| p.2),
            },
            onair_calls::instruction::VoidForward {},
        );
        let r = self.send(&[ix], signer, &[]);
        r
    }

    pub fn claim(&mut self, call: &Pubkey, owner: &Pubkey) -> TxResult {
        let c = self.call(call);
        let ix = calls_ix(
            onair_calls::accounts::Claim {
                stream: c.stream,
                call: *call,
                position: position_pda(call, owner),
                wallet: wallet_pda(owner, 0),
            },
            onair_calls::instruction::Claim {},
        );
        let k = self.keeper.insecure_clone();
        self.send(&[ix], &k, &[])
    }

    // ------------------------------------------------------------ close / rider dispute (audit fixes)
    pub fn close_position(&mut self, call: &Pubkey, owner: &Pubkey) -> TxResult {
        let c = self.call(call);
        let s = self.stream(&c.stream);
        let pos = position_pda(call, owner);
        let p: st::Position = self.get(&pos);
        let ix = calls_ix(
            onair_calls::accounts::ClosePosition {
                stream: c.stream,
                call: *call,
                position: pos,
                rent_receiver: p.rent_payer,
                verdict: self.vpda(call),
            },
            onair_calls::instruction::ClosePosition {},
        );
        let k = self.keeper.insecure_clone();
        self.send(&[ix], &k, &[])
    }

    pub fn close_call(&mut self, call: &Pubkey) -> TxResult {
        let c = self.call(call);
        let s = self.stream(&c.stream);
        let ix = calls_ix(
            onair_calls::accounts::CloseCall {
                stream: c.stream,
                call: *call,
                rent_receiver: c.rent_payer,
                verdict: self.vpda(call),
            },
            onair_calls::instruction::CloseCall {},
        );
        let k = self.keeper.insecure_clone();
        self.send(&[ix], &k, &[])
    }

    pub fn close_ride_position(&mut self, ride: &Pubkey, owner: &Pubkey) -> TxResult {
        let r = self.ride(ride);
        let s = self.stream(&r.stream);
        let rp = rider_pda(ride, owner);
        let p: st::RidePosition = self.get(&rp);
        let busted = r.bust_call != Pubkey::default();
        let ix = calls_ix(
            onair_calls::accounts::CloseRidePosition {
                stream: r.stream,
                ride: *ride,
                rider: rp,
                rent_receiver: p.rent_payer,
                bust_call: busted.then_some(r.bust_call),
                // a closed busting call needs no verdict (its close already proved claims were over)
                verdict: (busted && self.exists(&r.bust_call)).then(|| self.vpda(&r.bust_call)),
            },
            onair_calls::instruction::CloseRidePosition {},
        );
        let k = self.keeper.insecure_clone();
        self.send(&[ix], &k, &[])
    }

    pub fn close_ride(&mut self, ride: &Pubkey) -> TxResult {
        let r = self.ride(ride);
        let ix = calls_ix(
            onair_calls::accounts::CloseRide { stream: r.stream, ride: *ride, rent_receiver: r.rent_payer },
            onair_calls::instruction::CloseRide {},
        );
        let k = self.keeper.insecure_clone();
        self.send(&[ix], &k, &[])
    }

    pub fn claim_ride_dispute(&mut self, call: &Pubkey, ride: &Pubkey, owner: &Pubkey) -> TxResult {
        let c = self.call(call);
        let s = self.stream(&c.stream);
        let verdict = self.vpda(call);
        let ix = calls_ix(
            onair_calls::accounts::ClaimRideDisputePayout {
                stream: c.stream,
                call: *call,
                ride: *ride,
                rider: rider_pda(ride, owner),
                wallet: wallet_pda(owner, s.mode),
                verdict,
                dispute: h::p::dispute(&verdict),
                core_config: core_config_pda(),
                caller_auth: caller_auth(),
                core_vault_auth: h::p::vault_auth(),
                dispute_pool: h::p::dispute_pool(s.mode),
                treasury: treasury_pda(s.mode),
                escrow: escrow_pda(s.mode),
                token_program: spl_token::ID,
                core_program: onair_core::ID,
            },
            onair_calls::instruction::ClaimRideDisputePayout {},
        );
        let k = self.keeper.insecure_clone();
        self.send(&[ix], &k, &[])
    }

    // ------------------------------------------------------------ ride
    pub fn start_ride(&mut self, signer: &Keypair, stream: &Pubkey, survive_side: u8) -> Pubkey {
        let s = self.stream(stream);
        let ride = ride_pda(stream, s.next_ride);
        let ix = calls_ix(
            onair_calls::accounts::StartRide {
                signer: kp(signer),
                config: config_pda(),
                stream: *stream,
                ride,
                system_program: anchor_lang::system_program::ID,
            },
            onair_calls::instruction::StartRide { question_hash: [3u8; 32], survive_side },
        );
        ok(self.send(&[ix], signer, &[]));
        self.rides.push(ride);
        ride
    }

    pub fn end_ride(&mut self, signer: &Keypair, ride: &Pubkey) -> TxResult {
        let r = self.ride(ride);
        let ix = calls_ix(
            onair_calls::accounts::EndRide { signer: kp(signer), config: config_pda(), stream: r.stream, ride: *ride },
            onair_calls::instruction::EndRide {},
        );
        self.send(&[ix], signer, &[])
    }

    pub fn ix_join(&self, signer: &Pubkey, owner: &Pubkey, ride: &Pubkey, stake: u64, session: bool) -> Instruction {
        let r = self.ride(ride);
        let s = self.stream(&r.stream);
        let rung = (r.rung_call != Pubkey::default()).then_some(r.rung_call);
        // N6: join_ride always carries the stream's creator (its feed key cannot ride); the rest of the core group rides along too.
        let core = self.core_group(&s);
        calls_ix(
            onair_calls::accounts::JoinRide {
                signer: *signer,
                config: config_pda(),
                stream: r.stream,
                ride: *ride,
                rider: rider_pda(ride, owner),
                wallet: wallet_pda(owner, 0),
                session: session.then(|| session_pda(owner, signer)),
                excluded: excluded_pda(owner),
                rung_call: rung,
                core_config: core.0,
                creator: core.1,
                caller_auth: core.2,
                core_program: core.3,
                system_program: anchor_lang::system_program::ID,
            },
            onair_calls::instruction::JoinRide { stake },
        )
    }

    pub fn join(&mut self, user: &Keypair, ride: &Pubkey, stake: u64) -> TxResult {
        let u = kp(user);
        let ix = self.ix_join(&u, &u, ride, stake, false);
        self.send(&[ix], user, &[])
    }

    pub fn cash_out(&mut self, user: &Keypair, ride: &Pubkey) -> TxResult {
        let u = kp(user);
        let r = self.ride(ride);
        let rung = (r.rung_call != Pubkey::default()).then_some(r.rung_call);
        let ix = calls_ix(
            onair_calls::accounts::CashOut {
                signer: u,
                stream: r.stream,
                ride: *ride,
                rider: rider_pda(ride, &u),
                wallet: wallet_pda(&u, 0),
                session: None,
                rung_call: rung,
            },
            onair_calls::instruction::CashOut {},
        );
        self.send(&[ix], user, &[])
    }

    // ------------------------------------------------------------ sessions
    pub fn create_session(&mut self, owner: &Keypair, signer: &Pubkey, expires_at: i64, cap: u64, lamports: u64) -> TxResult {
        let o = kp(owner);
        let ix = calls_ix(
            onair_calls::accounts::CreateSession {
                owner: o,
                session: session_pda(&o, signer),
                session_signer_account: *signer,
                system_program: anchor_lang::system_program::ID,
            },
            onair_calls::instruction::CreateSession { session_signer: *signer, expires_at, spend_cap: cap, lamports },
        );
        self.send(&[ix], owner, &[])
    }

    pub fn revoke_session(&mut self, owner: &Keypair, signer: &Pubkey) -> TxResult {
        let o = kp(owner);
        let ix = calls_ix(
            onair_calls::accounts::RevokeSession { owner: o, session: session_pda(&o, signer) },
            onair_calls::instruction::RevokeSession {},
        );
        self.send(&[ix], owner, &[])
    }

    // ------------------------------------------------------------ fees
    pub fn claim_creator_fees(&mut self, creator: &Keypair, stream: &Pubkey) -> TxResult {
        let auth = kp(creator);
        let ix = calls_ix(
            onair_calls::accounts::ClaimCreatorFees {
                authority: auth,
                stream: *stream,
                wallet: wallet_pda(&auth, 0),
                system_program: anchor_lang::system_program::ID,
            },
            onair_calls::instruction::ClaimCreatorFees {},
        );
        self.send(&[ix], creator, &[])
    }

    pub fn recipient_tokens(&mut self) -> [Pubkey; 3] {
        let mint = self.pts_mint;
        let mut out = [Pubkey::default(); 3];
        for (i, r) in self.recipients.iter().map(kp).collect::<Vec<_>>().iter().enumerate() {
            let ta = token_addr(r, &mint);
            if !self.exists(&ta) {
                self.put_token(&ta, &mint, r, 0);
            }
            out[i] = ta;
        }
        out
    }

    pub fn sweep(&mut self, stream: &Pubkey) -> TxResult {
        let t = self.recipient_tokens();
        let ix = calls_ix(
            onair_calls::accounts::SweepFees {
                config: config_pda(),
                stream: *stream,
                treasury: treasury_pda(0),
                mint: self.pts_mint,
                escrow: escrow_pda(0),
                grantee_auth: grantee_auth(),
                protocol_token: t[0],
                holder_token: t[1],
                resolver_token: t[2],
                token_program: spl_token::ID,
            },
            onair_calls::instruction::SweepFees {},
        );
        let k = self.keeper.insecure_clone();
        self.send(&[ix], &k, &[])
    }

    // ------------------------------------------------------------ invariants
    /// escrow == sum(wallets) + sum(stream fees) + sum(ride balances) + sum over calls of
    /// (pool - paid_out - fees). Every token in escrow is owned by exactly one ledger.
    pub fn check_conservation(&self) {
        let escrow = self.token_amount(&escrow_pda(0)) as u128;
        let mut sum: u128 = 0;
        let mut seen = std::collections::BTreeSet::new();
        for w in &self.wallets {
            if seen.insert(*w) && self.exists(w) {
                sum += self.get::<st::Wallet>(w).balance as u128;
            }
        }
        for s in &self.streams {
            let s: st::Stream = self.get(s);
            sum += (s.creator_fees + s.protocol_fees + s.holder_fees + s.resolver_fees) as u128;
        }
        for r in &self.rides {
            sum += self.ride(r).balance as u128;
        }
        for c in &self.calls {
            let c = self.call(c);
            let total = c.yes_pool + c.no_pool;
            assert!(c.paid_out + c.fee_total <= total, "call paid out more than its pool");
            sum += (total - c.paid_out - c.fee_total) as u128;
        }
        assert_eq!(escrow, sum, "escrow {} != ledgers {}", escrow, sum);
        if let Some(v) = &self.sentinel {
            let al = v.allowance(&onair_calls::ID);
            v.check(&self.svm, &[al]);
            // Every seed still in a live (unsettled) call is exactly the allowance's outstanding.
            let live: u64 = self
                .calls
                .iter()
                .map(|c| self.call(c))
                .filter(|c| c.phase == onair_calls::state::phase::OPEN || c.phase == onair_calls::state::phase::LOCKED)
                .map(|c| 2 * c.seed_each)
                .sum();
            let a: quorum_vaults::Allowance = self.get(&al);
            assert_eq!(a.outstanding, live, "Sentinel outstanding must equal the seeds in live calls");
        }
    }
}
