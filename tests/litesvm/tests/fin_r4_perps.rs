//! Fourth final round, onair_perps (+ the appended MarketLink.is_house in onair_markets): NF-E (a house operator's own market
//! gets a HOUSE perp, never a creator perp without the freeze guard), NF-F (a creator perp's symbol is the market's name; the admin
//! can delist an untraded perp to replace a squatted listing).
#[path = "../src/perps_helpers.rs"]
mod perps_helpers;
use perps_helpers::*;

use anchor_lang::prelude::Pubkey;
use anchor_lang::{InstructionData, ToAccountMetas};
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
fn creator_market(env: &mut Env, c: &Keypair, id: u64, seed: u64) -> MarketKeys {
    let k = MarketKeys::derive(id);
    let create = create_as(env, &k, id, 3_600, &c.pubkey());
    let dep = env.deposit_ix_as(&k, &c.pubkey(), &c.pubkey(), seed, None);
    env.ok(&[create, dep], c, &[]);
    k
}
fn perp_as(env: &Env, k: &MarketKeys, who: &Pubkey, kind: u8, is_house: bool, borrow: u16) -> (Instruction, PerpKeys) {
    let link: MarketLink = env.get_anchor(&k.link);
    let cut = onair_perps::latest_cut(env.now(), link.end_ts);
    let (mut ix, keys) = env.create_perp_ix(k, kind, cut, is_house, borrow);
    ix.accounts[0].pubkey = *who;
    (ix, keys)
}
fn delist_ix(env: &Env, k: &PerpKeys, rent_to: &Pubkey) -> Instruction {
    delist_to_ix(env, k, rent_to, &sink_key())
}
/// The admin's token account that takes stray escrow tokens (ZR5 M1); a test creates it with `make_sink`.
fn sink_key() -> Pubkey {
    Pubkey::new_from_array([9u8; 32])
}
fn make_sink(env: &mut Env) {
    let (mint, admin) = (env.pts_mint, env.admin.pubkey());
    env.set_token(sink_key(), &mint, &admin, 0);
}
fn delist_to_ix(env: &Env, k: &PerpKeys, rent_to: &Pubkey, dust_to: &Pubkey) -> Instruction {
    Instruction {
        program_id: onair_perps::ID,
        accounts: onair_perps::accounts::DelistPerpMarket {
            admin: env.admin.pubkey(),
            core_config: core_config(),
            perp_market: k.perp,
            market_link: k.m.link,
            escrow: k.escrow,
            grantee_auth: grantee(&onair_perps::ID),
            rent_to: *rent_to,
            token_program: spl_token(),
            dust_to: *dust_to,
            delist_marker: pda(&[onair_perps::seeds::DELISTED, k.m.link.as_ref()], &onair_perps::ID),
            system_program: system(),
        }
        .to_account_metas(None),
        data: onair_perps::instruction::DelistMarket {}.data(),
    }
}

/// NF-E: a house operator (an onair_core Creator with is_house) that funds its own market as a non-admin used to get a perp with
/// is_house = false, i.e. without the house freeze guard (the keeper path). Now MarketLink remembers the house flag at creation and
/// the creator listing becomes a HOUSE perp whose keeper is the operator.
#[test]
fn nf_e_a_house_operators_own_market_gets_a_house_perp() {
    let mut env = Env::new();
    let house = env.creator.insecure_clone();
    env.svm.airdrop(&house.pubkey(), 10_000_000_000).unwrap();
    let id = 52_101;
    let k = MarketKeys::derive(id);
    let create = env.create_market_ix(&k, id, 3_600, 5000);
    let dep = env.deposit_ix_as(&k, &house.pubkey(), &house.pubkey(), 5_000 * UNIT, None);
    env.ok(&[create, dep], &house, &[]);
    let link: MarketLink = env.get_anchor(&k.link);
    assert!(link.is_house, "the link records that its creator is a house operator");
    assert!(link.creator_deposits > 0 && link.lp_deposited > 0);
    // it still cannot ask for a house flag or pick terms: only the standard terms are accepted
    let (ix, _) = perp_as(&env, &k, &house.pubkey(), onair_perps::kind::CONTINUOUS, true, DEFAULT_BORROW);
    env.fails(&[ix], &house, &[], "CreatorPerpTerms");
    // the listing goes through as a house perp: freeze_moment works for the operator (keeper), is_house = 1
    let (ix, keys) = perp_as(&env, &k, &house.pubkey(), onair_perps::kind::MOMENT, false, DEFAULT_BORROW);
    env.ok(&[ix], &house, &[]);
    let p = env.perp(&keys);
    assert_eq!(p.is_house, 1, "treated as a house channel: the freeze guard applies");
    assert_eq!(p.keeper, house.pubkey());
    let now = env.now();
    env.ok(&[env.freeze_ix(&keys, &house.pubkey(), now + 30)], &house, &[]);
    // a plain creator's perp stays a creator perp (no freeze path)
    let c = plain_creator(&mut env, 1_000_000 * UNIT);
    let ck = creator_market(&mut env, &c, 52_102, 5_000 * UNIT);
    assert!(!env.get_anchor::<MarketLink>(&ck.link).is_house);
    let (ix, ckeys) = perp_as(&env, &ck, &c.pubkey(), onair_perps::kind::MOMENT, false, DEFAULT_BORROW);
    env.ok(&[ix], &c, &[]);
    assert_eq!(env.perp(&ckeys).is_house, 0);
    env.fails(&[env.freeze_ix(&ckeys, &c.pubkey(), now + 30)], &c, &[], "NotHouse");
}

/// NF-F: a creator perp's symbol is derived from its market's name (first 16 bytes), whatever the creator passes: no
/// impersonating another listing. The admin keeps free text.
#[test]
fn nf_f_creator_perp_symbol_is_the_markets_name() {
    let mut env = Env::new();
    let c = plain_creator(&mut env, 1_000_000 * UNIT);
    let k = creator_market(&mut env, &c, 52_201, 5_000 * UNIT);
    let (ix, keys) = perp_as(&env, &k, &c.pubkey(), onair_perps::kind::CONTINUOUS, false, DEFAULT_BORROW);
    assert_eq!(&ix.data[8..8 + 16], &sym("BOTS-SWEEP"), "the creator passed a free-text symbol");
    env.ok(&[ix], &c, &[]);
    assert_eq!(env.perp(&keys).sym, sym("Blue wins set 52"), "listed under the market's own name instead");
    // the admin may still pick any symbol
    let k2 = env.create_market(52_202, 3_600, 5000);
    env.deposit(&k2, 5_000 * UNIT);
    let cut = onair_perps::latest_cut(env.now(), env.get_anchor::<MarketLink>(&k2.link).end_ts);
    let (ix, keys2) = env.create_perp_ix(&k2, onair_perps::kind::CONTINUOUS, cut, false, DEFAULT_BORROW);
    let adm = env.admin.insecure_clone();
    env.ok(&[ix], &adm, &[]);
    assert_eq!(env.perp(&keys2).sym, sym("BOTS-SWEEP"));
}

/// NF-F: a creator squats the market's single perp slot with its own (earliest) cut; the admin delists it (nobody traded it) and
/// lists its own terms; a perp that was traded cannot be delisted; only the admin can delist.
#[test]
fn nf_f_admin_replaces_a_squatted_listing_but_not_a_traded_one() {
    let mut env = Env::new();
    make_sink(&mut env);
    let c = plain_creator(&mut env, 1_000_000 * UNIT);
    let k = creator_market(&mut env, &c, 52_211, 5_000 * UNIT);
    let (mut ix, keys) = perp_as(&env, &k, &c.pubkey(), onair_perps::kind::MOMENT, false, DEFAULT_BORROW);
    let early_cut = env.now() + 600;
    ix.data[8 + 18..8 + 26].copy_from_slice(&early_cut.to_le_bytes()); // the squatter picks the earliest cut it likes
    env.ok(&[ix], &c, &[]);
    assert_eq!(env.perp(&keys).cut_ts, early_cut);

    // not the admin: refused (the creator itself too)
    let before = env.svm.get_account(&c.pubkey()).unwrap().lamports;
    let mut bad = delist_ix(&env, &keys, &c.pubkey());
    bad.accounts[0].pubkey = c.pubkey();
    env.fails(&[bad], &c, &[], "NotAdmin");
    // the rent goes to the market's creator wallet only
    let stranger = Pubkey::new_unique();
    let adm = env.admin.insecure_clone();
    env.fails(&[delist_ix(&env, &keys, &stranger)], &adm, &[], "WrongLink");

    env.ok(&[delist_ix(&env, &keys, &c.pubkey())], &adm, &[]);
    assert!(env.svm.get_account(&keys.perp).is_none() || env.svm.get_account(&keys.perp).unwrap().lamports == 0, "the perp closed");
    assert!(env.svm.get_account(&keys.escrow).is_none() || env.svm.get_account(&keys.escrow).unwrap().lamports == 0, "the escrow closed");
    assert!(env.svm.get_account(&c.pubkey()).unwrap().lamports > before, "the rent went back to the creator");

    // the admin lists the market on its own terms (cut at the latest allowed, house terms)
    let link: MarketLink = env.get_anchor(&k.link);
    let cut = onair_perps::latest_cut(env.now(), link.end_ts);
    let (ix, keys2) = env.create_perp_ix(&k, onair_perps::kind::CONTINUOUS, cut, true, 5);
    env.ok(&[ix], &adm, &[]);
    assert_eq!(keys2.perp, keys.perp, "same slot");
    assert_eq!(env.perp(&keys2).cut_ts, cut);

    // a perp somebody traded cannot be delisted
    let k3 = creator_market(&mut env, &c, 52_212, 5_000 * UNIT);
    let (ix, keys3) = perp_as(&env, &k3, &c.pubkey(), onair_perps::kind::CONTINUOUS, false, DEFAULT_BORROW);
    env.ok(&[ix], &c, &[]);
    env.settle_mark_at_z(&keys3, 0);
    let (u, ut) = env.user(10_000 * UNIT);
    let (pos, _) = env.open(&keys3, &u, ut, LONG, 5 * UNIT, 5);
    env.fails(&[delist_ix(&env, &keys3, &c.pubkey())], &adm, &[], "PerpInUse");
    let ix = env.exit_ix(&keys3, "close", &u.pubkey(), &pos, &u.pubkey(), ut);
    env.ok(&[ix], &u, &[]);
    env.fails(&[delist_ix(&env, &keys3, &c.pubkey())], &adm, &[], "PerpInUse"); // it was traded once: history stays
}
