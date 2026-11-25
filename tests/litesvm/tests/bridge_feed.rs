//! Cross-check: settles signed by the Onair Bridge (apps/bridge) go through onair_proof::settle_feed.
//!
//! tests/litesvm/fixtures/bridge_vectors.json is written by `npm run vectors` in apps/bridge: a Bridge with a fixed
//! test key plays the recorded Lichess fixture and signs YES / NO / VOID settles. This test registers a creator
//! whose feed key is that public key and sends the Bridge's own Ed25519 precompile instruction data unchanged,
//! next to settle_feed. Build first:
//! scripts/chain/docker.sh './scripts/chain/build.sh onair_core onair_proof'
#[path = "../src/core_proof_helpers.rs"]
mod h;

use h::*;
use litesvm::LiteSVM;
use onair_proof::{accounts as a, grade, instruction as i, messages, outcome, status, ProofError, Verdict};
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;

const VECTORS: &str = include_str!("../fixtures/bridge_vectors.json");

fn unhex(s: &str) -> Vec<u8> {
    assert!(s.len() % 2 == 0, "odd hex length");
    (0..s.len()).step_by(2).map(|k| u8::from_str_radix(&s[k..k + 2], 16).expect("hex")).collect()
}

fn arr32(v: &[u8]) -> [u8; 32] {
    v.try_into().expect("32 bytes")
}

struct Vector {
    name: String,
    subject: Pubkey,
    mode: u8,
    outcome: u8,
    root: [u8; 32],
    settle_msg: Vec<u8>,
    ed25519_ix: Vec<u8>,
}

fn load() -> (Pubkey, Vec<Vector>) {
    let j: serde_json::Value = serde_json::from_str(VECTORS).expect("vectors json");
    assert_eq!(j["proofProgramId"].as_str().unwrap(), PROOF_ID.to_string());
    let feed = Pubkey::new_from_array(arr32(&unhex(j["feedKeyHex"].as_str().unwrap())));
    assert_eq!(feed.to_string(), j["feedKeyBase58"].as_str().unwrap());
    let vs = j["vectors"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| {
            let subject = Pubkey::new_from_array(arr32(&unhex(v["subjectHex"].as_str().unwrap())));
            assert_eq!(subject.to_string(), v["subject"].as_str().unwrap());
            Vector {
                name: v["name"].as_str().unwrap().to_string(),
                subject,
                mode: v["mode"].as_u64().unwrap() as u8,
                outcome: v["outcome"].as_u64().unwrap() as u8,
                root: arr32(&unhex(v["evidenceRoot"].as_str().unwrap())),
                settle_msg: unhex(v["settleMsg"].as_str().unwrap()),
                ed25519_ix: unhex(v["ed25519Ix"].as_str().unwrap()),
            }
        })
        .collect();
    (feed, vs)
}

fn setup(feed_key: Pubkey) -> (LiteSVM, Keypair) {
    let mut svm = new_svm();
    let core = core_initialize(&mut svm);
    let verdict_key = funded(&mut svm);
    let admin = core.admin.pubkey();
    ok(send(
        &mut svm,
        &[ix(
            PROOF_ID,
            a::Initialize {
                admin,
                core_config: p::config(),
                proof_config: p::proof_config(),
                registry: p::registry(),
                proof_auth: p::proof_auth(),
                pts_mint: p::pts_mint(),
                stake_vault: p::stake_vault(),
                token_program: TOKEN_ID,
                system_program: SYSTEM_ID,
            },
            i::Initialize { verdict_key: verdict_key.pubkey() },
        )],
        &core.admin,
        &[],
    ));
    for mode in [0u8, 1] {
        ok(send(
            &mut svm,
            &[ix(
                PROOF_ID,
                a::InitEscrow {
                    admin,
                    proof_config: p::proof_config(),
                    core_config: p::config(),
                    mint: mode_mint(mode),
                    proof_auth: p::proof_auth(),
                    escrow: p::escrow(mode),
                    token_program: TOKEN_ID,
                    system_program: SYSTEM_ID,
                },
                i::InitEscrow { mode },
            )],
            &core.admin,
            &[],
        ));
    }
    // The streamer pastes the Bridge's public key into Studio, which registers it as the creator's feed key.
    let auth = funded(&mut svm);
    ok(send(
        &mut svm,
        &[ix(
            CORE_ID,
            onair_core::accounts::RegisterCreator {
                authority: auth.pubkey(),
                config: p::config(),
                creator: p::creator(&auth.pubkey()),
                feed_key_claim: p::feed_key_claim(&feed_key),
                system_program: SYSTEM_ID,
            },
            onair_core::instruction::RegisterCreator { feed_key },
        )],
        &auth,
        &[],
    ));
    bond(&mut svm, &auth, 0, 1_000 * PTS_UNIT);
    use_zero_cluster_tag(&mut svm);
    (svm, auth)
}

/// onair_proof refuses a missing subject account (wave 1f); give each vector subject a placeholder.
fn place_subjects(svm: &mut LiteSVM, vectors: &[Vector]) {
    for v in vectors {
        let acct = solana_account::Account { lamports: 1_000_000, data: vec![1u8; 8], owner: Pubkey::new_from_array([9u8; 32]), executable: false, rent_epoch: 0 };
        svm.set_account(v.subject, acct).unwrap();
    }
}

fn settle_ix(payer: &Pubkey, creator: &Pubkey, v: &Vector, out: u8) -> Instruction {
    let i = ix(
        PROOF_ID,
        a::SettleFeed {
            payer: *payer,
            proof_config: p::proof_config(),
            floor_shard: p::floor_of(&v.subject),
            creator: *creator,
            verdict: p::verdict(creator, &v.subject),
            window: None,
            instructions: IX_SYSVAR_ID,
            system_program: SYSTEM_ID,
        },
        i::SettleFeed { subject: v.subject, grade_: grade::FEED, mode: v.mode, outcome_: out, evidence_root: v.root, drand_round: 0 },
    );
    // Trailing subject account (an existing non-system account; these vector subjects get a placeholder owned by
    // an unrelated program, see `place_subjects`, so there is no mode or timing to check).
    let mut i = i;
    i.accounts.push(solana_instruction::AccountMeta::new_readonly(v.subject, false));
    i
}

fn bridge_precompile(v: &Vector) -> Instruction {
    Instruction { program_id: ED25519_ID, accounts: vec![], data: v.ed25519_ix.clone() }
}

#[test]
fn bridge_signed_settles_pass_settle_feed() {
    let (feed, vectors) = load();
    assert_eq!(vectors.iter().map(|v| v.outcome).collect::<Vec<_>>(), vec![outcome::YES, outcome::NO, outcome::VOID]);
    let (mut svm, auth) = setup(feed);
    place_subjects(&mut svm, &vectors);
    let creator = p::creator(&auth.pubkey());
    let payer = funded(&mut svm);
    for v in &vectors {
        // The Bridge's bytes are exactly what the program rebuilds.
        let expected = messages::settle_message(&PROOF_ID, grade::FEED, v.mode, &v.subject, v.outcome, &v.root, 0, &[0u8; 32]);
        assert_eq!(v.settle_msg, expected.to_vec(), "{}: settle message differs from onair_proof::messages", v.name);
        assert_eq!(&v.ed25519_ix[16..48], feed.as_ref(), "{}: precompile names the feed key", v.name);
        assert_eq!(&v.ed25519_ix[112..], &v.settle_msg[..], "{}: precompile carries the settle message", v.name);

        let meta = ok(send(&mut svm, &[bridge_precompile(v), settle_ix(&payer.pubkey(), &creator, v, v.outcome)], &payer, &[]));
        println!("bridge {} (mode {} outcome {}): ed25519 + settle_feed CU {}", v.name, v.mode, v.outcome, meta.compute_units_consumed);
        let got: Verdict = fetch(&svm, &p::verdict(&creator, &v.subject));
        assert_eq!((got.subject, got.grade, got.mode, got.outcome, got.status), (v.subject, grade::FEED, v.mode, v.outcome, status::PROVISIONAL));
        assert_eq!(got.evidence_root, v.root);
        assert_eq!(got.creator, creator);
        assert_eq!(got.settled_by, feed);

        // Replaying the same Bridge settle fails: the verdict for the subject already exists.
        expect_fail(send(&mut svm, &[bridge_precompile(v), settle_ix(&payer.pubkey(), &creator, v, v.outcome)], &payer, &[]));
    }
}

#[test]
fn tampered_bridge_settle_is_refused() {
    let (feed, vectors) = load();
    let (mut svm, auth) = setup(feed);
    place_subjects(&mut svm, &vectors);
    let creator = p::creator(&auth.pubkey());
    let payer = funded(&mut svm);
    let v = &vectors[0];
    // A relay that flips the outcome cannot reuse the Bridge's signature.
    expect_code(
        send(&mut svm, &[bridge_precompile(v), settle_ix(&payer.pubkey(), &creator, v, outcome::NO)], &payer, &[]),
        ProofError::MissingFeedSignature.into(),
    );
    // Neither can it present the signature over a flipped message: the precompile fails the transaction.
    let mut forged = v.ed25519_ix.clone();
    let last = forged.len() - 41; // outcome byte: 123-byte message ends with outcome(1) | root(32) | round(8)
    forged[last] = outcome::NO;
    let forged_ix = Instruction { program_id: ED25519_ID, accounts: vec![], data: forged };
    expect_fail(send(&mut svm, &[forged_ix, settle_ix(&payer.pubkey(), &creator, v, outcome::NO)], &payer, &[]));
    // A creator whose feed key is not the Bridge's key cannot use it.
    let (auth2, _other) = register_creator(&mut svm);
    expect_code(
        send(&mut svm, &[bridge_precompile(v), settle_ix(&payer.pubkey(), &p::creator(&auth2.pubkey()), v, v.outcome)], &payer, &[]),
        ProofError::MissingFeedSignature.into(),
    );
    // The untouched settle still goes through.
    ok(send(&mut svm, &[bridge_precompile(v), settle_ix(&payer.pubkey(), &creator, v, v.outcome)], &payer, &[]));
}
