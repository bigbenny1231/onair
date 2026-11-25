//! ZR5 (judge R5) onair_perps: M1 (stray escrow tokens are swept by delist_market, real position state still refuses) and L1 (after a
//! delist only the admin may list that market again).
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


fn transfer_ix(from: &Pubkey, to: &Pubkey, owner: &Pubkey, amount: u64) -> Instruction {
    let mut data = vec![3u8];
    data.extend_from_slice(&amount.to_le_bytes());
    Instruction {
        program_id: spl_token(),
        accounts: vec![
            anchor_lang::prelude::AccountMeta::new(*from, false),
            anchor_lang::prelude::AccountMeta::new(*to, false),
            anchor_lang::prelude::AccountMeta::new_readonly(*owner, true),
        ],
        data,
    }
}

/// M1: the squatter sends 1 base unit (then more) to its perp's escrow with a plain SPL transfer; delist used to refuse (escrow != 0).
/// Now the dust goes to the admin's token account and the listing is removed; real state still refuses, and the sink must be the mint's.
#[test]
fn m1_dust_in_the_escrow_cannot_block_a_delist() {
    let mut env = Env::new();
    make_sink(&mut env);
    let c = plain_creator(&mut env, 1_000_000 * UNIT);
    let ct = env.token_account(&c.pubkey(), 100 * UNIT);
    let k = creator_market(&mut env, &c, 52_301, 5_000 * UNIT);
    let (ix, keys) = perp_as(&env, &k, &c.pubkey(), onair_perps::kind::MOMENT, false, DEFAULT_BORROW);
    env.ok(&[ix], &c, &[]);
    env.ok(&[transfer_ix(&ct, &keys.escrow, &c.pubkey(), 1)], &c, &[]);
    env.ok(&[transfer_ix(&ct, &keys.escrow, &c.pubkey(), 7 * UNIT)], &c, &[]);
    assert_eq!(env.balance(&keys.escrow), 7 * UNIT + 1, "the dust is in the escrow");
    let adm = env.admin.insecure_clone();
    // a sink of another mint (or the escrow itself) is refused
    let wrong = env.token_account(&adm.pubkey(), 0);
    let other_mint = Pubkey::new_unique();
    env.set_token(wrong, &other_mint, &adm.pubkey(), 0);
    env.fails(&[delist_to_ix(&env, &keys, &c.pubkey(), &wrong)], &adm, &[], "BadSweepAccount");
    env.fails(&[delist_to_ix(&env, &keys, &c.pubkey(), &keys.escrow)], &adm, &[], "ConstraintDuplicateMutableAccount");
    let rent_before = env.svm.get_account(&c.pubkey()).unwrap().lamports;
    env.ok(&[delist_ix(&env, &keys, &c.pubkey())], &adm, &[]);
    assert_eq!(env.balance(&sink_key()), 7 * UNIT + 1, "the dust went to the admin's token account");
    assert!(env.svm.get_account(&keys.perp).map_or(true, |a| a.lamports == 0), "the perp closed");
    assert!(env.svm.get_account(&keys.escrow).map_or(true, |a| a.lamports == 0), "the escrow closed");
    assert!(env.svm.get_account(&c.pubkey()).unwrap().lamports > rent_before, "the rent still goes to the creator");

    // a perp with real state still refuses, with or without dust in the escrow
    let k3 = creator_market(&mut env, &c, 52_302, 5_000 * UNIT);
    let (ix, keys3) = perp_as(&env, &k3, &c.pubkey(), onair_perps::kind::CONTINUOUS, false, DEFAULT_BORROW);
    env.ok(&[ix], &c, &[]);
    env.settle_mark_at_z(&keys3, 0);
    let (u, ut) = env.user(10_000 * UNIT);
    let (pos, _) = env.open(&keys3, &u, ut, LONG, 5 * UNIT, 5);
    env.ok(&[transfer_ix(&ct, &keys3.escrow, &c.pubkey(), 3)], &c, &[]);
    env.fails(&[delist_ix(&env, &keys3, &c.pubkey())], &adm, &[], "PerpInUse");
    let ix = env.exit_ix(&keys3, "close", &u.pubkey(), &pos, &u.pubkey(), ut);
    env.ok(&[ix], &u, &[]);
    env.fails(&[delist_ix(&env, &keys3, &c.pubkey())], &adm, &[], "PerpInUse");
}

/// L1: after the admin delists a squatted perp the creator cannot list the market again (RelistLocked); the admin can, and may delist
/// again later (the marker already exists).
#[test]
fn l1_after_a_delist_only_the_admin_can_relist() {
    let mut env = Env::new();
    make_sink(&mut env);
    let c = plain_creator(&mut env, 1_000_000 * UNIT);
    let k = creator_market(&mut env, &c, 52_311, 5_000 * UNIT);
    let (ix, keys) = perp_as(&env, &k, &c.pubkey(), onair_perps::kind::MOMENT, false, DEFAULT_BORROW);
    env.ok(&[ix], &c, &[]);
    let adm = env.admin.insecure_clone();
    env.ok(&[delist_ix(&env, &keys, &c.pubkey())], &adm, &[]);
    let marker = pda(&[onair_perps::seeds::DELISTED, k.link.as_ref()], &onair_perps::ID);
    assert_eq!(env.svm.get_account(&marker).unwrap().owner, onair_perps::ID, "the lock marker exists");
    // the creator tries to relist first, in a later transaction: refused
    let (ix, _) = perp_as(&env, &k, &c.pubkey(), onair_perps::kind::MOMENT, false, DEFAULT_BORROW);
    env.fails(&[ix], &c, &[], "RelistLocked");
    // the admin lists its own terms
    let link: MarketLink = env.get_anchor(&k.link);
    let cut = onair_perps::latest_cut(env.now(), link.end_ts);
    let (ix, keys2) = env.create_perp_ix(&k, onair_perps::kind::CONTINUOUS, cut, true, 5);
    env.ok(&[ix], &adm, &[]);
    // and may delist again (marker exists already) and list again
    env.ok(&[delist_ix(&env, &keys2, &c.pubkey())], &adm, &[]);
    let (ix, _) = env.create_perp_ix(&k, onair_perps::kind::CONTINUOUS, cut, true, 5);
    env.ok(&[ix], &adm, &[]);
    // a market that was never delisted is unaffected: the creator lists it as before
    let k2 = creator_market(&mut env, &c, 52_312, 5_000 * UNIT);
    let (ix, _) = perp_as(&env, &k2, &c.pubkey(), onair_perps::kind::MOMENT, false, DEFAULT_BORROW);
    env.ok(&[ix], &c, &[]);
}

/// L1 edge: a squatter pre-funds the (empty, system-owned) marker address with lamports; the delist still creates the marker.
#[test]
fn l1_a_prefunded_marker_address_does_not_block_the_delist() {
    let mut env = Env::new();
    make_sink(&mut env);
    let c = plain_creator(&mut env, 1_000_000 * UNIT);
    let k = creator_market(&mut env, &c, 52_321, 5_000 * UNIT);
    let (ix, keys) = perp_as(&env, &k, &c.pubkey(), onair_perps::kind::MOMENT, false, DEFAULT_BORROW);
    env.ok(&[ix], &c, &[]);
    let marker = pda(&[onair_perps::seeds::DELISTED, k.link.as_ref()], &onair_perps::ID);
    env.svm.airdrop(&marker, 1_000_000).unwrap();
    let adm = env.admin.insecure_clone();
    env.ok(&[delist_ix(&env, &keys, &c.pubkey())], &adm, &[]);
    assert_eq!(env.svm.get_account(&marker).unwrap().owner, onair_perps::ID);
    let (ix, _) = perp_as(&env, &k, &c.pubkey(), onair_perps::kind::MOMENT, false, DEFAULT_BORROW);
    env.fails(&[ix], &c, &[], "RelistLocked");
}
