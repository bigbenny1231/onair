# MagicBlock ephemeral rollup (onair_calls, feature `er`)

`onair_calls` builds in two flavours. The normal build (`target/deploy/onair_calls.so`) has no ER code. The `er` build
(`cargo build-sbf --manifest-path programs/onair_calls/Cargo.toml --features er --sbf-out-dir target/deploy-er`, built by
`scripts/chain/test-all.sh` on every run where it is stale) adds `delegate_state`, `commit_state`, `undelegate_state` and
`undelegate_stale_call` and the `#[ephemeral]` undelegation callback. Deploy the `er` build only to the program id that serves
ER traffic; its IDL differs from the base IDL by those four instructions.

## Flow

1. The upgrade authority pins the validator once: `set_extra_config(real_pot_cap, er_validator)`. With none pinned
   (`Pubkey::default()`) every delegation fails with `BadValidator`, so the runner can never hand accounts to a validator of
   its own choosing. `er_validator` is the identity the ER endpoint reports (`getIdentity`).
2. Base layer: the runner opens the Call, then `delegate_state` for the Stream (kind 0), Call (1) and RideRound (2). Each
   player delegates their own Wallet (3), Position (4) or RidePosition (5); a live session key of the owner may delegate the owner's
   Position / RidePosition by passing the `session` account (without it: `Unauthorized`).
3. Inside the ER: `place_call`, `lock_call`, `settle_call`, `claim`, `join_ride`, `cash_out` run without fees. `commit_state`
   commits the stream and the given accounts every few calls; `undelegate_state` commits and hands them back.
4. A delegated Call records `delegated_at`. If a runner disappears, anyone may run `undelegate_stale_call` on the ER once the call
   has been delegated for more than `ER_MAX_SECS` (6 h): it asks the magic program to commit and undelegate that call. Before the
   deadline, or for a call that was never delegated, it fails with `NotStale`.

A delegated Call's pool is unreadable from the base layer, so onair_proof treats its pot as unknown: the AI fast path never
applies to a delegated call (it goes to a review panel), and a Call owned by the delegation program is accepted as a subject.

## Tests

* `tests/litesvm/tests/er_stub.rs` (`cargo test -p onair-litesvm-tests --features er --test er_stub`): loads the `er` build and
  `tests/litesvm/stub_dlp` (a stand-in loaded at both the delegation and the magic program ids, built by
  `scripts/chain/build-test-programs.sh stub_dlp`). It checks the pinned validator reaches the delegation CPI, the Call copy the
  delegation program receives carries `delegated_at`, the runner-only rules, the session path and the stale-call deadline.
* `scripts/chain/test-all.sh` builds the `er` flavour and runs that suite on every run.
* `scripts/chain/er-smoke.sh` is the live run (dry run by default).

## Not covered without a validator

Real commit and undelegation (the validator writing state back and the callback re-owning the accounts), validator liveness, and
timing on the ER. Run `scripts/chain/er-smoke.sh` against a MagicBlock devnet endpoint with a fresh program id before relying on it.
