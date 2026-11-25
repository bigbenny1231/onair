use litesvm::LiteSVM;
use solana_pubkey::Pubkey;
use std::str::FromStr;

pub const PROGRAMS: [(&str, &str); 7] = [
    ("onair_core", "7bGjfPuWL5GWKnGEDg4e25b1NZ4SgoPcZZCNXrCbSr79"),
    ("onair_calls", "7JugJKGoX7FBpsPNQ7vAUL7UEwubkV5Wob4dNVhP5bSk"),
    ("onair_markets", "HB9SVUvBKM1FnhgZMEA58qKN9Ub4MY9U5eeiUpmXh5ho"),
    ("onair_perps", "D7WbCCyyMBotsKHwyCjoTfk4cNELMXqK25BpkxAFFUyC"),
    ("onair_coins", "2XuwhpuiMRNDdnuAqo3zP2K5JLbMSEyy1fRmZDfaniwW"),
    ("onair_proof", "TEX3wPwX2XiMc6urY5HWs8YVvpHXv3NqbV6m56pDW4Q"),
    ("quorum_vaults", "BJ6UfFm5ZBMBHQATPutECdGc1GmeKxEMBZLBufxaBfWy"),
];

#[test]
fn every_program_loads() {
    let mut svm = LiteSVM::new();
    for (name, id) in PROGRAMS {
        let pid = Pubkey::from_str(id).unwrap();
        let path = format!("{}/../../target/deploy/{}.so", env!("CARGO_MANIFEST_DIR"), name);
        svm.add_program_from_file(pid, &path).unwrap_or_else(|e| panic!("{name}: {e:?}"));
        assert!(svm.get_account(&pid).unwrap().executable, "{name} not executable");
    }
}
