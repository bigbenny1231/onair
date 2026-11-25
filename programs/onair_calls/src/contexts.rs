use anchor_lang::prelude::*;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};
use onair_core::program::OnairCore;
use onair_proof::program::OnairProof;
use quorum_vaults::program::QuorumVaults;

use crate::errors::CallsError;
use crate::state::*;

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Debug, Default)]
pub struct OpenCallArgs {
    pub question_hash: [u8; 32],
    /// Minimum Show Coin balance to call; 0 = open to all.
    pub holder_threshold: u64,
    /// House streams: sealed fingerprint of the window secret (required there).
    pub secret_hash: [u8; 32],
    /// Sentinel seed per side; keeper only. 0 = no seed.
    pub seed_each: u64,
    /// Open this call as the next rung of the stream's active ride.
    pub ride_rung: bool,
}

// ---------------------------------------------------------------- config / treasury / wallet

#[derive(Accounts)]
pub struct InitConfig<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    /// CHECK: this program's own program account; its ProgramData link and owner are checked in the handler.
    #[account(address = crate::ID)]
    pub program: UncheckedAccount<'info>,
    /// CHECK: the program's ProgramData account; address, owner and upgrade authority checked in the handler.
    pub program_data: UncheckedAccount<'info>,
    #[account(init, payer = admin, space = 8 + CallsConfig::INIT_SPACE, seeds = [seeds::CONFIG], bump)]
    pub config: Box<Account<'info, CallsConfig>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetConfig<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [seeds::CONFIG], bump = config.bump, has_one = admin)]
    pub config: Box<Account<'info, CallsConfig>>,
}

#[derive(Accounts)]
#[instruction(mode: u8)]
pub struct InitTreasury<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [seeds::CONFIG], bump = config.bump, has_one = admin)]
    pub config: Box<Account<'info, CallsConfig>>,
    #[account(seeds = [seeds::CORE_CONFIG], bump = core_config.bump, seeds::program = onair_core::ID)]
    pub core_config: Box<Account<'info, onair_core::Config>>,
    #[account(mint::token_program = token_program)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(init, payer = admin, space = 8 + Treasury::INIT_SPACE, seeds = [seeds::TREASURY, &[mode]], bump)]
    pub treasury: Box<Account<'info, Treasury>>,
    /// CHECK: PDA that owns the escrow; seeds checked.
    #[account(seeds = [seeds::GRANTEE_AUTH], bump)]
    pub grantee_auth: UncheckedAccount<'info>,
    #[account(init, payer = admin, seeds = [seeds::ESCROW, &[mode]], bump,
        token::mint = mint, token::authority = grantee_auth, token::token_program = token_program)]
    pub escrow: Box<InterfaceAccount<'info, TokenAccount>>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(mode: u8)]
pub struct Deposit<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [seeds::TREASURY, &[mode]], bump = treasury.bump)]
    pub treasury: Box<Account<'info, Treasury>>,
    #[account(init_if_needed, payer = owner, space = 8 + Wallet::INIT_SPACE,
        seeds = [seeds::WALLET, owner.key().as_ref(), &[mode]], bump)]
    pub wallet: Box<Account<'info, Wallet>>,
    #[account(address = treasury.mint)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, token::mint = mint, token::authority = owner, token::token_program = token_program)]
    pub user_token: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, address = treasury.escrow)]
    pub escrow: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = treasury.token_program)]
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(mode: u8)]
pub struct Withdraw<'info> {
    pub owner: Signer<'info>,
    #[account(seeds = [seeds::TREASURY, &[mode]], bump = treasury.bump)]
    pub treasury: Box<Account<'info, Treasury>>,
    #[account(mut, seeds = [seeds::WALLET, owner.key().as_ref(), &[mode]], bump = wallet.bump, has_one = owner)]
    pub wallet: Box<Account<'info, Wallet>>,
    #[account(address = treasury.mint)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, token::mint = mint, token::token_program = token_program)]
    pub user_token: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, address = treasury.escrow)]
    pub escrow: Box<InterfaceAccount<'info, TokenAccount>>,
    /// CHECK: escrow authority PDA; seeds checked.
    #[account(seeds = [seeds::GRANTEE_AUTH], bump)]
    pub grantee_auth: UncheckedAccount<'info>,
    #[account(address = treasury.token_program)]
    pub token_program: Interface<'info, TokenInterface>,
}

// ---------------------------------------------------------------- streams

#[derive(Accounts)]
#[instruction(id: u64, mode: u8)]
pub struct CreateStream<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, CallsConfig>>,
    #[account(seeds = [seeds::CREATOR, authority.key().as_ref()], bump = creator.bump, seeds::program = onair_core::ID,
        constraint = creator.authority == authority.key() @ CallsError::Unauthorized)]
    pub creator: Box<Account<'info, onair_core::Creator>>,
    #[account(seeds = [seeds::TREASURY, &[mode]], bump = treasury.bump)]
    pub treasury: Box<Account<'info, Treasury>>,
    #[account(init, payer = authority, space = 8 + Stream::INIT_SPACE,
        seeds = [seeds::STREAM, authority.key().as_ref(), &id.to_le_bytes()], bump)]
    pub stream: Box<Account<'info, Stream>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetStream<'info> {
    pub authority: Signer<'info>,
    #[account(mut, has_one = authority)]
    pub stream: Box<Account<'info, Stream>>,
}

// ---------------------------------------------------------------- calls

#[derive(Accounts)]
pub struct OpenCall<'info> {
    #[account(mut)]
    pub signer: Signer<'info>,
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, CallsConfig>>,
    #[account(mut)]
    pub stream: Box<Account<'info, Stream>>,
    #[account(init, payer = signer, space = 8 + Call::INIT_SPACE,
        seeds = [seeds::CALL, stream.key().as_ref(), &stream.next_call.to_le_bytes()], bump)]
    pub call: Box<Account<'info, Call>>,
    #[account(mut)]
    pub ride: Option<Box<Account<'info, RideRound>>>,
    // onair_core exposure (creator streams with a riders' block)
    pub core_config: Option<Box<Account<'info, onair_core::Config>>>,
    #[account(mut)]
    pub creator: Option<Box<Account<'info, onair_core::Creator>>>,
    /// CHECK: CALLER_AUTH PDA, checked in the handler.
    pub caller_auth: Option<UncheckedAccount<'info>>,
    pub core_program: Option<Program<'info, OnairCore>>,
    // Sentinel seed (keeper only)
    pub treasury: Option<Box<Account<'info, Treasury>>>,
    #[account(mut)]
    pub sentinel_vault: Option<Box<Account<'info, quorum_vaults::Vault>>>,
    #[account(mut)]
    pub sentinel_allowance: Option<Box<Account<'info, quorum_vaults::Allowance>>>,
    /// CHECK: vault treasury, checked against the vault.
    #[account(mut)]
    pub sentinel_treasury: Option<UncheckedAccount<'info>>,
    /// CHECK: escrow token account, checked against the treasury.
    #[account(mut)]
    pub escrow: Option<UncheckedAccount<'info>>,
    /// CHECK: GRANTEE_AUTH PDA, checked in the handler.
    pub grantee_auth: Option<UncheckedAccount<'info>>,
    pub token_program: Option<Interface<'info, TokenInterface>>,
    pub vaults_program: Option<Program<'info, QuorumVaults>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct PlaceCall<'info> {
    /// The wallet owner, or a session signer the owner authorized.
    #[account(mut)]
    pub signer: Signer<'info>,
    /// Singleton (only init_config creates it); owner and discriminator checked.
    pub config: Box<Account<'info, CallsConfig>>,
    pub stream: Box<Account<'info, Stream>>,
    #[account(mut, has_one = stream)]
    pub call: Box<Account<'info, Call>>,
    #[account(mut, constraint = wallet.mode == stream.mode @ CallsError::BadMode)]
    pub wallet: Box<Account<'info, Wallet>>,
    #[account(init_if_needed, payer = signer, space = 8 + Position::INIT_SPACE,
        seeds = [seeds::POSITION, call.key().as_ref(), wallet.owner.as_ref()], bump)]
    pub position: Box<Account<'info, Position>>,
    /// Checked against owner and signer in the handler.
    #[account(mut)]
    pub session: Option<Box<Account<'info, SessionToken>>>,
    /// CHECK: onair_core Excluded PDA for the wallet owner; must not exist.
    #[account(seeds = [seeds::EXCLUDED, wallet.owner.as_ref()], bump, seeds::program = onair_core::ID)]
    pub excluded: UncheckedAccount<'info>,
    /// Coin balance for holder-only calls.
    pub holder_token: Option<Box<InterfaceAccount<'info, TokenAccount>>>,
    pub core_config: Option<Box<Account<'info, onair_core::Config>>>,
    #[account(mut)]
    pub creator: Option<Box<Account<'info, onair_core::Creator>>>,
    /// CHECK: CALLER_AUTH PDA, checked in the handler.
    pub caller_auth: Option<UncheckedAccount<'info>>,
    pub core_program: Option<Program<'info, OnairCore>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct LockCall<'info> {
    pub stream: Box<Account<'info, Stream>>,
    #[account(mut, has_one = stream)]
    pub call: Box<Account<'info, Call>>,
}

#[derive(Accounts)]
pub struct SettleCall<'info> {
    #[account(mut)]
    pub stream: Box<Account<'info, Stream>>,
    #[account(mut, has_one = stream)]
    pub call: Box<Account<'info, Call>>,
    /// CHECK: onair_proof Verdict PDA for this call under the stream's creator (seeds [verdict, stream.creator,
    /// call]); may not exist yet (house no-reveal path). Writable: settle records the call's pot on it.
    #[account(mut, seeds = [seeds::VERDICT, stream.creator.as_ref(), call.key().as_ref()], bump, seeds::program = onair_proof::ID)]
    pub verdict: UncheckedAccount<'info>,
    /// CHECK: onair_proof window Commitment PDA for this call (seeds [commit, stream.creator, call, WINDOW]).
    /// Required on house streams, ignored otherwise; it may not exist on chain (then nothing was sealed for this
    /// call and no Grade R verdict can match it). Read in the handler.
    #[account(seeds = [seeds::COMMIT, stream.creator.as_ref(), call.key().as_ref(), &[onair_proof::commit_kind::WINDOW]],
        bump, seeds::program = onair_proof::ID)]
    pub window: Option<UncheckedAccount<'info>>,
    /// Needed when the verdict has no pot recorded yet (with core_config and caller_auth).
    pub proof_program: Option<Program<'info, OnairProof>>,
    #[account(mut)]
    pub ride: Option<Box<Account<'info, RideRound>>>,
    pub core_config: Option<Box<Account<'info, onair_core::Config>>>,
    #[account(mut)]
    pub creator: Option<Box<Account<'info, onair_core::Creator>>>,
    /// CHECK: CALLER_AUTH PDA, checked in the handler.
    pub caller_auth: Option<UncheckedAccount<'info>>,
    pub core_program: Option<Program<'info, OnairCore>>,
    pub treasury: Option<Box<Account<'info, Treasury>>>,
    #[account(mut)]
    pub sentinel_vault: Option<Box<Account<'info, quorum_vaults::Vault>>>,
    #[account(mut)]
    pub sentinel_allowance: Option<Box<Account<'info, quorum_vaults::Allowance>>>,
    /// CHECK: vault treasury, checked against the vault.
    #[account(mut)]
    pub sentinel_treasury: Option<UncheckedAccount<'info>>,
    /// CHECK: escrow token account, checked against the treasury.
    #[account(mut)]
    pub escrow: Option<UncheckedAccount<'info>>,
    /// CHECK: GRANTEE_AUTH PDA, checked in the handler.
    pub grantee_auth: Option<UncheckedAccount<'info>>,
    pub token_program: Option<Interface<'info, TokenInterface>>,
    pub vaults_program: Option<Program<'info, QuorumVaults>>,
    // ---- appended (round 2, N2): the house no-reveal slash happens inside the void ----
    /// CHECK: onair_core vault owner PDA (core checks its seeds); needed when a house call voids with players in it.
    pub core_vault_auth: Option<UncheckedAccount<'info>>,
    /// CHECK: onair_core bond vault for the stream's mode (core checks its seeds).
    #[account(mut)]
    pub bond_vault: Option<UncheckedAccount<'info>>,
    /// CHECK: onair_core dispute pool for the stream's mode (core checks its seeds and mint).
    #[account(mut)]
    pub dispute_pool: Option<UncheckedAccount<'info>>,
}

#[derive(Accounts)]
pub struct ReleaseCallExposure<'info> {
    #[account(mut)]
    pub stream: Box<Account<'info, Stream>>,
    #[account(mut, has_one = stream)]
    pub call: Box<Account<'info, Call>>,
    /// CHECK: onair_proof Verdict PDA for this call under the stream's creator; read in the handler.
    #[account(seeds = [seeds::VERDICT, stream.creator.as_ref(), call.key().as_ref()], bump, seeds::program = onair_proof::ID)]
    pub verdict: UncheckedAccount<'info>,
    pub core_config: Box<Account<'info, onair_core::Config>>,
    #[account(mut)]
    pub creator: Box<Account<'info, onair_core::Creator>>,
    /// CHECK: CALLER_AUTH PDA, checked by onair_core.
    pub caller_auth: UncheckedAccount<'info>,
    pub core_program: Program<'info, OnairCore>,
}

#[derive(Accounts)]
pub struct VoidForward<'info> {
    pub signer: Signer<'info>,
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, CallsConfig>>,
    #[account(mut)]
    pub stream: Box<Account<'info, Stream>>,
    #[account(mut, has_one = stream)]
    pub call: Box<Account<'info, Call>>,
    #[account(mut)]
    pub ride: Option<Box<Account<'info, RideRound>>>,
    pub core_config: Option<Box<Account<'info, onair_core::Config>>>,
    #[account(mut)]
    pub creator: Option<Box<Account<'info, onair_core::Creator>>>,
    /// CHECK: CALLER_AUTH PDA, checked in the handler.
    pub caller_auth: Option<UncheckedAccount<'info>>,
    pub core_program: Option<Program<'info, OnairCore>>,
    pub treasury: Option<Box<Account<'info, Treasury>>>,
    #[account(mut)]
    pub sentinel_vault: Option<Box<Account<'info, quorum_vaults::Vault>>>,
    #[account(mut)]
    pub sentinel_allowance: Option<Box<Account<'info, quorum_vaults::Allowance>>>,
    /// CHECK: vault treasury, checked against the vault.
    #[account(mut)]
    pub sentinel_treasury: Option<UncheckedAccount<'info>>,
    /// CHECK: escrow token account, checked against the treasury.
    #[account(mut)]
    pub escrow: Option<UncheckedAccount<'info>>,
    /// CHECK: GRANTEE_AUTH PDA, checked in the handler.
    pub grantee_auth: Option<UncheckedAccount<'info>>,
    pub token_program: Option<Interface<'info, TokenInterface>>,
    pub vaults_program: Option<Program<'info, QuorumVaults>>,
    /// CHECK: onair_proof Verdict PDA for this call under the stream's creator; a locked call voids as stale
    /// only while no verdict exists.
    #[account(seeds = [seeds::VERDICT, stream.creator.as_ref(), call.key().as_ref()], bump, seeds::program = onair_proof::ID)]
    pub verdict: UncheckedAccount<'info>,
    // ---- appended (round 2, N2): a stale house void slashes the bond inside the void ----
    /// CHECK: onair_core vault owner PDA (core checks its seeds); needed when a house call voids stale with players in it.
    pub core_vault_auth: Option<UncheckedAccount<'info>>,
    /// CHECK: onair_core bond vault for the stream's mode (core checks its seeds).
    #[account(mut)]
    pub bond_vault: Option<UncheckedAccount<'info>>,
    /// CHECK: onair_core dispute pool for the stream's mode (core checks its seeds and mint).
    #[account(mut)]
    pub dispute_pool: Option<UncheckedAccount<'info>>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    pub stream: Box<Account<'info, Stream>>,
    #[account(mut, has_one = stream)]
    pub call: Box<Account<'info, Call>>,
    #[account(mut, has_one = call)]
    pub position: Box<Account<'info, Position>>,
    #[account(mut, constraint = wallet.owner == position.owner && wallet.mode == stream.mode @ CallsError::Unauthorized)]
    pub wallet: Box<Account<'info, Wallet>>,
}

// ---------------------------------------------------------------- ride

#[derive(Accounts)]
pub struct StartRide<'info> {
    #[account(mut)]
    pub signer: Signer<'info>,
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, CallsConfig>>,
    #[account(mut)]
    pub stream: Box<Account<'info, Stream>>,
    #[account(init, payer = signer, space = 8 + RideRound::INIT_SPACE,
        seeds = [seeds::RIDE, stream.key().as_ref(), &stream.next_ride.to_le_bytes()], bump)]
    pub ride: Box<Account<'info, RideRound>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct EndRide<'info> {
    pub signer: Signer<'info>,
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, CallsConfig>>,
    #[account(mut)]
    pub stream: Box<Account<'info, Stream>>,
    #[account(mut, has_one = stream)]
    pub ride: Box<Account<'info, RideRound>>,
}

#[derive(Accounts)]
pub struct JoinRide<'info> {
    #[account(mut)]
    pub signer: Signer<'info>,
    /// Singleton (only init_config creates it); owner and discriminator checked.
    pub config: Box<Account<'info, CallsConfig>>,
    pub stream: Box<Account<'info, Stream>>,
    #[account(mut, has_one = stream)]
    pub ride: Box<Account<'info, RideRound>>,
    #[account(init_if_needed, payer = signer, space = 8 + RidePosition::INIT_SPACE,
        seeds = [seeds::RIDER, ride.key().as_ref(), wallet.owner.as_ref()], bump)]
    pub rider: Box<Account<'info, RidePosition>>,
    #[account(mut, constraint = wallet.mode == stream.mode @ CallsError::BadMode)]
    pub wallet: Box<Account<'info, Wallet>>,
    /// Checked against owner and signer in the handler.
    #[account(mut)]
    pub session: Option<Box<Account<'info, SessionToken>>>,
    /// CHECK: onair_core Excluded PDA for the wallet owner; must not exist.
    #[account(seeds = [seeds::EXCLUDED, wallet.owner.as_ref()], bump, seeds::program = onair_core::ID)]
    pub excluded: UncheckedAccount<'info>,
    /// The open rung call, required while a rung is open.
    #[account(mut)]
    pub rung_call: Option<Box<Account<'info, Call>>>,
    pub core_config: Option<Box<Account<'info, onair_core::Config>>>,
    #[account(mut)]
    pub creator: Option<Box<Account<'info, onair_core::Creator>>>,
    /// CHECK: CALLER_AUTH PDA, checked in the handler.
    pub caller_auth: Option<UncheckedAccount<'info>>,
    pub core_program: Option<Program<'info, OnairCore>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CashOut<'info> {
    pub signer: Signer<'info>,
    #[account(mut)]
    pub stream: Box<Account<'info, Stream>>,
    #[account(mut, has_one = stream)]
    pub ride: Box<Account<'info, RideRound>>,
    #[account(mut, has_one = ride)]
    pub rider: Box<Account<'info, RidePosition>>,
    #[account(mut, constraint = wallet.owner == rider.owner && wallet.mode == stream.mode @ CallsError::Unauthorized)]
    pub wallet: Box<Account<'info, Wallet>>,
    /// Checked against owner and signer in the handler.
    pub session: Option<Box<Account<'info, SessionToken>>>,
    #[account(mut)]
    pub rung_call: Option<Box<Account<'info, Call>>>,
}

// ---------------------------------------------------------------- sessions

#[derive(Accounts)]
#[instruction(session_signer: Pubkey)]
pub struct CreateSession<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(init, payer = owner, space = 8 + SessionToken::INIT_SPACE,
        seeds = [seeds::SESSION, owner.key().as_ref(), session_signer.as_ref()], bump)]
    pub session: Box<Account<'info, SessionToken>>,
    /// CHECK: receives lamports for fees and rent; address must be the session signer.
    #[account(mut, address = session_signer)]
    pub session_signer_account: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RevokeSession<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, has_one = owner, close = owner)]
    pub session: Box<Account<'info, SessionToken>>,
}

// ---------------------------------------------------------------- fees

#[derive(Accounts)]
pub struct ClaimCreatorFees<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(mut, has_one = authority)]
    pub stream: Box<Account<'info, Stream>>,
    #[account(init_if_needed, payer = authority, space = 8 + Wallet::INIT_SPACE,
        seeds = [seeds::WALLET, authority.key().as_ref(), &[stream.mode]], bump)]
    pub wallet: Box<Account<'info, Wallet>>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SweepFees<'info> {
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, CallsConfig>>,
    #[account(mut)]
    pub stream: Box<Account<'info, Stream>>,
    #[account(seeds = [seeds::TREASURY, &[stream.mode]], bump = treasury.bump)]
    pub treasury: Box<Account<'info, Treasury>>,
    #[account(address = treasury.mint)]
    pub mint: Box<InterfaceAccount<'info, Mint>>,
    #[account(mut, address = treasury.escrow)]
    pub escrow: Box<InterfaceAccount<'info, TokenAccount>>,
    /// CHECK: escrow authority PDA; seeds checked.
    #[account(seeds = [seeds::GRANTEE_AUTH], bump)]
    pub grantee_auth: UncheckedAccount<'info>,
    #[account(mut, token::mint = mint, constraint = protocol_token.owner == config.fee_recipients[0] @ CallsError::BadRecipient)]
    pub protocol_token: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = mint, constraint = holder_token.owner == config.fee_recipients[1] @ CallsError::BadRecipient)]
    pub holder_token: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(mut, token::mint = mint, constraint = resolver_token.owner == config.fee_recipients[2] @ CallsError::BadRecipient)]
    pub resolver_token: Box<InterfaceAccount<'info, TokenAccount>>,
    #[account(address = treasury.token_program)]
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct CommitBatch<'info> {
    #[account(mut)]
    pub signer: Signer<'info>,
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Box<Account<'info, CallsConfig>>,
    pub stream: Box<Account<'info, Stream>>,
}

#[derive(Accounts)]
pub struct RecordCallPot<'info> {
    pub stream: Box<Account<'info, Stream>>,
    #[account(has_one = stream)]
    pub call: Box<Account<'info, Call>>,
    /// CHECK: onair_proof Verdict PDA for this call under the stream's creator (proof checks it).
    #[account(mut, seeds = [seeds::VERDICT, stream.creator.as_ref(), call.key().as_ref()], bump, seeds::program = onair_proof::ID)]
    pub verdict: UncheckedAccount<'info>,
    #[account(seeds = [seeds::CORE_CONFIG], bump = core_config.bump, seeds::program = onair_core::ID)]
    pub core_config: Box<Account<'info, onair_core::Config>>,
    /// CHECK: this program's CALLER_AUTH PDA (signs the CPI).
    #[account(seeds = [seeds::CALLER_AUTH], bump = stream.caller_bump)]
    pub caller_auth: UncheckedAccount<'info>,
    pub proof_program: Program<'info, OnairProof>,
}

#[derive(Accounts)]
pub struct ClaimDisputePayout<'info> {
    pub stream: Box<Account<'info, Stream>>,
    #[account(mut, has_one = stream)]
    pub call: Box<Account<'info, Call>>,
    #[account(mut, has_one = call)]
    pub position: Box<Account<'info, Position>>,
    #[account(mut, constraint = wallet.owner == position.owner && wallet.mode == stream.mode @ CallsError::Unauthorized)]
    pub wallet: Box<Account<'info, Wallet>>,
    #[account(seeds = [seeds::VERDICT, stream.creator.as_ref(), call.key().as_ref()], bump = verdict.bump,
        seeds::program = onair_proof::ID, constraint = verdict.creator == stream.creator @ CallsError::BadVerdict)]
    pub verdict: Box<Account<'info, onair_proof::Verdict>>,
    #[account(seeds = [seeds::DISPUTE, verdict.key().as_ref()], bump = dispute.bump, seeds::program = onair_proof::ID)]
    pub dispute: Box<Account<'info, onair_proof::Dispute>>,
    #[account(seeds = [seeds::CORE_CONFIG], bump = core_config.bump, seeds::program = onair_core::ID)]
    pub core_config: Box<Account<'info, onair_core::Config>>,
    /// CHECK: this program's CALLER_AUTH PDA (signs the dispute_payout CPI).
    #[account(seeds = [seeds::CALLER_AUTH], bump = stream.caller_bump)]
    pub caller_auth: UncheckedAccount<'info>,
    /// CHECK: onair_core vault owner PDA (core checks its seeds).
    pub core_vault_auth: UncheckedAccount<'info>,
    /// CHECK: onair_core dispute pool for the stream's mode (core checks its seeds and mint).
    #[account(mut)]
    pub dispute_pool: UncheckedAccount<'info>,
    #[account(seeds = [seeds::TREASURY, &[stream.mode]], bump = treasury.bump)]
    pub treasury: Box<Account<'info, Treasury>>,
    /// CHECK: the mode's escrow, which receives the payout and backs the wallet credit.
    #[account(mut, address = treasury.escrow @ CallsError::BadEscrow)]
    pub escrow: UncheckedAccount<'info>,
    #[account(address = treasury.token_program)]
    pub token_program: Interface<'info, TokenInterface>,
    pub core_program: Program<'info, OnairCore>,
}

// ---------------------------------------------------------------- rider dispute payout and closes

#[derive(Accounts)]
pub struct ClaimRideDisputePayout<'info> {
    pub stream: Box<Account<'info, Stream>>,
    #[account(mut, has_one = stream)]
    pub call: Box<Account<'info, Call>>,
    #[account(has_one = stream)]
    pub ride: Box<Account<'info, RideRound>>,
    #[account(mut, has_one = ride)]
    pub rider: Box<Account<'info, RidePosition>>,
    #[account(mut, constraint = wallet.owner == rider.owner && wallet.mode == stream.mode @ CallsError::Unauthorized)]
    pub wallet: Box<Account<'info, Wallet>>,
    #[account(seeds = [seeds::VERDICT, stream.creator.as_ref(), call.key().as_ref()], bump = verdict.bump,
        seeds::program = onair_proof::ID, constraint = verdict.creator == stream.creator @ CallsError::BadVerdict)]
    pub verdict: Box<Account<'info, onair_proof::Verdict>>,
    #[account(seeds = [seeds::DISPUTE, verdict.key().as_ref()], bump = dispute.bump, seeds::program = onair_proof::ID)]
    pub dispute: Box<Account<'info, onair_proof::Dispute>>,
    #[account(seeds = [seeds::CORE_CONFIG], bump = core_config.bump, seeds::program = onair_core::ID)]
    pub core_config: Box<Account<'info, onair_core::Config>>,
    /// CHECK: this program's CALLER_AUTH PDA (signs the dispute_payout CPI).
    #[account(seeds = [seeds::CALLER_AUTH], bump = stream.caller_bump)]
    pub caller_auth: UncheckedAccount<'info>,
    /// CHECK: onair_core vault owner PDA (core checks its seeds).
    pub core_vault_auth: UncheckedAccount<'info>,
    /// CHECK: onair_core dispute pool for the stream's mode (core checks its seeds and mint).
    #[account(mut)]
    pub dispute_pool: UncheckedAccount<'info>,
    #[account(seeds = [seeds::TREASURY, &[stream.mode]], bump = treasury.bump)]
    pub treasury: Box<Account<'info, Treasury>>,
    /// CHECK: the mode's escrow, which receives the payout and backs the wallet credit.
    #[account(mut, address = treasury.escrow @ CallsError::BadEscrow)]
    pub escrow: UncheckedAccount<'info>,
    #[account(address = treasury.token_program)]
    pub token_program: Interface<'info, TokenInterface>,
    pub core_program: Program<'info, OnairCore>,
}

/// Closes a claimed Position and refunds its rent to whoever paid it. Permissionless.
#[derive(Accounts)]
pub struct ClosePosition<'info> {
    pub stream: Box<Account<'info, Stream>>,
    #[account(mut, has_one = stream)]
    pub call: Box<Account<'info, Call>>,
    #[account(mut, has_one = call, close = rent_receiver)]
    pub position: Box<Account<'info, Position>>,
    /// CHECK: must be the account that paid the position's rent.
    #[account(mut, address = position.rent_payer @ CallsError::BadRentReceiver)]
    pub rent_receiver: UncheckedAccount<'info>,
    /// CHECK: onair_proof Verdict PDA for this call (may not exist).
    #[account(seeds = [seeds::VERDICT, stream.creator.as_ref(), call.key().as_ref()], bump, seeds::program = onair_proof::ID)]
    pub verdict: UncheckedAccount<'info>,
}

/// Closes a finished Call with no open positions; the rent goes back to the runner that opened it.
#[derive(Accounts)]
pub struct CloseCall<'info> {
    #[account(mut)]
    pub stream: Box<Account<'info, Stream>>,
    #[account(mut, has_one = stream, close = rent_receiver)]
    pub call: Box<Account<'info, Call>>,
    /// CHECK: must be the account that paid the call's rent.
    #[account(mut, address = call.rent_payer @ CallsError::BadRentReceiver)]
    pub rent_receiver: UncheckedAccount<'info>,
    /// CHECK: onair_proof Verdict PDA for this call (may not exist).
    #[account(seeds = [seeds::VERDICT, stream.creator.as_ref(), call.key().as_ref()], bump, seeds::program = onair_proof::ID)]
    pub verdict: UncheckedAccount<'info>,
}

/// Closes a RidePosition (cashed out, or on a busted ride whose verdict can no longer be overturned).
#[derive(Accounts)]
pub struct CloseRidePosition<'info> {
    #[account(mut)]
    pub stream: Box<Account<'info, Stream>>,
    #[account(mut, has_one = stream)]
    pub ride: Box<Account<'info, RideRound>>,
    #[account(mut, has_one = ride, close = rent_receiver)]
    pub rider: Box<Account<'info, RidePosition>>,
    /// CHECK: must be the account that paid the rider position's rent.
    #[account(mut, address = rider.rent_payer @ CallsError::BadRentReceiver)]
    pub rent_receiver: UncheckedAccount<'info>,
    /// CHECK: the call that busted the ride (key pinned to ride.bust_call in the handler), needed while the
    /// rider still has bust shares unclaimed. Unchecked so a rider can still close after the call itself
    /// was closed (close_call only runs once claims are over, so a closed call means nothing is claimable).
    /// Writable: the rider's close counts down the call's open ride claims (P1-05).
    #[account(mut)]
    pub bust_call: Option<UncheckedAccount<'info>>,
    /// CHECK: onair_proof Verdict PDA of the busting call (checked in the handler).
    pub verdict: Option<UncheckedAccount<'info>>,
}

/// Closes a finished RideRound with no riders left; the rent goes back to its payer.
#[derive(Accounts)]
pub struct CloseRide<'info> {
    #[account(mut)]
    pub stream: Box<Account<'info, Stream>>,
    #[account(mut, has_one = stream, close = rent_receiver)]
    pub ride: Box<Account<'info, RideRound>>,
    /// CHECK: must be the account that paid the ride's rent.
    #[account(mut, address = ride.rent_payer @ CallsError::BadRentReceiver)]
    pub rent_receiver: UncheckedAccount<'info>,
}

// ---------------------------------------------------------------- house void penalty, seed compensation, remainder

/// P1-04: slashes the house bond for a house call that voided with no reveal.
#[derive(Accounts)]
pub struct PenalizeHouseVoid<'info> {
    pub stream: Box<Account<'info, Stream>>,
    #[account(mut, has_one = stream)]
    pub call: Box<Account<'info, Call>>,
    #[account(seeds = [seeds::CORE_CONFIG], bump = core_config.bump, seeds::program = onair_core::ID)]
    pub core_config: Box<Account<'info, onair_core::Config>>,
    #[account(mut, address = stream.creator @ CallsError::MissingCoreAccounts)]
    pub creator: Box<Account<'info, onair_core::Creator>>,
    /// CHECK: this program's CALLER_AUTH PDA (signs the slash_house_bond CPI).
    #[account(seeds = [seeds::CALLER_AUTH], bump = stream.caller_bump)]
    pub caller_auth: UncheckedAccount<'info>,
    /// CHECK: onair_core vault owner PDA (core checks its seeds).
    pub core_vault_auth: UncheckedAccount<'info>,
    /// CHECK: onair_core bond vault for the stream's mode (core checks its seeds).
    #[account(mut)]
    pub bond_vault: UncheckedAccount<'info>,
    /// CHECK: onair_core dispute pool for the stream's mode (core checks its seeds and mint).
    #[account(mut)]
    pub dispute_pool: UncheckedAccount<'info>,
    pub token_program: Interface<'info, TokenInterface>,
    pub core_program: Program<'info, OnairCore>,
}

/// P1-04: a position's share of a house void penalty.
#[derive(Accounts)]
pub struct ClaimVoidPenalty<'info> {
    pub stream: Box<Account<'info, Stream>>,
    #[account(mut, has_one = stream)]
    pub call: Box<Account<'info, Call>>,
    #[account(mut, has_one = call)]
    pub position: Box<Account<'info, Position>>,
    #[account(mut, constraint = wallet.owner == position.owner && wallet.mode == stream.mode @ CallsError::Unauthorized)]
    pub wallet: Box<Account<'info, Wallet>>,
    #[account(seeds = [seeds::CORE_CONFIG], bump = core_config.bump, seeds::program = onair_core::ID)]
    pub core_config: Box<Account<'info, onair_core::Config>>,
    /// CHECK: this program's CALLER_AUTH PDA (signs the dispute_payout CPI).
    #[account(seeds = [seeds::CALLER_AUTH], bump = stream.caller_bump)]
    pub caller_auth: UncheckedAccount<'info>,
    /// CHECK: onair_core vault owner PDA (core checks its seeds).
    pub core_vault_auth: UncheckedAccount<'info>,
    /// CHECK: onair_core dispute pool for the stream's mode (core checks its seeds and mint).
    #[account(mut)]
    pub dispute_pool: UncheckedAccount<'info>,
    #[account(seeds = [seeds::TREASURY, &[stream.mode]], bump = treasury.bump)]
    pub treasury: Box<Account<'info, Treasury>>,
    /// CHECK: the mode's escrow, which receives the payout and backs the wallet credit.
    #[account(mut, address = treasury.escrow @ CallsError::BadEscrow)]
    pub escrow: UncheckedAccount<'info>,
    #[account(address = treasury.token_program)]
    pub token_program: Interface<'info, TokenInterface>,
    pub core_program: Program<'info, OnairCore>,
}

/// P1-04: the riders' block's share of a house void penalty goes to its ride.
#[derive(Accounts)]
pub struct ClaimVoidPenaltyRide<'info> {
    #[account(mut)]
    pub stream: Box<Account<'info, Stream>>,
    #[account(mut, has_one = stream)]
    pub call: Box<Account<'info, Call>>,
    #[account(mut, has_one = stream)]
    pub ride: Box<Account<'info, RideRound>>,
    #[account(seeds = [seeds::CORE_CONFIG], bump = core_config.bump, seeds::program = onair_core::ID)]
    pub core_config: Box<Account<'info, onair_core::Config>>,
    /// CHECK: this program's CALLER_AUTH PDA (signs the dispute_payout CPI).
    #[account(seeds = [seeds::CALLER_AUTH], bump = stream.caller_bump)]
    pub caller_auth: UncheckedAccount<'info>,
    /// CHECK: onair_core vault owner PDA (core checks its seeds).
    pub core_vault_auth: UncheckedAccount<'info>,
    /// CHECK: onair_core dispute pool for the stream's mode (core checks its seeds and mint).
    #[account(mut)]
    pub dispute_pool: UncheckedAccount<'info>,
    #[account(seeds = [seeds::TREASURY, &[stream.mode]], bump = treasury.bump)]
    pub treasury: Box<Account<'info, Treasury>>,
    /// CHECK: the mode's escrow, which receives the payout and backs the ride's balance.
    #[account(mut, address = treasury.escrow @ CallsError::BadEscrow)]
    pub escrow: UncheckedAccount<'info>,
    #[account(address = treasury.token_program)]
    pub token_program: Interface<'info, TokenInterface>,
    pub core_program: Program<'info, OnairCore>,
}

/// P1-03: the Sentinel seed's compensation after an overturned house verdict.
#[derive(Accounts)]
pub struct ClaimSeedDispute<'info> {
    pub stream: Box<Account<'info, Stream>>,
    #[account(mut, has_one = stream)]
    pub call: Box<Account<'info, Call>>,
    #[account(seeds = [seeds::VERDICT, stream.creator.as_ref(), call.key().as_ref()], bump = verdict.bump,
        seeds::program = onair_proof::ID, constraint = verdict.creator == stream.creator @ CallsError::BadVerdict)]
    pub verdict: Box<Account<'info, onair_proof::Verdict>>,
    #[account(seeds = [seeds::DISPUTE, verdict.key().as_ref()], bump = dispute.bump, seeds::program = onair_proof::ID)]
    pub dispute: Box<Account<'info, onair_proof::Dispute>>,
    #[account(seeds = [seeds::CORE_CONFIG], bump = core_config.bump, seeds::program = onair_core::ID)]
    pub core_config: Box<Account<'info, onair_core::Config>>,
    /// CHECK: this program's CALLER_AUTH PDA (signs the dispute_payout CPI).
    #[account(seeds = [seeds::CALLER_AUTH], bump = stream.caller_bump)]
    pub caller_auth: UncheckedAccount<'info>,
    /// CHECK: onair_core vault owner PDA (core checks its seeds).
    pub core_vault_auth: UncheckedAccount<'info>,
    /// CHECK: onair_core dispute pool for the stream's mode (core checks its seeds and mint).
    #[account(mut)]
    pub dispute_pool: UncheckedAccount<'info>,
    #[account(seeds = [seeds::TREASURY, &[stream.mode]], bump = treasury.bump)]
    pub treasury: Box<Account<'info, Treasury>>,
    /// CHECK: the mode's escrow (the payout lands here and moves on to the Sentinel vault's treasury).
    #[account(mut, address = treasury.escrow @ CallsError::BadEscrow)]
    pub escrow: UncheckedAccount<'info>,
    #[account(mut)]
    pub sentinel_vault: Box<Account<'info, quorum_vaults::Vault>>,
    #[account(mut)]
    pub sentinel_allowance: Box<Account<'info, quorum_vaults::Allowance>>,
    /// CHECK: vault treasury, checked against the vault.
    #[account(mut)]
    pub sentinel_treasury: UncheckedAccount<'info>,
    /// CHECK: GRANTEE_AUTH PDA, checked by quorum_vaults.
    pub grantee_auth: UncheckedAccount<'info>,
    #[account(address = treasury.token_program)]
    pub token_program: Interface<'info, TokenInterface>,
    pub vaults_program: Program<'info, QuorumVaults>,
    pub core_program: Program<'info, OnairCore>,
}

/// P1-11: records the unclaimed remainder of a call's dispute budget / void penalty as forfeited.
#[derive(Accounts)]
pub struct SweepDisputeRemainder<'info> {
    pub stream: Box<Account<'info, Stream>>,
    #[account(mut, has_one = stream)]
    pub call: Box<Account<'info, Call>>,
    /// CHECK: onair_proof Verdict PDA for this call (may not exist).
    #[account(seeds = [seeds::VERDICT, stream.creator.as_ref(), call.key().as_ref()], bump, seeds::program = onair_proof::ID)]
    pub verdict: UncheckedAccount<'info>,
    /// The call's Dispute, when it had one.
    #[account(seeds = [seeds::DISPUTE, verdict.key().as_ref()], bump = dispute.bump, seeds::program = onair_proof::ID)]
    pub dispute: Option<Box<Account<'info, onair_proof::Dispute>>>,
    #[account(mut, seeds = [seeds::CORE_CONFIG], bump = core_config.bump, seeds::program = onair_core::ID)]
    pub core_config: Box<Account<'info, onair_core::Config>>,
    /// CHECK: this program's CALLER_AUTH PDA (signs the record_forfeit CPI).
    #[account(seeds = [seeds::CALLER_AUTH], bump = stream.caller_bump)]
    pub caller_auth: UncheckedAccount<'info>,
    pub core_program: Program<'info, OnairCore>,
}
