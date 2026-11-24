use anchor_lang::prelude::*;

declare_id!("2Qaiipx7zMp6PtsHoX3FveyMxG8akRER1639GgUpeneo");

pub mod seeds {
    pub const CONFIG: &[u8] = b"config";
    pub const CREATOR: &[u8] = b"creator";
    pub const EXCLUDED: &[u8] = b"excluded";
    pub const PROFILE: &[u8] = b"profile";
    /// PDA that other Onair programs sign with when they CPI into core (seeds: [CALLER_AUTH]).
    pub const CALLER_AUTH: &[u8] = b"onair_caller";
}

/// FROZEN INTERFACE (wave 0). Fields may be appended, never reordered or removed.
#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    /// Play-mode points mint (PTS). Real mode uses the native mint (wrapped devnet SOL).
    pub pts_mint: Pubkey,
    pub house_creator: Pubkey,
    /// Programs allowed to call add_exposure / release_exposure / slash_bond (their CALLER_AUTH PDAs).
    pub calls_program: Pubkey,
    pub proof_program: Pubkey,
    /// Max exposure as basis points of bond (8000 = 80%).
    pub exposure_cap_bps: u16,
    pub paused: bool,
    pub bump: u8,
}

/// FROZEN INTERFACE (wave 0).
#[account]
#[derive(InitSpace)]
pub struct Creator {
    pub authority: Pubkey,
    /// Signs Grade F feed events and Grade R checkpoints for this creator.
    pub feed_key: Pubkey,
    pub is_house: bool,
    /// Bond per mode, in that mode's mint base units. index 0 = play, 1 = real.
    pub bond: [u64; 2],
    pub exposure: [u64; 2],
    pub slashed: [u64; 2],
    pub rep: u32,
    pub bump: u8,
}

/// FROZEN INTERFACE (wave 0). Existence of this PDA means the wallet may not trade.
#[account]
#[derive(InitSpace)]
pub struct Excluded {
    pub wallet: Pubkey,
    /// 0 = house wallet, 1 = house key, 2 = creator on own stream, 3 = host or contestant, 4 = other
    pub reason: u8,
    pub bump: u8,
}

/// FROZEN INTERFACE (wave 0).
#[account]
#[derive(InitSpace)]
pub struct Profile {
    pub wallet: Pubkey,
    pub last_claim: i64,
    pub rep: u32,
    /// 0 none, 1 bronze, 2 silver, 3 gold
    pub tier: u8,
    pub eligible: bool,
    pub bump: u8,
}

#[program]
pub mod onair_core {
    use super::*;

    /// FROZEN CPI: called by onair_calls (signed by its CALLER_AUTH PDA) when a creator stream's pools grow.
    /// Fails if exposure would exceed exposure_cap_bps of bond.
    pub fn add_exposure(_ctx: Context<Exposure>, _mode: u8, _amount: u64) -> Result<()> { Ok(()) }
    /// FROZEN CPI: releases exposure when a call settles or voids.
    pub fn release_exposure(_ctx: Context<Exposure>, _mode: u8, _amount: u64) -> Result<()> { Ok(()) }
}

#[derive(Accounts)]
pub struct Exposure<'info> {
    #[account(seeds = [seeds::CONFIG], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut)]
    pub creator: Account<'info, Creator>,
    /// The calling program's CALLER_AUTH PDA, checked against config.
    pub caller_auth: Signer<'info>,
}
