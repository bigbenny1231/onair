//! Every quorum_vaults state change emits one of these; the indexer decodes events, not accounts.
use crate::Policy;
use anchor_lang::prelude::*;

#[event]
pub struct RegistryInitialized {
    pub admin: Pubkey,
}
#[event]
pub struct VaultInitialized {
    pub vault: Pubkey,
    pub kind: u8,
    pub mode: u8,
    pub mint: Pubkey,
    pub admin: Pubkey,
    pub threshold: u8,
    pub signers: Vec<Pubkey>,
}
#[event]
pub struct Deposited {
    pub vault: Pubkey,
    pub owner: Pubkey,
    pub amount: u64,
    pub shares: u64,
    pub nav_after: u64,
    pub share_price_e9: u64,
}
#[event]
pub struct WithdrawRequested {
    pub vault: Pubkey,
    pub owner: Pubkey,
    pub seq: u64,
    pub shares: u64,
    pub ready_at: i64,
}
#[event]
pub struct WithdrawProcessed {
    pub vault: Pubkey,
    pub owner: Pubkey,
    pub seq: u64,
    pub shares: u64,
    pub assets: u64,
    pub nav_after: u64,
}
/// NF-5: the head request was only partly paid (the utilisation gate left room for part of it); the rest stays queued.
#[event]
pub struct WithdrawPartiallyProcessed {
    pub vault: Pubkey,
    pub owner: Pubkey,
    pub seq: u64,
    pub shares: u64,
    pub assets: u64,
    pub remaining_shares: u64,
    pub nav_after: u64,
}
#[event]
pub struct WithdrawCancelled {
    pub vault: Pubkey,
    pub owner: Pubkey,
    pub seq: u64,
    pub shares: u64,
}
#[event]
pub struct WithdrawalsCranked {
    pub vault: Pubkey,
    pub processed: u8,
    pub queue_head: u64,
}
#[event]
pub struct Proposed {
    pub vault: Pubkey,
    pub id: u64,
    pub proposer: Pubkey,
    pub action: u8,
    pub amount: u64,
    pub target: Pubkey,
    pub param: u64,
    pub adjust: i64,
    pub rationale_hash: [u8; 32],
    pub expires_at: i64,
}
#[event]
pub struct ApprovalAdded {
    pub vault: Pubkey,
    pub id: u64,
    pub signer: Pubkey,
    pub approvals: u8,
    pub threshold: u8,
}
#[event]
pub struct ProposalApproved {
    pub vault: Pubkey,
    pub id: u64,
    pub action: u8,
    pub approvals: u8,
}
#[event]
pub struct Executed {
    pub vault: Pubkey,
    pub id: u64,
    pub action: u8,
    pub by: Pubkey,
}
#[event]
pub struct Transferred {
    pub vault: Pubkey,
    pub id: u64,
    pub destination: Pubkey,
    pub amount: u64,
    pub deployed: u64,
    pub rationale_hash: [u8; 32],
}
#[event]
pub struct Cancelled {
    pub vault: Pubkey,
    pub id: u64,
    pub by: Pubkey,
}
#[event]
pub struct Paused {
    pub vault: Pubkey,
    pub by: Pubkey,
    pub reason_hash: [u8; 32],
}
#[event]
pub struct Unpaused {
    pub vault: Pubkey,
    pub proposal: u64,
}
#[event]
pub struct NavMarked {
    pub vault: Pubkey,
    pub nav_adjust: i64,
    pub nav: u64,
    pub by: Pubkey,
    pub proposal: Option<u64>,
    pub rationale_hash: [u8; 32],
}
#[event]
pub struct PolicySet {
    pub vault: Pubkey,
    pub policy: Policy,
    pub admin: Pubkey,
    pub signer_epoch: u32,
    pub signers: Vec<Pubkey>,
}
#[event]
pub struct AllowanceSet {
    pub vault: Pubkey,
    pub grantee_program: Pubkey,
    pub grantee_auth: Pubkey,
    pub max_per_draw: u64,
    pub max_outstanding: u64,
    pub outstanding: u64,
    pub proposal: u64,
    pub exit_haircut_bps: u16,
}
#[event]
pub struct FundsReturned {
    pub vault: Pubkey,
    pub by: Pubkey,
    pub amount: u64,
    pub basis: u64,
    pub deployed: u64,
    pub nav_after: u64,
}
#[event]
pub struct Drawn {
    pub vault: Pubkey,
    pub grantee_program: Pubkey,
    pub destination: Pubkey,
    pub amount: u64,
    pub allowance_outstanding: u64,
    pub vault_free: u64,
    pub vault_outstanding: u64,
}
#[event]
pub struct Repaid {
    pub vault: Pubkey,
    pub grantee_program: Pubkey,
    pub amount: u64,
    pub loss: u64,
    pub gain: u64,
    pub principal_closed: u64,
    pub allowance_outstanding: u64,
    pub vault_free: u64,
    pub vault_outstanding: u64,
}

/// A grantee booked income with no principal attached (book_gain).
#[event]
pub struct GainBooked {
    pub vault: Pubkey,
    pub grantee_program: Pubkey,
    pub amount: u64,
    pub vault_free: u64,
    pub total_gain: u64,
}
