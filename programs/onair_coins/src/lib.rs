use anchor_lang::prelude::*;

declare_id!("FTiL7WV93NzSFM349kHjLKcaJHYhXFkWMMuhEvsN2GGs");

#[program]
pub mod onair_coins {
    use super::*;
    pub fn ping(_ctx: Context<Ping>) -> Result<()> { Ok(()) }
}

#[derive(Accounts)]
pub struct Ping {}
