//! Shared LiteSVM fixtures for the perps and markets tests. Included from the test files with
//! `#[path = "../src/perps_helpers.rs"] mod perps_helpers;` so lib.rs stays untouched.
//!
//! Partner and dependency programs:
//! * pm-AMM: the real program, built from sparkfun-labs/pm-amm at a pinned commit by
//!   `scripts/chain/build_pm_amm.sh` into target/deploy/pm_amm.so.
//! * Metaplex Token Metadata: a no-op stand-in (target/deploy/mpl_noop.so) at the Metaplex
//!   address; pm-AMM only creates display metadata through it and never reads it back.
//! * onair_core, onair_proof, quorum_vaults: the real programs, set up through their own
//!   instructions (stack.rs): core initialize + house creator registration + set_excluded +
//!   update_config, proof verdicts (settle_feed with an Ed25519 signature by the house feed key,
//!   post_ai_verdict, review panels, finalize), and real Tempo / Oracle vaults whose allowances for
//!   onair_perps / onair_markets were approved by their quorums. Draw, repay and book_gain move real
//!   tokens.
//! * Fixtures still written directly: SPL token balances of test wallets, and `set_pm_z`, which
//!   rewrites a pm-AMM pool's reserves to an exact z so perps math can be checked to the unit
//!   (tests/e2e.rs moves the mark with real pm-AMM swaps instead).
#![allow(dead_code)]

#[path = "stack.rs"]
pub mod stack;
use stack::{h, Stack, VaultH};

use anchor_lang::prelude::{Clock, Pubkey};
use anchor_lang::{Space, AccountDeserialize, AccountSerialize, Discriminator, InstructionData, ToAccountMetas};
use litesvm::types::{FailedTransactionMetadata, TransactionMetadata};
use litesvm::LiteSVM;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use std::str::FromStr;

pub const PM_AMM_ID: &str = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";
pub const MPL_ID: &str = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";
pub const PROTOCOL_DAO: &str = "4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph";
pub const SPL_TOKEN: &str = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
pub const SYSTEM: &str = "11111111111111111111111111111111";
pub const COMPUTE_BUDGET: &str = "ComputeBudget111111111111111111111111111111";
pub const START_TS: i64 = 1_800_000_000;
pub const UNIT: u64 = 1_000_000; // 1 point (6 decimals)
/// The house creator's Play bond in these tests (wave 1g: market exposure needs bond cover).
/// Default Oracle liquidity behind a test perp (wave 1h: open interest is capped from the pool depth).
pub const PERP_LIQUIDITY: u64 = 200_000 * UNIT;
pub const CREATOR_BOND: u64 = 10_000_000 * UNIT;

/// Smallest first Oracle deposit pm-AMM accepts (MIN_DEPOSIT), used by the plain `create_market` helper.
pub const FIRST_DEPOSIT: u64 = onair_markets::MIN_SEED;

pub fn pk(s: &str) -> Pubkey {
    Pubkey::from_str(s).unwrap()
}
pub fn spl_token() -> Pubkey {
    pk(SPL_TOKEN)
}
pub fn system() -> Pubkey {
    pk(SYSTEM)
}
pub fn pm_amm_id() -> Pubkey {
    pk(PM_AMM_ID)
}
pub fn pda(seeds: &[&[u8]], program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(seeds, program).0
}

pub fn deploy_path(name: &str) -> String {
    format!("{}/../../target/deploy/{}.so", env!("CARGO_MANIFEST_DIR"), name)
}

pub struct Env {
    pub svm: LiteSVM,
    pub admin: Keypair,
    pub mint_auth: Keypair,
    pub pts_mint: Pubkey,
    pub creator: Keypair,
    pub keeper: Keypair,
    pub tempo_vault: Pubkey,
    pub tempo_treasury: Pubkey,
    pub oracle_vault: Pubkey,
    pub oracle_treasury: Pubkey,
    pub dao_token: Pubkey,
    pub stack: Stack,
    pub tempo: VaultH,
    pub oracle: VaultH,
    pub resolvers: Vec<Keypair>,
}

impl Env {
    pub fn new() -> Env {
        let mut svm = stack::svm_with(&[
            ("quorum_vaults", quorum_vaults::ID),
            ("onair_markets", onair_markets::ID),
            ("onair_perps", onair_perps::ID),
            ("pm_amm", pm_amm_id()),
            ("mpl_noop", pk(MPL_ID)),
        ]);
        h::set_time(&mut svm, START_TS);
        let mut st = stack::init_core_proof(&mut svm);
        let admin = st.core.admin.insecure_clone();
        let mint_auth = Keypair::new();
        let keeper = Keypair::new();
        for k in [&mint_auth, &keeper] {
            svm.airdrop(&k.pubkey(), 100_000_000_000).unwrap();
        }
        // The house creator, registered by the core admin (register_house_creator).
        // Wave 1g: a market's Oracle liquidity sits on the creator's bond (onair_core exposure, capped at 80% of
        // the bond), so the house creator posts one that covers every market these tests fund.
        let creator = st.creator(&mut svm, true, CREATOR_BOND);
        let pts_mint = h::p::pts_mint();
        // Tempo backs perps, Oracle backs market liquidity; each grants its program through its quorum.
        let tempo = st.vault(&mut svm, quorum_vaults::kind::TEMPO, 0, pts_mint, 1_000_000 * UNIT);
        tempo.allow(&mut svm, &onair_perps::ID, 1_000_000 * UNIT, 1_000_000 * UNIT);
        let oracle = st.vault(&mut svm, quorum_vaults::kind::ORACLE, 0, pts_mint, 1_000_000 * UNIT);
        oracle.allow(&mut svm, &onair_markets::ID, 1_000_000 * UNIT, 1_000_000 * UNIT);
        let mut env = Env {
            svm,
            admin,
            mint_auth,
            pts_mint,
            creator,
            keeper,
            tempo_vault: tempo.vault,
            tempo_treasury: tempo.treasury,
            oracle_vault: oracle.vault,
            oracle_treasury: oracle.treasury,
            dao_token: Pubkey::default(),
            stack: st,
            tempo,
            oracle,
            resolvers: vec![],
        };
        env.dao_token = env.token_account(&pk(PROTOCOL_DAO), 0);
        env
    }

    /// Both vaults' accounting invariants (free + reserved == treasury, outstanding == allowance).
    pub fn check_vaults(&self) {
        self.tempo.check(&self.svm, &[self.tempo.allowance(&onair_perps::ID)]);
        self.oracle.check(&self.svm, &[self.oracle.allowance(&onair_markets::ID)]);
    }

    /// onair_core update_config by the admin (pause / unpause the protocol).
    pub fn set_paused(&mut self, paused: bool) {
        use onair_core::{accounts as oa, instruction as oi};
        let cfg: onair_core::Config = self.get_anchor(&core_config());
        let ix = h::ix(
            onair_core::ID,
            oa::AdminConfig { admin: self.admin.pubkey(), config: core_config(), proof_config: h::p::proof_config() },
            oi::UpdateConfig { exposure_cap_bps: cfg.exposure_cap_bps, bond_cooldown: cfg.bond_cooldown, paused },
        );
        let a = self.admin.insecure_clone();
        self.ok(&[ix], &a, &[]);
    }

    // ------------------------------------------------------------------ raw accounts

    pub fn put(&mut self, key: Pubkey, owner: Pubkey, data: Vec<u8>) {
        if self.svm.get_account(&key).is_none() {
            self.svm.airdrop(&key, 1_000_000).unwrap();
        }
        let mut a = self.svm.get_account(&key).unwrap();
        let rent = self.svm.minimum_balance_for_rent_exemption(data.len());
        a.lamports = a.lamports.max(rent);
        a.data = data;
        a.owner = owner;
        self.svm.set_account(key, a).unwrap();
    }

    pub fn set_anchor<T: AccountSerialize>(&mut self, key: Pubkey, owner: Pubkey, v: &T, space: usize) {
        let mut data = Vec::new();
        v.try_serialize(&mut data).unwrap();
        data.resize(space.max(data.len()), 0);
        self.put(key, owner, data);
    }

    pub fn get_anchor<T: AccountDeserialize>(&self, key: &Pubkey) -> T {
        let a = self.svm.get_account(key).expect("account missing");
        T::try_deserialize(&mut a.data.as_slice()).unwrap()
    }

    pub fn exists(&self, key: &Pubkey) -> bool {
        self.svm.get_account(key).map(|a| a.lamports > 0).unwrap_or(false)
    }

    pub fn set_mint(&mut self, key: Pubkey, authority: &Pubkey, decimals: u8) {
        let mut d = vec![0u8; 82];
        d[0..4].copy_from_slice(&1u32.to_le_bytes());
        d[4..36].copy_from_slice(authority.as_ref());
        d[44] = decimals;
        d[45] = 1;
        self.put(key, spl_token(), d);
    }

    pub fn set_token(&mut self, key: Pubkey, mint: &Pubkey, owner: &Pubkey, amount: u64) {
        let mut d = vec![0u8; 165];
        d[0..32].copy_from_slice(mint.as_ref());
        d[32..64].copy_from_slice(owner.as_ref());
        d[64..72].copy_from_slice(&amount.to_le_bytes());
        d[108] = 1; // initialized
        self.put(key, spl_token(), d);
    }

    /// New PTS token account for `owner`.
    pub fn token_account(&mut self, owner: &Pubkey, amount: u64) -> Pubkey {
        let k = Pubkey::new_unique();
        let m = self.pts_mint;
        self.set_token(k, &m, owner, amount);
        k
    }

    pub fn balance(&self, token: &Pubkey) -> u64 {
        let a = self.svm.get_account(token).unwrap();
        u64::from_le_bytes(a.data[64..72].try_into().unwrap())
    }

    pub fn set_balance(&mut self, token: &Pubkey, amount: u64) {
        let mut a = self.svm.get_account(token).unwrap();
        a.data[64..72].copy_from_slice(&amount.to_le_bytes());
        self.svm.set_account(*token, a).unwrap();
    }

    /// The verdict PDA of `subject` under the house creator ([b"verdict", Creator PDA, subject]).
    pub fn verdict_of(&self, subject: &Pubkey) -> Pubkey {
        let creator = pda(&[onair_core::seeds::CREATOR, self.creator.pubkey().as_ref()], &onair_core::ID);
        pda(&[onair_proof::seeds::VERDICT, creator.as_ref(), subject.as_ref()], &onair_proof::ID)
    }

    /// A real onair_proof verdict on `subject` (a market link) in `status`, from the house creator
    /// (see Stack::make_verdict).
    pub fn set_verdict(&mut self, subject: Pubkey, outcome: u8, status: u8) -> Pubkey {
        let auth = self.creator.pubkey();
        let mut rs = std::mem::take(&mut self.resolvers);
        let v = self.stack.make_verdict(&mut self.svm, &mut rs, &auth, &subject, 0, outcome, status);
        self.resolvers = rs;
        v
    }

    /// onair_core set_excluded by the admin.
    pub fn exclude(&mut self, wallet: &Pubkey) {
        self.stack.exclude(&mut self.svm, wallet, 4);
    }

    pub fn user(&mut self, amount: u64) -> (Keypair, Pubkey) {
        let k = Keypair::new();
        self.svm.airdrop(&k.pubkey(), 10_000_000_000).unwrap();
        let t = self.token_account(&k.pubkey(), amount);
        (k, t)
    }

    // ------------------------------------------------------------------ clock and txs

    pub fn now(&self) -> i64 {
        let c: Clock = self.svm.get_sysvar();
        c.unix_timestamp
    }

    pub fn warp(&mut self, secs: i64) {
        let mut c: Clock = self.svm.get_sysvar();
        c.unix_timestamp += secs;
        c.slot += (secs.max(1) as u64) * 2;
        self.svm.set_sysvar(&c);
        self.svm.expire_blockhash();
    }

    pub fn send(&mut self, ixs: &[Instruction], payer: &Keypair, extra: &[&Keypair]) -> Result<TransactionMetadata, FailedTransactionMetadata> {
        self.svm.expire_blockhash();
        let mut all = vec![compute_limit(1_400_000)];
        all.extend_from_slice(ixs);
        let msg = Message::new(&all, Some(&payer.pubkey()));
        let mut signers: Vec<&Keypair> = vec![payer];
        for k in extra {
            if k.pubkey() != payer.pubkey() {
                signers.push(k);
            }
        }
        let tx = Transaction::new(&signers, msg, self.svm.latest_blockhash());
        self.svm.send_transaction(tx)
    }

    pub fn ok(&mut self, ixs: &[Instruction], payer: &Keypair, extra: &[&Keypair]) -> TransactionMetadata {
        match self.send(ixs, payer, extra) {
            Ok(m) => m,
            Err(e) => panic!("tx failed: {:?}\nlogs:\n{}", e.err, e.meta.logs.join("\n")),
        }
    }

    /// Expect failure with an Anchor error whose name appears in the logs.
    pub fn fails(&mut self, ixs: &[Instruction], payer: &Keypair, extra: &[&Keypair], needle: &str) {
        match self.send(ixs, payer, extra) {
            Ok(m) => panic!("expected failure ({needle}), got success:\n{}", m.logs.join("\n")),
            Err(e) => {
                let logs = e.meta.logs.join("\n");
                assert!(logs.contains(needle), "expected '{needle}' in logs:\n{logs}");
            }
        }
    }

    // ------------------------------------------------------------------ markets

    /// The create_market instruction for a market (it must be followed by the Oracle deposit in the same tx).
    pub fn create_market_ix(&self, k: &MarketKeys, market_id: u64, secs: i64, price_bps: u16) -> Instruction {
        let now = self.now();
        Instruction {
            program_id: onair_markets::ID,
            accounts: onair_markets::accounts::CreateMarket {
                creator: self.creator.pubkey(),
                core_creator: pda(&[onair_core::seeds::CREATOR, self.creator.pubkey().as_ref()], &onair_core::ID),
                core_config: core_config(),
                link: k.link,
                authority: k.authority,
                pm_market: k.pm_market,
                collateral_mint: self.pts_mint,
                yes_mint: k.yes_mint,
                no_mint: k.no_mint,
                pm_vault: k.pm_vault,
                yes_metadata: k.yes_meta,
                no_metadata: k.no_meta,
                fee_account: k.fees,
                stage: k.stage,
                token_metadata_program: pk(MPL_ID),
                pm_amm_program: pm_amm_id(),
                system_program: system(),
                token_program: spl_token(),
                rent: pk("SysvarRent111111111111111111111111111111111"),
                instructions: pk("Sysvar1nstructions1111111111111111111111111"),
            }
            .to_account_metas(None),
            data: onair_markets::instruction::CreateMarket {
                market_id,
                end_ts: now + secs,
                name: format!("Blue wins set {market_id}"),
                initial_price_bps: price_bps,
                kind: onair_markets::kind::SEGMENT,
                mode: 0,
                stream: Pubkey::new_unique(),
                segment: 3,
            }
            .data(),
        }
    }

    /// Create a pm-AMM market through onair_markets and fund it with the Oracle's first deposit of `first` in the
    /// SAME transaction (audit PMP-1: a market can no longer exist unfunded).
    pub fn create_market_funded(&mut self, market_id: u64, secs: i64, price_bps: u16, first: u64) -> MarketKeys {
        let k = MarketKeys::derive(market_id);
        let create = self.create_market_ix(&k, market_id, secs, price_bps);
        let dep = self.deposit_ix(&k, first);
        let c = self.creator.insecure_clone();
        let a = self.admin.insecure_clone();
        self.ok(&[create, dep], &c, &[&a]);
        k
    }

    /// Create a pm-AMM market (funded in the same tx with the smallest first deposit pm-AMM takes) and hand back
    /// its keys. Callers then add their own Oracle liquidity with `deposit`.
    pub fn create_market(&mut self, market_id: u64, secs: i64, price_bps: u16) -> MarketKeys {
        self.create_market_funded(market_id, secs, price_bps, FIRST_DEPOSIT)
    }

    pub fn deposit_ix(&self, k: &MarketKeys, amount: u64) -> Instruction {
        self.deposit_ix_as(k, &self.admin.pubkey(), &self.creator.pubkey(), amount, None)
    }

    /// The Oracle deposit signed by `funder` (the Onair admin, or the market's creator wallet `creator`, P2-09), with
    /// the funder's collateral account when a seed-skew fee is due (P2-08).
    pub fn deposit_ix_as(&self, k: &MarketKeys, funder: &Pubkey, creator: &Pubkey, amount: u64, payer_token: Option<Pubkey>) -> Instruction {
        Instruction {
            program_id: onair_markets::ID,
            accounts: onair_markets::accounts::DepositLiquidity {
                admin: *funder,
                core_config: core_config(),
                link: k.link,
                authority: k.authority,
                pm_market: k.pm_market,
                collateral_mint: self.pts_mint,
                pm_vault: k.pm_vault,
                stage: k.stage,
                lp_position: k.lp_position,
                oracle_vault: self.oracle_vault,
                allowance: allowance(&self.oracle_vault, &onair_markets::ID),
                oracle_treasury: self.oracle_treasury,
                grantee_auth: grantee(&onair_markets::ID),
                quorum_vaults_program: quorum_vaults::ID,
                pm_amm_program: pm_amm_id(),
                system_program: system(),
                token_program: spl_token(),
                core_creator: pda(&[onair_core::seeds::CREATOR, creator.as_ref()], &onair_core::ID),
                caller_auth: markets_caller(),
                onair_core_program: onair_core::ID,
                payer_token,
            }
            .to_account_metas(None),
            data: onair_markets::instruction::DepositLiquidity { amount }.data(),
        }
    }

    /// Oracle liquidity into a market (onair_markets draws it from the Oracle vault).
    pub fn deposit(&mut self, k: &MarketKeys, amount: u64) -> TransactionMetadata {
        let ix = self.deposit_ix(k, amount);
        let a = self.admin.insecure_clone();
        self.ok(&[ix], &a, &[])
    }

    /// The onair_core Creator PDA of a market's creator (the house creator here).
    pub fn core_creator_of(&self, _k: &MarketKeys) -> Pubkey {
        pda(&[onair_core::seeds::CREATOR, self.creator.pubkey().as_ref()], &onair_core::ID)
    }

    pub fn resolve_ix(&self, k: &MarketKeys, cranker: &Pubkey) -> Instruction {
        Instruction {
            program_id: onair_markets::ID,
            accounts: onair_markets::accounts::Resolve {
                cranker: *cranker,
                link: k.link,
                authority: k.authority,
                pm_market: k.pm_market,
                verdict: self.verdict_of(&k.link),
                pm_amm_program: pm_amm_id(),
            }
            .to_account_metas(None),
            data: onair_markets::instruction::Resolve {}.data(),
        }
    }

    pub fn collect_ix(&self, k: &MarketKeys, cranker: &Pubkey) -> Instruction {
        Instruction {
            program_id: onair_markets::ID,
            accounts: onair_markets::accounts::CollectLiquidity {
                cranker: *cranker,
                link: k.link,
                authority: k.authority,
                pm_market: k.pm_market,
                collateral_mint: self.pts_mint,
                yes_mint: k.yes_mint,
                no_mint: k.no_mint,
                pm_vault: k.pm_vault,
                stage: k.stage,
                lp_yes: k.lp_yes,
                lp_no: k.lp_no,
                ret: k.ret,
                lp_position: k.lp_position,
                oracle_vault: self.oracle_vault,
                allowance: allowance(&self.oracle_vault, &onair_markets::ID),
                oracle_treasury: self.oracle_treasury,
                grantee_auth: grantee(&onair_markets::ID),
                quorum_vaults_program: quorum_vaults::ID,
                pm_amm_program: pm_amm_id(),
                system_program: system(),
                token_program: spl_token(),
                core_config: core_config(),
                core_creator: self.core_creator_of(k),
                caller_auth: markets_caller(),
                onair_core_program: onair_core::ID,
            }
            .to_account_metas(None),
            data: onair_markets::instruction::CollectLiquidity {}.data(),
        }
    }

    /// Wave 1g: collect a void market's liquidity. Refused while the refund window is open, then (after a warp
    /// to its end) collected.
    pub fn collect_void(&mut self, k: &MarketKeys, cranker: &Keypair) -> TransactionMetadata {
        let ix = self.collect_ix(k, &cranker.pubkey());
        self.fails(&[ix.clone()], cranker, &[], "RefundWindowOpen");
        let link: onair_markets::MarketLink = self.get_anchor(&k.link);
        let ends = link.refund_ends_at().unwrap();
        assert!(ends >= link.end_ts + onair_markets::VOID_REFUND_SECS);
        let now = self.now();
        if ends > now {
            self.warp(ends - 1 - now);
            self.fails(&[ix.clone()], cranker, &[], "RefundWindowOpen");
            self.warp(1);
        }
        self.ok(&[ix], cranker, &[])
    }

    /// Wave 1g: hand `yes` YES and `no` NO in to a void market for half a unit each, paid to `to`.
    #[allow(clippy::too_many_arguments)]
    pub fn refund_void_ix(&self, k: &MarketKeys, holder: &Pubkey, yes_acc: Option<Pubkey>, no_acc: Option<Pubkey>, to: Pubkey, yes: u64, no: u64) -> Instruction {
        Instruction {
            program_id: onair_markets::ID,
            accounts: onair_markets::accounts::RefundVoid {
                holder: *holder,
                link: k.link,
                authority: k.authority,
                pm_market: k.pm_market,
                collateral_mint: self.pts_mint,
                yes_mint: k.yes_mint,
                no_mint: k.no_mint,
                pm_vault: k.pm_vault,
                stage: k.stage,
                lp_yes: k.lp_yes,
                lp_no: k.lp_no,
                lp_position: k.lp_position,
                holder_yes: yes_acc,
                holder_no: no_acc,
                holder_collateral: to,
                pm_amm_program: pm_amm_id(),
                system_program: system(),
                token_program: spl_token(),
            }
            .to_account_metas(None),
            data: onair_markets::instruction::RefundVoid { yes, no }.data(),
        }
    }

    /// Wave 1g: void an open market with no verdict long after its end.
    pub fn void_stale_ix(&self, k: &MarketKeys, cranker: &Pubkey) -> Instruction {
        Instruction {
            program_id: onair_markets::ID,
            accounts: onair_markets::accounts::VoidStale { cranker: *cranker, link: k.link, verdict: self.verdict_of(&k.link) }
                .to_account_metas(None),
            data: onair_markets::instruction::VoidStale {}.data(),
        }
    }

    /// pm-AMM claim_winnings for a holder (burns both sides, pays the winning side 1:1 to `coll`).
    pub fn claim_ix(&self, k: &MarketKeys, holder: &Pubkey, yes: Pubkey, no: Pubkey, coll: Pubkey) -> Instruction {
        Instruction {
            program_id: pm_amm_id(),
            accounts: onair_markets::pm_amm::client::accounts::ClaimWinnings {
                signer: *holder,
                market: k.pm_market,
                collateral_mint: self.pts_mint,
                yes_mint: k.yes_mint,
                no_mint: k.no_mint,
                vault: k.pm_vault,
                user_yes: yes,
                user_no: no,
                user_collateral: coll,
                token_program: spl_token(),
            }
            .to_account_metas(None),
            data: onair_markets::pm_amm::client::args::ClaimWinnings { amount: 0 }.data(),
        }
    }

    /// The house creator's onair_core Creator account.
    pub fn core_creator(&self) -> onair_core::Creator {
        let k = MarketKeys::derive(0);
        self.get_anchor(&self.core_creator_of(&k))
    }

    /// Overwrite the house creator's play-mode bond (to test the exposure cap).
    pub fn set_creator_bond(&mut self, bond: u64) {
        let key = self.core_creator_of(&MarketKeys::derive(0));
        let mut a = self.svm.get_account(&key).unwrap();
        let mut c: onair_core::Creator = self.get_anchor(&key);
        c.bond[0] = bond;
        let mut data = Vec::new();
        c.try_serialize(&mut data).unwrap();
        data.resize(a.data.len(), 0);
        a.data = data;
        self.svm.set_account(key, a).unwrap();
    }

    /// A trader with YES/NO accounts for a market.
    pub fn trader_accounts(&mut self, owner: &Pubkey, k: &MarketKeys) -> (Pubkey, Pubkey) {
        let y = Pubkey::new_unique();
        let n = Pubkey::new_unique();
        self.set_token(y, &k.yes_mint, owner, 0);
        self.set_token(n, &k.no_mint, owner, 0);
        (y, n)
    }

    pub fn swap_ix(&self, k: &MarketKeys, trader: &Pubkey, coll: Pubkey, yes: Pubkey, no: Pubkey, buy_yes: bool, amount: u64) -> Instruction {
        use onair_markets::pm_amm::types::SwapDirection;
        let d = if buy_yes { SwapDirection::UsdcToYes } else { SwapDirection::UsdcToNo };
        self.swap_dir_ix(k, trader, coll, yes, no, d, amount)
    }

    /// A pm-AMM swap in any direction (selling YES or NO back for collateral included).
    #[allow(clippy::too_many_arguments)]
    pub fn swap_dir_ix(
        &self,
        k: &MarketKeys,
        trader: &Pubkey,
        coll: Pubkey,
        yes: Pubkey,
        no: Pubkey,
        direction: onair_markets::pm_amm::types::SwapDirection,
        amount: u64,
    ) -> Instruction {
        Instruction {
            program_id: pm_amm_id(),
            accounts: onair_markets::pm_amm::client::accounts::Swap {
                signer: *trader,
                market: k.pm_market,
                collateral_mint: self.pts_mint,
                yes_mint: k.yes_mint,
                no_mint: k.no_mint,
                vault: k.pm_vault,
                user_collateral: coll,
                user_yes: yes,
                user_no: no,
                dao_usdc: self.dao_token,
                creator_usdc: Some(k.fees),
                token_program: spl_token(),
            }
            .to_account_metas(None),
            data: onair_markets::pm_amm::client::args::Swap {
                direction,
                amount_in: amount,
                min_output: 0,
            }
            .data(),
        }
    }

    pub fn pm_market(&self, k: &MarketKeys) -> onair_markets::pm_amm::accounts::Market {
        self.get_anchor(&k.pm_market)
    }

    /// Overwrite the pm-AMM pool so its spot price is exactly Phi(z) (z in micro units) right
    /// now: L0 = 1e6, end in 400 s (sqrt = 20), y - x = z * L_eff. Perps only read these fields.
    /// Pin the pool's price at z (micro): the stored reserves are set so that, read at pm-AMM's own time base
    /// (`end_ts - last_accrual_ts`, with last_accrual_ts = now), the price is Phi(z). The pool keeps its real depth
    /// (`l_zero`) and end, so the perp's live open-interest cap (audit PMP-2) still follows the Oracle liquidity.
    pub fn set_pm_z(&mut self, k: &MarketKeys, z_micro: i64) {
        let mut a = self.svm.get_account(&k.pm_market).unwrap();
        let mut m = onair_markets::pm_amm::accounts::Market::try_deserialize(&mut a.data.as_slice()).unwrap();
        let base: u128 = 10_000_000_000_000u128 << 48;
        let now = self.now();
        let secs = (m.end_ts - now).max(1) as u64;
        m.last_accrual_ts = now;
        let target = onair_math::perps::normal_cdf_ppm(z_micro);
        // |y - x| = z * L0 * sqrt(secs) in the bit scale of l_zero; pm_amm_price_ppm floors twice, so nudge z by a
        // few micro units until the price the program reads is exactly Phi(z).
        let sq = {
            let v = secs as u128 * 1_000_000_000_000;
            let (mut x, mut y) = (v, (v + 1) / 2);
            while y < x {
                x = y;
                y = (x + v / x) / 2;
            }
            x
        };
        let mut chosen = None;
        for dz in 0..40i64 {
            let z = z_micro + if z_micro >= 0 { dz } else { -dz };
            let d: u128 = (m.l_zero / 1_000_000) * ((z.unsigned_abs() as u128) * sq) / 1_000_000;
            let (x, y) = if z >= 0 { (base, base + d) } else { (base + d, base) };
            if onair_math::perps::pm_amm_price_ppm(x, y, m.l_zero, secs) == Some(target) {
                chosen = Some((x, y));
                break;
            }
        }
        let (x, y) = chosen.expect("a reserve pair that reads as the wanted price");
        m.reserve_yes = x;
        m.reserve_no = y;
        let mut data = Vec::new();
        m.try_serialize(&mut data).unwrap();
        data.resize(a.data.len(), 0);
        a.data = data;
        self.svm.set_account(k.pm_market, a).unwrap();
    }
}

impl Default for Env {
    fn default() -> Self {
        Self::new()
    }
}

/// onair_markets' CALLER_AUTH PDA (signs onair_core exposure, wave 1g).
pub fn markets_caller() -> Pubkey {
    pda(&[onair_core::seeds::CALLER_AUTH], &onair_markets::ID)
}

/// z (micro) whose Phi is closest to `mark` ppm.
pub fn z_for_mark(mark: u64) -> i64 {
    let (mut lo, mut hi) = (-6_000_000i64, 6_000_000i64);
    while hi - lo > 1 {
        let mid = (lo + hi) / 2;
        if onair_math::perps::normal_cdf_ppm(mid) < mark {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    hi
}

#[derive(Clone, Copy, Debug)]
pub struct MarketKeys {
    pub market_id: u64,
    pub pm_market: Pubkey,
    pub link: Pubkey,
    pub authority: Pubkey,
    pub yes_mint: Pubkey,
    pub no_mint: Pubkey,
    pub pm_vault: Pubkey,
    pub yes_meta: Pubkey,
    pub no_meta: Pubkey,
    pub fees: Pubkey,
    pub stage: Pubkey,
    pub lp_position: Pubkey,
    pub lp_yes: Pubkey,
    pub lp_no: Pubkey,
    pub ret: Pubkey,
}

impl MarketKeys {
    pub fn derive(market_id: u64) -> MarketKeys {
        let pmid = pm_amm_id();
        let pm_market = pda(&[b"market", &market_id.to_le_bytes()], &pmid);
        let link = pda(&[onair_markets::seeds::LINK, pm_market.as_ref()], &onair_markets::ID);
        let authority = pda(&[onair_markets::seeds::AUTH, pm_market.as_ref()], &onair_markets::ID);
        let yes_mint = pda(&[b"yes_mint", pm_market.as_ref()], &pmid);
        let no_mint = pda(&[b"no_mint", pm_market.as_ref()], &pmid);
        let mpl = pk(MPL_ID);
        MarketKeys {
            market_id,
            pm_market,
            link,
            authority,
            yes_mint,
            no_mint,
            pm_vault: pda(&[b"vault", pm_market.as_ref()], &pmid),
            yes_meta: pda(&[b"metadata", mpl.as_ref(), yes_mint.as_ref()], &mpl),
            no_meta: pda(&[b"metadata", mpl.as_ref(), no_mint.as_ref()], &mpl),
            fees: pda(&[onair_markets::seeds::FEES, link.as_ref()], &onair_markets::ID),
            stage: pda(&[onair_markets::seeds::STAGE, link.as_ref()], &onair_markets::ID),
            lp_position: pda(&[b"lp", pm_market.as_ref(), authority.as_ref()], &pmid),
            lp_yes: pda(&[onair_markets::seeds::LP_YES, link.as_ref()], &onair_markets::ID),
            lp_no: pda(&[onair_markets::seeds::LP_NO, link.as_ref()], &onair_markets::ID),
            ret: pda(&[onair_markets::seeds::RET, link.as_ref()], &onair_markets::ID),
        }
    }
}

pub fn core_config() -> Pubkey {
    pda(&[onair_core::seeds::CONFIG], &onair_core::ID)
}
pub fn grantee(program: &Pubkey) -> Pubkey {
    pda(&[quorum_vaults::seeds::GRANTEE_AUTH], program)
}
pub fn allowance(vault: &Pubkey, grantee_program: &Pubkey) -> Pubkey {
    pda(&[quorum_vaults::seeds::ALLOWANCE, vault.as_ref(), grantee_program.as_ref()], &quorum_vaults::ID)
}

pub fn compute_limit(units: u32) -> Instruction {
    let mut data = vec![2u8];
    data.extend_from_slice(&units.to_le_bytes());
    Instruction { program_id: pk(COMPUTE_BUDGET), accounts: vec![], data }
}

/// Decode every Anchor event of type T from a transaction's logs ("Program data: <base64>").
pub fn events<T: AnchorDeserializeEvent>(logs: &[String]) -> Vec<T> {
    logs.iter()
        .filter_map(|l| l.strip_prefix("Program data: "))
        .filter_map(|b| b64_decode(b))
        .filter(|d| d.len() >= 8 && &d[..8] == T::DISC)
        .filter_map(|d| T::decode(&d[8..]))
        .collect()
}

pub trait AnchorDeserializeEvent: Sized {
    const DISC: &'static [u8];
    fn decode(data: &[u8]) -> Option<Self>;
}

impl<T: anchor_lang::Event + anchor_lang::AnchorDeserialize + Discriminator> AnchorDeserializeEvent for T {
    const DISC: &'static [u8] = T::DISCRIMINATOR;
    fn decode(mut data: &[u8]) -> Option<Self> {
        T::deserialize(&mut data).ok()
    }
}

fn b64_decode(s: &str) -> Option<Vec<u8>> {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = Vec::new();
    let mut buf = 0u32;
    let mut bits = 0;
    for c in s.trim().bytes() {
        if c == b'=' {
            break;
        }
        let v = T.iter().position(|&x| x == c)? as u32;
        buf = (buf << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }
    Some(out)
}

pub fn meta(key: Pubkey, writable: bool, signer: bool) -> AccountMeta {
    if writable {
        AccountMeta::new(key, signer)
    } else {
        AccountMeta::new_readonly(key, signer)
    }
}

// ---------------------------------------------------------------------- perps

#[derive(Clone, Copy, Debug)]
pub struct PerpKeys {
    pub perp: Pubkey,
    pub escrow: Pubkey,
    pub m: MarketKeys,
}

pub fn sym(s: &str) -> [u8; 16] {
    let mut b = [0u8; 16];
    b[..s.len()].copy_from_slice(s.as_bytes());
    b
}

impl Env {
    pub fn create_perp_ix(&self, m: &MarketKeys, kind: u8, cut_ts: i64, is_house: bool, borrow_bps_hour: u16) -> (Instruction, PerpKeys) {
        let perp = pda(&[onair_perps::seeds::MARKET, m.link.as_ref()], &onair_perps::ID);
        let escrow = pda(&[onair_perps::seeds::ESCROW, perp.as_ref()], &onair_perps::ID);
        let ix = Instruction {
            program_id: onair_perps::ID,
            accounts: onair_perps::accounts::CreatePerpMarket {
                admin: self.admin.pubkey(),
                core_config: core_config(),
                perp_market: perp,
                market_link: m.link,
                mint: self.pts_mint,
                escrow,
                tempo_vault: self.tempo_vault,
                grantee_auth: grantee(&onair_perps::ID),
                system_program: system(),
                token_program: spl_token(),
                pm_market: m.pm_market,
                oracle_lp: m.lp_position,
                delist_marker: pda(&[onair_perps::seeds::DELISTED, m.link.as_ref()], &onair_perps::ID),
            }
            .to_account_metas(None),
            data: onair_perps::instruction::CreateMarket {
                args: onair_perps::CreatePerpArgs {
                    sym: sym("BOTS-SWEEP"),
                    kind,
                    mode: 0,
                    cut_ts,
                    keeper: self.keeper.pubkey(),
                    is_house,
                    borrow_bps_hour,
                },
            }
            .data(),
        };
        (ix, PerpKeys { perp, escrow, m: *m })
    }

    /// Market + liquidity + perp. The pm-AMM market ends in `secs`; the perp cuts at the latest cut allowed
    /// (wave 1h: end - max(300 s, secs / 4)).
    pub fn setup_perp(&mut self, market_id: u64, kind: u8, is_house: bool, borrow_bps_hour: u16, secs: i64) -> PerpKeys {
        self.setup_perp_with(market_id, kind, is_house, borrow_bps_hour, secs, PERP_LIQUIDITY)
    }

    /// `setup_perp` with a chosen Oracle liquidity (wave 1h: open interest is capped at 1% of the pool depth at
    /// the cut, so the default is deep enough for the tests' positions; real-swap tests pick a shallower pool).
    pub fn setup_perp_with(&mut self, market_id: u64, kind: u8, is_house: bool, borrow_bps_hour: u16, secs: i64, liquidity: u64) -> PerpKeys {
        let m = self.create_market(market_id, secs, 5000);
        self.deposit(&m, liquidity);
        let now = self.now();
        let cut = onair_perps::latest_cut(now, now + secs);
        let (ix, keys) = self.create_perp_ix(&m, kind, cut, is_house, borrow_bps_hour);
        let a = self.admin.insecure_clone();
        self.ok(&[ix], &a, &[]);
        keys
    }

    pub fn perp(&self, k: &PerpKeys) -> onair_perps::PerpMarket {
        let a = self.svm.get_account(&k.perp).unwrap();
        *anchor_lang::__private::bytemuck::from_bytes::<onair_perps::PerpMarket>(&a.data[8..8 + core::mem::size_of::<onair_perps::PerpMarket>()])
    }

    pub fn poke_ix(&self, k: &PerpKeys) -> Instruction {
        Instruction {
            program_id: onair_perps::ID,
            accounts: onair_perps::accounts::PokeMark { perp_market: k.perp, pm_market: k.m.pm_market }.to_account_metas(None),
            data: onair_perps::instruction::PokeMark {}.data(),
        }
    }

    pub fn poke(&mut self, k: &PerpKeys) -> TransactionMetadata {
        let ix = self.poke_ix(k);
        let kp = self.keeper.insecure_clone();
        self.ok(&[ix], &kp, &[])
    }

    /// The perp's open-notional cap for `side` at the current mark (wave 1h).
    pub fn oi_room(&self, k: &PerpKeys, side: u8) -> u64 {
        let p = self.perp(k);
        let price = if side == 0 { p.last_mark } else { 1_000_000 - p.last_mark };
        let cap = (p.oi_cap as u128 * 2 * price as u128 / 1_000_000) as u64;
        cap.saturating_sub(if side == 0 { p.oi_long } else { p.oi_short })
    }

    /// Put the pool at Phi(z) and make the 15 s average equal to it. Wave 1g: a sample moves at most 10 points
    /// from the one before and counts for at most 5 s, so poke once a second until the recorded spot reaches
    /// Phi(z), then every 5 s for a whole window.
    pub fn settle_mark_at_z(&mut self, k: &PerpKeys, z_micro: i64) -> u64 {
        // Wave 1h: a sample moves at most 10 points from the mark one window (15 s) earlier, so poke every 5 s
        // until the average sits on Phi(z) over a whole window.
        let target = onair_math::perps::normal_cdf_ppm(z_micro);
        let mut at_target = 0;
        for i in 0..400 {
            if i > 0 {
                self.warp(5);
            }
            self.set_pm_z(&k.m, z_micro);
            self.poke(k);
            let p = self.perp(k);
            at_target = if p.last_mark == target && p.ring[p.ring_head as usize].spot as u64 == target { at_target + 1 } else { 0 };
            if at_target >= 4 {
                break;
            }
        }
        let mark = self.perp(k).last_mark;
        assert_eq!(mark, target);
        mark
    }

    /// Keep the pool at Phi(z) and poke every 5 s (the most one sample counts for) for `secs` seconds.
    pub fn hold_z(&mut self, k: &PerpKeys, z_micro: i64, secs: i64) {
        let mut left = secs;
        while left > 0 {
            let step = left.min(5);
            self.warp(step);
            self.set_pm_z(&k.m, z_micro);
            self.poke(k);
            left -= step;
        }
    }

    /// Hold Phi(z) with a poke every 5 s up to one second before the perp's cut, so the average at the cut
    /// covers its whole window (wave 1g: no poke at or after the cut; wave 1h: start at least CUT_TWAP_SECS
    /// before the cut).
    pub fn hold_z_to_cut(&mut self, k: &PerpKeys, z_micro: i64) {
        let cut = self.perp(k).cut_ts;
        let secs = cut - 1 - self.now();
        assert!(secs >= 0, "already past the cut");
        self.hold_z(k, z_micro, secs);
    }

    pub fn position_key(&self, k: &PerpKeys, owner: &Pubkey, id: u64) -> Pubkey {
        pda(&[onair_perps::seeds::POSITION, k.perp.as_ref(), owner.as_ref(), &id.to_le_bytes()], &onair_perps::ID)
    }

    pub fn open_ix(&self, k: &PerpKeys, owner: &Pubkey, owner_token: Pubkey, side: u8, collateral: u64, leverage: u8, limit: u64) -> (Instruction, Pubkey) {
        let id = self.perp(k).next_position_id;
        let position = self.position_key(k, owner, id);
        let ix = Instruction {
            program_id: onair_perps::ID,
            accounts: onair_perps::accounts::Open {
                owner: *owner,
                core_config: core_config(),
                excluded: pda(&[onair_core::seeds::EXCLUDED, owner.as_ref()], &onair_core::ID),
                perp_market: k.perp,
                position,
                owner_token,
                escrow: k.escrow,
                tempo_vault: self.tempo_vault,
                allowance: allowance(&self.tempo_vault, &onair_perps::ID),
                tempo_treasury: self.tempo_treasury,
                grantee_auth: grantee(&onair_perps::ID),
                quorum_vaults_program: quorum_vaults::ID,
                system_program: system(),
                token_program: spl_token(),
                pm_market: k.m.pm_market,
            }
            .to_account_metas(None),
            data: onair_perps::instruction::Open { side, collateral, leverage, limit_mark: limit }.data(),
        };
        (ix, position)
    }

    /// Open (onair_perps draws the reserve from Tempo); gives (position, tx meta).
    pub fn open(&mut self, k: &PerpKeys, user: &Keypair, token: Pubkey, side: u8, collateral: u64, leverage: u8) -> (Pubkey, TransactionMetadata) {
        let mark = self.perp(k).last_mark;
        let m = self.perp(k);
        let s = onair_math::perps::Side::from_u8(side).unwrap();
        let q = onair_math::perps::quote_open(s, mark, collateral, leverage, m.gain_cap_k, m.open_fee_bps, m.max_leverage)
            .expect("quote");
        let _ = q;
        let limit = if side == 0 { 1_000_000 } else { 0 };
        let (ix, pos) = self.open_ix(k, &user.pubkey(), token, side, collateral, leverage, limit);
        let meta = self.ok(&[ix], user, &[]);
        (pos, meta)
    }

    pub fn exit_accounts(&self, k: &PerpKeys, signer: &Pubkey, position: &Pubkey, owner: &Pubkey, owner_token: Pubkey) -> onair_perps::accounts::Exit {
        onair_perps::accounts::Exit {
            signer: *signer,
            perp_market: k.perp,
            position: *position,
            owner: *owner,
            owner_token,
            escrow: k.escrow,
            tempo_vault: self.tempo_vault,
            allowance: allowance(&self.tempo_vault, &onair_perps::ID),
            tempo_treasury: self.tempo_treasury,
            grantee_auth: grantee(&onair_perps::ID),
            quorum_vaults_program: quorum_vaults::ID,
            token_program: spl_token(),
        }
    }

    pub fn exit_ix(&self, k: &PerpKeys, which: &str, signer: &Pubkey, position: &Pubkey, owner: &Pubkey, owner_token: Pubkey) -> Instruction {
        let accounts = self.exit_accounts(k, signer, position, owner, owner_token);
        let (metas, data) = match which {
            "close" => (accounts.to_account_metas(None), onair_perps::instruction::Close {}.data()),
            "knockout" => (accounts.to_account_metas(None), onair_perps::instruction::Knockout {}.data()),
            "settle_cut" => (accounts.to_account_metas(None), onair_perps::instruction::SettleCut {}.data()),
            "settle_outcome" | "settle_outcome_no_verdict" => {
                // Wave 1h: the verdict is optional (a voided market settles without one).
                let verdict = (which == "settle_outcome").then(|| self.verdict_of(&k.m.link));
                (
                    onair_perps::accounts::SettleOutcome { exit: accounts, verdict, market_link: k.m.link }.to_account_metas(None),
                    onair_perps::instruction::SettleOutcome {}.data(),
                )
            }
            _ => panic!("unknown exit {which}"),
        };
        Instruction { program_id: onair_perps::ID, accounts: metas, data }
    }

    pub fn freeze_ix(&self, k: &PerpKeys, keeper: &Pubkey, until: i64) -> Instruction {
        Instruction {
            program_id: onair_perps::ID,
            accounts: onair_perps::accounts::FreezeMoment { keeper: *keeper, perp_market: k.perp }.to_account_metas(None),
            data: onair_perps::instruction::FreezeMoment { until }.data(),
        }
    }
}
