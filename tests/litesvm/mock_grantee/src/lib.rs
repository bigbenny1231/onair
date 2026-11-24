//! Test-only grantee: forwards draw / repay to quorum_vaults signed by its [b"onair_grantee"] PDA.
use anchor_lang::prelude::*;
use quorum_vaults::cpi::accounts::{Draw as VDraw, Repay as VRepay};

declare_id!("ArSCzmPbctkn66HwdyMNdPKyoXyxviSU6xwpWB8dQvcN");

#[program]
pub mod mock_grantee {
    use super::*;

    pub fn draw(ctx: Context<Fwd>, amount: u64) -> Result<()> {
        let bump = ctx.bumps.grantee_auth;
        let seeds: &[&[&[u8]]] = &[&[quorum_vaults::seeds::GRANTEE_AUTH, &[bump]]];
        quorum_vaults::cpi::draw(
            CpiContext::new_with_signer(
                quorum_vaults::ID,
                VDraw {
                    vault: ctx.accounts.vault.to_account_info(),
                    allowance: ctx.accounts.allowance.to_account_info(),
                    treasury: ctx.accounts.treasury.to_account_info(),
                    destination: ctx.accounts.pool.to_account_info(),
                    grantee_auth: ctx.accounts.grantee_auth.to_account_info(),
                    token_program: ctx.accounts.token_program.to_account_info(),
                },
                seeds,
            ),
            amount,
        )
    }

    pub fn repay(ctx: Context<Fwd>, amount: u64, loss: u64) -> Result<()> {
        let bump = ctx.bumps.grantee_auth;
        let seeds: &[&[&[u8]]] = &[&[quorum_vaults::seeds::GRANTEE_AUTH, &[bump]]];
        quorum_vaults::cpi::repay(
            CpiContext::new_with_signer(
                quorum_vaults::ID,
                VRepay {
                    vault: ctx.accounts.vault.to_account_info(),
                    allowance: ctx.accounts.allowance.to_account_info(),
                    source: ctx.accounts.pool.to_account_info(),
                    treasury: ctx.accounts.treasury.to_account_info(),
                    grantee_auth: ctx.accounts.grantee_auth.to_account_info(),
                    token_program: ctx.accounts.token_program.to_account_info(),
                },
                seeds,
            ),
            amount,
            loss,
        )
    }
}

#[derive(Accounts)]
pub struct Fwd<'info> {
    /// CHECK: forwarded
    #[account(mut)]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: forwarded
    #[account(mut)]
    pub allowance: UncheckedAccount<'info>,
    /// CHECK: forwarded
    #[account(mut)]
    pub treasury: UncheckedAccount<'info>,
    /// CHECK: the grantee's pool token account (owned by grantee_auth)
    #[account(mut)]
    pub pool: UncheckedAccount<'info>,
    /// CHECK: PDA signer
    #[account(seeds = [quorum_vaults::seeds::GRANTEE_AUTH], bump)]
    pub grantee_auth: UncheckedAccount<'info>,
    /// CHECK: forwarded
    pub token_program: UncheckedAccount<'info>,
    /// CHECK: quorum_vaults program for the CPI
    #[account(address = quorum_vaults::ID)]
    pub vaults_program: UncheckedAccount<'info>,
}
