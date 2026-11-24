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

## Cross-program contracts (wave 1b integration)
These hold across all seven programs and are asserted by `tests/litesvm/tests/e2e.rs`.

### Caller PDAs
- Core `initialize` stores `config.calls_caller` = PDA([b"onair_caller"], calls program) and
  `config.proof_caller` = PDA([b"onair_caller"], proof program). Core `add_exposure`/`release_exposure` accept only
  `calls_caller`; proof's `record_pot` accepts only `core_config.calls_caller`; core `dispute_payout` accepts
  `proof_caller` (dispute winners) or `calls_caller` (wronged side). The real IDs are in `Anchor.toml`.
- Vault grantees sign with PDA([b"onair_grantee"], grantee program), which must equal `allowance.grantee_auth`.
  A grantee's escrow is its own PDA [b"escrow", [mode]] token account, owned by that grantee PDA, so the
  grantee PDA signs both `draw` (receives into escrow) and `repay`/`book_gain` (sends from escrow).

### Vault repay rule
- `draw(amount)` opens principal: `outstanding += amount` on the allowance and the vault, `free -= amount`.
- `repay(amount, loss)` closes exactly one draw: `amount + loss` equals that draw's principal, `amount` is the
  part handed back, `loss` the part written off. Never fold income into `repay`.
- `book_gain(amount)` (same accounts and signer as `repay`) moves income with no principal attached: the part
  of a settled draw above its principal, or a fee owed to the vault. It adds to `free`, `total_gain` and the
  allowance's `total_repaid`, never touches `outstanding`, and emits `GainBooked`.
- Users: calls (Sentinel seeds: repay the seed's principal, `book_gain` any seed payout above it), perps (Tempo
  reserve: on exit `repay(back, loss)` closes the position's reserve, `loss` being the part paid to a winning
  trader; lost collateral, borrow fees and the 0.10% open fee go through `book_gain`), markets (Oracle liquidity: collect repays principal and books the
  rest; `route_fees` books the Oracle half).
- Invariant: `free + reserved == treasury balance` and `vault.outstanding == sum(allowance.outstanding)`.

### Pot recording
- Proof needs the pot size to size dispute bonds (`clamp(pot * 10%, 5 units, 50 units)`). Calls `settle_call`
  CPIs proof `record_pot(mode, pot)` signed by its caller PDA when the verdict has no pot yet, is PROVISIONAL and
  the call's pot is non-zero. `record_call_pot` is the permissionless crank for the same CPI.
- House Grade R calls also require the window `Commitment` hash to equal `call.secret_hash`, revealed, and
  committed at or before `lock_at`.

### Dispute payout rule
- When a dispute overturns a verdict after a call already settled on the original outcome, winners keep what
  they were paid: nothing is clawed back.
- The wronged side claims through calls `claim_dispute_payout`: `owed = entitled(corrected outcome) -
  received(original outcome)` per position; `cap` is the total owed on the call; `budget = dispute.slashed -
  dispute.reward`; the claim pays `owed * min(budget, cap) / cap`, so the dispute pool is shared pro rata and
  never overdrawn (`call.dispute_paid <= budget`). Calls CPIs core `dispute_payout` signed by its caller PDA into
  its escrow and credits the owner's wallet; `position.dispute_claimed` blocks a second claim.
- Not covered yet: Sentinel seeds and ride riders get no dispute payout (ride rollback is not implemented).

### Event names
- Anchor derives an event's discriminator from its name alone, so every `#[event]` name must be unique across
  all programs (calls uses `CallsConfigSet`, `WalletDeposited`, `CallExposureChanged`, `CallPotRecorded`,
  `CallDisputePaid`; coins uses `CoinsConfigSet`, `CoinVoteCast`). The e2e suite checks this.

### IDLs and test commands
- IDL JSON for every program lives in `idls/`; regenerate with `scripts/chain/docker.sh './scripts/chain/idl.sh'`
  (or name programs to regenerate only those).
- `scripts/chain/test-all.sh` builds any missing or stale program and runs `onair-math` plus every LiteSVM suite.

### Test fixtures that stay mocked
Every cross-program account in the calls, perps, markets, coins and e2e suites comes from real instructions.
What is still written with `set_account`, and why:
- SPL token balances for test wallets (all suites): funding fixtures, not program state.
- `holder_only` coin mint in the calls unit suite: keeps that suite free of DBC; e2e (f) uses a real DBC coin.
- `set_pm_z` in the perps unit suite: sets exact pm-AMM reserves for unit-exact mark math; e2e (d) uses real swaps.
- `set_base_balance` in the coins suite: Token-2022 balances at exact ladder boundaries.
- Core and proof unit suites fake the calls/proof caller PDA signer with `send_unchecked`: a PDA cannot sign a
  top-level transaction, and the real CPI paths run in the calls and e2e suites.
- Markets `create_market_guards`: a stray mint to hit `WrongMint`.
- `mock_grantee` in the vaults suite: a test-only grantee program for allowance edge cases.

## Testing
- Pure math: unit and proptest tests in `crates/onair_math` (`cargo test -p onair-math`).
- Programs: LiteSVM tests in `tests/litesvm/tests/<program>.rs`, loading `target/deploy/*.so`
  (build first). Warp the clock for windows. Run: `cargo test -p onair-litesvm-tests --test <program>`.
- Invariants (plan "Devnet testing strategy"): payouts never exceed the pool; ride cash-outs never exceed the
  index; vault free + reserved + collateral covers every position; no call after lock; excluded wallets rejected.
