//! onair_coins LiteSVM tests against the real Meteora DBC program (built from source at a pinned
//! commit): DBC configs from scripts/chain/dbc-config.json, screening-gated pool registration by CPI,
//! buys and sells priced against onair_math's curve, holder levels, lock-to-vote with clock warps,
//! creator funds with milestones and refunds, and the holder fund (fees in, voted spends out).
//!
//! Build first: scripts/chain/docker.sh './scripts/chain/build.sh onair_coins'
//!              scripts/chain/docker.sh './scripts/chain/build-test-programs.sh dbc'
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

const COINS: Pubkey = onair_coins::ID;
const SYS: Pubkey = anchor_lang::system_program::ID;
const ATA_ID: Pubkey = solana_pubkey::pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const CB_ID: Pubkey = solana_pubkey::pubkey!("ComputeBudget111111111111111111111111111111");
const POOL_AUTH: Pubkey = onair_coins::DBC_POOL_AUTHORITY;
const PTS: u64 = 1_000_000; // one point
const TOK: u64 = 1_000_000; // one coin token
const SOL: u64 = 1_000_000_000;
const DAY: i64 = 86_400;

fn e(v: CoinsError) -> u32 {
    v.into()
}
fn h(tag: &str) -> [u8; 32] {
    sha256(tag.as_bytes())
}
fn cu(limit: u32) -> Instruction {
    let mut data = vec![2u8];
    data.extend_from_slice(&limit.to_le_bytes());
    Instruction { program_id: CB_ID, accounts: vec![], data }
}
fn ata(owner: &Pubkey, mint: &Pubkey, prog: &Pubkey) -> Pubkey {
    pda(&[owner.as_ref(), prog.as_ref(), mint.as_ref()], &ATA_ID)
}
fn create_ata_ix(payer: &Pubkey, owner: &Pubkey, mint: &Pubkey, prog: &Pubkey) -> Instruction {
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
fn config_pda() -> Pubkey {
    pda(&[seeds::CONFIG], &COINS)
}
fn fee_claimer() -> Pubkey {
    pda(&[seeds::FEE_CLAIMER], &COINS)
}
fn dbc_event_authority() -> Pubkey {
    pda(&[b"__event_authority"], &DBC_ID)
}
fn dbc_pool(cfg: &Pubkey, base: &Pubkey, quote: &Pubkey) -> Pubkey {
    let (hi, lo) = if base > quote { (base, quote) } else { (quote, base) };
    pda(&[b"pool", cfg.as_ref(), hi.as_ref(), lo.as_ref()], &DBC_ID)
}
fn dbc_vault(mint: &Pubkey, pool: &Pubkey) -> Pubkey {
    pda(&[b"token_vault", mint.as_ref(), pool.as_ref()], &DBC_ID)
}

// ------------------------------------------------------------------------------- DBC config (script)

fn load_script_config() -> serde_json::Value {
    let p = format!("{}/../../scripts/chain/dbc-config.json", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(p).expect("run scripts/chain/dbc-config.py")).unwrap()
}

fn dbc_params(j: &serde_json::Value, mode: &str) -> dt::ConfigParameters {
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
fn zero_vesting() -> dt::LiquidityVestingInfoParams {
    dt::LiquidityVestingInfoParams {
        vesting_percentage: 0,
        bps_per_period: 0,
        number_of_periods: 0,
        cliff_duration_from_migration_time: 0,
        frequency: 0,
    }
}

fn create_dbc_config(env: &mut Env, params: dt::ConfigParameters, quote_mint: Pubkey) -> TxResult {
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

// ------------------------------------------------------------------------------------------ fixture

struct T {
    env: Env,
    admin: Keypair,
    screener: Keypair,
    keeper: Keypair,
    creator: Keypair,
    pts: Pubkey,
    dbc_cfg: [Pubkey; 2],
}

#[derive(Clone, Copy)]
struct CoinK {
    base: Pubkey,
    coin: Pubkey,
    quote: Pubkey,
    dbc_cfg: Pubkey,
    pool: Pubkey,
    holder_fund: Pubkey,
}

fn params(t_screener: Pubkey, keeper: Pubkey, dbc_cfg: [Pubkey; 2], pts: Pubkey) -> ConfigParams {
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
    }
}

/// onair_core initialize (real calls / proof IDs) and register_creator for `creator`. Gives core's points mint.
fn core_init_and_register(env: &mut Env, admin: &Keypair, creator: &Keypair) -> Pubkey {
    use onair_core::{accounts as oa, instruction as oi};
    let core = ONAIR_CORE_ID;
    let config = pda(&[b"config"], &core);
    let pts = pda(&[b"pts_mint"], &core);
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
            },
            oi::Initialize { calls_program: onair_calls::ID, proof_program: onair_proof::ID, exposure_cap_bps: 8000 },
        )],
        &[admin],
    );
    env.ok(
        &[ix(
            core,
            oa::RegisterCreator {
                authority: creator.pubkey(),
                config,
                creator: pda(&[b"creator", creator.pubkey().as_ref()], &core),
                system_program: SYS,
            },
            oi::RegisterCreator { feed_key: Keypair::new().pubkey() },
        )],
        &[creator],
    );
    pts
}

fn setup() -> T {
    let mut env = Env::new(&[("onair_coins", COINS), ("dynamic_bonding_curve", DBC_ID), ("onair_core", ONAIR_CORE_ID)]);
    let admin = env.funded();
    let screener = env.funded();
    let keeper = env.funded();
    let creator = env.funded();
    // onair_core for real: its points mint is the Play quote, and the creator registers through it.
    let pts = core_init_and_register(&mut env, &admin, &creator);
    let j = load_script_config();
    let r = create_dbc_config(&mut env, dbc_params(&j, "play"), pts);
    let play = LAST_CFG.with(|c| *c.borrow());
    r.map_err(|e| e.meta.logs.join("\n")).expect("DBC accepts the Play config from the script");
    let r = create_dbc_config(&mut env, dbc_params(&j, "real"), NATIVE_MINT);
    let real = LAST_CFG.with(|c| *c.borrow());
    r.map_err(|e| e.meta.logs.join("\n")).expect("DBC accepts the Real config from the script");
    let dbc_cfg = [play, real];
    let m = env.ok(
        &[ix(
            COINS,
            ca::InitConfig { config: config_pda(), admin: admin.pubkey(), system_program: SYS },
            ci::InitConfig { params: params(screener.pubkey(), keeper.pubkey(), dbc_cfg, pts) },
        )],
        &[&admin],
    );
    assert_eq!(events::<onair_coins::CoinsConfigSet>(&m.logs).len(), 1);
    let prof: onair_core::Creator = env.fetch(&pda(&[b"creator", creator.pubkey().as_ref()], &ONAIR_CORE_ID));
    assert_eq!(prof.authority, creator.pubkey());
    T { env, admin, screener, keeper, creator, pts, dbc_cfg }
}

impl T {
    fn attest(&mut self, base: &Pubkey, creator: &Pubkey, approved: bool, mh: [u8; 32], ttl: i64) -> TxResult {
        let screener = self.screener.insecure_clone();
        self.attest_as(&screener, base, creator, approved, mh, ttl)
    }
    fn attest_as(&mut self, who: &Keypair, base: &Pubkey, creator: &Pubkey, approved: bool, mh: [u8; 32], ttl: i64) -> TxResult {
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
                },
            )],
            &[who],
        )
    }

    fn keys(&self, base: &Pubkey, mode: u8) -> CoinK {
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
    fn register_ix(&self, creator: &Pubkey, k: &CoinK, mode: u8, name: &str, sym: &str, uri: &str) -> Instruction {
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
            ci::RegisterCoin { mode, name: name.into(), symbol: sym.into(), uri: uri.into() },
        )
    }

    /// Screen and register a coin, giving its keys and the register CU.
    fn launch(&mut self, mode: u8, name: &str, sym: &str) -> (CoinK, u64) {
        let mint = Keypair::new();
        let uri = format!("https://onair.example/coins/{sym}.json");
        let creator = self.creator.insecure_clone();
        self.attest(&mint.pubkey(), &creator.pubkey(), true, meta_hash(name, sym, &uri), 3_600).unwrap();
        let k = self.keys(&mint.pubkey(), mode);
        let m = self.env.ok(&[cu(400_000), self.register_ix(&creator.pubkey(), &k, mode, name, sym, &uri)], &[&creator, &mint]);
        (k, m.compute_units_consumed)
    }

    fn quote_account(&mut self, k: &CoinK, owner: &Pubkey, amount: u64) -> Pubkey {
        self.env.token_account(&k.quote, owner, amount)
    }

    fn base_ata(&mut self, k: &CoinK, owner: &Pubkey) -> Pubkey {
        let a = ata(owner, &k.base, &TOKEN_2022);
        if !self.env.exists(&a) {
            let payer = self.env.payer.pubkey();
            self.env.ok(&[create_ata_ix(&payer, owner, &k.base, &TOKEN_2022)], &[]);
        }
        a
    }

    fn swap_ix(&self, k: &CoinK, user: &Pubkey, input: Pubkey, output: Pubkey, amount_in: u64) -> Instruction {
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
    fn buy(&mut self, k: &CoinK, user: &Keypair, quote_in: u64) -> (Pubkey, u64) {
        let q = self.quote_account(k, &user.pubkey(), quote_in);
        let b = self.base_ata(k, &user.pubkey());
        let before = self.env.balance(&b);
        let ixx = self.swap_ix(k, &user.pubkey(), q, b, quote_in);
        self.env.ok(&[cu(400_000), ixx], &[user]);
        (b, self.env.balance(&b) - before)
    }

    /// Buys with DBC swap2 in partial-fill mode: fills up to the graduation price and leaves the
    /// rest of the quote with the buyer. Gives (tokens received, quote spent).
    fn buy_to_graduation(&mut self, k: &CoinK, user: &Keypair, quote_in: u64) -> (u64, u64) {
        let q = self.quote_account(k, &user.pubkey(), quote_in);
        let b = self.base_ata(k, &user.pubkey());
        let before = self.env.balance(&b);
        let mut ixx = self.swap_ix(k, &user.pubkey(), q, b, quote_in);
        ixx.data = dargs::Swap2 { params: dt::SwapParameters2 { amount_0: quote_in, amount_1: 0, swap_mode: 1 } }.data();
        self.env.ok(&[cu(400_000), ixx], &[user]);
        (self.env.balance(&b) - before, quote_in - self.env.balance(&q))
    }

    fn sell(&mut self, k: &CoinK, user: &Keypair, base_in: u64) -> u64 {
        let q = self.quote_account(k, &user.pubkey(), 0);
        let b = ata(&user.pubkey(), &k.base, &TOKEN_2022);
        let ixx = self.swap_ix(k, &user.pubkey(), b, q, base_in);
        self.env.ok(&[cu(400_000), ixx], &[user]);
        self.env.balance(&q)
    }

    /// Sets a Token-2022 account's balance directly (only for exact ladder boundary checks).
    fn set_base_balance(&mut self, acct: &Pubkey, amount: u64) {
        let mut a = self.env.account(acct).unwrap();
        a.data[64..72].copy_from_slice(&amount.to_le_bytes());
        self.env.svm.set_account(*acct, a).unwrap();
    }

    fn level(&mut self, k: &CoinK, holder: &Pubkey, min: u8, locks: &[Pubkey]) -> TxResult {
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

    fn vote_pda(&self, k: &CoinK, id: u64) -> Pubkey {
        pda(&[seeds::VOTE, k.coin.as_ref(), &id.to_le_bytes()], &COINS)
    }

    #[allow(clippy::too_many_arguments)]
    fn create_vote(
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

    fn cast(&mut self, k: &CoinK, vote: &Pubkey, voter: &Keypair, option: u8, amount: u64) -> TxResult {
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

    fn unlock(&mut self, k: &CoinK, vote: &Pubkey, voter: &Keypair) -> TxResult {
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

    fn execute(&mut self, vote: &Pubkey) -> TxResult {
        self.env.send(&[ix(COINS, ca::ExecuteVote { config: config_pda(), vote: *vote }, ci::ExecuteVote {})], &[])
    }

    fn fund_pda(&self, k: &CoinK, id: u64) -> Pubkey {
        pda(&[seeds::FUND, k.coin.as_ref(), &id.to_le_bytes()], &COINS)
    }

    fn create_fund(&mut self, k: &CoinK, who: &Keypair, goal: u64, deadline: i64, ms: Vec<u16>) -> Result<Pubkey, litesvm::types::FailedTransactionMetadata> {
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

    fn contribute(&mut self, k: &CoinK, fund: &Pubkey, backer: &Keypair, source: Pubkey, amount: u64) -> TxResult {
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

    fn release(&mut self, k: &CoinK, fund: &Pubkey, vote: &Pubkey, creator_token: Pubkey) -> TxResult {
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

    fn refund(&mut self, k: &CoinK, fund: &Pubkey, backer: &Keypair, backer_token: Pubkey) -> TxResult {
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

    fn deposit_fees(&mut self, k: &CoinK, who: &Keypair, source: Pubkey, amount: u64) -> TxResult {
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

    fn claim_fees(&mut self, k: &CoinK) -> TxResult {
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

    fn spend(&mut self, k: &CoinK, vote: &Pubkey, destination: Pubkey) -> TxResult {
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
                },
                ci::FundSpend {},
            )],
            &[],
        )
    }
}

fn lock_pda(vote: &Pubkey, voter: &Pubkey) -> Pubkey {
    pda(&[seeds::LOCK, vote.as_ref(), voter.as_ref()], &COINS)
}
fn contrib_pda(fund: &Pubkey, backer: &Pubkey) -> Pubkey {
    pda(&[seeds::CONTRIB, fund.as_ref(), backer.as_ref()], &COINS)
}
/// expect_err for helpers that return something other than the transaction metadata.
fn xerr<V>(r: Result<V, litesvm::types::FailedTransactionMetadata>, code: u32, what: &str) {
    match r {
        Ok(_) => panic!("{what}: expected error {code}, but it succeeded"),
        Err(e) => expect_err(Err(e), code, what),
    }
}
fn rel_err(got: u64, want: u64) -> f64 {
    (got as f64 - want as f64).abs() / want as f64
}
/// Tokens the curve gives for `quote_in` after DBC's 1% fee on the quote side.
fn curve_tokens(supply: u64, quote_in: u64, qps: u64) -> u64 {
    let net = quote_in - quote_in / 100;
    curve::quote_buy(supply, net, qps, curve::MAX_SUPPLY).unwrap().tokens_out
}

// ------------------------------------------------------------------------------------------- tests

#[test]
fn script_config_prices_match_the_curve_on_real_dbc() {
    let mut t = setup();
    let (k, reg_cu) = t.launch(0, "PixelMarrow", "MARROW");
    println!("register_coin (with DBC pool CPI): {reg_cu} CU");
    let c: Coin = t.env.fetch(&k.coin);
    assert_eq!((c.mode, c.pool, c.quote_mint, c.dbc_config), (0, k.pool, t.pts, t.dbc_cfg[0]));
    assert_eq!(c.ladder, DEFAULT_LADDER);
    assert!(t.env.fetch::<Screening>(&pda(&[seeds::SCREENING, k.base.as_ref()], &COINS)).used);
    assert!(t.env.exists(&k.pool), "DBC pool exists");
    assert_eq!(t.env.account(&k.base).unwrap().owner, TOKEN_2022);

    // successive buys follow the curve: 0.5, 20, 400, 2,000 points
    let qps = curve::PLAY_QUOTE_PER_SOL;
    let mut supply = 0u64;
    let buyer = t.env.funded();
    for pts in [PTS / 2, 20 * PTS, 400 * PTS, 2_000 * PTS] {
        let want = curve_tokens(supply, pts, qps);
        let (_, got) = t.buy(&k, &buyer, pts);
        let err = rel_err(got, want);
        println!("buy {:>6} pts at {:>8.3}M: DBC {:>12} curve {:>12} err {:.4}%", pts / PTS, supply as f64 / 1e12, got, want, err * 100.0);
        // a constant-product segment cannot be exactly flat, so the first 1M tokens stay within 1%
        let tol = if supply + got <= 1_000_000 * TOK { 0.01 } else { 0.002 };
        assert!(err < tol, "DBC buy off the curve by {err}");
        supply += got;
    }
    // selling: a small sell reads the local spot price, which a 16-segment fit keeps within about
    // 1.6% of the curve (cumulative costs above stay within 0.04%); the fee comes off the output
    let sell_in = 1_000_000 * TOK;
    let want = curve::quote_sell(supply, sell_in, qps).unwrap();
    let got = t.sell(&k, &buyer, sell_in);
    let err = rel_err(got, want - want / 100);
    println!("sell 1M tokens: DBC {got} curve {want} (before fee) err {:.4}%", err * 100.0);
    assert!(err < 0.017);
    supply -= sell_in;
    // a buy-then-sell round trip never gives back more than it cost
    let rt = t.env.funded();
    let (_, toks) = t.buy(&k, &rt, 50 * PTS);
    supply += toks;
    let back = t.sell(&k, &rt, toks);
    supply -= toks;
    assert!(back < 50 * PTS, "round trip gives back {back}");

    // partner fees go to the holder fund through the fee-claimer PDA
    let m = t.claim_fees(&k).map_err(|e| e.meta.logs.join("\n")).unwrap();
    println!("claim_pool_fees: {} CU", m.compute_units_consumed);
    let got = t.env.balance(&k.holder_fund);
    assert!(got > 0, "holder fund received DBC partner fees");
    assert_eq!(t.env.fetch::<Coin>(&k.coin).holder_fund_in, got);
    let ev = events::<onair_coins::HolderFundDeposited>(&m.logs);
    assert_eq!((ev[0].amount, ev[0].source), (got, 1));

    // graduation: the pool completes at 8,500 points raised, near 47M sold
    let whale = t.env.funded();
    let (bought, spent) = t.buy_to_graduation(&k, &whale, 9_000 * PTS);
    supply += bought;
    println!("whale filled {bought} tokens for {spent} quote units; the rest stays with the buyer");
    assert!(spent < 9_000 * PTS);
    println!("supply at graduation {:.3}M (curve says {:.3}M)", supply as f64 / 1e12,
        curve::supply_at_raise(curve::PLAY_GRADUATION_RAISE, qps).unwrap() as f64 / 1e12);
    assert!(supply > 46_500_000 * TOK && supply < 48_000_000 * TOK);
    let q = t.quote_account(&k, &whale.pubkey(), PTS);
    let b = ata(&whale.pubkey(), &k.base, &TOKEN_2022);
    let ixx = t.swap_ix(&k, &whale.pubkey(), q, b, PTS);
    expect_fail(t.env.send(&[ixx], &[&whale]), "buy after the curve completed");
}

#[test]
fn real_mode_pool_uses_wrapped_sol_and_graduates_at_two_sol() {
    let mut t = setup();
    let (k, _) = t.launch(1, "Nova Kettle", "NOVA");
    assert_eq!(t.env.fetch::<Coin>(&k.coin).quote_mint, NATIVE_MINT);
    let buyer = t.env.funded();
    let qps = curve::REAL_QUOTE_PER_SOL;
    let (_, got) = t.buy(&k, &buyer, SOL / 10);
    let want = curve_tokens(0, SOL / 10, qps);
    assert!(rel_err(got, want) < 0.002, "real buy {got} vs curve {want}");
    let (more, spent) = t.buy_to_graduation(&k, &buyer, 3 * SOL);
    assert!(spent < 2 * SOL + SOL / 50, "fills only up to the 2 SOL threshold plus fee: {spent}");
    let supply = got + more;
    println!("real supply at 2 SOL graduation: {:.3}M", supply as f64 / 1e12);
    assert!(supply > 10_900_000 * TOK && supply < 11_400_000 * TOK);
    let q = t.quote_account(&k, &buyer.pubkey(), SOL / 100);
    let b = ata(&buyer.pubkey(), &k.base, &TOKEN_2022);
    let ixx = t.swap_ix(&k, &buyer.pubkey(), q, b, SOL / 100);
    expect_fail(t.env.send(&[ixx], &[&buyer]), "real pool completed");
}

#[test]
fn screening_gates_registration() {
    let mut t = setup();
    let creator = t.creator.insecure_clone();
    let (name, sym, uri) = ("Channel Velvet", "VELVET", "https://onair.example/v.json");
    let mh = meta_hash(name, sym, uri);

    // only the screening key may attest
    let mint = Keypair::new();
    let stranger = t.env.funded();
    expect_err(t.attest_as(&stranger, &mint.pubkey(), &creator.pubkey(), true, mh, 600), e(CoinsError::Unauthorized), "stranger attests");
    expect_err(t.attest(&mint.pubkey(), &creator.pubkey(), true, mh, 2 * DAY), e(CoinsError::BadConfig), "ttl too long");

    // rejected
    let k = t.keys(&mint.pubkey(), 0);
    t.attest(&mint.pubkey(), &creator.pubkey(), false, mh, 600).unwrap();
    let r = t.env.send(&[cu(400_000), t.register_ix(&creator.pubkey(), &k, 0, name, sym, uri)], &[&creator, &mint]);
    expect_err(r, e(CoinsError::ScreeningRejected), "rejected coin");

    // approved, but name differs from what was screened
    t.attest(&mint.pubkey(), &creator.pubkey(), true, mh, 600).unwrap();
    let r = t.env.send(&[cu(400_000), t.register_ix(&creator.pubkey(), &k, 0, "Channel Velvet 2", sym, uri)], &[&creator, &mint]);
    expect_err(r, e(CoinsError::ScreeningMismatch), "renamed coin");

    // wrong mode's quote mint and DBC config
    let mut wrong = k;
    wrong.quote = NATIVE_MINT;
    wrong.pool = dbc_pool(&k.dbc_cfg, &k.base, &NATIVE_MINT);
    let r = t.env.send(&[cu(400_000), t.register_ix(&creator.pubkey(), &wrong, 0, name, sym, uri)], &[&creator, &mint]);
    expect_err(r, e(CoinsError::BadMint), "real quote in play mode");
    let mut wrong = k;
    wrong.dbc_cfg = t.dbc_cfg[1];
    let r = t.env.send(&[cu(400_000), t.register_ix(&creator.pubkey(), &wrong, 0, name, sym, uri)], &[&creator, &mint]);
    expect_err(r, e(CoinsError::BadDbcAccount), "real DBC config in play mode");

    // someone else with no onair_core creator profile cannot use the screening
    let other = t.env.funded();
    let r = t.env.send(&[cu(400_000), t.register_ix(&other.pubkey(), &t.keys(&mint.pubkey(), 0), 0, name, sym, uri)], &[&other, &mint]);
    expect_fail(r, "no creator profile");

    // expired
    t.env.warp(601);
    let r = t.env.send(&[cu(400_000), t.register_ix(&creator.pubkey(), &k, 0, name, sym, uri)], &[&creator, &mint]);
    expect_err(r, e(CoinsError::ScreeningExpired), "expired screening");

    // fresh attestation registers; it cannot be reused or re-attested
    let m = t.attest(&mint.pubkey(), &creator.pubkey(), true, mh, 600).unwrap();
    assert_eq!(events::<onair_coins::ScreeningAttested>(&m.logs)[0].meta_hash, mh);
    let m = t.env.ok(&[cu(400_000), t.register_ix(&creator.pubkey(), &k, 0, name, sym, uri)], &[&creator, &mint]);
    let ev = events::<onair_coins::CoinRegistered>(&m.logs);
    assert_eq!((ev[0].coin, ev[0].pool, ev[0].creator), (k.coin, k.pool, creator.pubkey()));
    expect_err(t.attest(&mint.pubkey(), &creator.pubkey(), true, mh, 600), e(CoinsError::ScreeningUsed), "re-attest after register");
    let r = t.env.send(&[cu(400_000), t.register_ix(&creator.pubkey(), &k, 0, name, sym, uri)], &[&creator, &mint]);
    expect_fail(r, "register twice");
}

#[test]
fn holder_levels_follow_balances_and_locks() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let fan = t.env.funded();
    // a real buy of 0.005 points gets about 5,000 tokens: Fan
    let (acct, got) = t.buy(&k, &fan, PTS / 200);
    assert_eq!(level_for(got, &DEFAULT_LADDER), 1);
    let m = t.level(&k, &fan.pubkey(), 1, &[]).unwrap();
    assert_eq!(m.return_data.data, vec![1u8]);
    println!("assert_holder_level: {} CU", m.compute_units_consumed);
    expect_err(t.level(&k, &fan.pubkey(), 2, &[]), e(CoinsError::LevelTooLow), "fan is not a voter");

    // exact ladder boundaries
    for (amount, lvl) in [(999 * TOK, 0u8), (1_000 * TOK, 1), (9_999 * TOK, 1), (10_000 * TOK, 2), (50_000 * TOK, 3),
        (149_999 * TOK, 3), (150_000 * TOK, 4), (500_000 * TOK, 5), (9_000_000 * TOK, 5)] {
        t.set_base_balance(&acct, amount);
        let m = t.level(&k, &fan.pubkey(), 0, &[]).unwrap();
        assert_eq!(m.return_data.data, vec![lvl], "{amount}");
    }

    // tokens locked in a vote still count toward the level
    let voter = t.env.funded();
    let (vacct, _) = t.buy(&k, &voter, PTS / 20); // ~50k tokens
    t.set_base_balance(&vacct, 60_000 * TOK);
    let creator = t.creator.insecure_clone();
    let vote = t.create_vote(&k, &creator, action::SIGNAL, Pubkey::default(), 0, 0, 3_600, None).unwrap();
    t.cast(&k, &vote, &voter, 0, 55_000 * TOK).unwrap();
    let lock = lock_pda(&vote, &voter.pubkey());
    expect_err(t.level(&k, &voter.pubkey(), 3, &[]), e(CoinsError::LevelTooLow), "balance alone after locking");
    let m = t.level(&k, &voter.pubkey(), 3, &[lock]).unwrap();
    assert_eq!(m.return_data.data, vec![3u8]);
    expect_err(t.level(&k, &voter.pubkey(), 0, &[lock, lock]), e(CoinsError::BadLock), "same lock twice");
    expect_err(t.level(&k, &fan.pubkey(), 0, &[lock]), e(CoinsError::BadLock), "someone else's lock");
}

#[test]
fn votes_lock_tokens_until_the_end_and_settle() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let creator = t.creator.insecure_clone();
    let keeper = t.keeper.insecure_clone();
    let a = t.env.funded();
    let b = t.env.funded();
    let fan = t.env.funded();
    let (a_acct, a_got) = t.buy(&k, &a, PTS / 20); // ~50k
    let (b_acct, b_got) = t.buy(&k, &b, PTS / 50); // ~20k
    t.buy(&k, &fan, PTS / 200); // ~5k: Fan only

    // who may open what
    xerr(t.create_vote(&k, &creator, action::SIGNAL, Pubkey::default(), 0, 0, 30, None), e(CoinsError::BadDuration), "too short");
    xerr(t.create_vote(&k, &creator, action::SIGNAL, Pubkey::default(), 0, 0, 8 * DAY, None), e(CoinsError::BadDuration), "too long");
    xerr(t.create_vote(&k, &creator, 9, Pubkey::default(), 0, 0, 600, None), e(CoinsError::BadAction), "unknown action");
    xerr(t.create_vote(&k, &a, action::SIGNAL, Pubkey::default(), 0, 0, 600, Some(a_acct)), e(CoinsError::LevelTooLow), "Insider cannot propose");
    let producer = t.env.funded();
    let (p_acct, _) = t.buy(&k, &producer, PTS / 5);
    t.set_base_balance(&p_acct, 150_000 * TOK);
    let pv = t.create_vote(&k, &producer, action::SPAWN_MARKET, Pubkey::default(), 0, 0, 600, Some(p_acct)).unwrap();
    assert_eq!(t.env.fetch::<Vote>(&pv).proposer, producer.pubkey());
    xerr(t.create_vote(&k, &producer, action::HOLDER_FUND_SPEND, p_acct, 5, 0, 600, Some(p_acct)), e(CoinsError::Unauthorized), "holder cannot propose spends");
    xerr(t.create_vote(&k, &producer, action::SIGNAL, Pubkey::default(), 0, 0, 600, None), e(CoinsError::Unauthorized), "holder without token account");
    t.create_vote(&k, &keeper, action::HOLDER_CALL, Pubkey::default(), 0, 0, 600, None).unwrap();

    let vote = t.create_vote(&k, &creator, action::SPAWN_MARKET, Pubkey::default(), 0, 0, 3_600, None).unwrap();
    let escrow = pda(&[seeds::VOTE_ESCROW, vote.as_ref()], &COINS);
    expect_err(t.cast(&k, &vote, &fan, 0, 1_000 * TOK), e(CoinsError::LevelTooLow), "fan votes");
    expect_err(t.cast(&k, &vote, &a, 2, TOK), e(CoinsError::BadOption), "option 2");
    expect_err(t.cast(&k, &vote, &a, 0, 0), e(CoinsError::ZeroAmount), "zero lock");
    let m = t.cast(&k, &vote, &a, 0, 30_000 * TOK).unwrap();
    println!("cast_vote (first, inits lock): {} CU", m.compute_units_consumed);
    // a voter can add to the same side but not switch; adding works even below the level now,
    // because what is already locked counts
    expect_err(t.cast(&k, &vote, &a, 1, TOK), e(CoinsError::LockMismatch), "switch sides");
    t.cast(&k, &vote, &a, 0, a_got - 30_000 * TOK).unwrap();
    assert_eq!(t.env.balance(&a_acct), 0);
    t.cast(&k, &vote, &b, 1, b_got).unwrap();
    assert_eq!(t.env.balance(&escrow), a_got + b_got);
    let v: Vote = t.env.fetch(&vote);
    assert_eq!((v.tally, v.voters), ([a_got, b_got], 2));
    let l: VoteLock = t.env.fetch(&lock_pda(&vote, &a.pubkey()));
    assert_eq!((l.amount, l.option, l.unlocks_at), (a_got, 0, v.ends_at));

    // locked until the end
    expect_err(t.unlock(&k, &vote, &a), e(CoinsError::StillLocked), "unlock early");
    expect_err(t.execute(&vote), e(CoinsError::VoteOpen), "execute early");
    t.env.warp(3_599);
    expect_err(t.unlock(&k, &vote, &a), e(CoinsError::StillLocked), "one second before the end");
    t.env.warp(1);
    expect_err(t.cast(&k, &vote, &b, 1, TOK), e(CoinsError::VoteClosed), "cast after end");
    let m = t.execute(&vote).unwrap();
    let ev = events::<VoteExecuted>(&m.logs);
    assert_eq!(ev.len(), 1);
    assert!(ev[0].passed);
    assert_eq!((ev[0].action, ev[0].tally), (action::SPAWN_MARKET, [a_got, b_got]));
    assert_eq!(t.env.fetch::<Vote>(&vote).status, vote_status::PASSED);
    expect_err(t.execute(&vote), e(CoinsError::VoteClosed), "execute twice");

    let m = t.unlock(&k, &vote, &a).unwrap();
    println!("unlock: {} CU", m.compute_units_consumed);
    assert_eq!(t.env.balance(&a_acct), a_got);
    assert!(!t.env.exists(&lock_pda(&vote, &a.pubkey())), "lock closed");
    expect_fail(t.unlock(&k, &vote, &a), "unlock twice");
    t.unlock(&k, &vote, &b).unwrap();
    assert_eq!(t.env.balance(&b_acct), b_got);
    assert_eq!(t.env.balance(&escrow), 0);

    // below quorum fails even when option 0 leads
    let small = t.create_vote(&k, &creator, action::SIGNAL, Pubkey::default(), 0, 0, 60, None).unwrap();
    t.set_base_balance(&b_acct, 15_000 * TOK);
    t.cast(&k, &small, &b, 0, 15_000 * TOK).unwrap();
    t.env.warp(60);
    let m = t.execute(&small).unwrap();
    assert!(!events::<VoteExecuted>(&m.logs)[0].passed, "15k < 20k quorum");
    assert_eq!(t.env.fetch::<Vote>(&small).status, vote_status::FAILED);
}

/// Opens, votes and executes a fund-type vote with `yes` / `no` token weights.
fn decide(t: &mut T, k: &CoinK, act: u8, target: Pubkey, amount: u64, param: u64, yes: u64, no: u64) -> Pubkey {
    let creator = t.creator.insecure_clone();
    let vote = t.create_vote(k, &creator, act, target, amount, param, 600, None).unwrap();
    for (opt, w) in [(0u8, yes), (1u8, no)] {
        if w > 0 {
            let v = t.env.funded();
            let (acct, _) = t.buy(k, &v, PTS / 100);
            t.set_base_balance(&acct, w);
            t.cast(k, &vote, &v, opt, w).unwrap();
        }
    }
    t.env.warp(600);
    t.execute(&vote).unwrap();
    vote
}

#[test]
fn creator_fund_milestones_then_failed_vote_refunds_the_rest() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let creator = t.creator.insecure_clone();
    let deadline = t.env.now() + 7 * DAY;
    xerr(t.create_fund(&k, &creator, 1_000 * PTS, deadline, vec![5_000, 4_000]), e(CoinsError::BadMilestones), "sum 9000");
    xerr(t.create_fund(&k, &creator, 1_000 * PTS, deadline, vec![]), e(CoinsError::BadMilestones), "none");
    xerr(t.create_fund(&k, &creator, 1_000 * PTS, deadline, vec![2_500; 5]), e(CoinsError::BadMilestones), "five");
    xerr(t.create_fund(&k, &creator, 1_000 * PTS, t.env.now(), vec![10_000]), e(CoinsError::BadDeadline), "past deadline");
    let stranger = t.env.funded();
    xerr(t.create_fund(&k, &stranger, 1_000 * PTS, deadline, vec![10_000]), e(CoinsError::Unauthorized), "not the creator");
    let fund = t.create_fund(&k, &creator, 1_000 * PTS, deadline, vec![4_000, 3_500, 2_500]).unwrap();

    let a = t.env.funded();
    let b = t.env.funded();
    let a_src = t.quote_account(&k, &a.pubkey(), 900 * PTS);
    let b_src = t.quote_account(&k, &b.pubkey(), 300 * PTS);
    expect_err(t.contribute(&k, &fund, &a, a_src, 0), e(CoinsError::ZeroAmount), "zero");
    let m = t.contribute(&k, &fund, &a, a_src, 500 * PTS).unwrap();
    println!("contribute (first): {} CU", m.compute_units_consumed);
    t.contribute(&k, &fund, &a, a_src, 400 * PTS).unwrap();
    t.contribute(&k, &fund, &b, b_src, 300 * PTS).unwrap();
    let f: CreatorFund = t.env.fetch(&fund);
    assert_eq!((f.raised, f.backers), (1_200 * PTS, 2));
    assert_eq!(t.env.fetch::<Contribution>(&contrib_pda(&fund, &a.pubkey())).amount, 900 * PTS);
    expect_err(t.refund(&k, &fund, &a, a_src), e(CoinsError::NotRefundable), "refund while raising");

    let creator_token = t.quote_account(&k, &creator.pubkey(), 0);
    let v0 = decide(&mut t, &k, action::RELEASE_MILESTONE, fund, 0, 0, 30_000 * TOK, 0);
    expect_err(t.release(&k, &fund, &v0, creator_token), e(CoinsError::FundNotFunded), "release before the deadline");
    t.env.set_time(deadline);
    let extra = t.quote_account(&k, &b.pubkey(), PTS);
    expect_err(t.contribute(&k, &fund, &b, extra, PTS), e(CoinsError::FundClosed), "contribute after the deadline");

    // milestone 0 (40%) passes
    let m = t.release(&k, &fund, &v0, creator_token).unwrap();
    println!("release_milestone: {} CU", m.compute_units_consumed);
    assert_eq!(t.env.balance(&creator_token), 480 * PTS);
    expect_err(t.release(&k, &fund, &v0, creator_token), e(CoinsError::VoteConsumed), "same vote twice");
    let stranger_token = t.quote_account(&k, &stranger.pubkey(), 0);
    let v1 = decide(&mut t, &k, action::RELEASE_MILESTONE, fund, 0, 1, 30_000 * TOK, 0);
    expect_fail(t.release(&k, &fund, &v1, stranger_token), "payout to someone else");
    let wrong = decide(&mut t, &k, action::RELEASE_MILESTONE, fund, 0, 2, 30_000 * TOK, 0);
    expect_err(t.release(&k, &fund, &wrong, creator_token), e(CoinsError::MilestoneOrder), "skip a milestone");
    let signal = decide(&mut t, &k, action::SIGNAL, fund, 0, 1, 30_000 * TOK, 0);
    expect_err(t.release(&k, &fund, &signal, creator_token), e(CoinsError::WrongVote), "signal vote");
    let open = t.create_vote(&k, &creator, action::RELEASE_MILESTONE, fund, 0, 1, 600, None).unwrap();
    expect_err(t.release(&k, &fund, &open, creator_token), e(CoinsError::VoteNotExecuted), "open vote");
    t.release(&k, &fund, &v1, creator_token).unwrap();
    assert_eq!(t.env.balance(&creator_token), 480 * PTS + 420 * PTS);

    // milestone 2 is voted down: the fund fails and the last 300 points go back pro rata
    let v2 = decide(&mut t, &k, action::RELEASE_MILESTONE, fund, 0, 2, 10_000 * TOK, 25_000 * TOK);
    let m = t.release(&k, &fund, &v2, creator_token).unwrap();
    let ev = events::<onair_coins::FundFailed>(&m.logs);
    assert_eq!((ev[0].reason, ev[0].refund_base), (1, 300 * PTS));
    let f: CreatorFund = t.env.fetch(&fund);
    assert_eq!((f.status, f.released), (fund_status::FAILED, 900 * PTS));
    let a_before = t.env.balance(&a_src);
    let m = t.refund(&k, &fund, &a, a_src).unwrap();
    println!("refund: {} CU", m.compute_units_consumed);
    assert_eq!(t.env.balance(&a_src) - a_before, 225 * PTS); // 900/1200 of 300
    t.refund(&k, &fund, &b, b_src).unwrap();
    assert_eq!(t.env.balance(&b_src), 75 * PTS);
    assert_eq!(t.env.balance(&pda(&[seeds::FUND_VAULT, fund.as_ref()], &COINS)), 0);
    expect_fail(t.refund(&k, &fund, &a, a_src), "refund twice");
    assert!(!t.env.exists(&contrib_pda(&fund, &a.pubkey())));
}

#[test]
fn fund_missing_its_goal_refunds_everything() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let creator = t.creator.insecure_clone();
    let deadline = t.env.now() + DAY;
    let fund = t.create_fund(&k, &creator, 1_000 * PTS, deadline, vec![10_000]).unwrap();
    let a = t.env.funded();
    let a_src = t.quote_account(&k, &a.pubkey(), 600 * PTS);
    t.contribute(&k, &fund, &a, a_src, 600 * PTS).unwrap();
    expect_err(t.refund(&k, &fund, &a, a_src), e(CoinsError::NotRefundable), "before deadline");
    t.env.set_time(deadline);
    let creator_token = t.quote_account(&k, &creator.pubkey(), 0);
    let v = decide(&mut t, &k, action::RELEASE_MILESTONE, fund, 0, 0, 30_000 * TOK, 0);
    expect_err(t.release(&k, &fund, &v, creator_token), e(CoinsError::FundNotFunded), "goal missed");
    let m = t.refund(&k, &fund, &a, a_src).unwrap();
    assert_eq!(events::<onair_coins::FundFailed>(&m.logs)[0].reason, 0);
    assert_eq!(t.env.balance(&a_src), 600 * PTS);
    assert_eq!(t.env.fetch::<CreatorFund>(&fund).status, fund_status::FAILED);
}

#[test]
fn holder_fund_takes_fees_and_spends_only_on_a_passed_vote() {
    let mut t = setup();
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let payer = t.env.funded();
    let src = t.quote_account(&k, &payer.pubkey(), 500 * PTS);
    expect_err(t.deposit_fees(&k, &payer, src, 0), e(CoinsError::ZeroAmount), "zero");
    let m = t.deposit_fees(&k, &payer, src, 500 * PTS).unwrap();
    assert_eq!(events::<onair_coins::HolderFundDeposited>(&m.logs)[0].total_in, 500 * PTS);
    assert_eq!(t.env.balance(&k.holder_fund), 500 * PTS);

    let dest = t.quote_account(&k, &payer.pubkey(), 0);
    let other = t.quote_account(&k, &payer.pubkey(), 0);
    let creator = t.creator.insecure_clone();
    xerr(t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, 0, 0, 600, None), e(CoinsError::BadAction), "zero spend");
    let open = t.create_vote(&k, &creator, action::HOLDER_FUND_SPEND, dest, 200 * PTS, 0, 600, None).unwrap();
    expect_err(t.spend(&k, &open, dest), e(CoinsError::VoteNotExecuted), "open vote");
    let failed = decide(&mut t, &k, action::HOLDER_FUND_SPEND, dest, 200 * PTS, 0, 12_000 * TOK, 25_000 * TOK);
    expect_err(t.spend(&k, &failed, dest), e(CoinsError::WrongVote), "failed vote");
    let passed = decide(&mut t, &k, action::HOLDER_FUND_SPEND, dest, 200 * PTS, 0, 30_000 * TOK, 0);
    expect_err(t.spend(&k, &passed, other), e(CoinsError::WrongVote), "other destination");
    let m = t.spend(&k, &passed, dest).unwrap();
    println!("fund_spend: {} CU", m.compute_units_consumed);
    assert_eq!(t.env.balance(&dest), 200 * PTS);
    assert_eq!(t.env.balance(&k.holder_fund), 300 * PTS);
    let c: Coin = t.env.fetch(&k.coin);
    assert_eq!((c.holder_fund_in, c.holder_fund_out), (500 * PTS, 200 * PTS));
    expect_err(t.spend(&k, &passed, dest), e(CoinsError::VoteConsumed), "spend twice");

    // a vote from another coin cannot spend this fund
    let (k2, _) = t.launch(0, "Nova Kettle", "NOVA");
    let foreign = decide(&mut t, &k2, action::HOLDER_FUND_SPEND, dest, PTS, 0, 30_000 * TOK, 0);
    expect_err(t.spend(&k, &foreign, dest), e(CoinsError::WrongVote), "foreign vote");
}

#[test]
fn config_is_admin_only_and_validated() {
    let mut t = setup();
    let admin = t.admin.insecure_clone();
    let mut p = params(t.screener.pubkey(), t.keeper.pubkey(), t.dbc_cfg, t.pts);
    let set = |p: ConfigParams, who: &Keypair, new_admin: Option<Pubkey>| {
        ix(COINS, ca::SetConfig { config: config_pda(), admin: who.pubkey() }, ci::SetConfig { params: p, new_admin })
    };
    let stranger = t.env.funded();
    expect_err(t.env.send(&[set(p, &stranger, None)], &[&stranger]), e(CoinsError::Unauthorized), "stranger");
    let mut bad = p;
    bad.ladder = [1, 2, 2, 3, 4];
    expect_err(t.env.send(&[set(bad, &admin, None)], &[&admin]), e(CoinsError::BadConfig), "flat ladder");
    let mut bad = p;
    bad.quote_mint = [NATIVE_MINT, NATIVE_MINT];
    expect_err(t.env.send(&[set(bad, &admin, None)], &[&admin]), e(CoinsError::BadMint), "play on wrapped SOL");
    let mut bad = p;
    bad.quote_mint = [t.pts, t.pts];
    expect_err(t.env.send(&[set(bad, &admin, None)], &[&admin]), e(CoinsError::BadMint), "real on points");
    p.min_vote_quorum = 1;
    t.env.ok(&[set(p, &admin, Some(stranger.pubkey()))], &[&admin]);
    let c: CoinsConfig = t.env.fetch(&config_pda());
    assert_eq!((c.admin, c.min_vote_quorum), (stranger.pubkey(), 1));
    expect_err(t.env.send(&[set(p, &admin, None)], &[&admin]), e(CoinsError::Unauthorized), "old admin");
    let r = t.env.send(
        &[ix(COINS, ca::InitConfig { config: config_pda(), admin: admin.pubkey(), system_program: SYS }, ci::InitConfig { params: p })],
        &[&admin],
    );
    expect_fail(r, "init twice");
}
