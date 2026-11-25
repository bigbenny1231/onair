//! fin-chain item 1: a market's creator lists a perp on its own creator-funded market from the app (no admin signature),
//! with every safety bound of the admin path intact: the creator must have funded the market itself, the market is open,
//! standard terms (no house channel, default borrow fee, keeper = creator), the per-market 25% reserve cap (P2-05), the
//! allowance's max_per_draw, the Oracle-LP based open-interest cap (RT-B-3) and the creator's bond exposure.
#[path = "../src/perps_helpers.rs"]
mod perps_helpers;
use perps_helpers::*;

use anchor_lang::prelude::Pubkey;
use onair_markets::MarketLink;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_signer::Signer;

const LONG: u8 = 0;
const DEFAULT_BORROW: u16 = onair_math::perps::DEFAULT_BORROW_BPS_PER_HOUR;

fn creator_pda(w: &Pubkey) -> Pubkey {
    pda(&[onair_core::seeds::CREATOR, w.as_ref()], &onair_core::ID)
}

fn plain_creator(env: &mut Env, bond: u64) -> Keypair {
    let c = env.stack.creator(&mut env.svm, false, bond);
    env.svm.airdrop(&c.pubkey(), 10_000_000_000).unwrap();
    c
}

fn create_as(env: &Env, k: &MarketKeys, id: u64, secs: i64, who: &Pubkey) -> Instruction {
    let mut ix = env.create_market_ix(k, id, secs, 5000);
    ix.accounts[0].pubkey = *who;
    ix.accounts[1].pubkey = creator_pda(who);
    ix
}

/// A market created and funded by the plain creator `c` alone (one transaction, the creator signs).
fn creator_market(env: &mut Env, c: &Keypair, id: u64, seed: u64) -> MarketKeys {
    let k = MarketKeys::derive(id);
    let create = create_as(env, &k, id, 3_600, &c.pubkey());
    let dep = env.deposit_ix_as(&k, &c.pubkey(), &c.pubkey(), seed, None);
    env.ok(&[create, dep], c, &[]);
    k
}

/// create_market of onair_perps signed by `who` instead of the admin.
fn perp_as(env: &Env, k: &MarketKeys, who: &Pubkey, kind: u8, is_house: bool, borrow: u16) -> (Instruction, PerpKeys) {
    let link: MarketLink = env.get_anchor(&k.link);
    let cut = onair_perps::latest_cut(env.now(), link.end_ts);
    let (mut ix, keys) = env.create_perp_ix(k, kind, cut, is_house, borrow);
    ix.accounts[0].pubkey = *who;
    (ix, keys)
}

#[test]
fn creator_lists_a_perp_on_its_own_funded_market() {
    let mut env = Env::new();
    let c = plain_creator(&mut env, 1_000_000 * UNIT);
    let k = creator_market(&mut env, &c, 52_001, 5_000 * UNIT);
    let (ix, keys) = perp_as(&env, &k, &c.pubkey(), onair_perps::kind::CONTINUOUS, false, DEFAULT_BORROW);
    let before = env.svm.get_account(&c.pubkey()).unwrap().lamports;
    env.ok(&[ix], &c, &[]);
    let after = env.svm.get_account(&c.pubkey()).unwrap().lamports;
    assert!(after < before, "the creator pays the rent");
    let p = env.perp(&keys);
    assert_eq!(p.market_link, k.link);
    assert_eq!(p.is_house, 0);
    assert_eq!(p.keeper, c.pubkey(), "a creator perp's keeper is the creator");
    assert!(p.oi_cap > 0);
    assert_eq!(p.borrow_bps_hour, DEFAULT_BORROW);
    // the perp trades: warm the mark and open a position, close it again
    env.settle_mark_at_z(&keys, 0);
    let (u, ut) = env.user(10_000 * UNIT);
    let (pos, _) = env.open(&keys, &u, ut, LONG, 5 * UNIT, 5);
    assert!(env.perp(&keys).total_reserved > 0);
    let ix = env.exit_ix(&keys, "close", &u.pubkey(), &pos, &u.pubkey(), ut);
    env.ok(&[ix], &u, &[]);
    assert_eq!(env.perp(&keys).open_positions, 0);
    env.check_vaults();
}

#[test]
fn creator_listing_abuse_cases_are_refused() {
    let mut env = Env::new();
    let c = plain_creator(&mut env, 1_000_000 * UNIT);
    let k = creator_market(&mut env, &c, 52_010, 5_000 * UNIT);

    // another wallet (even a registered creator) cannot list on someone else's market
    let other = plain_creator(&mut env, 1_000_000 * UNIT);
    let (ix, _) = perp_as(&env, &k, &other.pubkey(), onair_perps::kind::CONTINUOUS, false, DEFAULT_BORROW);
    env.fails(&[ix], &other, &[], "NotAdmin");
    // a random wallet neither
    let rnd = env.user(0).0;
    let (ix, _) = perp_as(&env, &k, &rnd.pubkey(), onair_perps::kind::CONTINUOUS, false, DEFAULT_BORROW);
    env.fails(&[ix], &rnd, &[], "NotAdmin");

    // a creator cannot make a house channel perp (it would hand it the freeze_moment keeper path), nor pick the borrow fee
    let (ix, _) = perp_as(&env, &k, &c.pubkey(), onair_perps::kind::CONTINUOUS, true, DEFAULT_BORROW);
    env.fails(&[ix], &c, &[], "CreatorPerpTerms");
    for b in [0u16, 2, 500] {
        let (ix, _) = perp_as(&env, &k, &c.pubkey(), onair_perps::kind::CONTINUOUS, false, b);
        env.fails(&[ix], &c, &[], "CreatorPerpTerms");
    }
    // the cut gap still binds (cut past latest_cut)
    let link: MarketLink = env.get_anchor(&k.link);
    let (mut ix, _) = perp_as(&env, &k, &c.pubkey(), onair_perps::kind::MOMENT, false, DEFAULT_BORROW);
    let late = onair_perps::latest_cut(env.now(), link.end_ts) + 1;
    // CreatePerpArgs { sym[16], kind, mode, cut_ts, ... }: cut_ts sits at data offset 8 + 16 + 1 + 1
    ix.data[8 + 18..8 + 26].copy_from_slice(&late.to_le_bytes());
    env.fails(&[ix], &c, &[], "BadCut");
    // an unknown kind is refused too
    let (ix, _) = perp_as(&env, &k, &c.pubkey(), 7, false, DEFAULT_BORROW);
    env.fails(&[ix], &c, &[], "BadKind");

    // listed once only
    let (ix, _) = perp_as(&env, &k, &c.pubkey(), onair_perps::kind::MOMENT, false, DEFAULT_BORROW);
    env.ok(&[ix], &c, &[]);
    env.warp(1);
    let (ix, _) = perp_as(&env, &k, &c.pubkey(), onair_perps::kind::CONTINUOUS, false, DEFAULT_BORROW);
    env.fails(&[ix], &c, &[], "already in use");
}

#[test]
fn creator_cannot_list_on_a_market_the_admin_funded_or_a_house_market() {
    let mut env = Env::new();
    let c = plain_creator(&mut env, 1_000_000 * UNIT);
    // the creator creates, the ADMIN funds it: creator_deposits stays 0
    let k = MarketKeys::derive(52_020);
    let create = create_as(&env, &k, 52_020, 3_600, &c.pubkey());
    let dep = env.deposit_ix_as(&k, &env.admin.pubkey(), &c.pubkey(), 5_000 * UNIT, None);
    let adm = env.admin.insecure_clone();
    env.ok(&[create, dep], &c, &[&adm]);
    assert_eq!(env.get_anchor::<MarketLink>(&k.link).creator_deposits, 0);
    let (ix, _) = perp_as(&env, &k, &c.pubkey(), onair_perps::kind::CONTINUOUS, false, DEFAULT_BORROW);
    env.fails(&[ix], &c, &[], "CreatorNotFunded");
    // the admin lists it, unchanged (any terms)
    let (ix, keys) = env.create_perp_ix(&k, onair_perps::kind::CONTINUOUS, onair_perps::latest_cut(env.now(), env.get_anchor::<MarketLink>(&k.link).end_ts), true, 5);
    env.ok(&[ix], &adm, &[]);
    assert_eq!(env.perp(&keys).is_house, 1);
    assert_eq!(env.perp(&keys).borrow_bps_hour, 5);

    // a house market (funded by the admin; its creator is the house wallet) cannot be listed by the house wallet
    let hk = env.create_market(52_021, 3_600, 5000);
    env.deposit(&hk, 5_000 * UNIT);
    let house = env.creator.insecure_clone();
    let (ix, _) = perp_as(&env, &hk, &house.pubkey(), onair_perps::kind::CONTINUOUS, false, DEFAULT_BORROW);
    env.fails(&[ix], &house, &[], "CreatorNotFunded");
}

#[test]
fn creator_perp_keeps_the_tempo_bounds() {
    // (a) per-market 25% reserve cap, (b) allowance max_per_draw, (c) the Oracle-LP open interest cap.
    let mut env = Env::new();
    let c = plain_creator(&mut env, 1_000_000 * UNIT);
    let k = creator_market(&mut env, &c, 52_030, 5_000 * UNIT);
    let (ix, keys) = perp_as(&env, &k, &c.pubkey(), onair_perps::kind::CONTINUOUS, false, DEFAULT_BORROW);
    env.ok(&[ix], &c, &[]);
    env.settle_mark_at_z(&keys, 0);
    let (u, ut) = env.user(1_000_000 * UNIT);

    // (c) open interest: more notional than the cap room is refused, the room itself fits
    let room = env.oi_room(&keys, LONG);
    assert!(room > 0);
    let (ix, _) = env.open_ix(&keys, &u.pubkey(), ut, LONG, (room / 5) * 2, 5, 1_000_000);
    env.fails(&[ix], &u, &[], "OpenInterestCap");
    let (ix, _) = env.open_ix(&keys, &u.pubkey(), ut, LONG, room / 5 / 2, 5, 1_000_000);
    env.ok(&[ix], &u, &[]);

    // (b) max_per_draw: a reserve above the allowance's per-draw limit is refused
    let key = env.tempo.allowance(&onair_perps::ID);
    let mut al: quorum_vaults::Allowance = env.get_anchor(&key);
    let space = env.svm.get_account(&key).unwrap().data.len();
    let orig = al.max_per_draw;
    al.max_per_draw = 1; // 1 base unit
    env.set_anchor(key, quorum_vaults::ID, &al, space);
    let (ix, _) = env.open_ix(&keys, &u.pubkey(), ut, LONG, UNIT, 5, 1_000_000);
    env.fails(&[ix], &u, &[], "OverMaxDraw");
    al.max_per_draw = orig;

    // (a) per-market cap: a small max_outstanding (reserved so far already near it) refuses more reserve
    let held = env.perp(&keys).total_reserved;
    al.max_outstanding = held * 4; // 25% of it == what the market already holds
    env.set_anchor(key, quorum_vaults::ID, &al, space);
    let (ix, _) = env.open_ix(&keys, &u.pubkey(), ut, LONG, UNIT, 5, 1_000_000);
    env.fails(&[ix], &u, &[], "MarketDrawCap");
    env.check_vaults();
}

#[test]
fn creator_listing_is_bounded_by_the_creators_bond_through_the_market_funding() {
    // The perp adds no exposure of its own (Tempo carries the trader gain); the market's liquidity already sits on the
    // creator's bond, so a creator without a bond for the seed never gets a funded market to list on.
    let mut env = Env::new();
    let poor = plain_creator(&mut env, 10 * UNIT);
    let k = MarketKeys::derive(52_040);
    let create = create_as(&env, &k, 52_040, 3_600, &poor.pubkey());
    let dep = env.deposit_ix_as(&k, &poor.pubkey(), &poor.pubkey(), 5_000 * UNIT, None);
    env.fails(&[create, dep], &poor, &[], "ExposureCapExceeded");
    assert!(!env.exists(&k.link));
}
