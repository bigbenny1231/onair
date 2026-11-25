//! onair_core LiteSVM tests. Build first:
//! scripts/chain/docker.sh './scripts/chain/build.sh onair_core onair_proof'
#[path = "../src/core_proof_helpers.rs"]
mod h;

use h::*;
use onair_core::{accounts as a, instruction as i, Config, CoreError, Creator, Excluded, Profile};
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_signer::Signer;

fn ce(e: CoreError) -> u32 {
    e.into()
}

#[test]
fn initialize_sets_config_mint_and_pass_mint() {
    let mut svm = new_svm();
    let core = core_initialize(&mut svm);
    let c: Config = fetch(&svm, &p::config());
    assert_eq!(c.admin, core.admin.pubkey());
    assert_eq!(c.pts_mint, p::pts_mint());
    assert_eq!(c.calls_program, CALLS_ID);
    assert_eq!(c.proof_program, PROOF_ID);
    assert_eq!(c.exposure_cap_bps, 8000);
    assert_eq!(c.calls_caller, p::calls_caller());
    assert_eq!(c.proof_caller, p::proof_caller());
    assert_eq!(c.pass_mint, p::pass_mint());
    assert_eq!(c.bond_cooldown, 900);

    // PTS mint: 6 decimals, authority is the mint_auth PDA, no freeze authority.
    let m = svm.get_account(&p::pts_mint()).unwrap();
    assert_eq!(m.owner, TOKEN_ID);
    assert_eq!(&m.data[0..4], &1u32.to_le_bytes());
    assert_eq!(&m.data[4..36], p::mint_auth().as_ref());
    assert_eq!(m.data[44], 6);
    assert_eq!(&m.data[46..50], &0u32.to_le_bytes());

    // Pass mint: Token-2022 with the NonTransferable extension (ExtensionType 9), 0 decimals.
    let pm = svm.get_account(&p::pass_mint()).unwrap();
    assert_eq!(pm.owner, TOKEN_2022_ID);
    assert_eq!(pm.data[44], 0);
    assert_eq!(pm.data[165], 1, "account type = mint");
    assert_eq!(u16::from_le_bytes([pm.data[166], pm.data[167]]), 9, "NonTransferable extension");

    // Vaults for both modes are owned by vault_auth.
    for mode in [0u8, 1] {
        assert_eq!(token_owner(&svm, &p::bond_vault(mode)), p::vault_auth());
        assert_eq!(token_owner(&svm, &p::dispute_pool(mode)), p::vault_auth());
    }

    // Initialize cannot run twice.
    let r = send(
        &mut svm,
        &[ix(
            CORE_ID,
            core_init_accounts(core.admin.pubkey()),
            i::Initialize { calls_program: CALLS_ID, proof_program: PROOF_ID, exposure_cap_bps: 8000 },
        )],
        &core.admin,
        &[],
    );
    expect_fail(r);
}

#[test]
fn initialize_rejects_cap_above_100_percent() {
    let mut svm = new_svm();
    let admin = funded(&mut svm);
    make_core_admin(&mut svm, &admin.pubkey());
    let r = send(
        &mut svm,
        &[ix(
            CORE_ID,
            core_init_accounts(admin.pubkey()),
            i::Initialize { calls_program: CALLS_ID, proof_program: PROOF_ID, exposure_cap_bps: 10_001 },
        )],
        &admin,
        &[],
    );
    expect_code(r, ce(CoreError::BadCap));
}

#[test]
fn daily_claim_once_per_utc_day() {
    let mut svm = new_svm();
    core_initialize(&mut svm);
    let user = funded(&mut svm);
    let ata = p::ata(&user.pubkey(), &p::pts_mint(), &TOKEN_ID);

    // 23:59:00 UTC on Nov 24.
    set_time(&mut svm, T0 + 12 * 3600 - 60);
    let m = ok(send(&mut svm, &[claim_ix(&user.pubkey())], &user, &[]));
    println!("claim_daily (first, creates profile + ATA) CU: {}", m.compute_units_consumed);
    assert_eq!(token_balance(&svm, &ata), DAILY_CLAIM);
    let prof: Profile = fetch(&svm, &p::profile(&user.pubkey()));
    assert_eq!(prof.wallet, user.pubkey());
    assert_eq!(prof.last_claim, T0 + 12 * 3600 - 60);
    assert!(!prof.eligible);

    // Same UTC day: refused.
    warp(&mut svm, 30);
    expect_code(send(&mut svm, &[claim_ix(&user.pubkey())], &user, &[]), ce(CoreError::AlreadyClaimedToday));

    // Two minutes later it is Nov 25 UTC: allowed again.
    warp(&mut svm, 90);
    let m = ok(send(&mut svm, &[claim_ix(&user.pubkey())], &user, &[]));
    println!("claim_daily (repeat) CU: {}", m.compute_units_consumed);
    assert_eq!(token_balance(&svm, &ata), 2 * DAILY_CLAIM);

    // Later the same day: refused.
    warp(&mut svm, 20 * 3600);
    expect_code(send(&mut svm, &[claim_ix(&user.pubkey())], &user, &[]), ce(CoreError::AlreadyClaimedToday));

    // A full day later: allowed.
    warp(&mut svm, DAY);
    ok(send(&mut svm, &[claim_ix(&user.pubkey())], &user, &[]));
    assert_eq!(token_balance(&svm, &ata), 3 * DAILY_CLAIM);
    assert_eq!(mint_supply(&svm, &p::pts_mint()), 3 * DAILY_CLAIM);

    // Another wallet claims independently.
    let other = funded(&mut svm);
    ok(send(&mut svm, &[claim_ix(&other.pubkey())], &other, &[]));
    assert_eq!(token_balance(&svm, &p::ata(&other.pubkey(), &p::pts_mint(), &TOKEN_ID)), DAILY_CLAIM);
}

#[test]
fn excluded_wallet_cannot_claim_or_get_pass() {
    let mut svm = new_svm();
    let core = core_initialize(&mut svm);
    let user = funded(&mut svm);

    // Only admin may exclude; reason must be 0-4.
    let rando = funded(&mut svm);
    expect_code(
        send(&mut svm, &[set_excluded_ix(&rando.pubkey(), &user.pubkey(), 4)], &rando, &[]),
        ce(CoreError::Unauthorized),
    );
    expect_code(
        send(&mut svm, &[set_excluded_ix(&core.admin.pubkey(), &user.pubkey(), 5)], &core.admin, &[]),
        ce(CoreError::BadReason),
    );
    ok(send(&mut svm, &[set_excluded_ix(&core.admin.pubkey(), &user.pubkey(), 3)], &core.admin, &[]));
    let e: Excluded = fetch(&svm, &p::excluded(&user.pubkey()));
    assert_eq!((e.wallet, e.reason), (user.pubkey(), 3));

    expect_code(send(&mut svm, &[claim_ix(&user.pubkey())], &user, &[]), ce(CoreError::WalletExcluded));
    expect_code(
        send(&mut svm, &[issue_pass_ix(&core.admin.pubkey(), &user.pubkey())], &core.admin, &[]),
        ce(CoreError::WalletExcluded),
    );

    // Clearing the exclusion lets the wallet claim.
    ok(send(
        &mut svm,
        &[ix(
            CORE_ID,
            a::ClearExcluded { admin: core.admin.pubkey(), config: p::config(), excluded: p::excluded(&user.pubkey()) },
            i::ClearExcluded { wallet: user.pubkey() },
        )],
        &core.admin,
        &[],
    ));
    assert!(!exists(&svm, &p::excluded(&user.pubkey())));
    ok(send(&mut svm, &[claim_ix(&user.pubkey())], &user, &[]));
}

#[test]
fn eligibility_pass_is_non_transferable() {
    let mut svm = new_svm();
    let core = core_initialize(&mut svm);
    let user = funded(&mut svm);
    let pass_ata = p::ata(&user.pubkey(), &p::pass_mint(), &TOKEN_2022_ID);

    // Only admin issues.
    expect_code(send(&mut svm, &[issue_pass_ix(&user.pubkey(), &user.pubkey())], &user, &[]), ce(CoreError::Unauthorized));

    let m = ok(send(&mut svm, &[issue_pass_ix(&core.admin.pubkey(), &user.pubkey())], &core.admin, &[]));
    println!("issue_pass CU: {}", m.compute_units_consumed);
    let prof: Profile = fetch(&svm, &p::profile(&user.pubkey()));
    assert!(prof.eligible);
    assert_eq!(token_balance(&svm, &pass_ata), 1);
    assert_eq!(svm.get_account(&pass_ata).unwrap().owner, TOKEN_2022_ID);
    expect_code(
        send(&mut svm, &[issue_pass_ix(&core.admin.pubkey(), &user.pubkey())], &core.admin, &[]),
        ce(CoreError::AlreadyEligible),
    );

    // Try to move the pass to another wallet: Token-2022 refuses (NonTransferable).
    let other = funded(&mut svm);
    let other_ata = p::ata(&other.pubkey(), &p::pass_mint(), &TOKEN_2022_ID);
    let create = Instruction {
        program_id: ATA_ID,
        accounts: vec![
            AccountMeta::new(other.pubkey(), true),
            AccountMeta::new(other_ata, false),
            AccountMeta::new_readonly(other.pubkey(), false),
            AccountMeta::new_readonly(p::pass_mint(), false),
            AccountMeta::new_readonly(SYSTEM_ID, false),
            AccountMeta::new_readonly(TOKEN_2022_ID, false),
        ],
        data: vec![1],
    };
    ok(send(&mut svm, &[create], &other, &[]));
    let mut data = vec![12u8];
    data.extend_from_slice(&1u64.to_le_bytes());
    data.push(0);
    let transfer = Instruction {
        program_id: TOKEN_2022_ID,
        accounts: vec![
            AccountMeta::new(pass_ata, false),
            AccountMeta::new_readonly(p::pass_mint(), false),
            AccountMeta::new(other_ata, false),
            AccountMeta::new_readonly(user.pubkey(), true),
        ],
        data,
    };
    expect_fail(send(&mut svm, &[transfer], &user, &[]));
    assert_eq!(token_balance(&svm, &pass_ata), 1);
    assert_eq!(token_balance(&svm, &other_ata), 0);

    // Revoke, then re-issue without minting a second token.
    ok(send(
        &mut svm,
        &[ix(
            CORE_ID,
            a::RevokePass { admin: core.admin.pubkey(), config: p::config(), profile: p::profile(&user.pubkey()) },
            i::RevokePass {},
        )],
        &core.admin,
        &[],
    ));
    assert!(!fetch::<Profile>(&svm, &p::profile(&user.pubkey())).eligible);
    ok(send(&mut svm, &[issue_pass_ix(&core.admin.pubkey(), &user.pubkey())], &core.admin, &[]));
    assert!(fetch::<Profile>(&svm, &p::profile(&user.pubkey())).eligible);
    assert_eq!(token_balance(&svm, &pass_ata), 1);
}

#[test]
fn reputation_tiers_and_authority() {
    let mut svm = new_svm();
    let core = core_initialize(&mut svm);
    let user = funded(&mut svm);
    ok(send(&mut svm, &[claim_ix(&user.pubkey())], &user, &[]));
    let admin = core.admin.pubkey();
    let tier = |svm: &litesvm::LiteSVM| {
        let pr: Profile = fetch(svm, &p::profile(&user.pubkey()));
        (pr.rep, pr.tier)
    };

    ok(send(&mut svm, &[rep_ix(&admin, &user.pubkey(), 99)], &core.admin, &[]));
    assert_eq!(tier(&svm), (99, 0));
    ok(send(&mut svm, &[rep_ix(&admin, &user.pubkey(), 1)], &core.admin, &[]));
    assert_eq!(tier(&svm), (100, 1));
    ok(send(&mut svm, &[rep_ix(&admin, &user.pubkey(), 400)], &core.admin, &[]));
    assert_eq!(tier(&svm), (500, 2));
    ok(send(&mut svm, &[rep_ix(&admin, &user.pubkey(), 1500)], &core.admin, &[]));
    assert_eq!(tier(&svm), (2000, 3));
    ok(send(&mut svm, &[rep_ix(&admin, &user.pubkey(), -5000)], &core.admin, &[]));
    assert_eq!(tier(&svm), (0, 0), "rep floors at zero");

    // onair_proof's caller PDA may move rep; the calls PDA and random wallets may not.
    ok(send_unchecked(&mut svm, &[rep_ix(&p::proof_caller(), &user.pubkey(), 600)], &admin));
    assert_eq!(tier(&svm), (600, 2));
    expect_code(
        send_unchecked(&mut svm, &[rep_ix(&p::calls_caller(), &user.pubkey(), 1)], &admin),
        ce(CoreError::UnauthorizedCaller),
    );
    let rando = funded(&mut svm);
    expect_code(send(&mut svm, &[rep_ix(&rando.pubkey(), &user.pubkey(), 1)], &rando, &[]), ce(CoreError::UnauthorizedCaller));
}

#[test]
fn creator_bonds_in_both_modes_through_one_path() {
    let mut svm = new_svm();
    core_initialize(&mut svm);
    let (auth, feed) = register_creator(&mut svm);
    let c: Creator = fetch(&svm, &p::creator(&auth.pubkey()));
    assert_eq!((c.authority, c.feed_key, c.is_house), (auth.pubkey(), feed.pubkey(), false));

    let m = {
        let from = token_account(&mut svm, &p::pts_mint(), &auth.pubkey(), 1_000 * PTS_UNIT);
        ok(send(&mut svm, &[post_bond_ix(&auth.pubkey(), &from, 0, 1_000 * PTS_UNIT)], &auth, &[]))
    };
    println!("post_bond CU: {}", m.compute_units_consumed);
    bond(&mut svm, &auth, 1, 2 * SOL);
    let c: Creator = fetch(&svm, &p::creator(&auth.pubkey()));
    assert_eq!(c.bond, [1_000 * PTS_UNIT, 2 * SOL]);
    assert_eq!(token_balance(&svm, &p::bond_vault(0)), 1_000 * PTS_UNIT);
    assert_eq!(token_balance(&svm, &p::bond_vault(1)), 2 * SOL);

    // Wrong mint for the mode, zero amount, and someone else's token account are refused.
    let wsol = token_account(&mut svm, &NATIVE_MINT, &auth.pubkey(), SOL);
    expect_code(send(&mut svm, &[post_bond_ix(&auth.pubkey(), &wsol, 0, SOL)], &auth, &[]), ce(CoreError::BadMode));
    let pts = token_account(&mut svm, &p::pts_mint(), &auth.pubkey(), PTS_UNIT);
    expect_code(send(&mut svm, &[post_bond_ix(&auth.pubkey(), &pts, 0, 0)], &auth, &[]), ce(CoreError::ZeroAmount));
    let stranger = funded(&mut svm);
    let theirs = token_account(&mut svm, &p::pts_mint(), &stranger.pubkey(), PTS_UNIT);
    expect_fail(send(&mut svm, &[post_bond_ix(&auth.pubkey(), &theirs, 0, PTS_UNIT)], &auth, &[]));

    // A second registration for the same wallet fails.
    expect_fail(send(
        &mut svm,
        &[ix(
            CORE_ID,
            a::RegisterCreator {
                authority: auth.pubkey(),
                config: p::config(),
                creator: p::creator(&auth.pubkey()),
                feed_key_claim: p::feed_key_claim(&feed.pubkey()),
                system_program: SYSTEM_ID,
            },
            i::RegisterCreator { feed_key: feed.pubkey() },
        )],
        &auth,
        &[],
    ));
}

#[test]
fn exposure_cap_is_80_percent_of_bond_per_mode() {
    let mut svm = new_svm();
    let core = core_initialize(&mut svm);
    let admin = core.admin.pubkey();
    let (auth, _feed) = register_creator(&mut svm);
    let a_ = auth.pubkey();
    let caller = p::calls_caller();
    bond(&mut svm, &auth, 0, 1_000 * PTS_UNIT);

    let m = ok(send_unchecked(&mut svm, &[exposure_ix(&a_, &caller, 0, 800 * PTS_UNIT, true)], &admin));
    println!("add_exposure CU: {}", m.compute_units_consumed);
    expect_code(
        send_unchecked(&mut svm, &[exposure_ix(&a_, &caller, 0, 1, true)], &admin),
        ce(CoreError::ExposureCapExceeded),
    );
    // Real mode has no bond yet, so any exposure is over the cap.
    expect_code(
        send_unchecked(&mut svm, &[exposure_ix(&a_, &caller, 1, 1, true)], &admin),
        ce(CoreError::ExposureCapExceeded),
    );
    let m = ok(send_unchecked(&mut svm, &[exposure_ix(&a_, &caller, 0, 300 * PTS_UNIT, false)], &admin));
    println!("release_exposure CU: {}", m.compute_units_consumed);
    ok(send_unchecked(&mut svm, &[exposure_ix(&a_, &caller, 0, 300 * PTS_UNIT, true)], &admin));
    assert_eq!(fetch::<Creator>(&svm, &p::creator(&a_)).exposure, [800 * PTS_UNIT, 0]);
    expect_code(
        send_unchecked(&mut svm, &[exposure_ix(&a_, &caller, 0, 801 * PTS_UNIT, false)], &admin),
        ce(CoreError::ExposureUnderflow),
    );

    // Real mode: 1 SOL bond allows exactly 0.8 SOL.
    bond(&mut svm, &auth, 1, SOL);
    ok(send_unchecked(&mut svm, &[exposure_ix(&a_, &caller, 1, 8 * SOL / 10, true)], &admin));
    expect_code(
        send_unchecked(&mut svm, &[exposure_ix(&a_, &caller, 1, 1, true)], &admin),
        ce(CoreError::ExposureCapExceeded),
    );

    // Only the onair_calls CALLER_AUTH PDA may move exposure.
    expect_code(
        send_unchecked(&mut svm, &[exposure_ix(&a_, &p::proof_caller(), 0, 0, false)], &admin),
        ce(CoreError::UnauthorizedCaller),
    );
    let rando = funded(&mut svm);
    expect_code(
        send(&mut svm, &[exposure_ix(&a_, &rando.pubkey(), 0, 1, false)], &rando, &[]),
        ce(CoreError::UnauthorizedCaller),
    );
    // The caller must actually sign.
    let mut unsigned = exposure_ix(&a_, &caller, 0, 1, false);
    unsigned.accounts[2].is_signer = false;
    expect_fail(send(&mut svm, &[unsigned], &core.admin, &[]));

    // A lower cap applies at once.
    ok(send(
        &mut svm,
        &[ix(
            CORE_ID,
            a::AdminConfig { admin, config: p::config(), proof_config: p::proof_config() },
            i::UpdateConfig { exposure_cap_bps: 5000, bond_cooldown: 900, paused: false },
        )],
        &core.admin,
        &[],
    ));
    ok(send_unchecked(&mut svm, &[exposure_ix(&a_, &caller, 0, 800 * PTS_UNIT, false)], &admin));
    ok(send_unchecked(&mut svm, &[exposure_ix(&a_, &caller, 0, 500 * PTS_UNIT, true)], &admin));
    expect_code(
        send_unchecked(&mut svm, &[exposure_ix(&a_, &caller, 0, 1, true)], &admin),
        ce(CoreError::ExposureCapExceeded),
    );
}

fn withdraw_ix(auth: &solana_pubkey::Pubkey, to: &solana_pubkey::Pubkey, mode: u8, amount: u64) -> Instruction {
    ix(
        CORE_ID,
        a::WithdrawBond {
            authority: *auth,
            config: p::config(),
            creator: p::creator(auth),
            to: *to,
            bond_vault: p::bond_vault(mode),
            vault_auth: p::vault_auth(),
            token_program: TOKEN_ID,
        },
        i::WithdrawBond { mode, amount },
    )
}

fn hold_ix(creator_auth: &solana_pubkey::Pubkey, caller: &solana_pubkey::Pubkey, open: bool) -> Instruction {
    ix(
        CORE_ID,
        a::DisputeHold { config: p::config(), creator: p::creator(creator_auth), caller_auth: *caller },
        i::SetDisputeHold { open },
    )
}

#[test]
fn withdraw_blocked_by_exposure_cooldown_and_disputes() {
    let mut svm = new_svm();
    let core = core_initialize(&mut svm);
    let admin = core.admin.pubkey();
    let (auth, _) = register_creator(&mut svm);
    let a_ = auth.pubkey();
    bond(&mut svm, &auth, 0, 1_000 * PTS_UNIT);
    let to = token_account(&mut svm, &p::pts_mint(), &a_, 0);

    // Fresh bond with no exposure ever: withdrawable.
    ok(send(&mut svm, &[withdraw_ix(&a_, &to, 0, 100 * PTS_UNIT)], &auth, &[]));
    assert_eq!(token_balance(&svm, &to), 100 * PTS_UNIT);

    ok(send_unchecked(&mut svm, &[exposure_ix(&a_, &p::calls_caller(), 0, 100 * PTS_UNIT, true)], &admin));
    expect_code(send(&mut svm, &[withdraw_ix(&a_, &to, 0, PTS_UNIT)], &auth, &[]), ce(CoreError::ExposureOpen));
    ok(send_unchecked(&mut svm, &[exposure_ix(&a_, &p::calls_caller(), 0, 100 * PTS_UNIT, false)], &admin));
    expect_code(send(&mut svm, &[withdraw_ix(&a_, &to, 0, PTS_UNIT)], &auth, &[]), ce(CoreError::BondCooldown));
    warp(&mut svm, 899);
    expect_code(send(&mut svm, &[withdraw_ix(&a_, &to, 0, PTS_UNIT)], &auth, &[]), ce(CoreError::BondCooldown));
    warp(&mut svm, 1);
    ok(send(&mut svm, &[withdraw_ix(&a_, &to, 0, 400 * PTS_UNIT)], &auth, &[]));
    assert_eq!(fetch::<Creator>(&svm, &p::creator(&a_)).bond[0], 500 * PTS_UNIT);
    expect_code(send(&mut svm, &[withdraw_ix(&a_, &to, 0, 501 * PTS_UNIT)], &auth, &[]), ce(CoreError::InsufficientBond));

    // An open dispute (set only by onair_proof) blocks withdrawal.
    expect_code(send_unchecked(&mut svm, &[hold_ix(&a_, &p::calls_caller(), true)], &admin), ce(CoreError::UnauthorizedCaller));
    ok(send_unchecked(&mut svm, &[hold_ix(&a_, &p::proof_caller(), true)], &admin));
    assert_eq!(fetch::<Creator>(&svm, &p::creator(&a_)).disputes_open, 1);
    expect_code(send(&mut svm, &[withdraw_ix(&a_, &to, 0, PTS_UNIT)], &auth, &[]), ce(CoreError::DisputeOpen));
    ok(send_unchecked(&mut svm, &[hold_ix(&a_, &p::proof_caller(), false)], &admin));
    ok(send(&mut svm, &[withdraw_ix(&a_, &to, 0, PTS_UNIT)], &auth, &[]));
    expect_code(send_unchecked(&mut svm, &[hold_ix(&a_, &p::proof_caller(), false)], &admin), ce(CoreError::MathOverflow));

    // Someone else cannot withdraw a creator's bond.
    let thief = funded(&mut svm);
    let tto = token_account(&mut svm, &p::pts_mint(), &thief.pubkey(), 0);
    let mut stolen = withdraw_ix(&a_, &tto, 0, PTS_UNIT);
    stolen.accounts[0] = AccountMeta::new_readonly(thief.pubkey(), true);
    expect_fail(send(&mut svm, &[stolen], &thief, &[]));
}

fn slash_ix(creator_auth: &solana_pubkey::Pubkey, caller: &solana_pubkey::Pubkey, mode: u8, amount: u64) -> Instruction {
    ix(
        CORE_ID,
        a::SlashBond {
            config: p::config(),
            creator: p::creator(creator_auth),
            caller_auth: *caller,
            vault_auth: p::vault_auth(),
            bond_vault: p::bond_vault(mode),
            dispute_pool: p::dispute_pool(mode),
            token_program: TOKEN_ID,
        },
        i::SlashBond { mode, amount },
    )
}

#[test]
fn slash_only_by_proof_caller_and_capped_at_bond() {
    let mut svm = new_svm();
    let core = core_initialize(&mut svm);
    let admin = core.admin.pubkey();
    let (auth, _) = register_creator(&mut svm);
    let a_ = auth.pubkey();
    bond(&mut svm, &auth, 0, 1_000 * PTS_UNIT);

    expect_code(send_unchecked(&mut svm, &[slash_ix(&a_, &p::calls_caller(), 0, PTS_UNIT)], &admin), ce(CoreError::UnauthorizedCaller));
    expect_code(send(&mut svm, &[slash_ix(&a_, &admin, 0, PTS_UNIT)], &core.admin, &[]), ce(CoreError::UnauthorizedCaller));
    expect_code(send(&mut svm, &[slash_ix(&a_, &a_, 0, PTS_UNIT)], &auth, &[]), ce(CoreError::UnauthorizedCaller));

    let m = ok(send_unchecked(&mut svm, &[slash_ix(&a_, &p::proof_caller(), 0, 300 * PTS_UNIT)], &admin));
    println!("slash_bond CU: {}", m.compute_units_consumed);
    let c: Creator = fetch(&svm, &p::creator(&a_));
    assert_eq!((c.bond[0], c.slashed[0]), (700 * PTS_UNIT, 300 * PTS_UNIT));
    assert_eq!(token_balance(&svm, &p::dispute_pool(0)), 300 * PTS_UNIT);
    assert_eq!(token_balance(&svm, &p::bond_vault(0)), 700 * PTS_UNIT);

    ok(send_unchecked(&mut svm, &[slash_ix(&a_, &p::proof_caller(), 0, 5_000 * PTS_UNIT)], &admin));
    let c: Creator = fetch(&svm, &p::creator(&a_));
    assert_eq!((c.bond[0], c.slashed[0]), (0, 1_000 * PTS_UNIT));
    assert_eq!(token_balance(&svm, &p::dispute_pool(0)), 1_000 * PTS_UNIT);

    // Dispute pool pays out only to proof or calls callers.
    let to = token_account(&mut svm, &p::pts_mint(), &admin, 0);
    let payout = |caller: solana_pubkey::Pubkey, amount: u64| {
        ix(
            CORE_ID,
            a::DisputePayout {
                config: p::config(),
                caller_auth: caller,
                vault_auth: p::vault_auth(),
                dispute_pool: p::dispute_pool(0),
                to,
                token_program: TOKEN_ID,
            },
            i::DisputePayout { mode: 0, amount },
        )
    };
    expect_code(send(&mut svm, &[payout(admin, PTS_UNIT)], &core.admin, &[]), ce(CoreError::UnauthorizedCaller));
    ok(send_unchecked(&mut svm, &[payout(p::proof_caller(), 100 * PTS_UNIT)], &admin));
    ok(send_unchecked(&mut svm, &[payout(p::calls_caller(), 50 * PTS_UNIT)], &admin));
    assert_eq!(token_balance(&svm, &to), 150 * PTS_UNIT);
    assert_eq!(token_balance(&svm, &p::dispute_pool(0)), 850 * PTS_UNIT);
}

#[test]
fn house_creator_registration_and_feed_key_rules() {
    let mut svm = new_svm();
    let core = core_initialize(&mut svm);
    let admin = core.admin.pubkey();

    // Non-admin cannot register the house.
    let fake = funded(&mut svm);
    let fake_feed = Keypair::new();
    expect_code(
        send(
            &mut svm,
            &[ix(
                CORE_ID,
                a::RegisterHouseCreator {
                    admin: fake.pubkey(),
                    config: p::config(),
                    house_authority: fake.pubkey(),
                    creator: p::creator(&fake.pubkey()),
                    authority_excluded: p::excluded(&fake.pubkey()),
                    feed_excluded: p::excluded(&fake_feed.pubkey()),
                    feed_key_claim: p::feed_key_claim(&fake_feed.pubkey()),
                    system_program: SYSTEM_ID,
                },
                i::RegisterHouseCreator { feed_key: fake_feed.pubkey() },
            )],
            &fake,
            &[],
        ),
        ce(CoreError::Unauthorized),
    );

    let (house, feed) = register_house(&mut svm, &core);
    let c: Creator = fetch(&svm, &p::creator(&house.pubkey()));
    assert!(c.is_house);
    assert_eq!(c.feed_key, feed.pubkey());
    assert_eq!(fetch::<Config>(&svm, &p::config()).house_creator, p::creator(&house.pubkey()));
    assert_eq!(fetch::<Excluded>(&svm, &p::excluded(&house.pubkey())).reason, 0);
    assert_eq!(fetch::<Excluded>(&svm, &p::excluded(&feed.pubkey())).reason, 1);

    // House wallet and house key may not claim (they may not trade either).
    expect_code(send(&mut svm, &[claim_ix(&house.pubkey())], &house, &[]), ce(CoreError::WalletExcluded));

    // A second house is refused.
    let h2 = funded(&mut svm);
    let f2 = Keypair::new();
    expect_code(
        send(
            &mut svm,
            &[ix(
                CORE_ID,
                a::RegisterHouseCreator {
                    admin,
                    config: p::config(),
                    house_authority: h2.pubkey(),
                    creator: p::creator(&h2.pubkey()),
                    authority_excluded: p::excluded(&h2.pubkey()),
                    feed_excluded: p::excluded(&f2.pubkey()),
                    feed_key_claim: p::feed_key_claim(&f2.pubkey()),
                    system_program: SYSTEM_ID,
                },
                i::RegisterHouseCreator { feed_key: f2.pubkey() },
            )],
            &core.admin,
            &[&h2],
        ),
        ce(CoreError::AlreadySet),
    );

    // House feed key rotation needs the new key excluded first.
    let new_key = Keypair::new().pubkey();
    let rotate = |auth: solana_pubkey::Pubkey, old: solana_pubkey::Pubkey, k: solana_pubkey::Pubkey| {
        ix(
            CORE_ID,
            a::SetFeedKey {
                authority: auth,
                creator: p::creator(&auth),
                new_key_excluded: p::excluded(&k),
                new_feed_key_claim: p::feed_key_claim(&k),
                old_feed_key_claim: p::feed_key_claim(&old),
                system_program: SYSTEM_ID,
            },
            i::SetFeedKey { new_key: k },
        )
    };
    expect_code(send(&mut svm, &[rotate(house.pubkey(), feed.pubkey(), new_key)], &house, &[]), ce(CoreError::HouseKeyNotExcluded));
    ok(send(&mut svm, &[set_excluded_ix(&admin, &new_key, 1)], &core.admin, &[]));
    ok(send(&mut svm, &[rotate(house.pubkey(), feed.pubkey(), new_key)], &house, &[]));
    assert_eq!(fetch::<Creator>(&svm, &p::creator(&house.pubkey())).feed_key, new_key);

    // House bond and cap use the same path as any creator.
    bond(&mut svm, &house, 0, 2_000 * PTS_UNIT);
    ok(send_unchecked(&mut svm, &[exposure_ix(&house.pubkey(), &p::calls_caller(), 0, 1_600 * PTS_UNIT, true)], &admin));
    expect_code(
        send_unchecked(&mut svm, &[exposure_ix(&house.pubkey(), &p::calls_caller(), 0, 1, true)], &admin),
        ce(CoreError::ExposureCapExceeded),
    );

    // Ordinary creators rotate freely.
    let (auth, old_feed) = register_creator(&mut svm);
    let k = Keypair::new().pubkey();
    ok(send(&mut svm, &[rotate(auth.pubkey(), old_feed.pubkey(), k)], &auth, &[]));
    assert_eq!(fetch::<Creator>(&svm, &p::creator(&auth.pubkey())).feed_key, k);
}

#[test]
fn pause_and_admin_config() {
    let mut svm = new_svm();
    let core = core_initialize(&mut svm);
    let admin = core.admin.pubkey();
    let user = funded(&mut svm);
    let upd = |who: solana_pubkey::Pubkey, cap: u16, cd: i64, paused: bool| {
        ix(CORE_ID, a::AdminConfig { admin: who, config: p::config(), proof_config: p::proof_config() }, i::UpdateConfig {
            exposure_cap_bps: cap,
            bond_cooldown: cd,
            paused,
        })
    };
    expect_code(send(&mut svm, &[upd(user.pubkey(), 8000, 900, true)], &user, &[]), ce(CoreError::Unauthorized));
    expect_code(send(&mut svm, &[upd(admin, 10_001, 900, false)], &core.admin, &[]), ce(CoreError::BadCap));
    expect_code(send(&mut svm, &[upd(admin, 8000, -1, false)], &core.admin, &[]), ce(CoreError::BadCooldown));
    ok(send(&mut svm, &[upd(admin, 8000, 900, true)], &core.admin, &[]));
    expect_code(send(&mut svm, &[claim_ix(&user.pubkey())], &user, &[]), ce(CoreError::Paused));
    ok(send(&mut svm, &[upd(admin, 8000, 900, false)], &core.admin, &[]));
    ok(send(&mut svm, &[claim_ix(&user.pubkey())], &user, &[]));
}

/// RT-C-8: a feed key belongs to one creator. A second registration (or rotation) onto a key that is taken fails,
/// rotating away frees the old key, and the house creator's key is claimed too.
#[test]
fn feed_key_is_unique_across_creators() {
    use onair_core::{accounts as a, instruction as i};
    let mut svm = new_svm();
    let core = core_initialize(&mut svm);
    let (_auth, feed) = register_creator(&mut svm);
    let reg = |svm: &mut litesvm::LiteSVM, who: &Keypair, key: solana_pubkey::Pubkey| {
        send(
            svm,
            &[ix(
                CORE_ID,
                a::RegisterCreator {
                    authority: who.pubkey(),
                    config: p::config(),
                    creator: p::creator(&who.pubkey()),
                    feed_key_claim: p::feed_key_claim(&key),
                    system_program: SYSTEM_ID,
                },
                i::RegisterCreator { feed_key: key },
            )],
            who,
            &[],
        )
    };
    let victim_squatter = funded(&mut svm);
    expect_fail(reg(&mut svm, &victim_squatter, feed.pubkey()));
    // rotation onto a taken key fails; onto a free key works and frees the old one
    let (auth2, feed2) = register_creator(&mut svm);
    let rotate = |auth: solana_pubkey::Pubkey, old: solana_pubkey::Pubkey, k: solana_pubkey::Pubkey| {
        ix(
            CORE_ID,
            a::SetFeedKey {
                authority: auth,
                creator: p::creator(&auth),
                new_key_excluded: p::excluded(&k),
                new_feed_key_claim: p::feed_key_claim(&k),
                old_feed_key_claim: p::feed_key_claim(&old),
                system_program: SYSTEM_ID,
            },
            i::SetFeedKey { new_key: k },
        )
    };
    expect_fail(send(&mut svm, &[rotate(auth2.pubkey(), feed2.pubkey(), feed.pubkey())], &auth2, &[]));
    let fresh = Keypair::new().pubkey();
    ok(send(&mut svm, &[rotate(auth2.pubkey(), feed2.pubkey(), fresh)], &auth2, &[]));
    assert!(svm.get_account(&p::feed_key_claim(&feed2.pubkey())).map(|a| a.lamports == 0).unwrap_or(true), "old claim closed");
    // the freed key can be registered by someone else now
    ok(reg(&mut svm, &victim_squatter, feed2.pubkey()));
    // the house creator's feed key is claimed as well
    let (_house, hfeed) = register_house(&mut svm, &core);
    let late = funded(&mut svm);
    expect_fail(reg(&mut svm, &late, hfeed.pubkey()));
}
