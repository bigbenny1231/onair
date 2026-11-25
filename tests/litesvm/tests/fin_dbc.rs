//! fin-chain item 2 (a): golden swap-quote vectors executed on the REAL Meteora DBC program (pinned commit, `local`
//! build) in LiteSVM across pool shapes. The fixture packages/onair-sdk/test/vectors/dbc_golden.json holds, per shape,
//! the raw on-chain PoolConfig account bytes (so the SDK decodes the config exactly as production code does), the pool's
//! initial state and every swap step with the real output and the pool's price after it. The SDK's dbcMath tests consume
//! it and the SDK's `exact` flag must match what the program really does. Regenerate with
//!   UPDATE_GOLDEN=1 cargo test -p onair-litesvm-tests --test fin_dbc golden
//! (needs target/deploy/dynamic_bonding_curve.so); without the variable the test compares against the committed file.
use onair_coins::dbc::client::{accounts as da, args as dargs};
use onair_coins::dbc::types as dt;
use onair_litesvm_tests::coins_helpers::*;
#[path = "../src/coins_flow.rs"]
mod coins_flow;
use coins_flow::*;
use serde_json::{json, Value};
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;

const INSTRUCTIONS_SYSVAR: Pubkey = solana_pubkey::pubkey!("Sysvar1nstructions1111111111111111111111111");
const GOLDEN: &str = "packages/onair-sdk/test/vectors/dbc_golden.json";

// DBC VirtualPool account (8 byte discriminator then PoolState), byte offsets pinned from idls/dbc.json.
const OFF_BASE_RESERVE: usize = 232;
const OFF_QUOTE_RESERVE: usize = 240;
const OFF_SQRT_PRICE: usize = 280;
const OFF_IS_MIGRATED: usize = 305;
const OFF_MIGRATION_PROGRESS: usize = 308;

#[derive(Clone, Copy)]
pub struct PoolSnap {
    pub sqrt: u128,
    pub base_reserve: u64,
    pub quote_reserve: u64,
    pub is_migrated: u8,
    pub progress: u8,
}
pub fn snap(env: &Env, pool: &Pubkey) -> PoolSnap {
    let d = env.account(pool).expect("pool").data;
    PoolSnap {
        sqrt: u128::from_le_bytes(d[OFF_SQRT_PRICE..OFF_SQRT_PRICE + 16].try_into().unwrap()),
        base_reserve: u64::from_le_bytes(d[OFF_BASE_RESERVE..OFF_BASE_RESERVE + 8].try_into().unwrap()),
        quote_reserve: u64::from_le_bytes(d[OFF_QUOTE_RESERVE..OFF_QUOTE_RESERVE + 8].try_into().unwrap()),
        is_migrated: d[OFF_IS_MIGRATED],
        progress: d[OFF_MIGRATION_PROGRESS],
    }
}

/// Opens a DBC pool directly on `cfg` (any wallet may create one; the coins program does the same by CPI).
pub fn open_pool(t: &mut T, cfg: Pubkey, quote: Pubkey) -> CoinK {
    let creator = t.env.funded();
    let base = Keypair::new();
    let pool = dbc_pool(&cfg, &base.pubkey(), &quote);
    let ixx = ix(
        DBC_ID,
        da::InitializeVirtualPoolWithToken2022 {
            config: cfg,
            pool_authority: POOL_AUTH,
            creator: creator.pubkey(),
            base_mint: base.pubkey(),
            quote_mint: quote,
            pool,
            base_vault: dbc_vault(&base.pubkey(), &pool),
            quote_vault: dbc_vault(&quote, &pool),
            payer: creator.pubkey(),
            token_quote_program: TOKEN,
            token_program: TOKEN_2022,
            system_program: SYS,
            event_authority: dbc_event_authority(),
            program: DBC_ID,
        },
        dargs::InitializeVirtualPoolWithToken2022 {
            params: dt::InitializePoolParameters { name: "Golden".into(), symbol: "GLD".into(), uri: "https://onair.example/g.json".into() },
        },
    );
    t.env.ok(&[cu(400_000), ixx], &[&creator, &base]);
    CoinK { base: base.pubkey(), coin: Pubkey::default(), quote, dbc_cfg: cfg, pool, holder_fund: Pubkey::default() }
}

fn error_name(logs: &[String]) -> String {
    for l in logs {
        if let Some(i) = l.find("Error Code: ") {
            return l[i + 12..].split('.').next().unwrap_or("").trim().to_string();
        }
    }
    "unknown".into()
}

pub enum Op {
    Buy(u64),
    /// Sell this many thousandths of the trader's base balance.
    Sell(u64),
    Warp(i64),
}

struct Shape {
    name: &'static str,
    note: &'static str,
    real: bool,
    /// Whether the SDK's flat-fee math is exact for this shape (dbcView must answer for it, and only for it).
    exact: bool,
    mutate: fn(&mut dt::ConfigParameters),
    /// Legacy shapes DBC no longer lets anyone create (the rate limiter): the config account is rewritten in place after the pool opened.
    patch: Option<fn(&mut [u8])>,
    ops: Vec<Op>,
}

fn play_ops() -> Vec<Op> {
    use Op::*;
    vec![
        Buy(1), Buy(7), Buy(999_999), Buy(1_000_000), Buy(123_456_789), Buy(1_000_000_000), Buy(2_500_000_000),
        Sell(250), Sell(500), Warp(120), Buy(3_000_000_000), Sell(1000),
        Buy(100_000_000_000), // past the migration price: refused
    ]
}
fn real_ops() -> Vec<Op> {
    use Op::*;
    vec![
        Buy(1), Buy(1_000), Buy(1_000_000), Buy(50_000_000), Buy(300_000_000), Sell(300), Sell(1000), Buy(500_000_000), Buy(5_000_000_000),
    ]
}

fn shapes() -> Vec<Shape> {
    vec![
        Shape { name: "play_flat_1pct", note: "the production Play config: 16 segments, 1% flat fee on the quote input", real: false, exact: true, mutate: |_| {}, patch: None, ops: play_ops() },
        Shape {
            name: "play_flat_025pct_output_mode",
            note: "collect_fee_mode 1 (fee from the output token) at the 0.25% minimum flat fee",
            real: false,
            exact: true,
            mutate: |p| {
                p.collect_fee_mode = 1;
                p.pool_fees.base_fee.cliff_fee_numerator = 2_500_000;
            },
            patch: None,
            ops: play_ops(),
        },
        Shape {
            name: "play_flat_5pct_quote_mode",
            note: "5% flat fee on the quote input",
            real: false,
            exact: true,
            mutate: |p| p.pool_fees.base_fee.cliff_fee_numerator = 50_000_000,
            patch: None,
            ops: play_ops(),
        },
        Shape { name: "real_flat_1pct", note: "the production Real config: wrapped SOL quote, 9 decimals, 2 SOL graduation", real: true, exact: true, mutate: |_| {}, patch: None, ops: real_ops() },
        Shape {
            name: "play_first_swap_min_fee_flag",
            note: "enable_first_swap_with_min_fee set: it only discounts a swap that sits in the same transaction as the pool's initialize, never a user's own swap, so flat math stays exact",
            real: false,
            exact: true,
            mutate: |p| p.enable_first_swap_with_min_fee = true,
            patch: None,
            ops: play_ops(),
        },
        Shape {
            name: "play_early_migration_price",
            note: "migration_quote_threshold below the end of the curve: the program stops a buy at the migration price, in the middle of the curve",
            real: false,
            exact: true,
            mutate: |p| p.migration_quote_threshold = 4_000_000_000,
            patch: None,
            ops: vec![Op::Buy(1_000_000_000), Op::Buy(2_500_000_000), Op::Buy(600_000_000), Op::Buy(400_000_000), Op::Buy(50_000_000), Op::Sell(500), Op::Buy(500_000_000), Op::Buy(100_000_000_000)],
        },
        Shape {
            name: "play_fee_scheduler_linear",
            note: "a linear fee scheduler (5% falling 0.5% a minute): the fee depends on time, flat math is not exact",
            real: false,
            exact: false,
            mutate: |p| {
                p.pool_fees.base_fee = dt::BaseFeeParameters {
                    cliff_fee_numerator: 50_000_000,
                    first_factor: 5,
                    second_factor: 60,
                    third_factor: 5_000_000,
                    base_fee_mode: 0,
                };
            },
            patch: None,
            ops: play_ops(),
        },
        Shape {
            name: "play_fee_scheduler_exponential",
            note: "an exponential fee scheduler",
            real: false,
            exact: false,
            mutate: |p| {
                p.pool_fees.base_fee = dt::BaseFeeParameters {
                    cliff_fee_numerator: 50_000_000,
                    first_factor: 5,
                    second_factor: 60,
                    third_factor: 100,
                    base_fee_mode: 1,
                };
            },
            patch: None,
            ops: play_ops(),
        },
        Shape {
            name: "play_dynamic_fee",
            note: "the volatility based dynamic fee on top of the 1% base fee",
            real: false,
            exact: false,
            mutate: |p| {
                p.pool_fees.dynamic_fee = Some(dt::DynamicFeeParameters {
                    bin_step: 1,
                    bin_step_u128: 1_844_674_407_370_955,
                    filter_period: 10,
                    decay_period: 120,
                    reduction_factor: 5_000,
                    max_volatility_accumulator: 14_460_000,
                    variable_fee_control: 956,
                });
            },
            patch: None,
            ops: play_ops(),
        },
        Shape {
            name: "play_rate_limiter",
            note: "the legacy rate limiter fee (DBC no longer creates these; existing pools run it): the fee depends on the swap size and time",
            real: false,
            exact: false,
            mutate: |_| {},
            patch: Some(|d| {
                // BaseFeeConfig sits right after quote_mint, fee_claimer, leftover_receiver (8 byte discriminator first)
                let o = 8 + 96;
                d[o..o + 8].copy_from_slice(&10_000_000u64.to_le_bytes()); // cliff fee 1%
                d[o + 8..o + 16].copy_from_slice(&600u64.to_le_bytes()); // second factor: max limiter duration
                d[o + 16..o + 24].copy_from_slice(&1_000_000_000u64.to_le_bytes()); // third factor: reference amount (1000 PTS)
                d[o + 24..o + 26].copy_from_slice(&100u16.to_le_bytes()); // first factor: fee increment bps
                d[o + 26] = 2; // base fee mode: rate limiter
            }),
            ops: play_ops(),
        },
    ]
}

/// Runs one shape: creates its config and pool on the real DBC and executes every op.
fn run_shape(s: &Shape) -> Value {
    let mut t = setup();
    let j = load_script_config();
    let mut params = dbc_params(&j, if s.real { "real" } else { "play" });
    (s.mutate)(&mut params);
    let quote = if s.real { NATIVE_MINT } else { t.pts };
    create_dbc_config(&mut t.env, params, quote)
        .map_err(|e| format!("{}: DBC refused the config: {}", s.name, e.meta.logs.join("\n")))
        .unwrap();
    let cfg = LAST_CFG_KEY();
    let k = open_pool(&mut t, cfg, quote);
    if let Some(patch) = s.patch {
        // the pool exists already (DBC refuses to open new ones on such a config); rewrite the config under it
        let mut a = t.env.account(&cfg).unwrap();
        patch(&mut a.data);
        t.env.svm.set_account(cfg, a).unwrap();
    }
    let cfg_b64 = config_b64(&t.env, &cfg);
    let user = t.env.funded();
    let qacct = t.env.token_account(&k.quote, &user.pubkey(), u64::MAX / 4);
    let bacct = t.base_ata(&k, &user.pubkey());
    let mut steps = vec![];
    for op in &s.ops {
        match op {
            Op::Warp(secs) => {
                t.env.warp(*secs);
                steps.push(json!({ "op": "warp", "secs": secs }));
            }
            Op::Buy(amount) | Op::Sell(amount) => {
                let buy = matches!(op, Op::Buy(_));
                let before = snap(&t.env, &k.pool);
                let (amount_in, input, output) = if buy {
                    (*amount, qacct, bacct)
                } else {
                    (t.env.balance(&bacct) * *amount / 1000, bacct, qacct)
                };
                let out_before = t.env.balance(&output);
                let mut ixx = t.swap_ix(&k, &user.pubkey(), input, output, amount_in);
                // the instructions sysvar as the one extra account: the legacy rate limiter validates "a single swap"
                // through it (harmless for every other shape)
                ixx.accounts.push(solana_instruction::AccountMeta::new_readonly(INSTRUCTIONS_SYSVAR, false));
                let r = t.env.send(&[cu(400_000), ixx], &[&user]);
                let after = snap(&t.env, &k.pool);
                let mut step = json!({
                    "op": if buy { "buy" } else { "sell" },
                    "amountIn": amount_in.to_string(),
                    "sqrtBefore": before.sqrt.to_string(),
                    "quoteReserveBefore": before.quote_reserve.to_string(),
                    "isMigratedBefore": before.is_migrated,
                    "migrationProgressBefore": before.progress,
                });
                match r {
                    Ok(_) => {
                        step["ok"] = json!(true);
                        step["out"] = json!((t.env.balance(&output) - out_before).to_string());
                        step["sqrtAfter"] = json!(after.sqrt.to_string());
                        step["quoteReserveAfter"] = json!(after.quote_reserve.to_string());
                        step["baseReserveAfter"] = json!(after.base_reserve.to_string());
                    }
                    Err(e) => {
                        step["ok"] = json!(false);
                        step["error"] = json!(error_name(&e.meta.logs));
                        assert_eq!(after.sqrt, before.sqrt, "a refused swap must not move the price");
                    }
                }
                steps.push(step);
            }
        }
    }
    json!({ "name": s.name, "note": s.note, "exact": s.exact, "real": s.real, "config": cfg_b64, "steps": steps })
}

#[allow(non_snake_case)]
fn LAST_CFG_KEY() -> Pubkey {
    coins_flow::last_cfg()
}

/// The config account's bytes with the one random key (leftover_receiver, the test payer) zeroed so the fixture is reproducible.
fn config_b64(env: &Env, cfg: &Pubkey) -> String {
    let mut d = env.account(cfg).unwrap().data;
    d[8 + 64..8 + 96].fill(0);
    b64(&d)
}

fn b64(d: &[u8]) -> String {
    use anchor_lang::__private::base64::Engine;
    anchor_lang::__private::base64::engine::general_purpose::STANDARD.encode(d)
}

#[test]
fn golden_dbc_swap_vectors_match_the_real_program() {
    let mut pools = vec![];
    for s in shapes() {
        pools.push(run_shape(&s));
    }
    // graduated pool: the curve is full, every further swap is refused
    pools.push(graduated_shape());
    let doc = json!({
        "about": "Swap vectors executed on the real Meteora DBC program (scripts/chain/build-test-programs.sh, pinned commit) in LiteSVM. config and pool are raw account bytes (base64); steps run in order on one pool.",
        "dbc_commit": "3bde880",
        "pools": pools,
    });
    let path = format!("{}/../../{}", env!("CARGO_MANIFEST_DIR"), GOLDEN);
    let text = serde_json::to_string_pretty(&doc).unwrap() + "\n";
    if std::env::var("UPDATE_GOLDEN").is_ok() {
        std::fs::write(&path, &text).unwrap();
        println!("wrote {path}");
    } else {
        let have = std::fs::read_to_string(&path).expect("run with UPDATE_GOLDEN=1 once");
        assert_eq!(have, text, "the committed DBC vectors differ from what the real program does now (UPDATE_GOLDEN=1 to refresh)");
    }
}

fn graduated_shape() -> Value {
    let mut t = setup();
    let j = load_script_config();
    let params = dbc_params(&j, "play");
    let quote = t.pts;
    create_dbc_config(&mut t.env, params, quote).map_err(|e| e.meta.logs.join("\n")).unwrap();
    let cfg = LAST_CFG_KEY();
    let k = open_pool(&mut t, cfg, quote);
    let cfg_b64 = config_b64(&t.env, &cfg);
    let user = t.env.funded();
    let (_tokens, _spent) = t.buy_to_graduation(&k, &user, 20_000 * PTS);
    let st = snap(&t.env, &k.pool);
    assert!(st.progress >= 1, "the curve is complete: migration progress moved on ({})", st.progress);
    let mut steps = vec![];
    let qacct = t.env.token_account(&k.quote, &user.pubkey(), 1_000 * PTS);
    let bacct = t.base_ata(&k, &user.pubkey());
    for (buy, amount) in [(true, 10 * PTS), (false, 1_000_000u64)] {
        let (input, output) = if buy { (qacct, bacct) } else { (bacct, qacct) };
        let ixx = t.swap_ix(&k, &user.pubkey(), input, output, amount);
        let r = t.env.send(&[cu(400_000), ixx], &[&user]);
        let e = r.expect_err("a swap on a graduated pool is refused");
        steps.push(json!({
            "op": if buy { "buy" } else { "sell" }, "amountIn": amount.to_string(), "sqrtBefore": st.sqrt.to_string(),
            "quoteReserveBefore": st.quote_reserve.to_string(), "isMigratedBefore": st.is_migrated, "migrationProgressBefore": st.progress,
            "ok": false, "error": error_name(&e.meta.logs),
        }));
    }
    json!({ "name": "play_graduated", "note": "the curve is full (and, once migrated, the pool is on DAMM): not tradable on DBC, never exact", "exact": false, "real": false, "config": cfg_b64, "steps": steps })
}
