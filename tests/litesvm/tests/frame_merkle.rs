//! Cross-check between the proof worker (TypeScript) and Rust / the real onair_proof program.
//!
//! Reads services/proof-worker/test/vectors/frame_merkle.json (written by `npm run vectors` in
//! services/proof-worker) and:
//!  1. recomputes every frame tree root from the raw frame bytes with an independent Rust Merkle
//!     implementation of the onair_proof frame rule, and checks every TS inclusion proof;
//!  2. sends the TS-encoded commit_frames instruction (bytes and account metas exactly as the
//!     worker's hand codec built them) to onair_proof.so in LiteSVM and reads the FrameRoot back;
//!  3. checks a second root for a subject with no readable window is refused (FrameRoot keeps its first root; a Call
//!     subject's root can be replaced inside its window, see tests/zr_p1.rs).
//! Build first: scripts/chain/docker.sh './scripts/chain/build.sh onair_core onair_proof'
#[path = "../src/core_proof_helpers.rs"]
mod h;

use anchor_lang::AccountSerialize;
use h::*;
use onair_core::Creator;
use onair_proof::FrameRoot;
use serde_json::Value;
use sha2::{Digest, Sha256};
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;
use std::str::FromStr;

fn vectors() -> Value {
    let path = format!("{}/../../services/proof-worker/test/vectors/frame_merkle.json", env!("CARGO_MANIFEST_DIR"));
    serde_json::from_str(&std::fs::read_to_string(&path).expect("vectors file (run npm run vectors)")).unwrap()
}

fn hex32(s: &str) -> [u8; 32] {
    let v = hex(s);
    v.try_into().expect("32 bytes")
}
fn hex(s: &str) -> Vec<u8> {
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
}
fn to_hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn sha(parts: &[&[u8]]) -> [u8; 32] {
    let mut h = Sha256::new();
    for p in parts {
        h.update(p);
    }
    h.finalize().into()
}

/// The frame rule: leaf = sha256(frame), parent = sha256(l || r), odd node carried up.
fn root(leaves: &[[u8; 32]]) -> [u8; 32] {
    let mut level = leaves.to_vec();
    while level.len() > 1 {
        level = level.chunks(2).map(|c| if c.len() == 2 { sha(&[&c[0], &c[1]]) } else { c[0] }).collect();
    }
    level[0]
}

/// Verify a proof, requiring the sibling positions that (index, count) imply.
fn verify(leaf: [u8; 32], index: usize, count: usize, path: &[(String, [u8; 32])], expected: [u8; 32]) -> bool {
    let (mut i, mut n, mut h, mut k) = (index, count, leaf, 0usize);
    while n > 1 {
        let want = if i % 2 == 1 { Some("left") } else if i + 1 < n { Some("right") } else { None };
        if let Some(w) = want {
            let Some((pos, sib)) = path.get(k) else { return false };
            if pos != w {
                return false;
            }
            h = if w == "left" { sha(&[sib, &h]) } else { sha(&[&h, sib]) };
            k += 1;
        }
        i /= 2;
        n = n.div_ceil(2);
    }
    k == path.len() && h == expected
}

#[test]
fn ts_frame_roots_and_proofs_match_rust() {
    let v = vectors();
    let trees = v["trees"].as_array().unwrap();
    assert!(trees.len() >= 10);
    let mut proofs = 0;
    for t in trees {
        let frames: Vec<Vec<u8>> = t["frames"].as_array().unwrap().iter().map(|f| hex(f.as_str().unwrap())).collect();
        let count = frames.len();
        assert_eq!(count as u64, t["frameCount"].as_u64().unwrap());
        let leaves: Vec<[u8; 32]> = frames.iter().map(|f| sha(&[f])).collect();
        for (l, ts) in leaves.iter().zip(t["leaves"].as_array().unwrap()) {
            assert_eq!(to_hex(l), ts.as_str().unwrap(), "leaf hash");
        }
        let r = root(&leaves);
        assert_eq!(to_hex(&r), t["root"].as_str().unwrap(), "root for {count} frames");
        for (i, p) in t["proofs"].as_array().unwrap().iter().enumerate() {
            assert_eq!(p["index"].as_u64().unwrap() as usize, i);
            let path: Vec<(String, [u8; 32])> = p["path"]
                .as_array()
                .unwrap()
                .iter()
                .map(|s| (s["position"].as_str().unwrap().to_string(), hex32(s["sibling"].as_str().unwrap())))
                .collect();
            assert!(verify(leaves[i], i, count, &path, r), "proof {i} of {count}");
            // The same proof must not verify at another index (positions are bound to the index).
            if count > 1 {
                assert!(!verify(leaves[i], (i + 1) % count, count, &path, r) || leaves[i] == leaves[(i + 1) % count]);
            }
            proofs += 1;
        }
    }
    println!("checked {} trees, {proofs} proofs", trees.len());
}

fn role(meta: &Value) -> AccountMeta {
    let key = Pubkey::from_str(meta["address"].as_str().unwrap()).unwrap();
    match meta["role"].as_str().unwrap() {
        "writable_signer" => AccountMeta::new(key, true),
        "readonly_signer" => AccountMeta::new_readonly(key, true),
        "writable" => AccountMeta::new(key, false),
        "readonly" => AccountMeta::new_readonly(key, false),
        r => panic!("unknown role {r}"),
    }
}

#[test]
fn ts_encoded_commit_frames_lands_on_onair_proof() {
    let v = vectors();
    let c = &v["commitFrames"];
    assert_eq!(c["proofProgramId"].as_str().unwrap(), PROOF_ID.to_string());
    assert_eq!(c["coreProgramId"].as_str().unwrap(), CORE_ID.to_string());
    // Anchor discriminator: first 8 bytes of sha256("global:commit_frames").
    assert_eq!(c["discriminator"].as_str().unwrap(), to_hex(&sha(&[b"global:commit_frames"])[..8]));

    let feed = Keypair::new_from_array(hex32(c["feedSeed"].as_str().unwrap()));
    let payer = Keypair::new_from_array(hex32(c["payerSeed"].as_str().unwrap()));
    let authority = Keypair::new_from_array(hex32(c["authoritySeed"].as_str().unwrap()));
    assert_eq!(feed.pubkey().to_string(), c["feed"].as_str().unwrap());
    assert_eq!(payer.pubkey().to_string(), c["payer"].as_str().unwrap());
    let subject = Pubkey::from_str(c["args"]["subject"].as_str().unwrap()).unwrap();
    assert_eq!(p::creator(&authority.pubkey()).to_string(), c["creator"].as_str().unwrap());
    assert_eq!(p::frames(&p::creator(&authority.pubkey()), &subject).to_string(), c["framesPda"].as_str().unwrap());

    let mut svm = new_svm();
    svm.airdrop(&payer.pubkey(), 10 * SOL).unwrap();
    // A registered creator whose feed key is the worker's key (data as onair_core writes it).
    let creator = Creator {
        authority: authority.pubkey(),
        feed_key: feed.pubkey(),
        is_house: false,
        bond: [0; 2],
        exposure: [0; 2],
        slashed: [0; 2],
        rep: 0,
        bump: 255,
        last_exposure_at: 0,
        disputes_open: 0,
    };
    let mut data = Vec::new();
    creator.try_serialize(&mut data).unwrap();
    let creator_key = p::creator(&authority.pubkey());
    svm.set_account(
        creator_key,
        solana_account::Account { lamports: 10_000_000, data, owner: CORE_ID, executable: false, rent_epoch: 0 },
    )
    .unwrap();

    // P1-12: commit_frames takes the subject's verdict PDA (frozen once a verdict exists) before the system program; the worker's
    // hand codec lists it, and this test checks the vector names the very PDA the program derives.
    let metas: Vec<AccountMeta> = c["accounts"].as_array().unwrap().iter().map(role).collect();
    assert_eq!(metas[4].pubkey, p::verdict(&creator_key, &subject), "the TS codec's verdict account is the program's PDA");
    let ix = Instruction { program_id: PROOF_ID, accounts: metas.clone(), data: hex(c["data"].as_str().unwrap()) };
    let m = ok(send(&mut svm, &[ix], &payer, &[&feed]));
    println!("commit_frames (TS-encoded) CU: {}", m.compute_units_consumed);

    let fr: FrameRoot = fetch(&svm, &p::frames(&p::creator(&authority.pubkey()), &subject));
    let args = &c["args"];
    assert_eq!(fr.subject, subject);
    assert_eq!(fr.creator, creator_key);
    assert_eq!(to_hex(&fr.root), args["root"].as_str().unwrap());
    assert_eq!(fr.frame_count as u64, args["frameCount"].as_u64().unwrap());
    assert_eq!(fr.first_ts, args["firstTs"].as_i64().unwrap());
    assert_eq!(fr.last_ts, args["lastTs"].as_i64().unwrap());
    // The TS decoder reads the same layout: 8 + 32 + 32 + 32 + 4 + 8 + 8 + 8 + 1 = 133 bytes, then the u16 `revision`
    // (P1-12) the decoder ignores: 135 bytes.
    assert_eq!(svm.get_account(&p::frames(&p::creator(&authority.pubkey()), &subject)).unwrap().data.len(), 135);
    assert_eq!(fr.revision, 1);

    // Root of the 21-frame vector tree is what was committed.
    let t21 = v["trees"].as_array().unwrap().iter().find(|t| t["frameCount"] == 21).unwrap();
    assert_eq!(t21["root"], args["root"]);

    // A different root for the same subject is refused (a subject whose window is unknown keeps its first root);
    // so is the same one again.
    let conflict = Instruction { program_id: PROOF_ID, accounts: metas.clone(), data: hex(c["conflictData"].as_str().unwrap()) };
    expect_fail(send(&mut svm, &[conflict], &payer, &[&feed]));
    let again = Instruction { program_id: PROOF_ID, accounts: metas, data: hex(c["data"].as_str().unwrap()) };
    expect_fail(send(&mut svm, &[again], &payer, &[&feed]));
    let fr2: FrameRoot = fetch(&svm, &p::frames(&p::creator(&authority.pubkey()), &subject));
    assert_eq!(fr2.root, fr.root);
}
