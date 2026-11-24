# Onair on-chain interfaces (wave 0, frozen)

The design source is the plan doc (decisions 1-18 are all approved with the recommended pick).
Local copies of its sections: `/mnt/project-files/solana-blitz-v10/onair-plan/PLAN-v2-sections/`
(02 decisions, 03 how it works, 04 house streams, 05 under the hood, 07 build plan, 08 risks).

## Rules for every program
- Anchor 1.2.2. Amounts are `u64` base units of the mode's mint. Mode 0 = Play (PTS mint, 6 decimals, 1 SOL = 100 pts),
  mode 1 = Real (native mint, wrapped devnet SOL, labeled "devnet test SOL, no value"). Same code path for both.
- Checked math only (`checked_*` or `onair_math`), no floats on chain. Overflow checks are on in release.
- Every state change emits an Anchor event (the indexer decodes events, not accounts).
- Time comes from `Clock`. Windows: open 12 s, watch 30 s, verdict about 4 s, dispute 10 min (decision 4, 11).
- Fee: 2% taken from the losing pool only. Winners never get back less than their stake. No 1.05x floor.
  Split 0.8% creator, 0.7% protocol, 0.3% holder fund, 0.2% resolvers (decision 4).
- Excluded wallets (core `Excluded` PDA exists) are rejected from every trade path.
- Do not change a FROZEN struct's existing fields or a FROZEN instruction's accounts/args. Append fields only.
  If you truly need a change, write it in your final report; do not edit another owner's program.
- Word rule for code, comments and copy: avoid "invest", "profit", "guaranteed", "returns", "yield", "earn",
  "earnings", "launchpad" (a write hook blocks them). Use payout, gain, pnl, result, gives back.

## Dependency graph (Cargo, `features = ["cpi"]`)
```
onair_core      <- onair_proof, onair_calls, onair_coins
onair_proof     <- onair_calls, onair_markets, onair_perps
quorum_vaults   <- onair_calls (Sentinel seeds), onair_perps (Tempo reserve)
onair_markets   <- onair_perps (market link)
```
Build each program on its own: `scripts/chain/docker.sh './scripts/chain/build.sh onair_calls'`
(a workspace-wide build-sbf strips entrypoints through feature unification).

## Frozen cross-program surface (already in code)
- **onair_core**: `Config` [b"config"], `Creator` [b"creator", authority], `Excluded` [b"excluded", wallet],
  `Profile` [b"profile", wallet]. CPI `add_exposure(mode, amount)` / `release_exposure(mode, amount)` signed by the
  caller program's PDA [b"onair_caller"] which must equal `config.calls_program`'s derived PDA. 80% cap = 8000 bps.
- **onair_proof**: `Verdict` [b"verdict", subject] with `grade` (F/C/R/M = 0..3), `outcome` (0 none, 1 yes, 2 no,
  3 void), `status` (pending, provisional, final, disputed, overturned), `evidence_root`, `drand_round`,
  `settled_at`, `dispute_ends_at`. Calls and markets read it to settle.
- **quorum_vaults**: `Vault` [b"vault", [kind], [mode]] (kind 0 Sentinel, 1 Oracle, 2 Tempo, 3 Herald),
  `Allowance` [b"allowance", vault, grantee_program]. CPI `draw(amount)` and `repay(amount, loss)` signed by the
  grantee program's PDA [b"onair_grantee"].

## Testing
- Pure math: unit and proptest tests in `crates/onair_math` (`cargo test -p onair-math`).
- Programs: LiteSVM tests in `tests/litesvm/tests/<program>.rs`, loading `target/deploy/*.so`
  (build first). Warp the clock for windows. Run: `cargo test -p onair-litesvm-tests --test <program>`.
- Invariants (plan "Devnet testing strategy"): payouts never exceed the pool; ride cash-outs never exceed the
  index; vault free + reserved + collateral covers every position; no call after lock; excluded wallets rejected.
