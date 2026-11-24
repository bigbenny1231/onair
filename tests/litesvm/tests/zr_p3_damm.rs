//! Zero-residual round, P3-02: after a DBC pool migrates, the partner's liquidity sits in a Meteora DAMM v2 position
//! whose NFT is owned by onair_coins's fee-claimer PDA. claim_position_fee claims its swap fees into holder_base /
//! holder_fund. The real DAMM v2 program (scripts/chain/build-test-programs.sh damm, pinned commit) runs in LiteSVM;
//! the pool is opened directly on DAMM with the fee-claimer PDA as its position owner (what DBC's migration does for the
//! partner position), because driving a full DBC migration needs the whole curve filled and DBC's own locker setup.
use onair_coins::{accounts as ca, instruction as ci, Coin, CoinsError, DAMM_V2_ID};
use onair_litesvm_tests::coins_helpers::*;
#[path = "../src/coins_flow.rs"]
mod coins_flow;
use coins_flow::*;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;

const DAMM: Pubkey = DAMM_V2_ID;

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

/// An operator allowed to create configs (the `local` build lets anyone be admin).
fn damm_operator(t: &mut T) -> Keypair {
    let op = t.env.funded();
    let operator = pda(&[b"operator", op.pubkey().as_ref()], &DAMM);
    let payer = t.env.payer.pubkey();
    t.env.ok(
        &[dix(
            "create_operator_account",
            vec![w(operator), r(op.pubkey()), rs(op.pubkey()), ws(payer), r(SYS)],
            1u128.to_le_bytes().to_vec(),
        )],
        &[&op],
    );
    op
}

/// Static config `index` with a 1% flat fee, full price range, both-token fee collection.
fn damm_config(t: &mut T, op: &Keypair, index: u64) -> Pubkey {
    let operator = pda(&[b"operator", op.pubkey().as_ref()], &DAMM);
    let payer = t.env.payer.pubkey();
    let config = pda(&[b"config", &index.to_le_bytes()], &DAMM);
    let mut a = index.to_le_bytes().to_vec();
    a.extend(10_000_000u64.to_le_bytes()); // cliff fee numerator: 1%
    a.extend(0u16.to_le_bytes()); // number of periods
    a.extend(0u64.to_le_bytes()); // period frequency
    a.extend(0u64.to_le_bytes()); // reduction factor
    a.push(0); // base fee mode
    a.extend(0u16.to_le_bytes()); // compounding fee bps
    a.push(0); // padding
    a.push(0); // no dynamic fee
    a.extend(4_295_048_016u128.to_le_bytes()); // sqrt min
    a.extend(79_226_673_521_066_979_257_578_248_091u128.to_le_bytes()); // sqrt max
    a.extend([0u8; 32]); // vault config key
    a.extend([0u8; 32]); // pool creator authority (anyone)
    a.push(0); // activation type: slot
    a.push(0); // collect fee mode: both tokens
    a.extend(0u128.to_le_bytes()); // permission
    t.env
        .send(
            &[dix(
                "create_config",
                vec![w(config), r(operator), rs(op.pubkey()), ws(payer), r(SYS), r(damm_event_authority()), r(DAMM)],
                a,
            )],
            &[op],
        )
        .map_err(|e| e.meta.logs.join("\n"))
        .unwrap();
    config
}

struct Damm {
    pool: Pubkey,
    position: Pubkey,
    nft_account: Pubkey,
    mint_a: Pubkey,
    mint_b: Pubkey,
    vault_a: Pubkey,
    vault_b: Pubkey,
    prog_a: Pubkey,
    prog_b: Pubkey,
}

fn prog_of(k: &CoinK, mint: &Pubkey) -> Pubkey {
    if *mint == k.base {
        TOKEN_2022
    } else {
        TOKEN
    }
}

/// Opens a DAMM v2 pool for the coin's mints (A = base when `a_is_base`) with `owner` holding the position NFT.
fn open_pool(t: &mut T, k: &CoinK, config: Pubkey, a_is_base: bool, owner: Pubkey) -> Damm {
    let (mint_a, mint_b) = if a_is_base { (k.base, k.quote) } else { (k.quote, k.base) };
    let payer = t.env.payer.pubkey();
    // the payer funds the initial liquidity: base tokens (set directly) and quote tokens
    let base_ata = t.base_ata(&k.clone(), &payer);
    t.set_base_balance(&base_ata, 1_000_000_000_000);
    let quote_acct = t.quote_account(k, &payer, 1_000_000_000_000);
    let (pay_a, pay_b) = if a_is_base { (base_ata, quote_acct) } else { (quote_acct, base_ata) };
    let hi = if mint_a > mint_b { mint_a } else { mint_b };
    let lo = if mint_a > mint_b { mint_b } else { mint_a };
    let pool = pda(&[b"pool", config.as_ref(), hi.as_ref(), lo.as_ref()], &DAMM);
    let nft = Keypair::new();
    let position = pda(&[b"position", nft.pubkey().as_ref()], &DAMM);
    let nft_account = pda(&[b"position_nft_account", nft.pubkey().as_ref()], &DAMM);
    let vault_a = pda(&[b"token_vault", mint_a.as_ref(), pool.as_ref()], &DAMM);
    let vault_b = pda(&[b"token_vault", mint_b.as_ref(), pool.as_ref()], &DAMM);
    let (prog_a, prog_b) = (prog_of(k, &mint_a), prog_of(k, &mint_b));
    let mut args = ((1_000_000_000u128) << 64).to_le_bytes().to_vec(); // liquidity
    args.extend((1u128 << 64).to_le_bytes()); // sqrt price 1.0
    args.push(0); // activation point: now
    let ixx = dix(
        "initialize_pool",
        vec![
            r(owner),
            ws(nft.pubkey()),
            w(nft_account),
            ws(payer),
            r(config),
            r(damm_pool_authority()),
            w(pool),
            w(position),
            r(mint_a),
            r(mint_b),
            w(vault_a),
            w(vault_b),
            w(pay_a),
            w(pay_b),
            r(prog_a),
            r(prog_b),
            r(TOKEN_2022),
            r(SYS),
            r(damm_event_authority()),
            r(DAMM),
        ],
        args,
    );
    t.env.send(&[cu(1_400_000), ixx], &[&nft]).map_err(|e| e.meta.logs.join("\n")).unwrap();
    Damm { pool, position, nft_account, mint_a, mint_b, vault_a, vault_b, prog_a, prog_b }
}

/// A trader swaps `amount_in` of `from` into the other side of the pool.
fn swap(t: &mut T, k: &CoinK, d: &Damm, trader: &Keypair, from_base: bool, amount_in: u64) {
    let tb = t.base_ata(k, &trader.pubkey());
    let tq = ata_or_acct(t, k, &trader.pubkey());
    let (input, output) = if from_base { (tb, tq) } else { (tq, tb) };
    let mut args = amount_in.to_le_bytes().to_vec();
    args.extend(0u64.to_le_bytes());
    args.push(0); // exact in
    let ixx = dix(
        "swap2",
        vec![
            r(damm_pool_authority()),
            w(d.pool),
            w(input),
            w(output),
            w(d.vault_a),
            w(d.vault_b),
            r(d.mint_a),
            r(d.mint_b),
            rs(trader.pubkey()),
            r(d.prog_a),
            r(d.prog_b),
            r(DAMM), // no referral account
            r(damm_event_authority()),
            r(DAMM),
        ],
        args,
    );
    t.env.send(&[cu(1_400_000), ixx], &[trader]).map_err(|e| e.meta.logs.join("\n")).unwrap();
}

thread_local! { static QUOTE_ACCT: std::cell::RefCell<Option<(Pubkey, Pubkey)>> = const { std::cell::RefCell::new(None) }; }
/// One funded quote token account per trader.
fn ata_or_acct(t: &mut T, k: &CoinK, owner: &Pubkey) -> Pubkey {
    if let Some((o, a)) = QUOTE_ACCT.with(|q| *q.borrow()) {
        if o == *owner {
            return a;
        }
    }
    let a = t.quote_account(k, owner, 1_000_000_000_000);
    QUOTE_ACCT.with(|q| *q.borrow_mut() = Some((*owner, a)));
    a
}

fn claim_ix(t: &T, k: &CoinK, d: &Damm, payer: Pubkey) -> Instruction {
    let _ = t;
    ix(
        COINS,
        ca::ClaimPositionFee {
            config: config_pda(),
            coin: k.coin,
            fee_claimer: fee_claimer(),
            holder_base: pda(&[onair_coins::seeds::HOLDER_BASE, k.coin.as_ref()], &COINS),
            holder_fund: k.holder_fund,
            base_mint: k.base,
            base_token_program: TOKEN_2022,
            quote_token_program: TOKEN,
            damm_pool_authority: damm_pool_authority(),
            damm_pool: d.pool,
            position: d.position,
            token_a_vault: d.vault_a,
            token_b_vault: d.vault_b,
            token_a_mint: d.mint_a,
            token_b_mint: d.mint_b,
            position_nft_account: d.nft_account,
            damm_event_authority: damm_event_authority(),
            damm_program: DAMM,
            payer,
            system_program: SYS,
        },
        ci::ClaimPositionFee {},
    )
}

fn run(a_is_base: bool) {
    let mut t = setup_with(&[("cp_amm", DAMM)]);
    let (k, _) = t.launch(0, "PixelMarrow", "MARROW");
    let op = damm_operator(&mut t);
    let config = damm_config(&mut t, &op, 7);
    let d = open_pool(&mut t, &k, config, a_is_base, fee_claimer());
    // trade both ways so both sides of the pool accrue fees
    let trader = t.env.funded();
    swap(&mut t, &k, &d, &trader, false, 50_000_000);
    let tb_acct = t.base_ata(&k, &trader.pubkey());
    let tb = t.env.balance(&tb_acct);
    assert!(tb > 0, "the trader bought base tokens");
    swap(&mut t, &k, &d, &trader, true, tb / 2);
    swap(&mut t, &k, &d, &trader, false, 50_000_000);

    let hb = pda(&[onair_coins::seeds::HOLDER_BASE, k.coin.as_ref()], &COINS);
    let payer = t.env.payer.pubkey();
    let fund_before = t.env.balance(&k.holder_fund);

    // wrong pool mints: refused before DAMM is called
    let mut bad = Damm { ..clone_damm(&d) };
    bad.mint_a = Pubkey::new_unique();
    let res = t.env.send(&[cu(600_000), claim_ix(&t, &k, &bad, payer)], &[]);
    assert_eq!(err_code(&res), Some(u32::from(CoinsError::BadDammAccount)), "pool of other mints");
    // a position whose NFT is not the fee claimer's cannot be claimed through us (DAMM refuses our signature)
    // (same coin mints, a second DAMM config, position NFT held by a wallet)
    let config2 = damm_config(&mut t, &op, 8);
    let owner = t.env.funded().pubkey();
    let other = open_pool(&mut t, &k, config2, a_is_base, owner);
    let res = t.env.send(&[cu(600_000), claim_ix(&t, &k, &other, payer)], &[]);
    assert!(res.is_err(), "someone else's position");
    // a fake DAMM program is refused
    let mut ixx = claim_ix(&t, &k, &d, payer);
    let n = ixx.accounts.len();
    ixx.accounts[n - 3].pubkey = Pubkey::new_unique();
    assert!(t.env.send(&[cu(600_000), ixx], &[]).is_err(), "fake DAMM program");

    // the claim: anyone may call; fees land in the coin's own accounts only
    let m = t.env.send(&[cu(600_000), claim_ix(&t, &k, &d, payer)], &[]).map_err(|e| e.meta.logs.join("\n")).unwrap();
    let ev = events::<onair_coins::PositionFeesClaimed>(&m.logs);
    assert_eq!(ev.len(), 1);
    let (base_got, quote_got) = (ev[0].base_amount, ev[0].quote_amount);
    assert!(base_got + quote_got > 0, "fees accrued: base {base_got}, quote {quote_got}");
    assert_eq!(t.env.balance(&k.holder_fund) - fund_before, quote_got);
    assert_eq!(t.env.balance(&hb), base_got);
    let c: Coin = t.env.fetch(&k.coin);
    assert_eq!((c.holder_fund_in, c.holder_base_in), (quote_got, base_got), "booked as inflow");
    println!("a_is_base={a_is_base}: claimed base {base_got}, quote {quote_got}");
    // nothing left: a second claim books nothing
    let m = t.env.send(&[cu(600_000), claim_ix(&t, &k, &d, payer)], &[]).map_err(|e| e.meta.logs.join("\n")).unwrap();
    let ev = events::<onair_coins::PositionFeesClaimed>(&m.logs);
    assert_eq!((ev[0].base_amount, ev[0].quote_amount), (0, 0));
}

fn clone_damm(d: &Damm) -> Damm {
    Damm {
        pool: d.pool,
        position: d.position,
        nft_account: d.nft_account,
        mint_a: d.mint_a,
        mint_b: d.mint_b,
        vault_a: d.vault_a,
        vault_b: d.vault_b,
        prog_a: d.prog_a,
        prog_b: d.prog_b,
    }
}

#[test]
fn p3_02_damm_position_fees_are_claimed_into_the_holder_accounts_base_is_token_a() {
    run(true);
}

#[test]
fn p3_02_damm_position_fees_are_claimed_into_the_holder_accounts_base_is_token_b() {
    run(false);
}
