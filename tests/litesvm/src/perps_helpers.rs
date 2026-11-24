//! Shared LiteSVM fixtures for the perps and markets tests. Included from the test files with
//! `#[path = "../src/perps_helpers.rs"] mod perps_helpers;` so lib.rs stays untouched.
//!
//! Partner and dependency programs:
//! * pm-AMM: the real program, built from sparkfun-labs/pm-amm at a pinned commit by
//!   `scripts/chain/build_pm_amm.sh` into target/deploy/pm_amm.so.
//! * Metaplex Token Metadata: a no-op stand-in (target/deploy/mpl_noop.so) at the Metaplex
//!   address; pm-AMM only creates display metadata through it and never reads it back.
//! * onair_core, onair_proof, quorum_vaults: their accounts (Config, Creator, Excluded, Verdict,
//!   Vault, Allowance) are written directly. quorum_vaults `draw`/`repay` are CPI'd for real; while
//!   their bodies are stubs, tests move the drawn tokens with `simulate_draw`.
#![allow(dead_code)]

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
}

impl Env {
    pub fn new() -> Env {
        let mut svm = LiteSVM::new();
        for (name, id) in [
            ("onair_core", onair_core::ID),
            ("onair_proof", onair_proof::ID),
            ("quorum_vaults", quorum_vaults::ID),
            ("onair_markets", onair_markets::ID),
            ("onair_perps", onair_perps::ID),
            ("pm_amm", pm_amm_id()),
            ("mpl_noop", pk(MPL_ID)),
        ] {
            svm.add_program_from_file(id, deploy_path(name))
                .unwrap_or_else(|e| panic!("load {name}: {e:?} (build it first; pm_amm and mpl_noop come from scripts/chain/build_pm_amm.sh)"));
        }
        let mut clock: Clock = svm.get_sysvar();
        clock.unix_timestamp = START_TS;
        svm.set_sysvar(&clock);

        let admin = Keypair::new();
        let mint_auth = Keypair::new();
        let creator = Keypair::new();
        let keeper = Keypair::new();
        for k in [&admin, &mint_auth, &creator, &keeper] {
            svm.airdrop(&k.pubkey(), 100_000_000_000).unwrap();
        }
        let pts_mint = Pubkey::new_unique();
        let mut env = Env {
            svm,
            admin,
            mint_auth,
            pts_mint,
            creator,
            keeper,
            tempo_vault: Pubkey::default(),
            tempo_treasury: Pubkey::default(),
            oracle_vault: Pubkey::default(),
            oracle_treasury: Pubkey::default(),
            dao_token: Pubkey::default(),
        };
        let ma = env.mint_auth.pubkey();
        env.set_mint(pts_mint, &ma, 6);

        // onair_core Config + the creator's Creator account
        let config = onair_core::Config {
            admin: env.admin.pubkey(),
            pts_mint,
            house_creator: env.creator.pubkey(),
            calls_program: Pubkey::default(),
            proof_program: onair_proof::ID,
            exposure_cap_bps: 8000,
            paused: false,
            bump: Pubkey::find_program_address(&[onair_core::seeds::CONFIG], &onair_core::ID).1,
                pass_mint: Pubkey::default(),
                calls_caller: Pubkey::find_program_address(&[b"onair_caller"], &onair_calls::ID).0,
                proof_caller: Pubkey::find_program_address(&[b"onair_caller"], &onair_proof::ID).0,
                bond_cooldown: 900,
                mint_auth_bump: 0,
                vault_auth_bump: 0,
        };
        env.set_anchor(core_config(), onair_core::ID, &config, 8 + onair_core::Config::INIT_SPACE);
        let creator_pk = env.creator.pubkey();
        let (creator_pda, cb) = Pubkey::find_program_address(&[onair_core::seeds::CREATOR, creator_pk.as_ref()], &onair_core::ID);
        let creator = onair_core::Creator {
            authority: creator_pk,
            feed_key: creator_pk,
            is_house: true,
            bond: [0; 2],
            exposure: [0; 2],
            slashed: [0; 2],
            rep: 0,
            bump: cb,
                last_exposure_at: 0,
                disputes_open: 0,
        };
        env.set_anchor(creator_pda, onair_core::ID, &creator, 8 + onair_core::Creator::INIT_SPACE);

        // Tempo and Oracle vaults (Play mode) with treasuries
        let (tv, tt) = env.make_vault(quorum_vaults::kind::TEMPO, 0, 1_000_000 * UNIT);
        let (ov, ot) = env.make_vault(quorum_vaults::kind::ORACLE, 0, 1_000_000 * UNIT);
        env.tempo_vault = tv;
        env.tempo_treasury = tt;
        env.oracle_vault = ov;
        env.oracle_treasury = ot;
        env.make_allowance(tv, onair_perps::ID);
        env.make_allowance(ov, onair_markets::ID);
        env.dao_token = env.token_account(&pk(PROTOCOL_DAO), 0);
        env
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

    /// Stand-in for quorum_vaults draw while its body is a stub: move `amount` from a vault
    /// treasury into the grantee's destination before the instruction that draws.
    pub fn simulate_draw(&mut self, treasury: &Pubkey, dest: &Pubkey, amount: u64) {
        let t = self.balance(treasury);
        let d = self.balance(dest);
        self.set_balance(treasury, t - amount);
        self.set_balance(dest, d + amount);
    }

    pub fn make_vault(&mut self, kind: u8, mode: u8, funds: u64) -> (Pubkey, Pubkey) {
        let (v, bump) = Pubkey::find_program_address(&[quorum_vaults::seeds::VAULT, &[kind], &[mode]], &quorum_vaults::ID);
        let treasury = Pubkey::new_unique();
        let m = self.pts_mint;
        self.set_token(treasury, &m, &v, funds);
        let vault = quorum_vaults::Vault {
            kind,
            mode,
            mint: self.pts_mint,
            treasury,
            share_mint: Pubkey::new_unique(),
            free: funds,
            reserved: 0,
            outstanding: 0,
            paused: false,
            bump,
        };
        self.set_anchor(v, quorum_vaults::ID, &vault, 8 + quorum_vaults::Vault::INIT_SPACE);
        (v, treasury)
    }

    pub fn make_allowance(&mut self, vault: Pubkey, grantee: Pubkey) -> Pubkey {
        let (a, bump) = Pubkey::find_program_address(&[quorum_vaults::seeds::ALLOWANCE, vault.as_ref(), grantee.as_ref()], &quorum_vaults::ID);
        let al = quorum_vaults::Allowance {
            vault,
            grantee_program: grantee,
            max_per_draw: u64::MAX,
            max_outstanding: u64::MAX,
            outstanding: 0,
            bump,
        };
        self.set_anchor(a, quorum_vaults::ID, &al, 8 + quorum_vaults::Allowance::INIT_SPACE);
        a
    }

    pub fn set_verdict(&mut self, subject: Pubkey, outcome: u8, status: u8) -> Pubkey {
        let (v, bump) = Pubkey::find_program_address(&[onair_proof::seeds::VERDICT, subject.as_ref()], &onair_proof::ID);
        let now = self.now();
        let verdict = onair_proof::Verdict {
            subject,
            grade: onair_proof::grade::REPLAY,
            outcome,
            status,
            evidence_root: [7; 32],
            drand_round: 1,
            settled_at: now,
            dispute_ends_at: now + 600,
            bump,
                creator: Pubkey::default(),
                mode: 0,
                pot: 0,
                models_agree: false,
                confidence_bps: 0,
                ai_outcome: 0,
                original_outcome: 0,
                settled_by: Pubkey::default(),
        };
        self.set_anchor(v, onair_proof::ID, &verdict, 8 + onair_proof::Verdict::INIT_SPACE);
        v
    }

    pub fn exclude(&mut self, wallet: &Pubkey) {
        let (e, bump) = Pubkey::find_program_address(&[onair_core::seeds::EXCLUDED, wallet.as_ref()], &onair_core::ID);
        let ex = onair_core::Excluded { wallet: *wallet, reason: 4, bump };
        self.set_anchor(e, onair_core::ID, &ex, 8 + onair_core::Excluded::INIT_SPACE);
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

    /// Create a pm-AMM market through onair_markets and hand back its keys.
    pub fn create_market(&mut self, market_id: u64, secs: i64, price_bps: u16) -> MarketKeys {
        let k = MarketKeys::derive(market_id);
        let now = self.now();
        let ix = Instruction {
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
        };
        let c = self.creator.insecure_clone();
        self.ok(&[ix], &c, &[]);
        k
    }

    pub fn deposit_ix(&self, k: &MarketKeys, amount: u64) -> Instruction {
        Instruction {
            program_id: onair_markets::ID,
            accounts: onair_markets::accounts::DepositLiquidity {
                admin: self.admin.pubkey(),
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
            }
            .to_account_metas(None),
            data: onair_markets::instruction::DepositLiquidity { amount }.data(),
        }
    }

    /// Oracle liquidity into a market (simulating the vault draw's token move).
    pub fn deposit(&mut self, k: &MarketKeys, amount: u64) -> TransactionMetadata {
        let (ot, st) = (self.oracle_treasury, k.stage);
        self.simulate_draw(&ot, &st, amount);
        let ix = self.deposit_ix(k, amount);
        let a = self.admin.insecure_clone();
        self.ok(&[ix], &a, &[])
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
                direction: if buy_yes { SwapDirection::UsdcToYes } else { SwapDirection::UsdcToNo },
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
    pub fn set_pm_z(&mut self, k: &MarketKeys, z_micro: i64) {
        let now = self.now();
        let mut a = self.svm.get_account(&k.pm_market).unwrap();
        let mut m = onair_markets::pm_amm::accounts::Market::try_deserialize(&mut a.data.as_slice()).unwrap();
        let l0_bits: u128 = 1_000_000u128 << 48;
        let base: u128 = 50_000_000u128 << 48;
        let d: u128 = (z_micro.unsigned_abs() as u128 * 20) << 48;
        m.l_zero = l0_bits;
        m.end_ts = now + 400;
        if z_micro >= 0 {
            m.reserve_yes = base;
            m.reserve_no = base + d;
        } else {
            m.reserve_yes = base + d;
            m.reserve_no = base;
        }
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

    /// Market + liquidity + perp. The pm-AMM market ends in `secs`, the perp cuts at end - 30 s.
    pub fn setup_perp(&mut self, market_id: u64, kind: u8, is_house: bool, borrow_bps_hour: u16, secs: i64) -> PerpKeys {
        let m = self.create_market(market_id, secs, 5000);
        self.deposit(&m, 10_000 * UNIT);
        let cut = self.now() + secs - 30;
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

    /// Put the pool at Phi(z) and make the 15 s average equal to it: poke, wait 16 s, poke.
    pub fn settle_mark_at_z(&mut self, k: &PerpKeys, z_micro: i64) -> u64 {
        self.set_pm_z(&k.m, z_micro);
        self.poke(k);
        self.warp(16);
        self.set_pm_z(&k.m, z_micro);
        self.poke(k);
        let mark = self.perp(k).last_mark;
        assert_eq!(mark, onair_math::perps::normal_cdf_ppm(z_micro));
        mark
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
            }
            .to_account_metas(None),
            data: onair_perps::instruction::Open { side, collateral, leverage, limit_mark: limit }.data(),
        };
        (ix, position)
    }

    /// Open with the reserve draw simulated (stub vault); gives (position, tx meta).
    pub fn open(&mut self, k: &PerpKeys, user: &Keypair, token: Pubkey, side: u8, collateral: u64, leverage: u8) -> (Pubkey, TransactionMetadata) {
        let mark = self.perp(k).last_mark;
        let m = self.perp(k);
        let s = onair_math::perps::Side::from_u8(side).unwrap();
        let q = onair_math::perps::quote_open(s, mark, collateral, leverage, m.gain_cap_k, m.open_fee_bps, m.max_leverage)
            .expect("quote");
        let (tt, esc) = (self.tempo_treasury, k.escrow);
        self.simulate_draw(&tt, &esc, q.reserve);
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
            "settle_outcome" => {
                let verdict = pda(&[onair_proof::seeds::VERDICT, k.m.link.as_ref()], &onair_proof::ID);
                (
                    onair_perps::accounts::SettleOutcome { exit: accounts, verdict }.to_account_metas(None),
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
