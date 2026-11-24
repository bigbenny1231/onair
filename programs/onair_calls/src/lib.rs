use anchor_lang::prelude::*;

declare_id!("F8AUp67e8rzSjYr2zfTxzMJaxLQkwHjTvgYiuhceePRo");

#[program]
pub mod onair_calls {
    use super::*;
    pub fn ping(_ctx: Context<Ping>) -> Result<()> { Ok(()) }
}

#[derive(Accounts)]
pub struct Ping {}
