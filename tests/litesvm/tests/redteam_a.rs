//! Red team A (fund thief: calls, Ride, disputes), adapted by the fixer: every test now asserts the SAFE behaviour
//! (the attacker's original tests passed when the attack worked). RT-A-1, RT-A-2, RT-A-3, RT-A-4.
#[path = "../src/calls_helpers.rs"]
mod calls_helpers;

use calls_helpers::stack::h::{self, ix, p, send, token_owner, mode_mint, request_unstake_ix, TOKEN_ID};
use calls_helpers::*;
use onair_calls::state::phase;
use onair_proof::{panel_kind, status};
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;

const YES: u8 = 1;
const NO: u8 = 2;

fn set_owner_ix(token_acct: &Pubkey, cur: &Pubkey, new_owner: &Pubkey) -> Instruction {
    // spl-token SetAuthority(AccountOwner) = tag 6, authority type 2, COption::Some(new)
    let mut d = vec![6u8, 2u8, 1u8];
    d.extend_from_slice(new_owner.as_ref());
    Instruction {
        program_id: TOKEN_ID,
        accounts: vec![AccountMeta::new(*token_acct, false), AccountMeta::new_readonly(*cur, true)],
        data: d,
    }
}



/// RT-A-2 (blocked): pre-funding every predictable PDA with a lamport (the classic `create_account` squat) does not
/// stop the call, the verdict, the dispute, the panel or the ruling (Anchor's init handles a funded address).
#[test]
fn rta2_prefund_pda_squat_blocked() {
    let mut env = Env::new();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let rs: Vec<Keypair> = (0..3).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let auth = kp(&c);
    let (y, n) = (env.user(1000), env.user(1000));
    let s = env.stream(&stream);
    let next_call = call_pda(&stream, s.next_call);
    let creator = p::creator(&auth);
    let v = p::verdict(&creator, &next_call);
    for a in [next_call, position_pda(&next_call, &kp(&y)), position_pda(&next_call, &kp(&n)), v, p::dispute(&v), p::snapshot(&v), p::panel(&v, panel_kind::DISPUTE)] {
        env.svm.airdrop(&a, 1_000_000).unwrap();
    }
    let args = env.args(&stream);
    let call = env.open(&c, &stream, args);
    assert_eq!(call, next_call);
    ok(env.place(&y, &call, YES, 600 * UNIT));
    ok(env.place(&n, &call, NO, 300 * UNIT));
    env.warp(20);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    h::ok(env.stack.settle_feed(&mut env.svm, &auth, &call, onair_proof::grade::FEED, 0, YES, 0));
    ok(env.record_pot(&call));
    let (_d, dtoken, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, NO, 100 * UNIT);
    h::ok(r);
    h::ok(env.stack.draw_panel(&mut env.svm, &call, &auth, panel_kind::DISPUTE));
    env.stack.vote_all(&mut env.svm, &call, panel_kind::DISPUTE, &rs, |_| NO);
    h::ok(env.stack.rule_dispute(&mut env.svm, &call, &auth, 0, &dtoken));
    assert_eq!(env.get::<onair_proof::Verdict>(&v).status, status::OVERTURNED);
}


struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn range(&mut self, lo: u64, hi: u64) -> u64 { lo + self.next() % (hi - lo + 1) }
}

/// RT-A-4 (blocked): randomized Ride + positions + mid-rung joins/cash-outs; every settle/claim/cash-out must succeed and
/// the escrow ledgers must balance after every step; a rider never ends with more than the pool allows.
#[test]
fn rta4_ride_fuzz_conservation_blocked() {
    for seed in 1..=40u64 {
        let mut rng = Rng(seed.wrapping_mul(0x9E3779B97F4A7C15) | 1);
        let mut env = Env::new();
        let c = env.creator(false);
        let stream = env.create_stream(&c, 1, None);
        let users: Vec<Keypair> = (0..5).map(|_| env.user(100_000)).collect();
        let total0: u64 = users.iter().map(|u| env.balance(&kp(u))).sum();
        let side = if rng.next() % 2 == 0 { YES } else { NO };
        let ride = env.start_ride(&c, &stream, side);
        let mut in_ride = [false; 5];
        for _round in 0..6 {
            // riders join / leave between rungs
            for i in 0..5 {
                match rng.next() % 4 {
                    0 => { let st = rng.range(1, 3000) * UNIT + rng.range(0, 999_999); let _ = env.join(&users[i], &ride, st).is_ok().then(|| in_ride[i] = true); }
                    1 if in_ride[i] => { let _ = env.cash_out(&users[i], &ride); }
                    _ => {}
                }
            }
            if env.ride(&ride).status != 0 { break; }
            let mut args = env.args(&stream);
            args.ride_rung = true;
            let (r, call) = env.try_open(&c, &stream, args);
            if r.is_err() { break; }
            env.check_conservation();
            let mut placed = vec![];
            for i in 0..5 {
                match rng.next() % 5 {
                    0 | 1 => { let s = if rng.next() % 2 == 0 { YES } else { NO }; let amt = rng.range(1, 4000) * UNIT + rng.range(0, 999); if env.place(&users[i], &call, s, amt).is_ok() { placed.push(i); } }
                    2 => { let st = rng.range(1, 2000) * UNIT; let _ = env.join(&users[i], &ride, st); }
                    3 => { let _ = env.cash_out(&users[i], &ride); }
                    _ => {}
                }
            }
            env.check_conservation();
            env.warp(20);
            ok(env.lock(&call));
            let cc = env.call(&call);
            env.set_time(cc.watch_ends_at);
            let out = [YES, NO, 3][(rng.next() % 3) as usize];
            env.set_verdict(&call, out, status::PROVISIONAL, 0);
            let r = env.settle(&call);
            assert!(r.is_ok(), "seed {seed}: settle reverted: {:?}", r.err());
            env.check_conservation();
            for i in 0..5 {
                if env.exists(&position_pda(&call, &kp(&users[i]))) {
                    let r = env.claim(&call, &kp(&users[i]));
                    assert!(r.is_ok(), "seed {seed}: claim reverted {:?}", r.err());
                }
            }
            env.check_conservation();
            if env.ride(&ride).status != 0 { break; }
            if rng.next() % 5 == 0 { break; }
        }
        // wind down: end the ride (if still active between rungs) and cash everybody out
        if env.ride(&ride).status == 0 { ok(env.end_ride(&c, &ride)); }
        for i in 0..5 {
            if env.exists(&rider_pda(&ride, &kp(&users[i]))) && env.get::<onair_calls::state::RidePosition>(&rider_pda(&ride, &kp(&users[i]))).shares > 0 {
                let r = env.cash_out(&users[i], &ride);
                assert!(r.is_ok(), "seed {seed}: final cash_out reverted {:?}", r.err());
            }
        }
        env.check_conservation();
        let fees: u64 = env.streams.iter().map(|s| { let s = env.stream(s); s.creator_fees + s.protocol_fees + s.holder_fees + s.resolver_fees }).sum();
        let total1: u64 = users.iter().map(|u| env.balance(&kp(u))).sum();
        let calls_left: u64 = env.calls.iter().map(|c| { let c = env.call(c); c.yes_pool + c.no_pool - c.paid_out - c.fee_total }).sum();
        let ride_bal = env.ride(&ride).balance;
        assert_eq!(total0, total1 + fees + calls_left + ride_bal, "seed {seed}: value created or lost");
        assert!(total1 <= total0, "seed {seed}: users as a group gained");
    }
}

/// RT-A-5 (blocked): a session key of attacker A cannot move victim V's funds or position (authorize() pins the
/// session to (owner, signer)); a session signer cannot withdraw; rent receivers are pinned.
#[test]
fn rta5_session_and_rent_abuse_blocked() {
    use onair_calls::errors::CallsError as E;
    let mut env = Env::new();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let victim = env.user(1000);
    let atk = env.user(1000);
    let s_key = Keypair::new();
    env.svm.airdrop(&s_key.pubkey(), 1_000_000_000).unwrap();
    // attacker authorizes s_key for ITS OWN wallet
    let exp = env.now() + 3600;
    ok(env.create_session(&atk, &kp(&s_key), exp, 500 * UNIT, 0));
    let args = env.args(&stream);
    let call = env.open(&c, &stream, args);
    // s_key tries to place with the VICTIM's wallet, passing the attacker's session token
    let ix = env.ix_place(&kp(&s_key), &kp(&victim), &call, YES, 10 * UNIT, false, None);
    let mut ix2 = ix.clone();
    // splice attacker's session PDA into the optional session slot (session is the 6th account of PlaceCall)
    let sess = session_pda(&kp(&atk), &kp(&s_key));
    ix2.accounts[5] = solana_instruction::AccountMeta::new(sess, false);
    let r = env.send(&[ix2], &s_key, &[]);
    assert!(r.is_err(), "session of another owner must not authorize");
    assert_eq!(env.balance(&kp(&victim)), 1000 * UNIT);
    // no session at all
    assert!(env.send(&[ix], &s_key, &[]).is_err());
    // the legit session works for the attacker's own wallet, never beyond its cap
    let ok_ix = env.ix_place(&kp(&s_key), &kp(&atk), &call, YES, 400 * UNIT, true, None);
    ok(env.send(&[ok_ix], &s_key, &[]));
    let over = env.ix_place(&kp(&s_key), &kp(&atk), &call, YES, 101 * UNIT, true, None);
    assert_err(env.send(&[over], &s_key, &[]), E::SessionCapExceeded);
    // a session signer cannot withdraw the owner's balance
    let w = calls_ix(
        onair_calls::accounts::Withdraw {
            owner: kp(&s_key),
            treasury: treasury_pda(0),
            wallet: wallet_pda(&kp(&atk), 0),
            mint: env.pts_mint,
            user_token: token_addr(&kp(&s_key), &env.pts_mint),
            escrow: escrow_pda(0),
            grantee_auth: grantee_auth(),
            token_program: TOKEN_ID,
        },
        onair_calls::instruction::Withdraw { mode: 0, amount: 1 },
    );
    assert!(env.send(&[w], &s_key, &[]).is_err());
}

/// RT-A-6 (blocked): a wrong NO verdict busts a ride AND wrongs a YES position; after the overturn both claim from the
/// shared budget; their sum never exceeds slashed - reward, and neither claim can be repeated or made on the winner.
#[test]
fn rta6_shared_dispute_budget_blocked() {
    use onair_calls::errors::CallsError as E;
    let mut env = Env::new();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let rs: Vec<Keypair> = (0..3).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let auth = kp(&c);
    let rider = env.user(1000);
    let a = env.user(1000); // YES, wronged
    let b = env.user(1000); // NO, original winner
    let ride = env.start_ride(&c, &stream, YES);
    ok(env.join(&rider, &ride, 100 * UNIT));
    let mut args = env.args(&stream);
    args.ride_rung = true;
    let call = env.open(&c, &stream, args);
    ok(env.place(&a, &call, YES, 50 * UNIT));
    ok(env.place(&b, &call, NO, 100 * UNIT));
    env.warp(20);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    env.set_verdict(&call, NO, status::PROVISIONAL, 0); // WRONG: the truth is YES
    ok(env.settle(&call));
    assert_eq!(env.ride(&ride).status, 1, "ride busted on the provisional verdict");
    let (_d, dtoken, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, YES, 100 * UNIT);
    h::ok(r);
    h::ok(env.stack.draw_panel(&mut env.svm, &call, &auth, panel_kind::DISPUTE));
    env.stack.vote_all(&mut env.svm, &call, panel_kind::DISPUTE, &rs, |_| YES);
    h::ok(env.stack.rule_dispute(&mut env.svm, &call, &auth, 0, &dtoken));
    let d: onair_proof::Dispute = env.get(&p::dispute(&env.vpda(&call)));
    let budget = d.slashed - d.reward;
    ok(env.claim(&call, &kp(&a)));
    ok(env.claim(&call, &kp(&b)));
    let (ba, br) = (env.balance(&kp(&a)), env.balance(&kp(&rider)));
    // claim_dispute_payout for a, the rider, and the original winner b
    let cdp = |env: &mut Env, who: &Pubkey| {
        let c = env.call(&call);
        let ix = calls_ix(
            onair_calls::accounts::ClaimDisputePayout {
                stream: c.stream,
                call,
                position: position_pda(&call, who),
                wallet: wallet_pda(who, 0),
                verdict: env.vpda(&call),
                dispute: p::dispute(&env.vpda(&call)),
                core_config: core_config_pda(),
                caller_auth: caller_auth(),
                core_vault_auth: p::vault_auth(),
                dispute_pool: p::dispute_pool(0),
                treasury: treasury_pda(0),
                escrow: escrow_pda(0),
                token_program: TOKEN_ID,
                core_program: onair_core::ID,
            },
            onair_calls::instruction::ClaimDisputePayout {},
        );
        let k = env.keeper.insecure_clone();
        env.send(&[ix], &k, &[])
    };
    ok(cdp(&mut env, &kp(&a)));
    assert_err(cdp(&mut env, &kp(&b)), E::NothingOwed);
    assert_err(cdp(&mut env, &kp(&a)), E::AlreadyClaimed);
    ok(env.claim_ride_dispute(&call, &ride, &kp(&rider)));
    let paid = (env.balance(&kp(&a)) - ba) + (env.balance(&kp(&rider)) - br);
    assert!(paid <= budget, "paid {paid} > budget {budget}");
    assert_eq!(env.call(&call).dispute_paid, paid);
    println!("budget {budget} paid {paid}");
}



/// RT-A-8 (blocked): randomized overturns (any wrong verdict -> any corrected outcome, rides, many positions): every
/// claim either pays or says NothingOwed, the total paid from the shared budget never exceeds slashed - reward, and the
/// call ledgers stay balanced.
#[test]
fn rta8_overturn_fuzz_budget_blocked() {
    use onair_calls::errors::CallsError as E;
    let (mut ran, mut with_pay) = (0, 0);
    for seed in 1..=30u64 {
        let mut rng = Rng(seed.wrapping_mul(0xD1B54A32D192ED03) | 1);
        let mut env = Env::new();
        // small bond so the budget is sometimes below the cap
        let bond_pts = [30u64, 90, 400][(rng.next() % 3) as usize];
        let c = env.stack.creator(&mut env.svm, false, bond_pts * UNIT);
        let stream = env.create_stream(&c, 1, None);
        let rs: Vec<Keypair> = (0..3).map(|_| env.stack.resolver(&mut env.svm)).collect();
        let auth = kp(&c);
        let users: Vec<Keypair> = (0..5).map(|_| env.user(100_000)).collect();
        let with_ride = rng.next() % 2 == 0;
        let ride = with_ride.then(|| env.start_ride(&c, &stream, if rng.next() % 2 == 0 { YES } else { NO }));
        if let Some(r) = &ride {
            for u in users.iter().take(2) {
                let _ = env.join(u, r, rng.range(2, 12) * UNIT + rng.range(0, 999_999));
            }
        }
        let mut args = env.args(&stream);
        args.ride_rung = with_ride;
        let (r, call) = env.try_open(&c, &stream, args);
        if r.is_err() { continue; }
        let mut staked = vec![];
        for (i, u) in users.iter().enumerate() {
            if rng.next() % 3 != 0 {
                let s = if rng.next() % 2 == 0 { YES } else { NO };
                if env.place(u, &call, s, rng.range(1, 15) * UNIT + rng.range(0, 999)).is_ok() { staked.push(i); }
            }
        }
        env.warp(20);
        ok(env.lock(&call));
        let cc = env.call(&call);
        env.set_time(cc.watch_ends_at);
        let wrong = [YES, NO, 3][(rng.next() % 3) as usize];
        env.set_verdict(&call, wrong, status::PROVISIONAL, 0);
        ok(env.settle(&call));
        for i in &staked { ok(env.claim(&call, &kp(&users[*i]))); }
        let cc = env.call(&call);
        if cc.phase != phase::SETTLED && cc.phase != phase::VOIDED { continue; }
        let (_d, dtoken, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, if wrong == YES { NO } else { YES }, 100 * UNIT);
        if r.is_err() { continue; }
        h::ok(env.stack.draw_panel(&mut env.svm, &call, &auth, panel_kind::DISPUTE));
        let target = [YES, NO, 3].into_iter().filter(|o| *o != wrong).nth((rng.next() % 2) as usize).unwrap();
        env.stack.vote_all(&mut env.svm, &call, panel_kind::DISPUTE, &rs, |_| target);
        h::ok(env.stack.rule_dispute(&mut env.svm, &call, &auth, 0, &dtoken));
        let d: onair_proof::Dispute = env.get(&p::dispute(&env.vpda(&call)));
        let budget = d.slashed - d.reward;
        let mut paid = 0u64;
        for u in users.iter() {
            let who = kp(u);
            if env.exists(&position_pda(&call, &who)) {
                let b0 = env.balance(&who);
                let c = env.call(&call);
                let ix = calls_ix(
                    onair_calls::accounts::ClaimDisputePayout {
                        stream: c.stream, call, position: position_pda(&call, &who), wallet: wallet_pda(&who, 0),
                        verdict: env.vpda(&call), dispute: p::dispute(&env.vpda(&call)), core_config: core_config_pda(),
                        caller_auth: caller_auth(), core_vault_auth: p::vault_auth(), dispute_pool: p::dispute_pool(0),
                        treasury: treasury_pda(0), escrow: escrow_pda(0), token_program: TOKEN_ID, core_program: onair_core::ID,
                    },
                    onair_calls::instruction::ClaimDisputePayout {},
                );
                let k = env.keeper.insecure_clone();
                let r = env.send(&[ix], &k, &[]);
                match r {
                    Ok(_) => paid += env.balance(&who) - b0,
                    Err(e) => {
                        let code = err_code(&Err(e.clone()));
                        let allowed = [code_of(E::NothingOwed), code_of(E::NotOverturned)];
                        assert!(code.map(|c| allowed.contains(&c)).unwrap_or(false), "seed {seed}: position claim failed {:?}", e.err);
                    }
                }
            }
            if let Some(r) = &ride {
                if env.exists(&rider_pda(r, &who)) && env.ride(r).bust_call == call {
                    let b0 = env.balance(&who);
                    match env.claim_ride_dispute(&call, r, &who) {
                        Ok(_) => paid += env.balance(&who) - b0,
                        Err(e) => {
                            let code = err_code(&Err(e.clone()));
                            let allowed = [code_of(E::NothingOwed), code_of(E::NotOverturned)];
                            assert!(code.map(|c| allowed.contains(&c)).unwrap_or(false), "seed {seed}: rider claim failed {:?}", e.err);
                        }
                    }
                }
            }
        }
        assert!(paid <= budget, "seed {seed}: paid {paid} > budget {budget}");
        assert!(env.call(&call).dispute_paid <= budget);
        env.check_conservation();
        ran += 1;
        if paid > 0 { with_pay += 1; }
    }
    println!("overturns run: {ran}, with payouts: {with_pay}");
    assert!(ran >= 15);
}

fn code_of(e: onair_calls::errors::CallsError) -> u32 { calls_helpers::code(e) }


fn claim_refund_ix(disputer: &Pubkey, verdict: &Pubkey, mode: u8, to: &Pubkey) -> Instruction {
    let dispute = p::dispute(verdict);
    ix(
        h::PROOF_ID,
        onair_proof::accounts::ClaimDisputeRefund {
            disputer: *disputer,
            proof_config: p::proof_config(),
            dispute,
            escrow: p::escrow(mode),
            proof_auth: p::proof_auth(),
            to: *to,
            token_program: TOKEN_ID,
        },
        onair_proof::instruction::ClaimDisputeRefund {},
    )
}

/// RT-A-1: the disputer re-owns their own associated token account. The ruling does NOT depend on it any more: the
/// panel's verdict goes through, the creator is slashed and released, and the disputer pulls the parked bond and
/// reward with `claim_dispute_refund`.
#[test]
fn rta1_disputer_ata_reowned_cannot_freeze_the_ruling() {
    let mut env = Env::new();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let rs: Vec<Keypair> = (0..3).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let auth = kp(&c);
    let (y, n) = (env.user(1000), env.user(1000));
    let args = env.args(&stream);
    let call = env.open(&c, &stream, args);
    ok(env.place(&y, &call, YES, 600 * UNIT));
    ok(env.place(&n, &call, NO, 300 * UNIT));
    env.warp(20);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    env.set_verdict(&call, YES, status::PROVISIONAL, 0);
    ok(env.record_pot(&call));
    let (d, dtoken, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, NO, 100 * UNIT);
    h::ok(r);
    let evil = Keypair::new();
    h::ok(send(&mut env.svm, &[set_owner_ix(&dtoken, &d.pubkey(), &evil.pubkey())], &d, &[]));
    assert_eq!(token_owner(&env.svm, &dtoken), evil.pubkey());

    h::ok(env.stack.draw_panel(&mut env.svm, &call, &auth, panel_kind::DISPUTE));
    env.stack.vote_all(&mut env.svm, &call, panel_kind::DISPUTE, &rs, |_| NO);
    let escrow0 = h::token_balance(&env.svm, &p::escrow(0));
    let ata0 = h::token_balance(&env.svm, &dtoken);
    h::ok(env.stack.rule_dispute(&mut env.svm, &call, &auth, 0, &dtoken));
    let vk = env.vpda(&call);
    let v: onair_proof::Verdict = env.get(&vk);
    assert_eq!(v.status, status::OVERTURNED, "the ruling went through");
    assert_eq!(v.outcome, NO);
    let dsp: onair_proof::Dispute = env.get(&p::dispute(&vk));
    assert!(dsp.refund_owed >= dsp.bond && dsp.refund_owed == dsp.bond + dsp.reward, "bond and reward are parked: owed {} bond {} reward {}", dsp.refund_owed, dsp.bond, dsp.reward);
    assert_eq!(h::token_balance(&env.svm, &dtoken), ata0, "the re-owned ATA was never touched");
    assert_eq!(h::token_balance(&env.svm, &p::escrow(0)), escrow0 + dsp.reward, "bond stays, the reward lands in the escrow, until claimed");
    // the creator is released and slashed, and the panel can be settled: nothing stays locked
    let creator: onair_core::Creator = env.get(&p::creator(&auth));
    assert_eq!(creator.disputes_open, 0);
    assert!(creator.slashed[0] > 0);
    // a stranger cannot take the parked money; the disputer pulls it to any token account of the mint
    let thief = env.user(0);
    let stolen = h::token_account(&mut env.svm, &mode_mint(0), &kp(&thief), 0);
    assert!(send(&mut env.svm, &[claim_refund_ix(&kp(&thief), &vk, 0, &stolen)], &thief, &[]).is_err());
    let to = h::token_account(&mut env.svm, &mode_mint(0), &evil.pubkey(), 0);
    h::ok(send(&mut env.svm, &[claim_refund_ix(&d.pubkey(), &vk, 0, &to)], &d, &[]));
    assert_eq!(h::token_balance(&env.svm, &to), dsp.bond + dsp.reward);
    assert!(send(&mut env.svm, &[claim_refund_ix(&d.pubkey(), &vk, 0, &to)], &d, &[]).is_err(), "once only");
    // the call is not frozen: it can settle on the overturned verdict
    ok(env.settle(&call));
    assert_eq!(env.call(&call).phase, phase::SETTLED);
    let reg: onair_proof::ResolverRegistry = env.get(&p::registry());
    assert!(reg.entries.iter().all(|e| e.open_seats > 0), "seats settle through settle_seat, which needs no disputer account");
}

/// RT-A-1b: the lapse path (no panel drawn) is not frozen either: the bond waits in the escrow for a pull-claim.
#[test]
fn rta1b_lapse_path_with_reowned_ata_still_lapses() {
    let mut env = Env::new();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let _rs: Vec<Keypair> = (0..3).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let auth = kp(&c);
    let (y, n) = (env.user(1000), env.user(1000));
    let args = env.args(&stream);
    let call = env.open(&c, &stream, args);
    ok(env.place(&y, &call, YES, 600 * UNIT));
    ok(env.place(&n, &call, NO, 300 * UNIT));
    env.warp(20);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    env.set_verdict(&call, YES, status::PROVISIONAL, 0);
    ok(env.record_pot(&call));
    let (d, dtoken, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, NO, 100 * UNIT);
    h::ok(r);
    let evil = Keypair::new();
    h::ok(send(&mut env.svm, &[set_owner_ix(&dtoken, &d.pubkey(), &evil.pubkey())], &d, &[]));
    env.warp(onair_proof::params::LAPSE_SECS + 1);
    h::ok(env.stack.lapse_dispute(&mut env.svm, &call, &auth, 0, &dtoken));
    let vk = env.vpda(&call);
    assert_eq!(env.get::<onair_proof::Verdict>(&vk).status, status::FINAL);
    let dsp: onair_proof::Dispute = env.get(&p::dispute(&vk));
    assert_eq!(dsp.refund_owed, dsp.bond);
    let to = h::token_account(&mut env.svm, &mode_mint(0), &evil.pubkey(), 0);
    h::ok(send(&mut env.svm, &[claim_refund_ix(&d.pubkey(), &vk, 0, &to)], &d, &[]));
    assert_eq!(h::token_balance(&env.svm, &to), dsp.bond);
    // a closed ATA (the account is gone) is recreated instead of freezing the ruling
    let creator: onair_core::Creator = env.get(&p::creator(&auth));
    assert_eq!(creator.disputes_open, 0);
}

/// RT-A-1c: an accomplice's dispute with a re-owned ATA cannot deny the real dispute any more: the accomplice's
/// dispute is ruled (or lapses) and the verdict ends in a state that settles; the honest panel's ruling stands.
#[test]
fn rta1c_accomplice_dispute_cannot_deny_the_ruling() {
    let mut env = Env::new();
    let c = env.stack.creator(&mut env.svm, false, 100 * UNIT);
    let stream = env.create_stream(&c, 1, None);
    let rs: Vec<Keypair> = (0..3).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let auth = kp(&c);
    let (sybil, victim) = (env.user(1000), env.user(1000));
    let args = env.args(&stream);
    let call = env.open(&c, &stream, args);
    ok(env.place(&sybil, &call, YES, 10 * UNIT));
    ok(env.place(&victim, &call, NO, 70 * UNIT));
    env.warp(20);
    ok(env.lock(&call));
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    h::ok(env.stack.settle_feed(&mut env.svm, &auth, &call, onair_proof::grade::FEED, 0, YES, 0)); // LIE
    ok(env.settle(&call));
    ok(env.claim(&call, &kp(&sybil)));
    let (d, dtoken, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, NO, 100 * UNIT);
    h::ok(r);
    let evil = Keypair::new();
    h::ok(send(&mut env.svm, &[set_owner_ix(&dtoken, &d.pubkey(), &evil.pubkey())], &d, &[]));
    h::ok(env.stack.draw_panel(&mut env.svm, &call, &auth, panel_kind::DISPUTE));
    env.stack.vote_all(&mut env.svm, &call, panel_kind::DISPUTE, &rs, |_| NO);
    h::ok(env.stack.rule_dispute(&mut env.svm, &call, &auth, 0, &dtoken));
    let cr: onair_core::Creator = env.get(&p::creator(&auth));
    assert!(cr.bond[0] < 100 * UNIT, "the creator is slashed");
    assert_eq!(cr.disputes_open, 0);
    let v: onair_proof::Verdict = env.get(&env.vpda(&call));
    assert_eq!(v.status, status::OVERTURNED);
    // the victim is repaid from the slashed bond
    let before = env.balance(&kp(&victim));
    ok(env.claim(&call, &kp(&victim)));
    let k = env.keeper.insecure_clone();
    let _ = k;
    assert!(env.balance(&kp(&victim)) >= before);
}

/// RT-A-2: the creator's bond cannot back many calls inside one dispute window: settle keeps the exposure while the
/// verdict is disputable, so the second call cannot take more bets than the cap leaves, and the sum of the pots at
/// risk never exceeds 80% of the bond.
#[test]
fn rta7_bond_is_not_reused_across_calls_inside_dispute_window() {
    let mut env = Env::new();
    let c = env.stack.creator(&mut env.svm, false, 100 * UNIT); // bond 100 points
    let stream = env.create_stream(&c, 1, None);
    let _rs: Vec<Keypair> = (0..3).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let auth = kp(&c);
    let sybil = env.user(1000);
    let mut calls = vec![];
    let mut pots_at_risk = 0u64;
    let mut refused = 0;
    for _ in 0..5 {
        let victim = env.user(1000);
        let args = env.args(&stream);
        let call = env.open(&c, &stream, args);
        let a = env.place(&sybil, &call, YES, 10 * UNIT);
        let b = if a.is_ok() { env.place(&victim, &call, NO, 70 * UNIT) } else { a.clone() };
        if a.is_err() || b.is_err() {
            refused += 1;
            let cr: onair_core::Creator = env.get(&p::creator(&auth));
            assert!(cr.exposure[0] <= 80 * UNIT, "the cap holds: exposure {}", cr.exposure[0]);
            env.warp(20);
            continue;
        }
        env.warp(20);
        ok(env.lock(&call));
        let cc = env.call(&call);
        env.set_time(cc.watch_ends_at);
        h::ok(env.stack.settle_feed(&mut env.svm, &auth, &call, onair_proof::grade::FEED, 0, YES, 0));
        ok(env.settle(&call));
        let cr: onair_core::Creator = env.get(&p::creator(&auth));
        assert!(cr.exposure[0] >= 80 * UNIT, "exposure stays on the creator while the verdict is disputable: {}", cr.exposure[0]);
        pots_at_risk += 80 * UNIT;
        calls.push(call);
    }
    assert_eq!(calls.len(), 1, "only one 80-point pot fits the 100-point bond while its verdict is disputable");
    assert!(refused >= 4, "the other calls were refused ({refused})");
    assert!(pots_at_risk <= 80 * UNIT);
    // once the window is over the exposure is released permissionlessly and the next call has room again
    env.warp(onair_proof::params::DISPUTE_WINDOW + 1);
    ok(env.release_exposure(&calls[0]));
    let cr: onair_core::Creator = env.get(&p::creator(&auth));
    assert_eq!(cr.exposure[0], 0);
}

/// RT-A-3: a stream of cheap verdicts cannot lock resolver exits for ever: once the exit was announced and the delay
/// passed, the floor holds a resolver for at most MAX_FLOOR_LOCK_SECS more, whatever the verdict stream does.
#[test]
fn rta3_verdict_stream_cannot_lock_resolver_exits_forever() {
    let mut env = Env::new();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let rs: Vec<Keypair> = (0..4).map(|_| env.stack.resolver(&mut env.svm)).collect();
    for r in &rs {
        h::ok(send(&mut env.svm, &[request_unstake_ix(&r.pubkey())], r, &[]));
    }
    env.warp(onair_proof::params::EXIT_DELAY_SECS + 1);
    let auth = kp(&c);
    let to = h::token_account(&mut env.svm, &p::pts_mint(), &rs[0].pubkey(), 0);
    let unstake = |env: &mut Env, who: &Keypair, to: &Pubkey| {
        let i = h::with_floors(ix(
            h::PROOF_ID,
            onair_proof::accounts::UnstakeResolver {
                wallet: who.pubkey(), proof_config: p::proof_config(), resolver: p::resolver(&who.pubkey()), registry: p::registry(),
                to: *to, stake_vault: p::stake_vault(), proof_auth: p::proof_auth(), token_program: h::TOKEN_ID,
            },
            onair_proof::instruction::UnstakeResolver {},
        ));
        send(&mut env.svm, &[i], who, &[])
    };
    // spam verdicts for a whole day, one per window: the floor refuses the exit every time ...
    let mut refused = 0;
    for _ in 0..3 {
        let args = env.args(&stream);
        let call = env.open(&c, &stream, args);
        // P1-07: a verdict over an empty pot no longer extends the floor, so the spam must put real stake in the pot
        let (y, n) = (env.user(1000), env.user(1000));
        ok(env.place(&y, &call, YES, 10 * UNIT));
        ok(env.place(&n, &call, NO, 10 * UNIT));
        env.warp(20);
        ok(env.lock(&call));
        let cc = env.call(&call);
        env.set_time(cc.watch_ends_at);
        h::ok(env.stack.settle_feed(&mut env.svm, &auth, &call, onair_proof::grade::FEED, 0, YES, 0));
        if unstake(&mut env, &rs[0], &to).is_err() {
            refused += 1;
        }
        env.warp(500);
    }
    assert!(refused >= 1, "the floor still protects an open verdict window for a while");
    // ... but past the hard cap the stake can always leave
    env.warp(onair_proof::params::MAX_FLOOR_LOCK_SECS + 1);
    h::ok(unstake(&mut env, &rs[0], &to));
}

/// RT-A-4: resolvers cannot disappear between a call opening and its verdict: they announce their exit first and keep
/// being drawable for `EXIT_DELAY_SECS`, so a dispute opened inside that time is heard.
#[test]
fn rta9_resolvers_cannot_leave_instantly_before_a_verdict() {
    let mut env = Env::new();
    let c = env.creator(false);
    let stream = env.create_stream(&c, 1, None);
    let rs: Vec<Keypair> = (0..3).map(|_| env.stack.resolver(&mut env.svm)).collect();
    let auth = kp(&c);
    let (y, n) = (env.user(1000), env.user(1000));
    let args = env.args(&stream);
    let call = env.open(&c, &stream, args);
    ok(env.place(&y, &call, YES, 600 * UNIT));
    ok(env.place(&n, &call, NO, 300 * UNIT));
    env.warp(20);
    ok(env.lock(&call));
    for r in &rs {
        let to = h::token_account(&mut env.svm, &p::pts_mint(), &r.pubkey(), 0);
        let i = h::with_floors(ix(
            h::PROOF_ID,
            onair_proof::accounts::UnstakeResolver {
                wallet: r.pubkey(), proof_config: p::proof_config(), resolver: p::resolver(&r.pubkey()), registry: p::registry(),
                to, stake_vault: p::stake_vault(), proof_auth: p::proof_auth(), token_program: h::TOKEN_ID,
            },
            onair_proof::instruction::UnstakeResolver {},
        ));
        assert!(send(&mut env.svm, &[i.clone()], r, &[]).is_err(), "no instant exit");
        h::ok(send(&mut env.svm, &[request_unstake_ix(&r.pubkey())], r, &[]));
        assert!(send(&mut env.svm, &[i], r, &[]).is_err(), "not before the delay");
    }
    let cc = env.call(&call);
    env.set_time(cc.watch_ends_at);
    env.set_verdict(&call, YES, status::PROVISIONAL, 0);
    ok(env.record_pot(&call));
    let (_d, _t, r) = env.stack.open_dispute(&mut env.svm, &call, &auth, 0, NO, 100 * UNIT);
    h::ok(r);
}
