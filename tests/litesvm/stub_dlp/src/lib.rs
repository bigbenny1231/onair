//! Test-only stub of the MagicBlock delegation program (`DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh`) and magic program
//! (`Magic11111111111111111111111111111111111111`). The delegation `delegate` instruction is `[0u8; 8]` followed by the borsh
//! `DelegateAccountArgs { commit_frequency_ms: u32, seeds: Vec<Vec<u8>>, validator: Option<Pubkey> }`; the stub logs
//! `dlp-delegate validator=<key|none> seeds=<n>` and `dlp-buffer <hex of the delegated account's data>` and accepts. Anything sent to the magic program logs `magic-ix tag=<u32>
//! accounts=<n>` and is accepted. Real delegation and commit semantics are the validators', exercised by scripts/chain/er-smoke.sh.
use anchor_lang::solana_program::{account_info::AccountInfo, entrypoint, entrypoint::ProgramResult, msg, pubkey::Pubkey};

entrypoint!(process);

const DLP: Pubkey = Pubkey::from_str_const("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh");

fn process(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if *program_id == DLP && data.len() >= 8 && data[..8] == [0u8; 8] {
        let mut d = &data[8..];
        let take = |d: &mut &[u8], n: usize| -> Option<Vec<u8>> {
            if d.len() < n {
                return None;
            }
            let (a, b) = d.split_at(n);
            *d = b;
            Some(a.to_vec())
        };
        let _freq = take(&mut d, 4);
        let n = take(&mut d, 4).map(|b| u32::from_le_bytes(b.try_into().unwrap())).unwrap_or(0);
        for _ in 0..n {
            let len = take(&mut d, 4).map(|b| u32::from_le_bytes(b.try_into().unwrap())).unwrap_or(0) as usize;
            let _ = take(&mut d, len);
        }
        let validator = match take(&mut d, 1).map(|b| b[0]) {
            Some(1) => take(&mut d, 32).map(|b| Pubkey::try_from(b.as_slice()).unwrap().to_string()),
            _ => None,
        };
        msg!("dlp-delegate validator={} seeds={} accounts={}", validator.unwrap_or_else(|| "none".into()), n, accounts.len());
        // the buffer (accounts[3]) holds the copy of the delegated account the SDK made before it zeroed the original
        if let Some(buf) = accounts.get(3) {
            let data = buf.try_borrow_data()?;
            let mut hex = String::with_capacity(data.len() * 2);
            for b in data.iter() {
                hex.push(char::from_digit((b >> 4) as u32, 16).unwrap());
                hex.push(char::from_digit((b & 15) as u32, 16).unwrap());
            }
            msg!("dlp-buffer {}", hex);
        }
        return Ok(());
    }
    let tag = data.get(..4).map(|b| u32::from_le_bytes(b.try_into().unwrap())).unwrap_or(u32::MAX);
    msg!("magic-ix tag={} accounts={}", tag, accounts.len());
    Ok(())
}
