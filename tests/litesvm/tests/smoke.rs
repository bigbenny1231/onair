use litesvm::LiteSVM;
use solana_pubkey::Pubkey;
use std::str::FromStr;

pub const PROGRAMS: [(&str, &str); 7] = [
    ("onair_core", "2Qaiipx7zMp6PtsHoX3FveyMxG8akRER1639GgUpeneo"),
    ("onair_calls", "F8AUp67e8rzSjYr2zfTxzMJaxLQkwHjTvgYiuhceePRo"),
    ("onair_markets", "B3kwYqZSmP5cM1ntHkJuAM1Y2J9hK6iNfnuyE6r3kKzg"),
    ("onair_perps", "52pbpMUrjqWiWYCgEjqp5MkVEA2N8NCuza6UKVm7pBPH"),
    ("onair_coins", "FTiL7WV93NzSFM349kHjLKcaJHYhXFkWMMuhEvsN2GGs"),
    ("onair_proof", "EaCa2Luz5atGdun6x7AawpwP7Z6zoMEDoYFfjKxywKJ"),
    ("quorum_vaults", "4szJ8jCMEZ9uLws3ioQfxgvgrsdFH5VVMaRAC26w4Jug"),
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
