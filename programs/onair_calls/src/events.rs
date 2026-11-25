use anchor_lang::prelude::*;

#[event]
pub struct CallsConfigSet { pub admin: Pubkey, pub keeper: Pubkey, pub fee_recipients: [Pubkey; 3], pub paused: bool }
#[event]
pub struct TreasuryCreated { pub mode: u8, pub mint: Pubkey, pub escrow: Pubkey }
#[event]
pub struct WalletDeposited { pub owner: Pubkey, pub mode: u8, pub amount: u64, pub balance: u64 }
#[event]
pub struct Withdrawn { pub owner: Pubkey, pub mode: u8, pub amount: u64, pub balance: u64 }
#[event]
pub struct StreamCreated { pub stream: Pubkey, pub authority: Pubkey, pub id: u64, pub mode: u8, pub is_house: bool, pub coin_mint: Pubkey }
#[event]
pub struct StreamUpdated { pub stream: Pubkey, pub operator: Pubkey, pub coin_mint: Pubkey }
#[event]
pub struct CallOpened {
    pub stream: Pubkey, pub call: Pubkey, pub index: u64, pub question_hash: [u8; 32],
    pub opened_at: i64, pub lock_at: i64, pub watch_ends_at: i64, pub is_house: bool,
    pub secret_hash: [u8; 32], pub holder_threshold: u64, pub seed_each: u64,
    pub ride: Pubkey, pub rider_pool: u64, pub yes_pool: u64, pub no_pool: u64,
}
#[event]
pub struct CallPlaced {
    pub call: Pubkey, pub owner: Pubkey, pub side: u8, pub amount: u64,
    pub yes_pool: u64, pub no_pool: u64, pub session: bool, pub balance: u64,
}
#[event]
pub struct CallLocked {
    pub call: Pubkey, pub drand_round: u64, pub watch_starts_at: i64, pub watch_ends_at: i64,
    pub reveal_deadline: i64, pub yes_pool: u64, pub no_pool: u64,
}
#[event]
pub struct CallSettled {
    pub call: Pubkey, pub outcome: u8, pub winning_pool: u64, pub losing_pool: u64,
    pub fee_total: u64, pub creator_fee: u64, pub protocol_fee: u64, pub holder_fee: u64,
    pub resolver_fee: u64, pub grade: u8, pub verdict_status: u8, pub settled_at: i64,
}
#[event]
pub struct CallVoided { pub call: Pubkey, pub reason: u8, pub refunded_pool: u64, pub at: i64 }
#[event]
pub struct Claimed { pub call: Pubkey, pub owner: Pubkey, pub amount: u64, pub refund: bool }
#[event]
pub struct SeedDrawn { pub call: Pubkey, pub seed_each: u64, pub total: u64 }
#[event]
pub struct SeedRepaid { pub call: Pubkey, pub returned: u64, pub loss: u64, pub gain: u64, pub principal: u64 }
#[event]
pub struct CallExposureChanged { pub call: Pubkey, pub creator: Pubkey, pub amount: u64, pub added: bool }
#[event]
pub struct RideStarted { pub stream: Pubkey, pub ride: Pubkey, pub id: u64, pub survive_side: u8, pub question_hash: [u8; 32] }
#[event]
pub struct RideJoined { pub ride: Pubkey, pub owner: Pubkey, pub stake: u64, pub shares: u64, pub index: u64, pub session: bool }
#[event]
pub struct RideRungOpened { pub ride: Pubkey, pub call: Pubkey, pub rider_pool: u64, pub index: u64 }
#[event]
pub struct RideStepped { pub ride: Pubkey, pub call: Pubkey, pub old_index: u64, pub new_index: u64, pub rider_payout: u64, pub rungs: u32 }
#[event]
pub struct RideBusted { pub ride: Pubkey, pub call: Pubkey, pub rungs: u32, pub lost: u64 }
#[event]
pub struct RideRungVoided { pub ride: Pubkey, pub call: Pubkey, pub returned: u64 }
#[event]
pub struct RideCashedOut { pub ride: Pubkey, pub owner: Pubkey, pub shares: u64, pub index: u64, pub payout: u64 }
#[event]
pub struct RideEnded { pub ride: Pubkey, pub index: u64, pub rungs: u32 }
#[event]
pub struct SessionCreated { pub owner: Pubkey, pub session_signer: Pubkey, pub expires_at: i64, pub spend_cap: u64 }
#[event]
pub struct SessionRevoked { pub owner: Pubkey, pub session_signer: Pubkey }
#[event]
pub struct CreatorFeesClaimed { pub stream: Pubkey, pub authority: Pubkey, pub amount: u64 }
#[event]
pub struct FeesSwept { pub stream: Pubkey, pub protocol: u64, pub holder: u64, pub resolver: u64 }
#[event]
pub struct BatchCommitted { pub stream: Pubkey, pub next_call: u64, pub at: i64, pub ephemeral: bool }
#[event]
pub struct CallPotRecorded { pub call: Pubkey, pub pot: u64 }
#[event]
pub struct CallDisputePaid {
    pub call: Pubkey, pub owner: Pubkey, pub entitled: u64, pub amount: u64,
    pub outcome: u8, pub original_outcome: u8,
}
#[event]
pub struct RideDisputePaid { pub call: Pubkey, pub ride: Pubkey, pub owner: Pubkey, pub entitled: u64, pub amount: u64 }
#[event]
pub struct AccountClosed { pub account: Pubkey, pub kind: u8, pub rent_to: Pubkey, pub dust: u64 }
#[event]
pub struct HouseVoidPenalized { pub call: Pubkey, pub requested: u64, pub slashed: u64, pub players_stake: u64, pub seed_bonus: u64 }
#[event]
pub struct VoidPenaltyClaimed { pub call: Pubkey, pub owner: Pubkey, pub amount: u64, pub ride: bool }
#[event]
pub struct SeedDisputePaid { pub call: Pubkey, pub entitled: u64, pub amount: u64, pub outcome: u8, pub original_outcome: u8 }
#[event]
pub struct RemainderSwept { pub call: Pubkey, pub amount: u64, pub kind: u8 }
#[event]
pub struct HouseVoidRecorded { pub stream: Pubkey, pub voided: bool, pub void_bits: u32 }
#[event]
pub struct ExtraConfigSet { pub real_pot_cap: u64, pub er_validator: Pubkey }
#[event]
pub struct HouseParamsSet {
    pub house_call_cap_bps: u16,
    pub house_wallet_cap_bps: u16,
    pub house_reserve_bps: u16,
    pub real_wallet_cap_bps: u16,
    pub reveal_grace_secs: i64,
}
#[event]
pub struct StaleCallUndelegated { pub call: Pubkey, pub delegated_at: i64, pub at: i64 }
