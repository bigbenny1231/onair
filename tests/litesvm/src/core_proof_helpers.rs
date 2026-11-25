//! Shared helpers for tests/core.rs and tests/proof.rs (included with #[path]).
#![allow(dead_code, unused_imports)]

use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
use litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use litesvm::LiteSVM;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_pubkey::Pubkey;
use solana_signer::Signer;
use solana_transaction::Transaction;

pub use onair_core::constants::{DAILY_CLAIM, NATIVE_MINT, PTS_UNIT};

pub const CORE_ID: Pubkey = onair_core::ID;
pub const PROOF_ID: Pubkey = onair_proof::ID;
pub const CALLS_ID: Pubkey = onair_calls::ID;
pub const TOKEN_ID: Pubkey = anchor_lang::pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const TOKEN_2022_ID: Pubkey = anchor_lang::pubkey!("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
pub const ATA_ID: Pubkey = anchor_lang::pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
pub const SYSTEM_ID: Pubkey = anchor_lang::pubkey!("11111111111111111111111111111111");
pub const IX_SYSVAR_ID: Pubkey = anchor_lang::pubkey!("Sysvar1nstructions1111111111111111111111111");
pub const ED25519_ID: Pubkey = anchor_lang::pubkey!("Ed25519SigVerify111111111111111111111111111");

/// 2026-11-24 12:00:00 UTC.
pub const T0: i64 = 1_795_521_600;
pub const DAY: i64 = 86_400;
pub const SOL: u64 = 1_000_000_000;

pub type TxResult = Result<TransactionMetadata, FailedTransactionMetadata>;

pub fn pda(seeds: &[&[u8]], program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(seeds, program).0
}

pub mod p {
    use super::*;
    pub fn config() -> Pubkey { pda(&[b"config"], &CORE_ID) }
    pub fn mint_auth() -> Pubkey { pda(&[b"mint_auth"], &CORE_ID) }
    pub fn vault_auth() -> Pubkey { pda(&[b"vault_auth"], &CORE_ID) }
    pub fn pts_mint() -> Pubkey { pda(&[b"pts_mint"], &CORE_ID) }
    pub fn pass_mint() -> Pubkey { pda(&[b"pass_mint"], &CORE_ID) }
    pub fn bond_vault(mode: u8) -> Pubkey { pda(&[b"bond_vault", &[mode]], &CORE_ID) }
    pub fn dispute_pool(mode: u8) -> Pubkey { pda(&[b"dispute_pool", &[mode]], &CORE_ID) }
    pub fn creator(auth: &Pubkey) -> Pubkey { pda(&[b"creator", auth.as_ref()], &CORE_ID) }
    pub fn excluded(w: &Pubkey) -> Pubkey { pda(&[b"excluded", w.as_ref()], &CORE_ID) }
    pub fn feed_key_claim(k: &Pubkey) -> Pubkey { pda(&[b"feed_key", k.as_ref()], &CORE_ID) }
    pub fn profile(w: &Pubkey) -> Pubkey { pda(&[b"profile", w.as_ref()], &CORE_ID) }
    pub fn calls_caller() -> Pubkey { pda(&[b"onair_caller"], &CALLS_ID) }
    pub fn proof_caller() -> Pubkey { pda(&[b"onair_caller"], &PROOF_ID) }
    pub fn ata(owner: &Pubkey, mint: &Pubkey, token_program: &Pubkey) -> Pubkey {
        pda(&[owner.as_ref(), token_program.as_ref(), mint.as_ref()], &ATA_ID)
    }
    // proof
    pub fn proof_config() -> Pubkey { pda(&[b"proof_config"], &PROOF_ID) }
    pub fn proof_auth() -> Pubkey { pda(&[b"proof_auth"], &PROOF_ID) }
    pub fn registry() -> Pubkey { pda(&[b"resolvers"], &PROOF_ID) }
    pub fn stake_vault() -> Pubkey { pda(&[b"stake_vault"], &PROOF_ID) }
    /// P1-01: the Real-mode (wSOL) resolver pool.
    pub fn registry_real() -> Pubkey { pda(&[b"resolvers_real"], &PROOF_ID) }
    pub fn stake_vault_real() -> Pubkey { pda(&[b"stake_vault_real"], &PROOF_ID) }
    pub fn registry_of(mode: u8) -> Pubkey { if mode == 1 { registry_real() } else { registry() } }
    pub fn resolver_real(w: &Pubkey) -> Pubkey { pda(&[b"resolver_real", w.as_ref()], &PROOF_ID) }
    pub fn resolver_of(mode: u8, w: &Pubkey) -> Pubkey { if mode == 1 { resolver_real(w) } else { resolver(w) } }
    pub fn stake_vault_of(mode: u8) -> Pubkey { if mode == 1 { stake_vault_real() } else { stake_vault() } }
    /// P1-09: dispute-floor shard `idx`, and the shard a subject writes.
    pub fn floor(idx: u8) -> Pubkey { pda(&[b"floor", &[idx]], &PROOF_ID) }
    pub fn floor_of(subject: &Pubkey) -> Pubkey { floor(onair_proof::floor_shard_index(subject)) }
    pub fn all_floors() -> Vec<Pubkey> { (0..16u8).map(floor).collect() }
    pub fn escrow(mode: u8) -> Pubkey { pda(&[b"escrow", &[mode]], &PROOF_ID) }
    /// Verdict PDA: [verdict, creator (onair_core Creator PDA), subject].
    pub fn verdict(creator: &Pubkey, subject: &Pubkey) -> Pubkey { pda(&[b"verdict", creator.as_ref(), subject.as_ref()], &PROOF_ID) }
    /// Same, from the creator's authority wallet.
    pub fn verdict_of(auth: &Pubkey, subject: &Pubkey) -> Pubkey { verdict(&creator(auth), subject) }
    pub fn frames(creator: &Pubkey, subject: &Pubkey) -> Pubkey { pda(&[b"frames", creator.as_ref(), subject.as_ref()], &PROOF_ID) }
    pub fn commit(creator: &Pubkey, subject: &Pubkey, kind: u8) -> Pubkey {
        pda(&[b"commit", creator.as_ref(), subject.as_ref(), &[kind]], &PROOF_ID)
    }
    pub const SLOT_HASHES: Pubkey = anchor_lang::pubkey!("SysvarS1otHashes111111111111111111111111111");
    pub fn resolver(w: &Pubkey) -> Pubkey { pda(&[b"resolver", w.as_ref()], &PROOF_ID) }
    pub fn panel(verdict: &Pubkey, kind: u8) -> Pubkey { pda(&[b"panel", verdict.as_ref(), &[kind]], &PROOF_ID) }
    pub fn dispute(verdict: &Pubkey) -> Pubkey { pda(&[b"dispute", verdict.as_ref()], &PROOF_ID) }
    pub fn disputer_lock(w: &Pubkey) -> Pubkey { pda(&[b"disputer", w.as_ref()], &PROOF_ID) }
    pub fn snapshot(verdict: &Pubkey) -> Pubkey { pda(&[b"snapshot", verdict.as_ref()], &PROOF_ID) }
}

pub fn ix<A: ToAccountMetas, D: InstructionData>(program: Pubkey, accounts: A, data: D) -> Instruction {
    Instruction { program_id: program, accounts: accounts.to_account_metas(None), data: data.data() }
}

/// Same, with extra metas appended (remaining accounts) or an account re-flagged.
pub fn ix_with(program: Pubkey, metas: Vec<AccountMeta>, data: Vec<u8>) -> Instruction {
    Instruction { program_id: program, accounts: metas, data }
}

pub const LOADER_V3_ID: Pubkey = anchor_lang::pubkey!("BPFLoaderUpgradeab1e11111111111111111111111");

/// Deploys `so_path` as an upgradeable program (as on a real cluster) whose upgrade authority is `authority`
/// (litesvm's own loader already writes the ProgramData; this sets its authority). Programs whose `initialize`
/// is gated on the upgrade authority need this before the first call.
pub fn deploy_upgradeable(svm: &mut LiteSVM, program_id: Pubkey, so_path: &str, authority: &Pubkey) {
    svm.add_program_from_file(program_id, so_path).unwrap();
    let pd = pda(&[program_id.as_ref()], &LOADER_V3_ID);
    let mut acc = svm.get_account(&pd).expect("programdata");
    acc.data[12] = 1; // Option::Some (tag 3 | slot u64 | option | key)
    acc.data[13..45].copy_from_slice(authority.as_ref());
    svm.set_account(pd, acc).unwrap();
}

/// onair_core ProgramData PDA.
pub fn core_program_data() -> Pubkey {
    pda(&[CORE_ID.as_ref()], &LOADER_V3_ID)
}

/// Re-deploys onair_core so `admin` is its upgrade authority (what `initialize` demands).
pub fn make_core_admin(svm: &mut LiteSVM, admin: &Pubkey) {
    deploy_upgradeable(svm, CORE_ID, &format!("{}/../../target/deploy/onair_core.so", env!("CARGO_MANIFEST_DIR")), admin);
}

/// The accounts of onair_core `initialize` for `admin`.
pub fn core_init_accounts(admin: Pubkey) -> onair_core::accounts::Initialize {
    onair_core::accounts::Initialize {
        admin,
        config: p::config(),
        mint_auth: p::mint_auth(),
        pts_mint: p::pts_mint(),
        token_program: TOKEN_ID,
        system_program: SYSTEM_ID,
        program: CORE_ID,
        program_data: core_program_data(),
    }
}

pub fn new_svm() -> LiteSVM {
    let mut svm = LiteSVM::new().with_transaction_history(0);
    let root = env!("CARGO_MANIFEST_DIR");
    svm.add_program_from_file(CORE_ID, format!("{root}/../../target/deploy/onair_core.so")).unwrap();
    svm.add_program_from_file(PROOF_ID, format!("{root}/../../target/deploy/onair_proof.so")).unwrap();
    set_time(&mut svm, T0);
    // Native mint (wrapped SOL), decimals 9, no authority.
    let mut data = vec![0u8; 82];
    data[44] = 9;
    data[45] = 1;
    put_account(&mut svm, NATIVE_MINT, data, TOKEN_ID, None);
    svm
}

pub fn set_time(svm: &mut LiteSVM, ts: i64) {
    let mut c: anchor_lang::prelude::Clock = svm.get_sysvar();
    c.unix_timestamp = ts;
    c.slot += 1;
    svm.set_sysvar(&c);
}

pub fn now(svm: &LiteSVM) -> i64 {
    let c: anchor_lang::prelude::Clock = svm.get_sysvar();
    c.unix_timestamp
}

pub fn warp(svm: &mut LiteSVM, secs: i64) {
    let t = now(svm);
    set_time(svm, t + secs);
}

pub fn funded(svm: &mut LiteSVM) -> Keypair {
    let k = Keypair::new();
    svm.airdrop(&k.pubkey(), 100 * SOL).unwrap();
    k
}

pub fn send(svm: &mut LiteSVM, ixs: &[Instruction], payer: &Keypair, extra: &[&Keypair]) -> TxResult {
    let mut signers: Vec<&Keypair> = vec![payer];
    for k in extra {
        if k.pubkey() != payer.pubkey() && !signers.iter().any(|s| s.pubkey() == k.pubkey()) {
            signers.push(k);
        }
    }
    let tx = Transaction::new_signed_with_payer(ixs, Some(&payer.pubkey()), &signers, svm.latest_blockhash());
    let r = svm.send_transaction(tx);
    svm.expire_blockhash();
    r
}

/// Send with signature checks off so a PDA (e.g. another program's CALLER_AUTH) can be marked as signer.
pub fn send_unchecked(svm: &mut LiteSVM, ixs: &[Instruction], payer: &Pubkey) -> TxResult {
    let msg = Message::new_with_blockhash(ixs, Some(payer), &svm.latest_blockhash());
    let n = msg.header.num_required_signatures as usize;
    let mut tx = Transaction::new_unsigned(msg);
    tx.signatures = vec![Default::default(); n];
    let prev = svm.get_sigverify();
    let mut owned = std::mem::take(svm);
    owned = owned.with_sigverify(false);
    let r = owned.send_transaction(tx);
    owned = owned.with_sigverify(prev);
    *svm = owned;
    svm.expire_blockhash();
    r
}

pub fn ok(r: TxResult) -> TransactionMetadata {
    match r {
        Ok(m) => m,
        Err(e) => panic!("tx failed: {:?}\n{}", e.err, e.meta.logs.join("\n")),
    }
}

/// Anchor custom error code for the n-th variant of an #[error_code] enum.
pub fn code(n: u32) -> u32 {
    6000 + n
}

pub fn expect_code(r: TxResult, c: u32) {
    match r {
        Ok(_) => panic!("expected error {c}, tx succeeded"),
        Err(e) => {
            let s = format!("{:?}", e.err);
            assert!(s.contains(&format!("Custom({c})")), "expected Custom({c}), got {s}\n{}", e.meta.logs.join("\n"));
        }
    }
}

pub fn expect_fail(r: TxResult) -> String {
    match r {
        Ok(_) => panic!("expected failure, tx succeeded"),
        Err(e) => format!("{:?} {}", e.err, e.meta.logs.join("\n")),
    }
}

pub fn fetch<T: AccountDeserialize>(svm: &LiteSVM, addr: &Pubkey) -> T {
    let a = svm.get_account(addr).unwrap_or_else(|| panic!("missing account {addr}"));
    T::try_deserialize(&mut a.data.as_slice()).unwrap()
}

/// N7: `initialize` derives a non-zero cluster tag. Fixtures that were signed over the all-zero tag (the Bridge vectors, proof.rs's
/// hand-built messages) set the tag back to zero in the test chain; the tag itself is tested in tests/p1r2.rs.
pub fn use_zero_cluster_tag(svm: &mut LiteSVM) {
    use anchor_lang::AccountSerialize;
    let addr = p::proof_config();
    let mut cfg: onair_proof::ProofConfig = fetch(svm, &addr);
    cfg.cluster_tag = [0u8; 32];
    let mut data = Vec::new();
    cfg.try_serialize(&mut data).unwrap();
    let mut acc = svm.get_account(&addr).unwrap();
    acc.data = data;
    svm.set_account(addr, acc).unwrap();
}

pub fn exists(svm: &LiteSVM, addr: &Pubkey) -> bool {
    svm.get_account(addr).map(|a| a.lamports > 0).unwrap_or(false)
}

fn put_account(svm: &mut LiteSVM, addr: Pubkey, data: Vec<u8>, owner: Pubkey, lamports: Option<u64>) {
    let mut acc = svm.get_account(&SYSTEM_ID).unwrap();
    acc.lamports = lamports.unwrap_or_else(|| svm.minimum_balance_for_rent_exemption(data.len()));
    acc.data = data;
    acc.owner = owner;
    acc.executable = false;
    svm.set_account(addr, acc).unwrap();
}

/// Writes an initialized classic SPL token account with `amount` at a fresh address.
pub fn token_account(svm: &mut LiteSVM, mint: &Pubkey, owner: &Pubkey, amount: u64) -> Pubkey {
    let addr = Keypair::new().pubkey();
    set_token_account(svm, &addr, mint, owner, amount);
    addr
}

/// A token account at the owner's associated address (what rule_dispute / lapse_dispute pay the disputer into).
pub fn ata_account(svm: &mut LiteSVM, mint: &Pubkey, owner: &Pubkey, amount: u64) -> Pubkey {
    let addr = p::ata(owner, mint, &TOKEN_ID);
    set_token_account(svm, &addr, mint, owner, amount);
    addr
}

pub fn set_token_account(svm: &mut LiteSVM, addr: &Pubkey, mint: &Pubkey, owner: &Pubkey, amount: u64) {
    let mut d = vec![0u8; 165];
    d[0..32].copy_from_slice(mint.as_ref());
    d[32..64].copy_from_slice(owner.as_ref());
    d[64..72].copy_from_slice(&amount.to_le_bytes());
    d[108] = 1; // initialized
    let rent = svm.minimum_balance_for_rent_exemption(165);
    let mut lamports = rent;
    if *mint == NATIVE_MINT {
        d[109..113].copy_from_slice(&1u32.to_le_bytes());
        d[113..121].copy_from_slice(&rent.to_le_bytes());
        lamports = rent + amount;
    }
    put_account(svm, *addr, d, TOKEN_ID, Some(lamports));
}

pub fn token_balance(svm: &LiteSVM, addr: &Pubkey) -> u64 {
    let a = svm.get_account(addr).unwrap();
    u64::from_le_bytes(a.data[64..72].try_into().unwrap())
}

pub fn token_owner(svm: &LiteSVM, addr: &Pubkey) -> Pubkey {
    let a = svm.get_account(addr).unwrap();
    Pubkey::new_from_array(a.data[32..64].try_into().unwrap())
}

pub fn mint_supply(svm: &LiteSVM, mint: &Pubkey) -> u64 {
    let a = svm.get_account(mint).unwrap();
    u64::from_le_bytes(a.data[36..44].try_into().unwrap())
}

/// Ed25519 precompile instruction data with all offsets pointing inside this instruction.
pub fn ed25519_data(pubkey: &[u8; 32], sig: &[u8; 64], msg: &[u8]) -> Vec<u8> {
    let pk_off: u16 = 16;
    let sig_off: u16 = 48;
    let msg_off: u16 = 112;
    let mut d = vec![1u8, 0u8];
    for v in [sig_off, u16::MAX, pk_off, u16::MAX, msg_off, msg.len() as u16, u16::MAX] {
        d.extend_from_slice(&v.to_le_bytes());
    }
    d.extend_from_slice(pubkey);
    d.extend_from_slice(sig);
    d.extend_from_slice(msg);
    d
}

pub fn ed25519_ix(signer: &Keypair, msg: &[u8]) -> Instruction {
    let sig = signer.sign_message(msg);
    let sig_bytes: [u8; 64] = sig.as_ref().try_into().unwrap();
    ed25519_ix_raw(&signer.pubkey().to_bytes(), &sig_bytes, msg)
}

pub fn ed25519_ix_raw(pubkey: &[u8; 32], sig: &[u8; 64], msg: &[u8]) -> Instruction {
    Instruction { program_id: ED25519_ID, accounts: vec![], data: ed25519_data(pubkey, sig, msg) }
}

// ------------------------------------------------------------------ core setup

pub struct Core {
    pub admin: Keypair,
}

pub fn core_initialize(svm: &mut LiteSVM) -> Core {
    use onair_core::{accounts as a, instruction as i};
    let admin = funded(svm);
    make_core_admin(svm, &admin.pubkey());
    ok(send(
        svm,
        &[ix(
            CORE_ID,
            core_init_accounts(admin.pubkey()),
            i::Initialize { calls_program: CALLS_ID, proof_program: PROOF_ID, exposure_cap_bps: 8000 },
        )],
        &admin,
        &[],
    ));
    for mode in [0u8, 1] {
        let mint = if mode == 0 { p::pts_mint() } else { NATIVE_MINT };
        ok(send(
            svm,
            &[ix(
                CORE_ID,
                a::InitModeVaults {
                    admin: admin.pubkey(),
                    config: p::config(),
                    mint,
                    vault_auth: p::vault_auth(),
                    bond_vault: p::bond_vault(mode),
                    dispute_pool: p::dispute_pool(mode),
                    token_program: TOKEN_ID,
                    system_program: SYSTEM_ID,
                },
                i::InitModeVaults { mode },
            )],
            &admin,
            &[],
        ));
    }
    ok(send(
        svm,
        &[ix(
            CORE_ID,
            a::InitPassMint {
                admin: admin.pubkey(),
                config: p::config(),
                pass_mint: p::pass_mint(),
                mint_auth: p::mint_auth(),
                token_2022_program: TOKEN_2022_ID,
                system_program: SYSTEM_ID,
            },
            i::InitPassMint {},
        )],
        &admin,
        &[],
    ));
    Core { admin }
}

pub fn mode_mint(mode: u8) -> Pubkey {
    if mode == 0 { p::pts_mint() } else { NATIVE_MINT }
}

/// Registers a creator with a fresh feed key. Gives (authority, feed key).
pub fn register_creator(svm: &mut LiteSVM) -> (Keypair, Keypair) {
    use onair_core::{accounts as a, instruction as i};
    let auth = funded(svm);
    let feed = Keypair::new();
    ok(send(
        svm,
        &[ix(
            CORE_ID,
            a::RegisterCreator {
                authority: auth.pubkey(),
                config: p::config(),
                creator: p::creator(&auth.pubkey()),
                feed_key_claim: p::feed_key_claim(&feed.pubkey()),
                system_program: SYSTEM_ID,
            },
            i::RegisterCreator { feed_key: feed.pubkey() },
        )],
        &auth,
        &[],
    ));
    (auth, feed)
}

pub fn register_house(svm: &mut LiteSVM, core: &Core) -> (Keypair, Keypair) {
    use onair_core::{accounts as a, instruction as i};
    let house = funded(svm);
    let feed = Keypair::new();
    ok(send(
        svm,
        &[ix(
            CORE_ID,
            a::RegisterHouseCreator {
                admin: core.admin.pubkey(),
                config: p::config(),
                house_authority: house.pubkey(),
                creator: p::creator(&house.pubkey()),
                authority_excluded: p::excluded(&house.pubkey()),
                feed_excluded: p::excluded(&feed.pubkey()),
                feed_key_claim: p::feed_key_claim(&feed.pubkey()),
                system_program: SYSTEM_ID,
            },
            i::RegisterHouseCreator { feed_key: feed.pubkey() },
        )],
        &core.admin,
        &[&house],
    ));
    (house, feed)
}

pub fn post_bond_ix(auth: &Pubkey, from: &Pubkey, mode: u8, amount: u64) -> Instruction {
    use onair_core::{accounts as a, instruction as i};
    ix(
        CORE_ID,
        a::PostBond {
            authority: *auth,
            config: p::config(),
            creator: p::creator(auth),
            from: *from,
            bond_vault: p::bond_vault(mode),
            token_program: TOKEN_ID,
        },
        i::PostBond { mode, amount },
    )
}

/// Funds the creator with `amount` of the mode's token and posts it as bond.
pub fn bond(svm: &mut LiteSVM, auth: &Keypair, mode: u8, amount: u64) {
    let from = token_account(svm, &mode_mint(mode), &auth.pubkey(), amount);
    ok(send(svm, &[post_bond_ix(&auth.pubkey(), &from, mode, amount)], auth, &[]));
}

pub fn exposure_ix(creator_auth: &Pubkey, caller: &Pubkey, mode: u8, amount: u64, add: bool) -> Instruction {
    use onair_core::{accounts as a, instruction as i};
    let accts = a::Exposure { config: p::config(), creator: p::creator(creator_auth), caller_auth: *caller };
    if add {
        ix(CORE_ID, accts, i::AddExposure { mode, amount })
    } else {
        ix(CORE_ID, accts, i::ReleaseExposure { mode, amount })
    }
}

pub fn set_excluded_ix(admin: &Pubkey, wallet: &Pubkey, reason: u8) -> Instruction {
    use onair_core::{accounts as a, instruction as i};
    ix(
        CORE_ID,
        a::SetExcluded { admin: *admin, config: p::config(), excluded: p::excluded(wallet), system_program: SYSTEM_ID },
        i::SetExcluded { wallet: *wallet, reason },
    )
}

pub fn claim_ix(wallet: &Pubkey) -> Instruction {
    use onair_core::{accounts as a, instruction as i};
    ix(
        CORE_ID,
        a::ClaimDaily {
            wallet: *wallet,
            config: p::config(),
            profile: p::profile(wallet),
            excluded: p::excluded(wallet),
            pts_mint: p::pts_mint(),
            mint_auth: p::mint_auth(),
            wallet_pts: p::ata(wallet, &p::pts_mint(), &TOKEN_ID),
            token_program: TOKEN_ID,
            associated_token_program: ATA_ID,
            system_program: SYSTEM_ID,
        },
        i::ClaimDaily {},
    )
}

pub fn issue_pass_ix(admin: &Pubkey, wallet: &Pubkey) -> Instruction {
    use onair_core::{accounts as a, instruction as i};
    ix(
        CORE_ID,
        a::IssuePass {
            admin: *admin,
            config: p::config(),
            wallet: *wallet,
            profile: p::profile(wallet),
            excluded: p::excluded(wallet),
            pass_mint: p::pass_mint(),
            mint_auth: p::mint_auth(),
            wallet_pass: p::ata(wallet, &p::pass_mint(), &TOKEN_2022_ID),
            token_2022_program: TOKEN_2022_ID,
            associated_token_program: ATA_ID,
            system_program: SYSTEM_ID,
        },
        i::IssuePass {},
    )
}

pub fn rep_ix(authority: &Pubkey, wallet: &Pubkey, delta: i32) -> Instruction {
    use onair_core::{accounts as a, instruction as i};
    ix(
        CORE_ID,
        a::UpdateReputation { authority: *authority, config: p::config(), profile: p::profile(wallet) },
        i::UpdateReputation { delta },
    )
}

/// Writes the SlotHashes sysvar with these (slot, hash) entries (sorted newest first, as the runtime keeps them).
pub fn set_slot_hashes(svm: &mut LiteSVM, entries: &[(u64, [u8; 32])]) {
    let mut e = entries.to_vec();
    e.sort_by(|a, b| b.0.cmp(&a.0));
    let mut data = (e.len() as u64).to_le_bytes().to_vec();
    for (slot, h) in e {
        data.extend_from_slice(&slot.to_le_bytes());
        data.extend_from_slice(&h);
    }
    let acc = solana_account::Account {
        lamports: 1_000_000_000,
        data,
        owner: anchor_lang::pubkey!("Sysvar1111111111111111111111111111111111111"),
        executable: false,
        rent_epoch: 0,
    };
    svm.set_account(p::SLOT_HASHES, acc).unwrap();
}

/// A deterministic stand-in for a slot's hash.
pub fn fake_slot_hash(slot: u64) -> [u8; 32] {
    let mut h = [0u8; 32];
    h[..8].copy_from_slice(&slot.to_le_bytes());
    h[8] = 0x5A;
    h
}

/// Moves the clock past the verdict's committed panel slot and makes that slot's hash available, so
/// draw_panel can run.
/// Trailing accounts every onair_proof verdict writer takes: the subject, then its Stream when it is a Call.
pub fn subject_metas(svm: &LiteSVM, subject: &Pubkey) -> Vec<solana_instruction::AccountMeta> {
    let mut v = vec![solana_instruction::AccountMeta::new_readonly(*subject, false)];
    if let Some(a) = svm.get_account(subject) {
        // (a Call delegated to the ER belongs to the delegation program but is still read the same way)
        if (a.owner == CALLS_ID || a.owner == onair_proof::DELEGATION_PROGRAM_ID) && a.data.len() >= 40 && a.data[..8] == onair_proof::account_discriminator(b"Call") {
            let stream = Pubkey::try_from(&a.data[8..40]).unwrap();
            v.push(solana_instruction::AccountMeta::new_readonly(stream, false));
        }
    }
    v
}

/// Who paid for the verdict's DrawSnapshot (it gets the rent back when the panel is drawn or the wait lapses).
pub fn snapshot_payer(svm: &LiteSVM, verdict: &Pubkey) -> Pubkey {
    let a = svm.get_account(&p::snapshot(verdict)).expect("snapshot exists");
    let mut s: &[u8] = &a.data;
    onair_proof::DrawSnapshot::try_deserialize(&mut s).unwrap().payer
}

/// Ages the committed panel slot out of SlotHashes and runs recommit_panel_slot, which commits a new slot and
/// re-reads the registry into the snapshot (e.g. after resolvers joined once the verdict was already waiting).
pub fn refresh_snapshot(svm: &mut LiteSVM, verdict: &Pubkey) {
    let v: onair_proof::Verdict = {
        let a = svm.get_account(verdict).expect("verdict exists");
        let mut s: &[u8] = &a.data;
        onair_proof::Verdict::try_deserialize(&mut s).unwrap()
    };
    let mut clock: solana_clock::Clock = svm.get_sysvar();
    if clock.slot <= v.panel_slot {
        clock.slot = v.panel_slot + 1;
        svm.set_sysvar(&clock);
    }
    set_slot_hashes(svm, &[(clock.slot, fake_slot_hash(clock.slot))]);
    let i = ix(
        PROOF_ID,
        onair_proof::accounts::RecommitPanelSlot {
            verdict: *verdict,
            slot_hashes: p::SLOT_HASHES,
            registry: p::registry_of(v.mode),
            snapshot: p::snapshot(verdict),
        },
        onair_proof::instruction::RecommitPanelSlot {},
    );
    let payer = funded(svm);
    ok(send(svm, &[i], &payer, &[]));
    svm.expire_blockhash();
}

pub fn ready_panel_slot(svm: &mut LiteSVM, verdict: &Pubkey) {
    let v: onair_proof::Verdict = {
        let a = svm.get_account(verdict).expect("verdict exists");
        let mut s: &[u8] = &a.data;
        onair_proof::Verdict::try_deserialize(&mut s).unwrap()
    };
    assert!(v.panel_slot != 0, "no panel slot committed");
    let mut clock: solana_clock::Clock = svm.get_sysvar();
    if clock.slot <= v.panel_slot {
        clock.slot = v.panel_slot + 1;
        svm.set_sysvar(&clock);
    }
    set_slot_hashes(svm, &[(v.panel_slot, fake_slot_hash(v.panel_slot)), (clock.slot, fake_slot_hash(clock.slot))]);
}

/// unstake_resolver takes the 16 dispute-floor shard PDAs (P1-09) as trailing accounts, so no shard can be left out.
pub fn with_floors(mut i: Instruction) -> Instruction {
    i.accounts.extend(p::all_floors().into_iter().map(|k| solana_instruction::AccountMeta::new_readonly(k, false)));
    i
}

/// RT-A-4: a resolver announces its exit; the stake can be taken back `params::EXIT_DELAY_SECS` later.
pub fn request_unstake_ix(w: &Pubkey) -> Instruction {
    ix(
        PROOF_ID,
        onair_proof::accounts::RequestUnstakeResolver { wallet: *w, resolver: p::resolver(w) },
        onair_proof::instruction::RequestUnstakeResolver {},
    )
}

/// Announces the exit of `w` and lets the delay pass, ready for an `unstake_resolver`.
pub fn announce_exit(svm: &mut LiteSVM, w: &Keypair) {
    ok(send(svm, &[request_unstake_ix(&w.pubkey())], w, &[]));
    warp(svm, onair_proof::params::EXIT_DELAY_SECS + 1);
}
