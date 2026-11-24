use anchor_lang::prelude::*;

declare_id!("4szJ8jCMEZ9uLws3ioQfxgvgrsdFH5VVMaRAC26w4Jug");

pub mod seeds {
    pub const VAULT: &[u8] = b"vault";
    pub const ALLOWANCE: &[u8] = b"allowance";
    /// Seeds a grantee program signs with when it draws: [GRANTEE_AUTH].
    pub const GRANTEE_AUTH: &[u8] = b"onair_grantee";
}

pub mod kind {
    pub const SENTINEL: u8 = 0;
    pub const ORACLE: u8 = 1;
    pub const TEMPO: u8 = 2;
    pub const HERALD: u8 = 3;
}

/// FROZEN INTERFACE (wave 0). PDA seeds: [VAULT, &[kind], &[mode]].
#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub kind: u8,
    pub mode: u8,
    pub mint: Pubkey,
    /// Token account owned by this vault PDA.
    pub treasury: Pubkey,
    pub share_mint: Pubkey,
    /// Free, reserved for open obligations, and lent out to grantees, in mint base units.
    pub free: u64,
    pub reserved: u64,
    pub outstanding: u64,
    pub paused: bool,
    pub bump: u8,
}

/// FROZEN INTERFACE (wave 0). Standing allowance the quorum signed for a grantee program.
/// PDA seeds: [ALLOWANCE, vault.as_ref(), grantee_program.as_ref()].
#[account]
#[derive(InitSpace)]
pub struct Allowance {
    pub vault: Pubkey,
    pub grantee_program: Pubkey,
    pub max_per_draw: u64,
    pub max_outstanding: u64,
    pub outstanding: u64,
    pub bump: u8,
}

#[program]
pub mod quorum_vaults {
    use super::*;
    /// FROZEN CPI: grantee draws `amount` from the vault treasury into `destination`
    /// (e.g. Sentinel seeds for a call pool, Tempo reserve for a perp's max gain).
    pub fn draw(_ctx: Context<Draw>, _amount: u64) -> Result<()> { Ok(()) }
    /// FROZEN CPI: grantee returns `amount` plus any gain (or minus loss, recorded as `loss`).
    pub fn repay(_ctx: Context<Repay>, _amount: u64, _loss: u64) -> Result<()> { Ok(()) }
}

#[derive(Accounts)]
pub struct Draw<'info> {
    #[account(mut)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub allowance: Account<'info, Allowance>,
    /// CHECK: vault treasury token account, checked against vault.treasury
    #[account(mut)]
    pub treasury: UncheckedAccount<'info>,
    /// CHECK: destination token account owned by the grantee
    #[account(mut)]
    pub destination: UncheckedAccount<'info>,
    pub grantee_auth: Signer<'info>,
    /// CHECK: token program
    pub token_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Repay<'info> {
    #[account(mut)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub allowance: Account<'info, Allowance>,
    /// CHECK: source token account owned by grantee
    #[account(mut)]
    pub source: UncheckedAccount<'info>,
    /// CHECK: vault treasury
    #[account(mut)]
    pub treasury: UncheckedAccount<'info>,
    pub grantee_auth: Signer<'info>,
    /// CHECK: token program
    pub token_program: UncheckedAccount<'info>,
}
