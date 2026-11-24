use anchor_lang::prelude::*;

declare_id!("B3kwYqZSmP5cM1ntHkJuAM1Y2J9hK6iNfnuyE6r3kKzg");

#[program]
pub mod onair_markets {
    use super::*;
    pub fn ping(_ctx: Context<Ping>) -> Result<()> { Ok(()) }
}

#[derive(Accounts)]
pub struct Ping {}
