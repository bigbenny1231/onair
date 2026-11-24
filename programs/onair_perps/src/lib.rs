use anchor_lang::prelude::*;

declare_id!("52pbpMUrjqWiWYCgEjqp5MkVEA2N8NCuza6UKVm7pBPH");

#[program]
pub mod onair_perps {
    use super::*;
    pub fn ping(_ctx: Context<Ping>) -> Result<()> { Ok(()) }
}

#[derive(Accounts)]
pub struct Ping {}
