//! fin-chain item 2 (b) and (c): a full DBC graduation to DAMM v2 on the REAL programs in LiteSVM (dynamic_bonding_curve.so
//! and cp_amm.so, pinned commits), then the onair_coins instructions that depend on it: the partner position NFT is owned by
//! the fee-claimer PDA, claim_position_fee works end to end, bind_damm_vault takes the migrated pool's base vault, and the
//! migrated pool and vault are derived deterministically from DBC state (same derivation as the SDK's `dammMigrated`).
//!
//! DAMM config. DBC's migration reads a DAMM v2 `Config` account passed as the first remaining account and validates its
//! CONTENT (this DBC commit has no address check); the DBC SDK picks the config by `migration_fee_option` from a table of
//! fixed addresses (`DAMM_V2_MIGRATION_FEE_ADDRESS`, FixedBps100 = `Hv8Lmzmnju6m7kcokVKvwqz7QPmdX9XfKjJsXz8RXcjp`, which
//! the Onair DBC configs use: migration_fee_option 2). On a real cluster that account exists. Here we install it at that
//! fixed address with `set_account`, with data built by hand from cp_amm's own `Config` layout (documented in `damm_config_bytes`
//! and PINNED: the same bytes must equal what cp_amm's real `create_config` writes, so a layout drift fails the test).
use onair_coins::dbc::client::{accounts as da, args as dargs};
use onair_coins::{accounts as ca, instruction as ci, Coin, DAMM_V2_ID};
use onair_litesvm_tests::coins_helpers::*;
#[path = "../src/coins_flow.rs"]
mod coins_flow;
use coins_flow::*;
use solana_account::Account;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;

const DAMM: Pubkey = DAMM_V2_ID;
/// DBC SDK `DAMM_V2_MIGRATION_FEE_ADDRESS[FixedBps100]`.
const DAMM_CONFIG_FIXED_BPS_100: Pubkey = solana_pubkey::pubkey!("Hv8Lmzmnju6m7kcokVKvwqz7QPmdX9XfKjJsXz8RXcjp");

fn damm_event_authority() -> Pubkey {
    pda(&[b"__event_authority"], &DAMM)
}
fn damm_pool_authority() -> Pubkey {
    pda(&[b"pool_authority"], &DAMM)
}
fn dix(name: &str, metas: Vec<AccountMeta>, args: Vec<u8>) -> Instruction {
    let mut data = anchor_disc(name);
    data.extend(args);
    Instruction { program_id: DAMM, accounts: metas, data }
}
fn w(k: Pubkey) -> AccountMeta {
    AccountMeta::new(k, false)
}
fn r(k: Pubkey) -> AccountMeta {
    AccountMeta::new_readonly(k, false)
}
fn ws(k: Pubkey) -> AccountMeta {
    AccountMeta::new(k, true)
}
fn rs(k: Pubkey) -> AccountMeta {
    AccountMeta::new_readonly(k, true)
}

const MIN_SQRT: u128 = 4_295_048_016;
const MAX_SQRT: u128 = 79_226_673_521_066_979_257_578_248_091;

/// cp_amm `Config` account bytes (zero-copy, 8 byte discriminator `sha256("account:Config")[..8]` then 320 bytes), pinned from
/// damm-v2 @ 8ea1d74 programs/cp-amm/src/state/config.rs (INIT_SPACE 320):
///   0..32   vault_config_key        32..64  pool_creator_authority
///   64..192 pool_fees (128): base_fee 64..96 = PodAlignedFeeTimeScheduler { cliff_fee_numerator u64, base_fee_mode u8, pad[5],
///           number_of_period u16, period_frequency u64, reduction_factor u64 }; dynamic_fee 96..144 (48, all zero = off);
///           protocol_fee_percent u8 @144, pad @145, referral_fee_percent u8 @146, pad[3], compounding_fee_bps u16 @150, pad[40]
///   192 activation_type u8   193 collect_fee_mode u8   194 config_type u8   195..200 pad   200..208 index u64
///   208..224 sqrt_min_price u128   224..240 sqrt_max_price u128   240..256 permission u128   256..320 pad
/// FixedBps100 as DBC requires it: 1% flat (scheduler mode 0, no periods), full price range, no vault, timestamp activation,
/// creatable only by DBC's pool authority.
fn damm_config_bytes(index: u64, protocol_fee_percent: u8, referral_fee_percent: u8) -> Vec<u8> {
    let mut d = vec![0u8; 8 + 320];
    d[..8].copy_from_slice(&[0x9b, 0x0c, 0xaa, 0xe0, 0x1e, 0xfa, 0xcc, 0x82]);
    let b = &mut d[8..];
    b[32..64].copy_from_slice(POOL_AUTH.as_ref());
    b[64..72].copy_from_slice(&10_000_000u64.to_le_bytes()); // cliff fee numerator: 1% of 1e9
    b[72] = 0; // fee time scheduler, linear
    b[144] = protocol_fee_percent;
    b[146] = referral_fee_percent;
    b[192] = 1; // activation type: timestamp
    b[193] = 0; // collect fee mode: both tokens
    b[194] = 0; // config type: static
    b[200..208].copy_from_slice(&index.to_le_bytes());
    b[208..224].copy_from_slice(&MIN_SQRT.to_le_bytes());
    b[224..240].copy_from_slice(&MAX_SQRT.to_le_bytes());
    d
}

/// cp_amm's own create_config for the same parameters (the `local` build lets any wallet be the operator).
fn real_damm_config(t: &mut T, index: u64) -> Pubkey {
    let op = t.env.funded();
    let operator = pda(&[b"operator", op.pubkey().as_ref()], &DAMM);
    let payer = t.env.payer.pubkey();
    t.env
        .send(
            &[dix(
                "create_operator_account",
                vec![w(operator), r(op.pubkey()), rs(op.pubkey()), ws(payer), r(SYS)],
                1u128.to_le_bytes().to_vec(),
            )],
            &[&op],
        )
        .map_err(|e| e.meta.logs.join("\n"))
        .unwrap();
    let config = pda(&[b"config", &index.to_le_bytes()], &DAMM);
    let mut a = index.to_le_bytes().to_vec();
    a.extend(10_000_000u64.to_le_bytes()); // cliff fee numerator
    a.extend(0u16.to_le_bytes()); // number of periods
    a.extend(0u64.to_le_bytes()); // period frequency
    a.extend(0u64.to_le_bytes()); // reduction factor
    a.push(0); // base fee mode
    a.extend(0u16.to_le_bytes()); // compounding fee bps
    a.push(0); // padding
    a.push(0); // no dynamic fee
    a.extend(MIN_SQRT.to_le_bytes());
    a.extend(MAX_SQRT.to_le_bytes());
    a.extend([0u8; 32]); // vault config key
    a.extend(POOL_AUTH.as_ref()); // pool creator authority: DBC's pool authority
    a.push(1); // activation type: timestamp
    a.push(0); // collect fee mode
    a.extend(0u128.to_le_bytes()); // permission
    t.env
        .send(
            &[dix("create_config", vec![w(config), r(operator), rs(op.pubkey()), ws(payer), r(SYS), r(damm_event_authority()), r(DAMM)], a)],
            &[&op],
        )
        .map_err(|e| e.meta.logs.join("\n"))
        .unwrap();
    config
}

/// Installs the DAMM config DBC's migration needs at its fixed address, after pinning the hand-built layout against cp_amm.
fn install_damm_config(t: &mut T) -> Pubkey {
    let real = real_damm_config(t, 7);
    let real_data = t.env.account(&real).unwrap().data;
    assert_eq!(real_data.len(), 8 + 320, "cp_amm Config account size");
    // the two percent fields are cp_amm constants the program sets itself: read them back, then the rest must match exactly
    let (protocol, referral) = (real_data[8 + 144], real_data[8 + 146]);
    let mine = damm_config_bytes(7, protocol, referral);
    assert_eq!(mine, real_data, "the hand-built DAMM Config layout must equal what cp_amm's create_config writes");
    // the same account at DBC's fixed FixedBps100 address (index field is informational)
    let lamports = t.env.svm.minimum_balance_for_rent_exemption(mine.len());
    t.env
        .svm
        .set_account(DAMM_CONFIG_FIXED_BPS_100, Account { lamports, data: damm_config_bytes(2, protocol, referral), owner: DAMM, executable: false, rent_epoch: 0 })
        .unwrap();
    DAMM_CONFIG_FIXED_BPS_100
}

/// The deterministic derivation of the migrated DAMM v2 pool and its vaults from DBC state (SDK: `dammMigrated`):
///   pool         = PDA(["pool", damm_config, max(base, quote), min(base, quote)], DAMM)
///   token_a vault = PDA(["token_vault", base_mint, pool], DAMM)    (DBC passes the base mint as token A)
///   token_b vault = PDA(["token_vault", quote_mint, pool], DAMM)
///   damm_config  = DAMM_V2_MIGRATION_FEE_ADDRESS[config.migration_fee_option]
struct Migrated {
    pool: Pubkey,
    base_vault: Pubkey,
    quote_vault: Pubkey,
}
fn derive_migrated(config: &Pubkey, base: &Pubkey, quote: &Pubkey) -> Migrated {
    let (hi, lo) = if base > quote { (base, quote) } else { (quote, base) };
    let pool = pda(&[b"pool", config.as_ref(), hi.as_ref(), lo.as_ref()], &DAMM);
    Migrated {
        pool,
        base_vault: pda(&[b"token_vault", base.as_ref(), pool.as_ref()], &DAMM),
        quote_vault: pda(&[b"token_vault", quote.as_ref(), pool.as_ref()], &DAMM),
    }
}

struct Positions {
    first_mint: Keypair,
    second_mint: Keypair,
}
fn position_pda(mint: &Pubkey) -> Pubkey {
    pda(&[b"position", mint.as_ref()], &DAMM)
}
fn nft_account(mint: &Pubkey) -> Pubkey {
    pda(&[b"position_nft_account", mint.as_ref()], &DAMM)
}

fn migrate(t: &mut T, k: &CoinK, damm_config: Pubkey, m: &Migrated) -> Positions {
    let first_mint = Keypair::new();
    let second_mint = Keypair::new();
    let payer = t.env.funded();
    // DBC "flash rents" rent for DAMM's accounts from its own pool authority PDA and gets it back from the payer; on a real
    // cluster that PDA carries SOL (the program comment: "someone has to fund 1 SOL for pool authority")
    t.env.svm.airdrop(&POOL_AUTH, 1_000_000_000).unwrap();
    let mut ixx = ix(
        DBC_ID,
        da::MigrationDammV2 {
            virtual_pool: k.pool,
            migration_metadata: Pubkey::new_unique(), // deprecated and unused by this DBC version
            config: k.dbc_cfg,
            pool_authority: POOL_AUTH,
            pool: m.pool,
            first_position_nft_mint: first_mint.pubkey(),
            first_position_nft_account: nft_account(&first_mint.pubkey()),
            first_position: position_pda(&first_mint.pubkey()),
            second_position_nft_mint: Some(second_mint.pubkey()),
            second_position_nft_account: Some(nft_account(&second_mint.pubkey())),
            second_position: Some(position_pda(&second_mint.pubkey())),
            damm_pool_authority: damm_pool_authority(),
            amm_program: DAMM,
            base_mint: k.base,
            quote_mint: k.quote,
            token_a_vault: m.base_vault,
            token_b_vault: m.quote_vault,
            base_vault: dbc_vault(&k.base, &k.pool),
            quote_vault: dbc_vault(&k.quote, &k.pool),
            payer: payer.pubkey(),
            token_base_program: TOKEN_2022,
            token_quote_program: TOKEN,
            token_2022_program: TOKEN_2022,
            damm_event_authority: damm_event_authority(),
            system_program: SYS,
        },
        dargs::MigrationDammV2 {},
    );
    ixx.accounts.push(AccountMeta::new_readonly(damm_config, false)); // remaining account 0: the DAMM v2 config
    t.env.send(&[cu(1_400_000), ixx], &[&payer, &first_mint, &second_mint]).map_err(|e| e.meta.logs.join("\n")).unwrap();
    Positions { first_mint, second_mint }
}

/// Token-2022 account owner (bytes 32..64).
fn owner_of(t: &T, acct: &Pubkey) -> Pubkey {
    Pubkey::new_from_array(t.env.account(acct).unwrap().data[32..64].try_into().unwrap())
}

fn key_at(d: &[u8], off: usize) -> Pubkey {
    Pubkey::new_from_array(d[off..off + 32].try_into().unwrap())
}

/// A trader swaps on the DAMM pool (swap2 exact in).
fn damm_swap(t: &mut T, k: &CoinK, m: &Migrated, trader: &Keypair, from_base: bool, amount_in: u64, tb: Pubkey, tq: Pubkey) {
    let (input, output) = if from_base { (tb, tq) } else { (tq, tb) };
    let mut args = amount_in.to_le_bytes().to_vec();
    args.extend(0u64.to_le_bytes());
    args.push(0);
    let ixx = dix(
        "swap2",
        vec![
            r(damm_pool_authority()),
            w(m.pool),
            w(input),
            w(output),
            w(m.base_vault), // token A
            w(m.quote_vault), // token B
            r(k.base),
            r(k.quote),
            rs(trader.pubkey()),
            r(TOKEN_2022),
            r(TOKEN),
            r(DAMM),
            r(damm_event_authority()),
            r(DAMM),
        ],
        args,
    );
    t.env.send(&[cu(1_400_000), ixx], &[trader]).map_err(|e| e.meta.logs.join("\n")).unwrap();
}

/// Launches coins until the base mint's bytes sort above (`base_above_quote`) or below the quote mint's, so both seed orders of the
/// DAMM pool PDA (it sorts the two mints) are exercised deterministically although mint keys are random.
fn launch_ordered(t: &mut T, base_above_quote: bool, mode: u8) -> CoinK {
    for i in 0..400 {
        let (k, _) = t.launch(mode, "PixelMarrow", &format!("MARROW{i}"));
        if (k.base > k.quote) == base_above_quote {
            return k;
        }
    }
    panic!("no mint with the wanted order in 400 tries");
}

#[test]
fn full_dbc_graduation_to_damm_claim_fee_and_bind_vault_base_mint_sorts_above_quote() {
    graduation(true, 0);
}
#[test]
fn full_dbc_graduation_to_damm_claim_fee_and_bind_vault_base_mint_sorts_below_quote() {
    graduation(false, 0);
}
#[test]
fn full_dbc_graduation_to_damm_in_real_mode_wrapped_sol_quote() {
    graduation(true, 1);
    graduation(false, 1);
}

fn graduation(base_above_quote: bool, mode: u8) {
    // one unit of the quote: a point in Play (6 decimals), 0.001 SOL in Real
    let unit: u64 = if mode == 0 { PTS } else { 1_000_000 };
    let mut t = setup_with(&[("cp_amm", DAMM)]);
    let damm_config = install_damm_config(&mut t);
    let k = launch_ordered(&mut t, base_above_quote, mode);

    // 1. fill the curve (partial fill up to the graduation price) and check the pool is complete, not yet migrated
    let buyer = t.env.funded();
    let (bought, spent) = t.buy_to_graduation(&k, &buyer, if mode == 0 { 20_000 * PTS } else { 10_000_000_000 });
    assert!(bought > 0 && spent > 0 && spent < if mode == 0 { 20_000 * PTS } else { 10_000_000_000 }, "a partial fill: spent {spent} of the offer");
    let st = onair_litesvm_tests_snap(&t, &k);
    assert_eq!(st.0, 0, "not migrated yet");
    assert!(st.1 >= 1, "curve complete: migration progress {}", st.1);

    // 2. migrate through the real DBC program into the real DAMM v2, at the derived addresses
    let m = derive_migrated(&damm_config, &k.base, &k.quote);
    assert!(!t.env.exists(&m.pool), "no pool before migration");
    let p = migrate(&mut t, &k, damm_config, &m);
    assert_eq!(onair_litesvm_tests_snap(&t, &k).0, 1, "DBC marks the pool migrated");

    // 3. the derivation matches what is really on chain: DAMM's own pool state names these mints and vaults
    let pool_acct = t.env.account(&m.pool).expect("the derived DAMM pool exists after migration");
    assert_eq!(pool_acct.owner, DAMM);
    assert_eq!(key_at(&pool_acct.data, 8 + 160), k.base, "pool.token_a_mint is the coin's base mint");
    assert_eq!(key_at(&pool_acct.data, 8 + 160 + 32), k.quote, "pool.token_b_mint is the quote mint");
    assert_eq!(key_at(&pool_acct.data, 8 + 160 + 64), m.base_vault, "pool.token_a_vault is the derived base vault");
    assert_eq!(key_at(&pool_acct.data, 8 + 160 + 96), m.quote_vault, "pool.token_b_vault is the derived quote vault");
    if mode == 0 && std::env::var("UPDATE_DAMM_FIXTURE").is_ok() {
        // a recorded real migration for the SDK's tests (random mint keys, so recorded rather than compared)
        use anchor_lang::__private::base64::Engine;
        let rec = serde_json::json!({
            "about": "A DBC pool migrated into the real DAMM v2 program in LiteSVM (tests/litesvm/tests/fin_damm.rs). poolData is the first 296 bytes of the DAMM pool account.",
            "migrationFeeOption": 2,
            "baseMint": k.base.to_string(), "quoteMint": k.quote.to_string(), "dammConfig": damm_config.to_string(),
            "pool": m.pool.to_string(), "baseVault": m.base_vault.to_string(), "quoteVault": m.quote_vault.to_string(),
            "poolData": anchor_lang::__private::base64::engine::general_purpose::STANDARD.encode(&pool_acct.data[..296]),
        });
        let path = format!("{}/../../packages/onair-sdk/test/vectors/damm_migrated.json", env!("CARGO_MANIFEST_DIR"));
        std::fs::write(path, serde_json::to_string_pretty(&rec).unwrap() + "\n").unwrap();
    }
    let bv = t.env.account(&m.base_vault).unwrap();
    assert_eq!(key_at(&bv.data, 0), k.base, "the vault holds the base token");
    assert_eq!(key_at(&bv.data, 32), damm_pool_authority(), "owned by the DAMM pool authority");
    assert!(t.env.balance(&m.base_vault) > 0, "base liquidity moved into the DAMM vault");

    // 4. the partner position NFT is owned by onair_coins's fee-claimer PDA (the other one by the coin's creator)
    let owners = [owner_of(&t, &nft_account(&p.first_mint.pubkey())), owner_of(&t, &nft_account(&p.second_mint.pubkey()))];
    let creator = t.creator.pubkey();
    assert!(owners.contains(&fee_claimer()), "one position NFT belongs to the fee claimer: {owners:?}");
    assert!(owners.contains(&creator), "the other to the coin creator: {owners:?}");
    let (partner_mint, partner_nft) = if owners[0] == fee_claimer() {
        (p.first_mint.pubkey(), nft_account(&p.first_mint.pubkey()))
    } else {
        (p.second_mint.pubkey(), nft_account(&p.second_mint.pubkey()))
    };
    let partner_position = position_pda(&partner_mint);
    assert_eq!(key_at(&t.env.account(&partner_position).unwrap().data, 8), m.pool, "the partner position is on the migrated pool");
    // DBC tokens of the migrated coin are no longer tradable on DBC
    let q = t.quote_account(&k, &buyer.pubkey(), 10 * unit);
    let b = t.base_ata(&k, &buyer.pubkey());
    let swap = t.swap_ix(&k, &buyer.pubkey(), q, b, 10 * unit);
    assert!(t.env.send(&[cu(400_000), swap], &[&buyer]).is_err(), "a migrated pool does not swap on DBC");

    // 5. trade on DAMM both ways so fees accrue, then claim through onair_coins end to end
    let trader = t.env.funded();
    let tq = t.env.token_account(&k.quote, &trader.pubkey(), 1_000_000 * unit);
    let tb = t.base_ata(&k, &trader.pubkey());
    damm_swap(&mut t, &k, &m, &trader, false, 200 * unit, tb, tq);
    let got = t.env.balance(&tb);
    assert!(got > 0, "the trader bought base tokens on DAMM");
    damm_swap(&mut t, &k, &m, &trader, true, got / 2, tb, tq);
    damm_swap(&mut t, &k, &m, &trader, false, 200 * unit, tb, tq);

    let hb = pda(&[onair_coins::seeds::HOLDER_BASE, k.coin.as_ref()], &COINS);
    let payer = t.env.payer.pubkey();
    let fund_before = t.env.balance(&k.holder_fund);
    let claim = |t: &T, position: Pubkey, nft: Pubkey| {
        ix(
            COINS,
            ca::ClaimPositionFee {
                config: config_pda(),
                coin: k.coin,
                fee_claimer: fee_claimer(),
                holder_base: hb,
                holder_fund: k.holder_fund,
                base_mint: k.base,
                base_token_program: TOKEN_2022,
                quote_token_program: TOKEN,
                damm_pool_authority: damm_pool_authority(),
                damm_pool: m.pool,
                position,
                token_a_vault: m.base_vault,
                token_b_vault: m.quote_vault,
                token_a_mint: k.base,
                token_b_mint: k.quote,
                position_nft_account: nft,
                damm_event_authority: damm_event_authority(),
                damm_program: DAMM,
                payer,
                system_program: SYS,
            },
            ci::ClaimPositionFee {},
        )
        .tap(|_| {
            let _ = t;
        })
    };
    // the creator's position is not ours to claim
    let (other_mint, other_nft) = if owners[0] == fee_claimer() {
        (p.second_mint.pubkey(), nft_account(&p.second_mint.pubkey()))
    } else {
        (p.first_mint.pubkey(), nft_account(&p.first_mint.pubkey()))
    };
    assert!(t.env.send(&[cu(600_000), claim(&t, position_pda(&other_mint), other_nft)], &[]).is_err(), "the creator's position cannot be claimed through the fee claimer");
    let m1 = t.env.send(&[cu(600_000), claim(&t, partner_position, partner_nft)], &[]).map_err(|e| e.meta.logs.join("\n")).unwrap();
    let ev = events::<onair_coins::PositionFeesClaimed>(&m1.logs);
    assert_eq!(ev.len(), 1);
    let (base_got, quote_got) = (ev[0].base_amount, ev[0].quote_amount);
    assert!(base_got + quote_got > 0, "fees accrued: base {base_got}, quote {quote_got}");
    assert_eq!(t.env.balance(&k.holder_fund) - fund_before, quote_got);
    assert_eq!(t.env.balance(&hb), base_got);
    println!("graduated coin: claimed base {base_got}, quote {quote_got}");

    // 6. bind_damm_vault (R3-6, permissionless) takes only the derived base vault (not a vault of another token or owner)
    let bind = |t: &mut T, who: &Keypair, vault: Pubkey| {
        t.env.send(
            &[ix(
                COINS,
                ca::BindDammVault { coin: k.coin, dbc_config: k.dbc_cfg, damm_vault: vault, damm_pool_authority: damm_pool_authority(), signer: who.pubkey() },
                ci::BindDammVault {},
            )],
            &[who],
        )
    };
    let rando = t.env.funded();
    let keeper = t.keeper.insecure_clone();
    expect_fail(bind(&mut t, &keeper, m.quote_vault), "the quote vault is not the coin's base token");
    expect_fail(bind(&mut t, &keeper, dbc_vault(&k.base, &k.pool)), "DBC's base vault is not owned by the DAMM pool authority");
    bind(&mut t, &rando, m.base_vault).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(t.env.fetch::<Coin>(&k.coin).damm_base_vault, m.base_vault);
}

trait Tap: Sized {
    fn tap(self, f: impl FnOnce(&Self)) -> Self {
        f(&self);
        self
    }
}
impl<T> Tap for T {}

/// (is_migrated, migration_progress) of the coin's DBC pool (byte offsets pinned from idls/dbc.json: 8 + PoolState).
fn onair_litesvm_tests_snap(t: &T, k: &CoinK) -> (u8, u8) {
    let d = t.env.account(&k.pool).unwrap().data;
    (d[305], d[308])
}

/// The derivation for FIXED inputs, pinned: the SDK's `dammMigrated` test asserts the same constants, so the two implementations
/// (find_program_address here, getProgramDerivedAddress there) cannot drift apart.
#[test]
fn derivation_vector_is_pinned() {
    let base: Pubkey = "7xQeVVnZ8b4Gy9JLmMxnSRpFkV6Nt1Y3k8p2uZcN9Dm1".parse().unwrap();
    let quote: Pubkey = "So11111111111111111111111111111111111111112".parse().unwrap();
    let m = derive_migrated(&DAMM_CONFIG_FIXED_BPS_100, &base, &quote);
    let m2 = derive_migrated(&DAMM_CONFIG_FIXED_BPS_100, &quote, &base); // order of the two mints does not matter for the pool
    assert_eq!(m.pool, m2.pool);
    println!("pool {}\nbase_vault {}\nquote_vault {}", m.pool, m.base_vault, m.quote_vault);
    assert_eq!(m.pool.to_string(), PINNED_POOL);
    assert_eq!(m.base_vault.to_string(), PINNED_BASE_VAULT);
    assert_eq!(m.quote_vault.to_string(), PINNED_QUOTE_VAULT);
}
const PINNED_POOL: &str = "6gPppEVwg7Uh54wyfRVcPSJYioUpqeqW9vv9957SD9CY";
const PINNED_BASE_VAULT: &str = "7f3R5nuBgVGJPgF95dkNHhst5jwvs4CnqjuJpw69pFCz";
const PINNED_QUOTE_VAULT: &str = "DgPSjPZU7aPhaE3fEZyT9aNNAXaMbvCSfs5FwVxi1Epv";

/// R4 (NF-C): DBC migrated the coin with a DAMM v2 config that is NOT in the table (this DBC build does not pin the config
/// address). `bind_damm_vault` cannot find the pool, so before this round the coin stayed unbindable forever. The fallback
/// `bind_damm_vault_from_pool` verifies the migrated pool itself (DAMM-owned config whose pool_creator_authority is DBC's pool
/// authority, the pool derived from that config and the coin's mints, mints and vault read from the pool account).
#[test]
fn nf_c_bind_falls_back_to_the_migrated_pool_when_the_config_is_not_in_the_table() {
    let mut t = setup_with(&[("cp_amm", DAMM)]);
    // a content-valid config at an address the program's table does not know
    let table_cfg = install_damm_config(&mut t);
    let untabled = Pubkey::new_unique();
    let lamports = t.env.svm.minimum_balance_for_rent_exemption(8 + 320);
    let (protocol, referral) = {
        let d = t.env.account(&table_cfg).unwrap().data;
        (d[8 + 144], d[8 + 146])
    };
    t.env
        .svm
        .set_account(untabled, Account { lamports, data: damm_config_bytes(7, protocol, referral), owner: DAMM, executable: false, rent_epoch: 0 })
        .unwrap();
    // a decoy config: DAMM-owned, but creatable by anyone (pool_creator_authority = default)
    let decoy = Pubkey::new_unique();
    let mut decoy_data = damm_config_bytes(8, protocol, referral);
    decoy_data[8 + 32..8 + 64].fill(0);
    t.env.svm.set_account(decoy, Account { lamports, data: decoy_data, owner: DAMM, executable: false, rent_epoch: 0 }).unwrap();
    // a config account that DAMM does not own
    let fake = Pubkey::new_unique();
    t.env.svm.set_account(fake, Account { lamports, data: damm_config_bytes(9, protocol, referral), owner: SYS, executable: false, rent_epoch: 0 }).unwrap();

    let k = launch_ordered(&mut t, true, 0);
    let buyer = t.env.funded();
    t.buy_to_graduation(&k, &buyer, 20_000 * PTS);
    let m = derive_migrated(&untabled, &k.base, &k.quote);
    migrate(&mut t, &k, untabled, &m);
    assert_eq!(key_at(&t.env.account(&m.pool).unwrap().data, 8 + 160 + 64), m.base_vault);

    let rando = t.env.funded();
    let table_path = |t: &mut T, vault: Pubkey| {
        t.env.send(
            &[ix(
                COINS,
                ca::BindDammVault { coin: k.coin, dbc_config: k.dbc_cfg, damm_vault: vault, damm_pool_authority: damm_pool_authority(), signer: rando.pubkey() },
                ci::BindDammVault {},
            )],
            &[&rando],
        )
    };
    let fallback = |t: &mut T, config: Pubkey, pool: Pubkey, vault: Pubkey| {
        t.env.send(
            &[ix(
                COINS,
                ca::BindDammVaultFromPool {
                    coin: k.coin,
                    damm_config: config,
                    damm_pool: pool,
                    damm_vault: vault,
                    damm_pool_authority: damm_pool_authority(),
                    signer: rando.pubkey(),
                },
                ci::BindDammVaultFromPool {},
            )],
            &[&rando],
        )
    };
    // the table path cannot bind this pool: the coin would stay unbindable without the fallback
    expect_fail(table_path(&mut t, m.base_vault), "the table derives another pool");
    // the fallback refuses: a config DAMM does not own, a config anyone may create pools under, a pool of another config,
    // the pool's quote vault, a vault of another owner
    expect_fail(fallback(&mut t, fake, m.pool, m.base_vault), "config not owned by DAMM");
    expect_fail(fallback(&mut t, decoy, m.pool, m.base_vault), "decoy config: its pool is another address");
    expect_fail(fallback(&mut t, table_cfg, m.pool, m.base_vault), "the real pool does not belong to the table config");
    expect_fail(fallback(&mut t, untabled, m.pool, m.quote_vault), "not the base vault");
    expect_fail(fallback(&mut t, untabled, m.pool, dbc_vault(&k.base, &k.pool)), "DBC's own vault");
    assert_eq!(t.env.fetch::<Coin>(&k.coin).damm_base_vault, Pubkey::default(), "nothing bound by the refused calls");
    // a decoy pool at the PDA of the decoy config is not DAMM-owned (nobody can create it without DBC's authority); even a
    // DAMM-owned account with the right bytes but a config that anyone could use is refused by the creator-authority check
    let (dv, dp) = onair_coins::damm_base_vault_of(&k.base, &k.quote, &decoy);
    let mut pool_bytes = t.env.account(&m.pool).unwrap().data;
    pool_bytes[8 + 160 + 64..8 + 160 + 96].copy_from_slice(dv.as_ref()); // token_a_vault of the decoy pool
    t.env.svm.set_account(dp, Account { lamports, data: pool_bytes, owner: DAMM, executable: false, rent_epoch: 0 }).unwrap();
    let real_vault = t.env.svm.get_account(&m.base_vault).unwrap();
    t.env.svm.set_account(dv, real_vault).unwrap(); // same mint, same DAMM pool authority owner
    expect_fail(fallback(&mut t, decoy, dp, dv), "a config without DBC's pool authority as creator authority: everything else matches");
    // the verified fallback binds
    fallback(&mut t, untabled, m.pool, m.base_vault).map_err(|e| e.meta.logs.join("\n")).unwrap();
    assert_eq!(t.env.fetch::<Coin>(&k.coin).damm_base_vault, m.base_vault);
    // idempotent, never re-pointed
    fallback(&mut t, untabled, m.pool, m.base_vault).map_err(|e| e.meta.logs.join("\n")).unwrap();
}
