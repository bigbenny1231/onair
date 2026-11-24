use anchor_lang::prelude::*;

declare_id!("EaCa2Luz5atGdun6x7AawpwP7Z6zoMEDoYFfjKxywKJ");

pub mod seeds {
    pub const VERDICT: &[u8] = b"verdict";
}

pub mod outcome {
    pub const NONE: u8 = 0;
    pub const YES: u8 = 1;
    pub const NO: u8 = 2;
    pub const VOID: u8 = 3;
}
pub mod grade {
    pub const FEED: u8 = 0; // F
    pub const COMMIT: u8 = 1; // C
    pub const REPLAY: u8 = 2; // R
    pub const MOMENT: u8 = 3; // M
}
pub mod status {
    pub const PENDING: u8 = 0;
    /// Paid out; inside the dispute window.
    pub const PROVISIONAL: u8 = 1;
    pub const FINAL: u8 = 2;
    pub const DISPUTED: u8 = 3;
    pub const OVERTURNED: u8 = 4;
}

/// FROZEN INTERFACE (wave 0). One per settled subject (a call, a ride rung or a market).
/// PDA seeds: [VERDICT, subject.as_ref()].
#[account]
#[derive(InitSpace)]
pub struct Verdict {
    pub subject: Pubkey,
    pub grade: u8,
    pub outcome: u8,
    pub status: u8,
    pub evidence_root: [u8; 32],
    pub drand_round: u64,
    pub settled_at: i64,
    pub dispute_ends_at: i64,
    pub bump: u8,
}

#[program]
pub mod onair_proof {
    use super::*;
    pub fn ping(_ctx: Context<Ping>) -> Result<()> { Ok(()) }
}

#[derive(Accounts)]
pub struct Ping {}
