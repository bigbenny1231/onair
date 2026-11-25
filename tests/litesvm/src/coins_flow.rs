//! onair_coins test fixture shared by tests/coins.rs and tests/e2e.rs (included with #[path]):
//! real Meteora DBC configs from scripts/chain/dbc-config.json, onair_coins config, screening,
//! registration by CPI and DBC swaps.
#![allow(dead_code, unused_imports)]

use onair_coins::dbc::client::{accounts as da, args as dargs};
use onair_coins::dbc::types as dt;
use onair_coins::{
    accounts as ca, action, fund_status, instruction as ci, level_for, meta_hash, seeds, vote_status, Coin,
    CoinsConfig, CoinsError, ConfigParams, Contribution, CreatorFund, Screening, Vote, VoteExecuted, VoteLock,
    DEFAULT_LADDER,
};
use onair_litesvm_tests::coins_helpers::*;
use anchor_lang::InstructionData;
use onair_math::curve;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;

pub const COINS: Pubkey = onair_coins::ID;
pub const SYS: Pubkey = anchor_lang::system_program::ID;
pub const ATA_ID: Pubkey = solana_pubkey::pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
pub const CB_ID: Pubkey = solana_pubkey::pubkey!("ComputeBudget111111111111111111111111111111");
pub const POOL_AUTH: Pubkey = onair_coins::DBC_POOL_AUTHORITY;
pub const PTS: u64 = 1_000_000; // one point
pub const TOK: u64 = 1_000_000; // one coin token
pub const SOL: u64 = 1_000_000_000;
pub const DAY: i64 = 86_400;

pub fn e(v: CoinsError) -> u32 {
    v.into()
}
pub fn h(tag: &str) -> [u8; 32] {
    sha256(tag.as_bytes())
}
pub fn cu(limit: u32) -> Instruction {
    let mut data = vec![2u8];
    data.extend_from_slice(&limit.to_le_bytes());
    Instruction { program_id: CB_ID, accounts: vec![], data }
}
pub fn ata(owner: &Pubkey, mint: &Pubkey, prog: &Pubkey) -> Pubkey {
    pda(&[owner.as_ref(), prog.as_ref(), mint.as_ref()], &ATA_ID)
}
pub fn create_ata_ix(payer: &Pubkey, owner: &Pubkey, mint: &Pubkey, prog: &Pubkey) -> Instruction {
    Instruction {
        program_id: ATA_ID,
        accounts: vec![
            AccountMeta::new(*payer, true),
            AccountMeta::new(ata(owner, mint, prog), false),
            AccountMeta::new_readonly(*owner, false),
            AccountMeta::new_readonly(*mint, false),
            AccountMeta::new_readonly(SYS, false),
            AccountMeta::new_readonly(*prog, false),
        ],
        data: vec![1],
    }
}
/// onair_coins init_config with the upgrade-authority gate accounts and the two DBC configs as remaining accounts.
pub fn init_config_ix(admin: &Pubkey, p: ConfigParams, dbc_cfg: [Pubkey; 2]) -> Instruction {
    ix_with(
        COINS,
        ca::InitConfig { config: config_pda(), admin: *admin, system_program: SYS, program: COINS, program_data: program_data_pda(&COINS) },
        ci::InitConfig { params: p },
        dbc_cfg.iter().map(|k| AccountMeta::new_readonly(*k, false)).collect(),
    )
}
/// onair_coins set_config with the two DBC configs from the params as remaining accounts.
pub fn set_config_ix(admin: &Pubkey, p: ConfigParams, new_admin: Option<Pubkey>) -> Instruction {
    ix_with(
        COINS,
        ca::SetConfig { config: config_pda(), admin: *admin },
        ci::SetConfig { params: p, new_admin },
        p.dbc_config.iter().map(|k| AccountMeta::new_readonly(*k, false)).collect(),
    )
}
pub fn config_pda() -> Pubkey {
    pda(&[seeds::CONFIG], &COINS)
}
pub fn fee_claimer() -> Pubkey {
    pda(&[seeds::FEE_CLAIMER], &COINS)
}
pub fn dbc_event_authority() -> Pubkey {
    pda(&[b"__event_authority"], &DBC_ID)
}
pub fn dbc_pool(cfg: &Pubkey, base: &Pubkey, quote: &Pubkey) -> Pubkey {
    let (hi, lo) = if base > quote { (base, quote) } else { (quote, base) };
    pda(&[b"pool", cfg.as_ref(), hi.as_ref(), lo.as_ref()], &DBC_ID)
}
pub fn dbc_vault(mint: &Pubkey, pool: &Pubkey) -> Pubkey {
    pda(&[b"token_vault", mint.as_ref(), pool.as_ref()], &DBC_ID)
}

// ------------------------------------------------------------------------------- DBC config (script)

pub fn load_script_config() -> serde_json::Value {
    let p = format!("{}/../../scripts/chain/dbc-config.json", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(p).expect("run scripts/chain/dbc-config.py")).unwrap()
}

pub fn dbc_params(j: &serde_json::Value, mode: &str) -> dt::ConfigParameters {
    let pool = &j["pool"];
    let m = &j["modes"][mode];
    let u8f = |k: &str| pool[k].as_u64().unwrap() as u8;
    let fee_numerator = pool["base_fee_bps"].as_u64().unwrap() * 100_000; // bps -> 1e9 denominator
    let curve: Vec<dt::LiquidityDistributionParameters> = m["curve"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| dt::LiquidityDistributionParameters {
            sqrt_price: c["sqrt_price"].as_str().unwrap().parse().unwrap(),
            liquidity: c["liquidity"].as_str().unwrap().parse().unwrap(),
        })
        .collect();
    assert_eq!(curve.len(), 16);
    dt::ConfigParameters {
        pool_fees: dt::PoolFeeParameters {
            base_fee: dt::BaseFeeParameters {
                cliff_fee_numerator: fee_numerator,
                first_factor: 0,
                second_factor: 0,
                third_factor: 0,
                base_fee_mode: u8f("base_fee_mode"),
            },
            dynamic_fee: None,
        },
        collect_fee_mode: u8f("collect_fee_mode"),
        migration_option: u8f("migration_option"),
        activation_type: u8f("activation_type"),
        token_type: u8f("token_type"),
        token_decimal: u8f("token_decimal"),
        partner_liquidity_percentage: u8f("partner_liquidity_percentage"),
        partner_permanent_locked_liquidity_percentage: u8f("partner_permanent_locked_liquidity_percentage"),
        creator_liquidity_percentage: u8f("creator_liquidity_percentage"),
        creator_permanent_locked_liquidity_percentage: u8f("creator_permanent_locked_liquidity_percentage"),
        migration_quote_threshold: m["migration_quote_threshold"].as_u64().unwrap(),
        sqrt_start_price: m["sqrt_start_price"].as_str().unwrap().parse().unwrap(),
        locked_vesting: dt::LockedVestingParams {
            amount_per_period: 0,
            cliff_duration_from_migration_time: 0,
            frequency: 0,
            number_of_period: 0,
            cliff_unlock_amount: 0,
        },
        migration_fee_option: u8f("migration_fee_option"),
        token_supply: None,
        creator_trading_fee_percentage: u8f("creator_trading_fee_percentage"),
        token_update_authority: u8f("token_update_authority"),
        migration_fee: dt::MigrationFee {
            fee_percentage: pool["migration_fee"]["fee_percentage"].as_u64().unwrap() as u8,
            creator_fee_percentage: pool["migration_fee"]["creator_fee_percentage"].as_u64().unwrap() as u8,
        },
        migrated_pool_fee: dt::MigratedPoolFee { collect_fee_mode: 0, dynamic_fee: 0, pool_fee_bps: 0 },
        pool_creation_fee: 0,
        partner_liquidity_vesting_info: zero_vesting(),
        creator_liquidity_vesting_info: zero_vesting(),
        migrated_pool_base_fee_mode: 0,
        migrated_pool_market_cap_fee_scheduler_params: dt::MigratedPoolMarketCapFeeSchedulerParams {
            number_of_period: 0,
            sqrt_price_step_bps: 0,
            scheduler_expiration_duration: 0,
            reduction_factor: 0,
        },
        enable_first_swap_with_min_fee: false,
        compounding_fee_bps: 0,
        padding: [0; 2],
        curve,
    }
}
pub fn zero_vesting() -> dt::LiquidityVestingInfoParams {
    dt::LiquidityVestingInfoParams {
        vesting_percentage: 0,
        bps_per_period: 0,
        number_of_periods: 0,
        cliff_duration_from_migration_time: 0,
        frequency: 0,
    }
}

pub fn create_dbc_config(env: &mut Env, params: dt::ConfigParameters, quote_mint: Pubkey) -> TxResult {
    let cfg = Keypair::new();
    let payer = env.payer.pubkey();
    let r = env.send(
        &[ix(
            DBC_ID,
            da::CreateConfig {
                config: cfg.pubkey(),
                fee_claimer: fee_claimer(),
                leftover_receiver: payer,
                quote_mint,
                payer,
                system_program: SYS,
                event_authority: dbc_event_authority(),
                program: DBC_ID,
            },
            dargs::CreateConfig { config_parameters: params },
        )],
        &[&cfg],
    );
    LAST_CFG.with(|c| *c.borrow_mut() = cfg.pubkey());
    r
}
thread_local! { static LAST_CFG: std::cell::RefCell<Pubkey> = std::cell::RefCell::new(Pubkey::default()); }
/// The config account the last `create_dbc_config` created.
pub fn last_cfg() -> Pubkey {
    LAST_CFG.with(|c| *c.borrow())
}

// ------------------------------------------------------------------------------------------ fixture

pub struct T {
    pub env: Env,
    pub admin: Keypair,
    pub screener: Keypair,
    pub keeper: Keypair,
    pub creator: Keypair,
    pub pts: Pubkey,
    pub dbc_cfg: [Pubkey; 2],
}

#[derive(Clone, Copy)]
pub struct CoinK {
    pub base: Pubkey,
    pub coin: Pubkey,
    pub quote: Pubkey,
    pub dbc_cfg: Pubkey,
    pub pool: Pubkey,
    pub holder_fund: Pubkey,
}

pub fn params(t_screener: Pubkey, keeper: Pubkey, dbc_cfg: [Pubkey; 2], pts: Pubkey) -> ConfigParams {
    ConfigParams {
        screening_key: t_screener,
        keeper,
        dbc_config: dbc_cfg,
        quote_mint: [pts, NATIVE_MINT],
        ladder: DEFAULT_LADDER,
        voter_level: 2,
        proposer_level: 4,
        min_vote_quorum: 20_000 * TOK,
        min_vote_secs: 60,
        max_vote_secs: 7 * DAY,
        max_screening_ttl: DAY,
        blocking_risk_mask: u32::MAX,
    }
}

/// onair_core initialize (real calls / proof IDs) and register_creator for `creator`. Gives core's points mint.
pub fn core_init_and_register(env: &mut Env, admin: &Keypair, creator: &Keypair) -> Pubkey {
    use onair_core::{accounts as oa, instruction as oi};
    let core = ONAIR_CORE_ID;
    let config = pda(&[b"config"], &core);
    let pts = pda(&[b"pts_mint"], &core);
    // initialize is gated on the program's upgrade authority: make `admin` it (the ProgramData litesvm wrote).
    let loader = solana_pubkey::pubkey!("BPFLoaderUpgradeab1e11111111111111111111111");
    let pd = pda(&[core.as_ref()], &loader);
    let mut pda_acc = env.svm.get_account(&pd).expect("core programdata");
    pda_acc.data[12] = 1;
    pda_acc.data[13..45].copy_from_slice(admin.pubkey().as_ref());
    env.svm.set_account(pd, pda_acc).unwrap();
    env.ok(
        &[ix(
            core,
            oa::Initialize {
                admin: admin.pubkey(),
                config,
                mint_auth: pda(&[b"mint_auth"], &core),
                pts_mint: pts,
                token_program: TOKEN,
                system_program: SYS,
                program: core,
                program_data: pda(&[core.as_ref()], &solana_pubkey::pubkey!("BPFLoaderUpgradeab1e11111111111111111111111")),
            },
            oi::Initialize { calls_program: onair_calls::ID, proof_program: onair_proof::ID, exposure_cap_bps: 8000 },
        )],
        &[admin],
    );
    let feed = Keypair::new().pubkey();
    env.ok(
        &[ix(
            core,
            oa::RegisterCreator {
                authority: creator.pubkey(),
                config,
                creator: pda(&[b"creator", creator.pubkey().as_ref()], &core),
                feed_key_claim: pda(&[b"feed_key", feed.as_ref()], &core),
                system_program: SYS,
            },
            oi::RegisterCreator { feed_key: feed },
        )],
        &[creator],
    );
    pts
}

pub fn setup() -> T {
    setup_with(&[])
}

/// setup() with extra programs from target/deploy loaded as well.
pub fn setup_with(extra: &[(&str, Pubkey)]) -> T {
    let mut programs = vec![("onair_coins", COINS), ("dynamic_bonding_curve", DBC_ID), ("onair_core", ONAIR_CORE_ID)];
    programs.extend_from_slice(extra);
    let mut env = Env::new(&programs);
    let admin = env.funded();
    let creator = env.funded();
    // onair_core for real: its points mint is the Play quote, and the creator registers through it.
    let pts = core_init_and_register(&mut env, &admin, &creator);
    setup_coins(env, admin, creator, pts)
}

/// DBC configs from the script (Play quote = `pts`, Real quote = wrapped SOL) and onair_coins
/// init_config on an env whose onair_core is initialized and where `creator` is registered.
pub fn setup_coins(env: Env, admin: Keypair, creator: Keypair, pts: Pubkey) -> T {
    setup_coins_fee(env, admin, creator, pts, 0)
}

/// Like setup_coins, with `creation_fee` lamports of DBC pool-creation fee on both configs.
pub fn setup_coins_fee(env: Env, admin: Keypair, creator: Keypair, pts: Pubkey, creation_fee: u64) -> T {
    let (mut env, screener, keeper, dbc_cfg) = prepare_coins_fee(env, pts, creation_fee);
    set_program_upgrade_authority(&mut env.svm, &COINS, &admin.pubkey());
    let m = env.ok(&[init_config_ix(&admin.pubkey(), params(screener.pubkey(), keeper.pubkey(), dbc_cfg, pts), dbc_cfg)], &[&admin]);
    assert_eq!(events::<onair_coins::CoinsConfigSet>(&m.logs).len(), 1);
    let prof: onair_core::Creator = env.fetch(&pda(&[b"creator", creator.pubkey().as_ref()], &ONAIR_CORE_ID));
    assert_eq!(prof.authority, creator.pubkey());
    T { env, admin, screener, keeper, creator, pts, dbc_cfg }
}

/// Everything before onair_coins init_config: screener and keeper keys and the two DBC configs.
pub fn prepare_coins(env: Env, pts: Pubkey) -> (Env, Keypair, Keypair, [Pubkey; 2]) {
    prepare_coins_fee(env, pts, 0)
}

pub fn prepare_coins_fee(mut env: Env, pts: Pubkey, creation_fee: u64) -> (Env, Keypair, Keypair, [Pubkey; 2]) {
    let screener = env.funded();
    let keeper = env.funded();
    let j = load_script_config();
    let mut pp = dbc_params(&j, "play");
    pp.pool_creation_fee = creation_fee;
    let r = create_dbc_config(&mut env, pp, pts);
    let play = LAST_CFG.with(|c| *c.borrow());
    r.map_err(|e| e.meta.logs.join("\n")).expect("DBC accepts the Play config from the script");
    let mut rp = dbc_params(&j, "real");
    rp.pool_creation_fee = creation_fee;
    let r = create_dbc_config(&mut env, rp, NATIVE_MINT);
    let real = LAST_CFG.with(|c| *c.borrow());
    r.map_err(|e| e.meta.logs.join("\n")).expect("DBC accepts the Real config from the script");
    let dbc_cfg = [play, real];
    (env, screener, keeper, dbc_cfg)
}

impl T {
    pub fn attest(&mut self, base: &Pubkey, creator: &Pubkey, approved: bool, mh: [u8; 32], ttl: i64) -> TxResult {
        let screener = self.screener.insecure_clone();
        self.attest_as(&screener, base, creator, approved, mh, ttl)
    }
    pub fn attest_as(&mut self, who: &Keypair, base: &Pubkey, creator: &Pubkey, approved: bool, mh: [u8; 32], ttl: i64) -> TxResult {
        self.env.send(
            &[ix(
                COINS,
                ca::AttestScreening {
                    config: config_pda(),
                    screening: pda(&[seeds::SCREENING, base.as_ref()], &COINS),
                    screener: who.pubkey(),
                    system_program: SYS,
                },
                ci::AttestScreening {
                    base_mint: *base,
                    creator: *creator,
                    approved,
                    risk_flags: if approved { 0 } else { 0b101 },
                    meta_hash: mh,
                    rationale_hash: h("screening rationale"),
                    ttl_secs: ttl,
                    content_hash: h("screened content"),
                },
            )],
            &[who],
        )
    }

    pub fn keys(&self, base: &Pubkey, mode: u8) -> CoinK {
        let quote = if mode == 0 { self.pts } else { NATIVE_MINT };
        let dbc_cfg = self.dbc_cfg[mode as usize];
        let coin = pda(&[seeds::COIN, base.as_ref()], &COINS);
        CoinK {
            base: *base,
            coin,
            quote,
            dbc_cfg,
            pool: dbc_pool(&dbc_cfg, base, &quote),
            holder_fund: pda(&[seeds::HOLDER_FUND, coin.as_ref()], &COINS),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn register_ix(&self, creator: &Pubkey, k: &CoinK, mode: u8, name: &str, sym: &str, uri: &str) -> Instruction {
        self.register_ix_with(creator, k, mode, name, sym, uri, h("screened content"))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn register_ix_with(&self, creator: &Pubkey, k: &CoinK, mode: u8, name: &str, sym: &str, uri: &str, content_hash: [u8; 32]) -> Instruction {
        ix(
            COINS,
            ca::RegisterCoin {
                config: config_pda(),
                screening: pda(&[seeds::SCREENING, k.base.as_ref()], &COINS),
                creator: *creator,
                creator_profile: pda(&[b"creator", creator.as_ref()], &ONAIR_CORE_ID),
                base_mint: k.base,
                quote_mint: k.quote,
                coin: k.coin,
                holder_fund: k.holder_fund,
                dbc_config: k.dbc_cfg,
                pool_authority: POOL_AUTH,
                pool: k.pool,
                base_vault: dbc_vault(&k.base, &k.pool),
                quote_vault: dbc_vault(&k.quote, &k.pool),
                quote_token_program: TOKEN,
                base_token_program: TOKEN_2022,
                system_program: SYS,
                dbc_event_authority: dbc_event_authority(),
                dbc_program: DBC_ID,
            },
            ci::RegisterCoin { mode, name: name.into(), symbol: sym.into(), uri: uri.into(), content_hash },
        )
    }

    /// Screen and register a coin, giving its keys and the register CU.
    pub fn launch(&mut self, mode: u8, name: &str, sym: &str) -> (CoinK, u64) {
        let mint = Keypair::new();
        let uri = format!("https://onair.example/coins/{sym}.json");
        let creator = self.creator.insecure_clone();
        self.attest(&mint.pubkey(), &creator.pubkey(), true, meta_hash(name, sym, &uri), 3_600).unwrap();
        let k = self.keys(&mint.pubkey(), mode);
        let m = self.env.ok(&[cu(400_000), self.register_ix(&creator.pubkey(), &k, mode, name, sym, &uri)], &[&creator, &mint]);
        (k, m.compute_units_consumed)
    }

    pub fn quote_account(&mut self, k: &CoinK, owner: &Pubkey, amount: u64) -> Pubkey {
        self.env.token_account(&k.quote, owner, amount)
    }

    pub fn base_ata(&mut self, k: &CoinK, owner: &Pubkey) -> Pubkey {
        let a = ata(owner, &k.base, &TOKEN_2022);
        if !self.env.exists(&a) {
            let payer = self.env.payer.pubkey();
            self.env.ok(&[create_ata_ix(&payer, owner, &k.base, &TOKEN_2022)], &[]);
        }
        a
    }

    pub fn swap_ix(&self, k: &CoinK, user: &Pubkey, input: Pubkey, output: Pubkey, amount_in: u64) -> Instruction {
        ix(
            DBC_ID,
            da::Swap {
                pool_authority: POOL_AUTH,
                config: k.dbc_cfg,
                pool: k.pool,
                input_token_account: input,
                output_token_account: output,
                base_vault: dbc_vault(&k.base, &k.pool),
                quote_vault: dbc_vault(&k.quote, &k.pool),
                base_mint: k.base,
                quote_mint: k.quote,
                payer: *user,
                token_base_program: TOKEN_2022,
                token_quote_program: TOKEN,
                referral_token_account: None,
                event_authority: dbc_event_authority(),
                program: DBC_ID,
            },
            dargs::Swap { params: dt::SwapParameters { amount_in, minimum_amount_out: 0 } },
        )
    }

    /// Buys on DBC with `quote_in`, giving (user's base account, tokens received).
    pub fn buy(&mut self, k: &CoinK, user: &Keypair, quote_in: u64) -> (Pubkey, u64) {
        let q = self.quote_account(k, &user.pubkey(), quote_in);
        let b = self.base_ata(k, &user.pubkey());
        let before = self.env.balance(&b);
        let ixx = self.swap_ix(k, &user.pubkey(), q, b, quote_in);
        self.env.ok(&[cu(400_000), ixx], &[user]);
        (b, self.env.balance(&b) - before)
    }

    /// Buys with DBC swap2 in partial-fill mode: fills up to the graduation price and leaves the
    /// rest of the quote with the buyer. Gives (tokens received, quote spent).
    pub fn buy_to_graduation(&mut self, k: &CoinK, user: &Keypair, quote_in: u64) -> (u64, u64) {
        let q = self.quote_account(k, &user.pubkey(), quote_in);
        let b = self.base_ata(k, &user.pubkey());
        let before = self.env.balance(&b);
        let mut ixx = self.swap_ix(k, &user.pubkey(), q, b, quote_in);
        ixx.data = dargs::Swap2 { params: dt::SwapParameters2 { amount_0: quote_in, amount_1: 0, swap_mode: 1 } }.data();
        self.env.ok(&[cu(400_000), ixx], &[user]);
        (self.env.balance(&b) - before, quote_in - self.env.balance(&q))
    }

    pub fn sell(&mut self, k: &CoinK, user: &Keypair, base_in: u64) -> u64 {
        let q = self.quote_account(k, &user.pubkey(), 0);
        let b = ata(&user.pubkey(), &k.base, &TOKEN_2022);
        let ixx = self.swap_ix(k, &user.pubkey(), b, q, base_in);
        self.env.ok(&[cu(400_000), ixx], &[user]);
        self.env.balance(&q)
    }

    /// Sets a Token-2022 account's balance directly (only for exact ladder boundary checks).
    pub fn set_base_balance(&mut self, acct: &Pubkey, amount: u64) {
        let mut a = self.env.account(acct).unwrap();
        a.data[64..72].copy_from_slice(&amount.to_le_bytes());
        self.env.svm.set_account(*acct, a).unwrap();
    }

    pub fn level(&mut self, k: &CoinK, holder: &Pubkey, min: u8, locks: &[Pubkey]) -> TxResult {
        let extra = locks.iter().map(|l| AccountMeta::new_readonly(*l, false)).collect();
        self.env.send(
            &[ix_with(
                COINS,
                ca::HolderLevel { coin: k.coin, holder: *holder, holder_token: ata(holder, &k.base, &TOKEN_2022) },
                ci::AssertHolderLevel { min_level: min },
                extra,
            )],
            &[],
        )
    }

    pub fn vote_pda(&self, k: &CoinK, id: u64) -> Pubkey {
        pda(&[seeds::VOTE, k.coin.as_ref(), &id.to_le_bytes()], &COINS)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_vote(
        &mut self,
        k: &CoinK,
        proposer: &Keypair,
        act: u8,
        target: Pubkey,
        amount: u64,
        param: u64,
        secs: i64,
        proposer_token: Option<Pubkey>,
    ) -> Result<Pubkey, litesvm::types::FailedTransactionMetadata> {
        let fund = if act == action::RELEASE_MILESTONE { Some(target) } else { None };
        self.create_vote_with(k, proposer, act, target, amount, param, secs, proposer_token, fund)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_vote_with(
        &mut self,
        k: &CoinK,
        proposer: &Keypair,
        act: u8,
        target: Pubkey,
        amount: u64,
        param: u64,
        secs: i64,
        proposer_token: Option<Pubkey>,
        fund: Option<Pubkey>,
    ) -> Result<Pubkey, litesvm::types::FailedTransactionMetadata> {
        let id = self.env.fetch::<Coin>(&k.coin).next_vote;
        let vote = self.vote_pda(k, id);
        self.env
            .send(
                &[ix(
                    COINS,
                    ca::CreateVote {
                        config: config_pda(),
                        coin: k.coin,
                        vote,
                        escrow: pda(&[seeds::VOTE_ESCROW, vote.as_ref()], &COINS),
                        base_mint: k.base,
                        base_vault: dbc_vault(&k.base, &k.pool),
                        damm_vault: self.damm_vault_of(k),
                        fund,
                        proposer_token,
                        proposer: proposer.pubkey(),
                        base_token_program: TOKEN_2022,
                        system_program: SYS,
                    },
                    ci::CreateVote {
                        vote_action: act,
                        target,
                        amount,
                        param,
                        question_hash: h("Which challenge next?"),
                        duration_secs: secs,
                    },
                )],
                &[proposer],
            )
            .map(|_| vote)
    }

    pub fn cast(&mut self, k: &CoinK, vote: &Pubkey, voter: &Keypair, option: u8, amount: u64) -> TxResult {
        self.env.send(
            &[ix(
                COINS,
                ca::CastVote {
                    config: config_pda(),
                    coin: k.coin,
                    vote: *vote,
                    escrow: pda(&[seeds::VOTE_ESCROW, vote.as_ref()], &COINS),
                    lock: lock_pda(vote, &voter.pubkey()),
                    voter_token: ata(&voter.pubkey(), &k.base, &TOKEN_2022),
                    base_mint: k.base,
                    voter: voter.pubkey(),
                    base_token_program: TOKEN_2022,
                    system_program: SYS,
                },
                ci::CastVote { option, amount },
            )],
            &[voter],
        )
    }

    pub fn unlock(&mut self, k: &CoinK, vote: &Pubkey, voter: &Keypair) -> TxResult {
        self.env.send(
            &[ix(
                COINS,
                ca::Unlock {
                    vote: *vote,
                    escrow: pda(&[seeds::VOTE_ESCROW, vote.as_ref()], &COINS),
                    lock: lock_pda(vote, &voter.pubkey()),
                    voter_token: ata(&voter.pubkey(), &k.base, &TOKEN_2022),
                    base_mint: k.base,
                    voter: voter.pubkey(),
                    base_token_program: TOKEN_2022,
                },
                ci::Unlock {},
            )],
            &[voter],
        )
    }

    pub fn execute(&mut self, vote: &Pubkey) -> TxResult {
        let coin_key = self.env.fetch::<Vote>(vote).coin;
        let coin: Coin = self.env.fetch(&coin_key);
        let damm = if coin.damm_base_vault == Pubkey::default() { None } else { Some(coin.damm_base_vault) };
        self.env.send(
            &[ix(
                COINS,
                ca::ExecuteVote {
                    config: config_pda(),
                    coin: coin_key,
                    vote: *vote,
                    base_mint: coin.base_mint,
                    base_vault: dbc_vault(&coin.base_mint, &coin.pool),
                    damm_vault: damm,
                },
                ci::ExecuteVote {},
            )],
            &[],
        )
    }

    /// The coin's bound DAMM base vault, if any (passed to every instruction that counts circulating supply).
    pub fn damm_vault_of(&self, k: &CoinK) -> Option<Pubkey> {
        let c: Coin = self.env.fetch(&k.coin);
        if c.damm_base_vault == Pubkey::default() { None } else { Some(c.damm_base_vault) }
    }

    pub fn fund_pda(&self, k: &CoinK, id: u64) -> Pubkey {
        pda(&[seeds::FUND, k.coin.as_ref(), &id.to_le_bytes()], &COINS)
    }

    pub fn create_fund(&mut self, k: &CoinK, who: &Keypair, goal: u64, deadline: i64, ms: Vec<u16>) -> Result<Pubkey, litesvm::types::FailedTransactionMetadata> {
        let id = self.env.fetch::<Coin>(&k.coin).next_fund;
        let fund = self.fund_pda(k, id);
        self.env
            .send(
                &[ix(
                    COINS,
                    ca::CreateFund {
                        coin: k.coin,
                        fund,
                        vault: pda(&[seeds::FUND_VAULT, fund.as_ref()], &COINS),
                        quote_mint: k.quote,
                        creator: who.pubkey(),
                        quote_token_program: TOKEN,
                        system_program: SYS,
                    },
                    ci::CreateFund { goal, deadline, milestones_bps: ms, title_hash: h("New capture rig") },
                )],
                &[who],
            )
            .map(|_| fund)
    }

    pub fn contribute(&mut self, k: &CoinK, fund: &Pubkey, backer: &Keypair, source: Pubkey, amount: u64) -> TxResult {
        self.env.send(
            &[ix(
                COINS,
                ca::Contribute {
                    fund: *fund,
                    vault: pda(&[seeds::FUND_VAULT, fund.as_ref()], &COINS),
                    contribution: contrib_pda(fund, &backer.pubkey()),
                    source,
                    quote_mint: k.quote,
                    backer: backer.pubkey(),
                    quote_token_program: TOKEN,
                    system_program: SYS,
                },
                ci::Contribute { amount },
            )],
            &[backer],
        )
    }

    pub fn release(&mut self, k: &CoinK, fund: &Pubkey, vote: &Pubkey, creator_token: Pubkey) -> TxResult {
        self.env.send(
            &[ix(
                COINS,
                ca::ReleaseMilestone {
                    fund: *fund,
                    vault: pda(&[seeds::FUND_VAULT, fund.as_ref()], &COINS),
                    vote: *vote,
                    creator_token,
                    quote_mint: k.quote,
                    quote_token_program: TOKEN,
                },
                ci::ReleaseMilestone {},
            )],
            &[],
        )
    }

    pub fn refund(&mut self, k: &CoinK, fund: &Pubkey, backer: &Keypair, backer_token: Pubkey) -> TxResult {
        self.env.send(
            &[ix(
                COINS,
                ca::Refund {
                    fund: *fund,
                    vault: pda(&[seeds::FUND_VAULT, fund.as_ref()], &COINS),
                    contribution: contrib_pda(fund, &backer.pubkey()),
                    backer_token,
                    quote_mint: k.quote,
                    backer: backer.pubkey(),
                    quote_token_program: TOKEN,
                },
                ci::Refund {},
            )],
            &[backer],
        )
    }

    pub fn deposit_fees(&mut self, k: &CoinK, who: &Keypair, source: Pubkey, amount: u64) -> TxResult {
        self.env.send(
            &[ix(
                COINS,
                ca::DepositHolderFees {
                    coin: k.coin,
                    holder_fund: k.holder_fund,
                    source,
                    quote_mint: k.quote,
                    depositor: who.pubkey(),
                    quote_token_program: TOKEN,
                },
                ci::DepositHolderFees { amount },
            )],
            &[who],
        )
    }

    pub fn claim_fees(&mut self, k: &CoinK) -> TxResult {
        let payer = self.env.payer.pubkey();
        self.env.send(
            &[
                cu(400_000),
                ix(
                    COINS,
                    ca::ClaimPoolFees {
                        config: config_pda(),
                        coin: k.coin,
                        fee_claimer: fee_claimer(),
                        pool_authority: POOL_AUTH,
                        dbc_config: k.dbc_cfg,
                        pool: k.pool,
                        holder_base: pda(&[seeds::HOLDER_BASE, k.coin.as_ref()], &COINS),
                        holder_fund: k.holder_fund,
                        base_vault: dbc_vault(&k.base, &k.pool),
                        quote_vault: dbc_vault(&k.quote, &k.pool),
                        base_mint: k.base,
                        quote_mint: k.quote,
                        base_token_program: TOKEN_2022,
                        quote_token_program: TOKEN,
                        dbc_event_authority: dbc_event_authority(),
                        dbc_program: DBC_ID,
                        payer,
                        system_program: SYS,
                    },
                    ci::ClaimPoolFees { max_base: u64::MAX, max_quote: u64::MAX },
                ),
            ],
            &[],
        )
    }

    /// Rewrites the Coin account (tests only: sets counters the program only moves through real DBC flows).
    pub fn set_coin(&mut self, k: &CoinK, f: impl FnOnce(&mut Coin)) {
        let mut c: Coin = self.env.fetch(&k.coin);
        f(&mut c);
        let space = self.env.account(&k.coin).unwrap().data.len();
        self.env.put_anchor(k.coin, COINS, &c, space);
    }

    /// Makes `circ` base units of the mint "circulating" for vote floors: the DBC pool vault holds the rest.
    pub fn set_circulating(&mut self, k: &CoinK, circ: u64) {
        let supply = self.env.supply(&k.base);
        let vault = dbc_vault(&k.base, &k.pool);
        self.set_base_balance(&vault, supply - circ);
    }

    pub fn payee_pda(&self, k: &CoinK, destination: &Pubkey) -> Pubkey {
        let owner = Pubkey::new_from_array(self.env.account(destination).unwrap().data[32..64].try_into().unwrap());
        pda(&[seeds::PAYEE, k.coin.as_ref(), owner.as_ref()], &COINS)
    }

    pub fn spend(&mut self, k: &CoinK, vote: &Pubkey, destination: Pubkey) -> TxResult {
        let payee_approval = self.payee_pda(k, &destination);
        let payer = self.env.payer.pubkey();
        self.env.send(
            &[ix(
                COINS,
                ca::FundSpend {
                    coin: k.coin,
                    vote: *vote,
                    holder_fund: k.holder_fund,
                    destination,
                    quote_mint: k.quote,
                    quote_token_program: TOKEN,
                    payee_approval,
                    payer,
                    system_program: SYS,
                },
                ci::FundSpend {},
            )],
            &[],
        )
    }

    pub fn base_spend(&mut self, k: &CoinK, vote: &Pubkey, destination: Pubkey) -> TxResult {
        let payee_approval = self.payee_pda(k, &destination);
        let payer = self.env.payer.pubkey();
        self.env.send(
            &[ix(
                COINS,
                ca::HolderBaseSpend {
                    coin: k.coin,
                    vote: *vote,
                    holder_base: pda(&[seeds::HOLDER_BASE, k.coin.as_ref()], &COINS),
                    destination,
                    base_mint: k.base,
                    base_token_program: TOKEN_2022,
                    payee_approval,
                    payer,
                    system_program: SYS,
                },
                ci::HolderBaseSpend {},
            )],
            &[],
        )
    }

    /// Stakes `amount` of the vetoer's base tokens against a passed spend vote.
    pub fn veto_amount(&mut self, k: &CoinK, vote: &Pubkey, vetoer: &Keypair, amount: u64) -> TxResult {
        self.env.send(
            &[ix(
                COINS,
                ca::VetoVote {
                    config: config_pda(),
                    coin: k.coin,
                    vote: *vote,
                    escrow: pda(&[seeds::VOTE_ESCROW, vote.as_ref()], &COINS),
                    stake: veto_pda(vote, &vetoer.pubkey()),
                    vetoer_token: ata(&vetoer.pubkey(), &k.base, &TOKEN_2022),
                    base_mint: k.base,
                    base_vault: dbc_vault(&k.base, &k.pool),
                    damm_vault: self.damm_vault_of(k),
                    vetoer: vetoer.pubkey(),
                    base_token_program: TOKEN_2022,
                    system_program: SYS,
                },
                ci::VetoVote { amount },
            )],
            &[vetoer],
        )
    }

    /// Stakes the vetoer's whole base balance.
    pub fn veto(&mut self, k: &CoinK, vote: &Pubkey, vetoer: &Keypair) -> TxResult {
        let amount = self.env.balance(&ata(&vetoer.pubkey(), &k.base, &TOKEN_2022));
        self.veto_amount(k, vote, vetoer, amount)
    }

    pub fn release_veto(&mut self, k: &CoinK, vote: &Pubkey, vetoer: &Keypair) -> TxResult {
        self.env.send(
            &[ix(
                COINS,
                ca::ReleaseVeto {
                    vote: *vote,
                    escrow: pda(&[seeds::VOTE_ESCROW, vote.as_ref()], &COINS),
                    stake: veto_pda(vote, &vetoer.pubkey()),
                    vetoer_token: ata(&vetoer.pubkey(), &k.base, &TOKEN_2022),
                    base_mint: k.base,
                    vetoer: vetoer.pubkey(),
                    base_token_program: TOKEN_2022,
                },
                ci::ReleaseVeto {},
            )],
            &[vetoer],
        )
    }

    pub fn vote_milestone(&mut self, fund: &Pubkey, backer: &Keypair, approve: bool) -> TxResult {
        self.env.send(
            &[ix(
                COINS,
                ca::VoteMilestone { fund: *fund, contribution: contrib_pda(fund, &backer.pubkey()), backer: backer.pubkey() },
                ci::VoteMilestone { approve },
            )],
            &[backer],
        )
    }
}

pub fn veto_pda(vote: &Pubkey, vetoer: &Pubkey) -> Pubkey {
    pda(&[seeds::VETO, vote.as_ref(), vetoer.as_ref()], &COINS)
}
pub fn lock_pda(vote: &Pubkey, voter: &Pubkey) -> Pubkey {
    pda(&[seeds::LOCK, vote.as_ref(), voter.as_ref()], &COINS)
}
pub fn contrib_pda(fund: &Pubkey, backer: &Pubkey) -> Pubkey {
    pda(&[seeds::CONTRIB, fund.as_ref(), backer.as_ref()], &COINS)
}
