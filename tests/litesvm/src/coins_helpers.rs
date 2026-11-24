//! Shared LiteSVM helpers for the coins and vaults tests: a small env wrapper, SPL token setup by
//! direct account writes, clock warps, Anchor account reads and error-code checks.
#![allow(dead_code)]

use anchor_lang::{AccountDeserialize, AccountSerialize, Discriminator, InstructionData, ToAccountMetas};
use anchor_spl::token::spl_token;
use anchor_lang::solana_program::program_option::COption;
use anchor_lang::solana_program::program_pack::Pack;
use litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use litesvm::LiteSVM;
use solana_account::Account;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;
use solana_transaction::Transaction;

pub type TxResult = Result<TransactionMetadata, FailedTransactionMetadata>;

pub const NATIVE_MINT: Pubkey = solana_pubkey::pubkey!("So11111111111111111111111111111111111111112");
pub const TOKEN: Pubkey = spl_token::ID;
pub const TOKEN_2022: Pubkey = anchor_spl::token_2022::ID;
pub const DBC_ID: Pubkey = solana_pubkey::pubkey!("dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN");
pub const MOCK_GRANTEE_ID: Pubkey = solana_pubkey::pubkey!("ArSCzmPbctkn66HwdyMNdPKyoXyxviSU6xwpWB8dQvcN");
pub const ONAIR_CORE_ID: Pubkey = solana_pubkey::pubkey!("2Qaiipx7zMp6PtsHoX3FveyMxG8akRER1639GgUpeneo");

pub fn so_path(name: &str) -> String {
    format!("{}/../../target/deploy/{}.so", env!("CARGO_MANIFEST_DIR"), name)
}

pub struct Env {
    pub svm: LiteSVM,
    pub payer: Keypair,
}

impl Env {
    /// Fresh SVM with the given programs (name in target/deploy, id) loaded and a funded payer.
    pub fn new(programs: &[(&str, Pubkey)]) -> Self {
        let mut svm = LiteSVM::new();
        for (name, id) in programs {
            svm.add_program_from_file(*id, so_path(name))
                .unwrap_or_else(|e| panic!("load {name}: {e:?} (build it first, see scripts/chain)"));
        }
        let payer = Keypair::new();
        svm.airdrop(&payer.pubkey(), 1_000_000_000_000).unwrap();
        let mut env = Env { svm, payer };
        env.ensure_native_mint();
        env.set_time(1_800_000_000);
        env
    }

    pub fn funded(&mut self) -> Keypair {
        let k = Keypair::new();
        self.svm.airdrop(&k.pubkey(), 100_000_000_000).unwrap();
        k
    }

    /// Sends `ixs` paid by the env payer, signed by `signers` too. Each send gets a fresh blockhash.
    pub fn send(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> TxResult {
        let mut all: Vec<&Keypair> = vec![&self.payer];
        for s in signers {
            if s.pubkey() != self.payer.pubkey() {
                all.push(s);
            }
        }
        let tx = Transaction::new_signed_with_payer(ixs, Some(&self.payer.pubkey()), &all, self.svm.latest_blockhash());
        let r = self.svm.send_transaction(tx);
        self.svm.expire_blockhash();
        r
    }

    /// Like send, but panics with the program logs on failure.
    pub fn ok(&mut self, ixs: &[Instruction], signers: &[&Keypair]) -> TransactionMetadata {
        match self.send(ixs, signers) {
            Ok(m) => m,
            Err(e) => panic!("tx failed: {:?}\n{}", e.err, e.meta.logs.join("\n")),
        }
    }

    pub fn account(&self, key: &Pubkey) -> Option<Account> {
        self.svm.get_account(key)
    }

    pub fn fetch<T: AccountDeserialize>(&self, key: &Pubkey) -> T {
        let a = self.svm.get_account(key).unwrap_or_else(|| panic!("missing account {key}"));
        T::try_deserialize(&mut &a.data[..]).unwrap()
    }

    pub fn exists(&self, key: &Pubkey) -> bool {
        self.svm.get_account(key).is_some_and(|a| a.lamports > 0)
    }

    /// Writes an Anchor account (discriminator + data) owned by `owner`.
    pub fn put_anchor<T: AccountSerialize>(&mut self, key: Pubkey, owner: Pubkey, v: &T, space: usize) {
        let mut data = Vec::with_capacity(space);
        v.try_serialize(&mut data).unwrap();
        data.resize(space.max(data.len()), 0);
        let lamports = self.svm.minimum_balance_for_rent_exemption(data.len());
        self.svm.set_account(key, Account { lamports, data, owner, executable: false, rent_epoch: 0 }).unwrap();
    }

    // ---- clock ----
    pub fn now(&self) -> i64 {
        self.svm.get_sysvar::<anchor_lang::prelude::Clock>().unix_timestamp
    }
    pub fn set_time(&mut self, ts: i64) {
        let mut c = self.svm.get_sysvar::<anchor_lang::prelude::Clock>();
        c.unix_timestamp = ts;
        c.slot += 1;
        self.svm.set_sysvar(&c);
    }
    pub fn warp(&mut self, secs: i64) {
        let t = self.now() + secs;
        self.set_time(t);
    }

    // ---- SPL tokens (classic program), written directly ----
    fn ensure_native_mint(&mut self) {
        if self.svm.get_account(&NATIVE_MINT).is_none() {
            let m = spl_token::state::Mint {
                mint_authority: COption::None,
                supply: 0,
                decimals: 9,
                is_initialized: true,
                freeze_authority: COption::None,
            };
            self.write_mint(NATIVE_MINT, m);
        }
    }

    fn write_mint(&mut self, key: Pubkey, m: spl_token::state::Mint) {
        let mut data = vec![0u8; spl_token::state::Mint::LEN];
        spl_token::state::Mint::pack(m, &mut data).unwrap();
        let lamports = self.svm.minimum_balance_for_rent_exemption(data.len());
        self.svm.set_account(key, Account { lamports, data, owner: TOKEN, executable: false, rent_epoch: 0 }).unwrap();
    }

    /// New classic SPL mint with `authority` as mint authority.
    pub fn create_mint(&mut self, authority: &Pubkey, decimals: u8) -> Pubkey {
        let key = Keypair::new().pubkey();
        self.write_mint(
            key,
            spl_token::state::Mint {
                mint_authority: COption::Some(*authority),
                supply: 0,
                decimals,
                is_initialized: true,
                freeze_authority: COption::None,
            },
        );
        key
    }

    /// New classic SPL token account for (mint, owner) holding `amount` (supply is bumped to match).
    pub fn token_account(&mut self, mint: &Pubkey, owner: &Pubkey, amount: u64) -> Pubkey {
        let key = Keypair::new().pubkey();
        self.write_token_account(key, mint, owner, amount);
        key
    }

    pub fn write_token_account(&mut self, key: Pubkey, mint: &Pubkey, owner: &Pubkey, amount: u64) {
        let rent = self.svm.minimum_balance_for_rent_exemption(spl_token::state::Account::LEN);
        let native = *mint == NATIVE_MINT;
        let st = spl_token::state::Account {
            mint: *mint,
            owner: *owner,
            amount,
            delegate: COption::None,
            state: spl_token::state::AccountState::Initialized,
            is_native: if native { COption::Some(rent) } else { COption::None },
            delegated_amount: 0,
            close_authority: COption::None,
        };
        let mut data = vec![0u8; spl_token::state::Account::LEN];
        spl_token::state::Account::pack(st, &mut data).unwrap();
        let lamports = if native { rent + amount } else { rent };
        self.svm.set_account(key, Account { lamports, data, owner: TOKEN, executable: false, rent_epoch: 0 }).unwrap();
        if !native && amount > 0 {
            self.bump_supply(mint, amount);
        }
    }

    fn bump_supply(&mut self, mint: &Pubkey, amount: u64) {
        let mut a = self.svm.get_account(mint).unwrap();
        if a.owner != TOKEN {
            return;
        }
        let mut m = spl_token::state::Mint::unpack(&a.data).unwrap();
        m.supply += amount;
        spl_token::state::Mint::pack(m, &mut a.data).unwrap();
        self.svm.set_account(*mint, a).unwrap();
    }

    /// Adds `amount` to an existing classic token account (and the mint's supply).
    pub fn credit(&mut self, account: &Pubkey, amount: u64) {
        let mut a = self.svm.get_account(account).unwrap();
        let mut st = spl_token::state::Account::unpack(&a.data).unwrap();
        st.amount += amount;
        let mint = st.mint;
        spl_token::state::Account::pack(st, &mut a.data).unwrap();
        if mint == NATIVE_MINT {
            a.lamports += amount;
        }
        self.svm.set_account(*account, a).unwrap();
        if mint != NATIVE_MINT {
            self.bump_supply(&mint, amount);
        }
    }

    /// Token balance of an SPL or Token-2022 account (base state only).
    pub fn balance(&self, account: &Pubkey) -> u64 {
        let a = self.svm.get_account(account).unwrap_or_else(|| panic!("missing token account {account}"));
        u64::from_le_bytes(a.data[64..72].try_into().unwrap())
    }

    /// Mint supply of an SPL or Token-2022 mint.
    pub fn supply(&self, mint: &Pubkey) -> u64 {
        let a = self.svm.get_account(mint).unwrap();
        u64::from_le_bytes(a.data[36..44].try_into().unwrap())
    }
}

/// Builds an Anchor instruction from an accounts struct and instruction data.
pub fn ix<A: ToAccountMetas, D: InstructionData>(program_id: Pubkey, accounts: A, data: D) -> Instruction {
    Instruction { program_id, accounts: accounts.to_account_metas(None), data: data.data() }
}

/// Same, with extra (remaining) accounts appended.
pub fn ix_with<A: ToAccountMetas, D: InstructionData>(
    program_id: Pubkey,
    accounts: A,
    data: D,
    extra: Vec<solana_instruction::AccountMeta>,
) -> Instruction {
    let mut metas = accounts.to_account_metas(None);
    metas.extend(extra);
    Instruction { program_id, accounts: metas, data: data.data() }
}

pub const BPF_UPGRADEABLE: Pubkey = solana_pubkey::pubkey!("BPFLoaderUpgradeab1e11111111111111111111111");

/// The ProgramData account of an upgradeable program.
pub fn program_data_pda(program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[program.as_ref()], &BPF_UPGRADEABLE).0
}

/// LiteSVM loads programs as upgradeable with no upgrade authority; init instructions are gated on the
/// upgrade authority (audit PROGRAMS-CROSS-1), so tests set it to the key that will init.
pub fn set_program_upgrade_authority(svm: &mut LiteSVM, program: &Pubkey, authority: &Pubkey) {
    let pd = program_data_pda(program);
    let mut a = svm.get_account(&pd).expect("program data account (program loaded upgradeable)");
    a.data[12] = 1;
    a.data[13..45].copy_from_slice(authority.as_ref());
    svm.set_account(pd, a).unwrap();
}

pub fn pda(seeds: &[&[u8]], program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(seeds, program).0
}

/// Anchor custom error code of a failed transaction, if any.
pub fn err_code(r: &TxResult) -> Option<u32> {
    match r {
        Ok(_) => None,
        // Parsed from the Debug form: litesvm and this crate can resolve different
        // solana-transaction-error versions, so the enum types are not nameable here.
        Err(e) => {
            let s = format!("{:?}", e.err);
            let i = s.find("Custom(")?;
            s[i + 7..].split(')').next()?.parse().ok()
        }
    }
}

/// Asserts the transaction failed with Anchor error `code` (6000 + variant index for program errors).
pub fn expect_err(r: TxResult, code: u32, what: &str) {
    match &r {
        Ok(_) => panic!("{what}: expected error {code}, but it succeeded"),
        Err(e) => {
            let got = err_code(&r);
            assert_eq!(got, Some(code), "{what}: expected {code}, got {:?}\n{}", e.err, e.meta.logs.join("\n"));
        }
    }
}

/// Asserts the transaction failed (any error).
pub fn expect_fail(r: TxResult, what: &str) {
    assert!(r.is_err(), "{what}: expected failure");
}

/// Anchor error code for a program error enum value (6000 + index).
pub fn code<E: Into<u32>>(e: E) -> u32 {
    e.into()
}

/// Discriminator-prefixed check that an account holds type T.
pub fn is_type<T: Discriminator>(env: &Env, key: &Pubkey) -> bool {
    env.account(key).is_some_and(|a| a.data.len() >= 8 && a.data[..8] == *T::DISCRIMINATOR)
}

/// Pulls every `Program data:` base64 payload out of the logs (Anchor events).
pub fn event_payloads(logs: &[String]) -> Vec<Vec<u8>> {
    use anchor_lang::__private::base64::{engine::general_purpose::STANDARD, Engine};
    logs.iter()
        .filter_map(|l| l.strip_prefix("Program data: "))
        .filter_map(|b| STANDARD.decode(b).ok())
        .collect()
}

/// Decodes all events of type T found in the logs.
pub fn events<T: anchor_lang::Event + anchor_lang::AnchorDeserialize + Discriminator>(logs: &[String]) -> Vec<T> {
    event_payloads(logs)
        .into_iter()
        .filter(|d| d.len() >= 8 && d[..8] == *T::DISCRIMINATOR)
        .filter_map(|d| T::try_from_slice(&d[8..]).ok())
        .collect()
}

pub fn sha256(data: &[u8]) -> [u8; 32] {
    use sha2::Digest;
    sha2::Sha256::digest(data).into()
}

/// Anchor instruction discriminator for `name` (sha256("global:<name>")[..8]).
pub fn anchor_disc(name: &str) -> Vec<u8> {
    sha256(format!("global:{name}").as_bytes())[..8].to_vec()
}
