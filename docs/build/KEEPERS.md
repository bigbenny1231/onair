# Keepers

`services/indexer/src/keeper/` cranks the time-driven instructions nobody else is bound to send.
Run it as its own process (`npm run keeper` in `services/indexer`, or the `keeper` compose service in
profile `wave2`). It needs RPC and a fee-paying keypair, not the database.

| Variable | Default | |
|---|---|---|
| `SOLANA_RPC_URL` | required | |
| `KEEPER_KEYPAIR` | required | Solana keypair file (64-byte JSON array). Never logged; only its address is. |
| `ONAIR_PROGRAM_IDS` | ids in the IDLs | JSON map of program name to id |
| `KEEPER_INTERVAL_MS` | 2000 | pass period; passes never overlap |
| `KEEPER_PRIORITY_MICROLAMPORTS` | 0 (compose: 1000) | priority fee (micro-lamports per compute unit) on every transaction |
| `KEEPER_REBROADCAST_MS` | 2000 | an unconfirmed transaction is re-sent (same signed bytes) this often until it confirms or its blockhash expires; then ONE retry on a fresh blockhash (0 = send once) |
| `KEEPER_CONCURRENCY` | 4 | independent items of a phase (calls, perps, markets, closes) in flight at once |
| `KEEPER_CLOSE_EVERY_PASSES` | 15 | the closeouts and vault-queue phases run on the first pass and then every N passes |
| `KEEPER_CLOSE_BUDGET` | 25 | most `close_*` sent in one closeouts pass |
| `KEEPER_WITHDRAW_BATCH` | 5 | withdrawal requests per `process_withdrawals` transaction |

## One pass

Every decision is made from fresh chain reads in that pass, in this order:

| Area | Condition | Instruction |
|---|---|---|
| calls | OPEN and now >= lock_at | `lock_call`, then the same pass carries on to settlement |
| calls | LOCKED, usable verdict (PROVISIONAL, FINAL or OVERTURNED with an outcome) and the watch window over, or a VOID verdict | `settle_call` |
| calls | LOCKED house call, no verdict account, now > reveal_deadline | `settle_call` (voids with NO_REVEAL) |
| calls | LOCKED, FINAL (or OVERTURNED) verdict written under the wrong mode (a backstop: since wave 1e the write itself is refused BadMode) | `settle_call` (voids with BAD_VERDICT, reason 6) |
| calls | LOCKED creator call, no verdict account, now > max(watch end, reveal deadline) + 900 s | `void_forward` (STALE) |
| calls | SETTLED, verdict PROVISIONAL with pot 0, pools non-empty | `record_call_pot` (open_dispute needs the pot) |
| verdicts | PROVISIONAL and now >= dispute_ends_at (10 minute window) | `finalize` |
| verdicts | PENDING grade M (review) or DISPUTED with an OPEN dispute, panel slot passed, no panel yet | `draw_panel` (draws from the DrawSnapshot, closes it to its payer) |
| verdicts | that draw refused with SlotHashUnavailable (slot older than SlotHashes' 512), lapse not yet due | `recommit_panel_slot` (refills the snapshot) |
| verdicts | still no panel and now >= Verdict.settled_at + LAPSE_SECS (6 h), review | `lapse_review` (verdict FINAL VOID; calls then void) |
| verdicts | still no panel and now >= Dispute.opened_at + LAPSE_SECS, dispute | `lapse_dispute` (verdict FINAL VOID, `original_outcome` kept; an unsettled call voids on the next pass; bond back to the disputer's mode ATA; creator hold released) |
| panels | not tallied, every seat voted or closes_at passed | `tally_panel` (review) or `rule_dispute` (dispute) |
| panels | tallied, seat not settled | `settle_seat` per seat |
| perps | market latched (settle_kind 1 cut, 2 or 3 outcome) | `settle_cut` / `settle_outcome` per position |
| perps | subject's verdict FINAL with an outcome | `settle_outcome` (perps latch only on FINAL) |
| perps | no verdict account and the market link VOID (or COLLECTED after a void) | `settle_outcome` with the verdict account absent (wave 1h) |
| perps | cut_ts passed | `settle_cut` |
| perps | mark crossed the position's knock-out | `knockout` |
| markets | OPEN, the creator's verdict FINAL or OVERTURNED | `resolve` (a VOID verdict voids the market and opens the 7-day YES / NO refund) |
| markets | OPEN, no verdict account, now >= end_ts + 2 days (wave 1g) | `void_stale` |
| marks | own loop every 2 s (`KEEPER_POKE_MS`, 0 = off; also sent through `KEEPER_POKE_RPC_URL` when set): unsettled perp, now < cut_ts | `poke_mark` (wave 1g) |

The keeper never voids a call whose verdict account exists (void_forward refuses with
VerdictInFlight; the call settles from the verdict instead), and never voids a call before it is
stale. House calls with a verdict are settled by the house runner itself: it sends `reveal_window`
alone, then `[ed25519, settle_feed, settle_call]` in one transaction (measured 76,511 CU with the
compute budget instruction), so no stale or void path depends on the keeper there. Creator verdicts
come from the creator's feed or the AI verdict service; the keeper settles them on its next pass.
Every `settle_call` on a house stream passes the window Commitment PDA (`WindowRequired` otherwise),
whether or not a commitment exists there.

Once a lapse is due the keeper still tries the draw first (a panel that can be drawn is heard), and
lapses only when the draw is refused (typically `NotEnoughResolvers`, fewer than 3 eligible resolvers in
the snapshot). A lapse sends the snapshot's rent back to whoever paid it (the verdict key for a review, the
disputer for a dispute) and releases the snapshot's seat locks in the registry (the lapse instructions take
the registry, resolved from its IDL seed).

Since wave 1f a verdict can only be written once its subject is ready: a call at or after `lock_at`, a
market link at or after `end_ts` (`SubjectNotReady` before that, `WrongSubject` when the subject account is
missing). The house runner locks before it settles, and the AI verdict service waits for the subject before
it posts, so no keeper retry is needed for either. `open_dispute` is refused (`NotEnoughResolvers`, no bond
taken) when fewer than 3 resolvers could be drawn, so the keeper only ever lapses disputes that opened.

Wave 1g: a creator's (non-house) call waits for its `watch_ends_at`, not `lock_at`, before any verdict
(house calls keep `lock_at`); `OnairIx.subjectNotBefore` reads the stream's `is_house` to pick. A sample of
the perp mark weighs at most 5 s and `settle_cut` needs the whole window covered, so the keeper pokes every
open perp every 5 s with no trades needed, and stops at `cut_ts` (`PastCut` after). A voided market
refunds each YES or NO token at 0.5 through `refund_void` (holders call it from the app) for 7 days from
`max(end_ts, void_at)`; `collect_liquidity` is refused (`RefundWindowOpen`) until then. Market liquidity
counts against the market creator's core bond (125% of it at the 80% cap): the house runner checks the
house bond against `HOUSE_MARKET_LIQUIDITY` at start and shows any shortfall on `/status`.

Wave 1h: a perp's cut must sit at or before `latest_cut = end_ts - max(300 s, a quarter of the time left)`
when it is listed (`BadCut` otherwise; `OnairIx.latestCut` and the SDK's `latestCut` / `cutCheck` mirror it).
`settle_cut` averages the 120 s before the cut, so the 5 s poke loop has to keep running through that whole
stretch; once `CUT_GRACE_SECS` (300 s, P2-07) have passed after the cut, `settle_cut` takes a partial-weight
average (at least `CUT_MIN_PARTIAL_SECS`, 60 s, of the window) instead of refusing. `open` and `close` are refused `MarkLagging` while the newest spot is a full
step from its anchor; the next poke clears it, so clients retry after a few seconds (the app retries up to
3 times, 3 s apart). Each side's open notional is capped at 2 x `oi_cap` x its price (`OpenInterestCap`),
where `oi_cap` is 1% of the pool depth at the cut. `settle_outcome` takes the verdict account as optional:
with none, it latches VOID when the MarketLink is VOID (or COLLECTED after a void). After the 7-day refund
window a void pays late holders of the losing side nothing.

## Safe to run twice

- Each action is chosen from state read in the same pass, and every instruction is guarded on chain
  (phase, status, timestamps), so a repeat is refused and logged as `keeper action refused` with the
  program's error name. A refusal never stops the pass.
- Two keepers with the same key in the same slot build the same transaction (same instruction, same
  recent blockhash), so it has one signature and executes once. With different keys or blockhashes
  the second is refused. The e2e test runs two keepers at once and checks each verdict finalizes
  exactly once.
- A crash mid-pass loses nothing: the next pass recomputes from chain.

## Tests

`cd services/indexer && npm run test:e2e` runs a local solana-test-validator in Docker with the
program builds from `target/deploy`, plus Postgres, and drives the keeper through lock, settle,
idempotent re-runs and concurrent finalization, then a PENDING review and an open dispute with no
resolvers: both draws are refused `NotEnoughResolvers`, no lapse is sent before LAPSE_SECS, and with the
keeper's clock moved past it both lapses are sent and refused `LapseTooEarly` by the program's own clock
(see `test/e2e.validator.test.ts`).

## Rent and queue cranks (P5-01)

Run by `closeouts` and `withdrawals` every `KEEPER_CLOSE_EVERY_PASSES` passes, with the programs' own eligibility rules mirrored so a close
that would be refused is not sent. Rent goes back to whoever paid it (the program pins `rent_receiver` to the account's `rent_payer`).

| Area | Condition | Instruction |
|---|---|---|
| closeouts | SETTLED or VOIDED call, a claimed Position, and claims over (verdict FINAL; OVERTURNED or no verdict and `CLOSE_GRACE_SECS` = 7 d after `settled_at`; or the position took its dispute payout) | `close_position` |
| closeouts | SETTLED or VOIDED call, no open position left, `exposure` 0, claims over | `close_call` (dust to the stream's protocol fees) |
| closeouts | RideRound BUSTED or ENDED, a rider that cashed out (or on a busted ride whose busting call is closed or its claims are over) | `close_ride_position` |
| closeouts | RideRound BUSTED or ENDED, no rider, no shares, no rung call | `close_ride` |
| closeouts | coin whose DBC pool migrated to DAMM v2 and has no `damm_base_vault` | `bind_damm_vault` (below) |
| vaults | queue head ready, vault not paused, NAV not marked this second, the owner's collateral token account exists | `process_withdrawals` (up to `KEEPER_WITHDRAW_BATCH` requests per transaction) |

**Binding the DAMM vault (NF-7, R3-6).** `bind_damm_vault` is permissionless and binds only the base vault of THE migrated pool, which it derives itself: the DAMM v2
config is `DAMM_V2_MIGRATION_CONFIGS[migration_fee_option]` of the coin's DBC config (a table in the program, mirrored in `packages/onair-sdk/src/damm.ts` and
`services/indexer/src/keeper/damm.ts`; a test pins the three together), the pool is the cp-amm PDA `["pool", config, max(mintA, mintB), min(mintA, mintB)]` and the vault
`["token_vault", baseMint, pool]`. The keeper reads the coin's DBC pool (`is_migrated`, its config and base mint) and DBC config (`migration_option` must be 1, DAMM v2),
derives the same vault, requires the pool account to exist and be owned by cp-amm and, when the DBC `migration_damm_v2` transaction is in the virtual pool's history,
that it names the same pool and vault (a mismatch binds nothing). The vault is read from chain (token program owned, mint, owner = the cp-amm pool authority) and
`bind_damm_vault` is sent with `dbc_config` = the coin's config; a pool migrated under a DAMM config outside the program's table (R4, NF-C) is bound with `bind_damm_vault_from_pool` (`damm_config`, `damm_pool`, `damm_vault`), the config being the account of the migration transaction that derives that pool. A coin that has not migrated is looked at again every 10 minutes; DAMM v1 coins are skipped for good.
If a cluster's DAMM v2 uses other config accounts than the table, the table path is refused on chain and the keeper takes the verified pool path instead; `scripts/chain/devnet-preflight.mjs` (a step of devnet-bootstrap before
any write) checks that they exist with the content DBC's migration needs. It is a hard gate: run it by hand first (`node scripts/chain/devnet-preflight.mjs`) so a cluster
with other configs is found before a bootstrap run is started.

**Seed claims.** A `claim_seed_dispute` that fails for a reason other than the program's final answers is retried with backoff (30 s doubling, at most 1 h) and raises one alert after 6 failed
tries in a row (`keeper ALERT:` in the log, or `KeeperOptions.alert`); the call's sweep and close stay held until the claim lands or is provably not owed.

**Dispute panels (R3-1).** Only OPEN disputes are read (a memcmp on `Dispute.status`; ruled ones are kept 120 days and never walked). An OPEN dispute's panel is drawn first thing in every pass (phase `disputes`), the moment its committed slot has passed; a slot hash that aged
out is recommitted at once, even when the lapse is due. The keeper lapses a dispute (`lapse_dispute`, VOID with no slash) only when the program itself answered
`NotEnoughResolvers`, never on a transport error or any other refusal. A lapse that someone else sends after 6 h with no panel drawn is only possible when nobody drew one.

Positions are only closed once their owner has claimed; an unclaimed position keeps its call open (the owner's claim comes first).

Hooks that wait for program changes (build them with the new instruction builders once the program fixes merge and the IDLs and SDK are
regenerated; each is one method in `src/keeper/close-ix.ts` plus one branch in `closeouts()`):
`close_call` must also wait for `Call.ride_claims_open == 0` or its 90 day escape (ledger P1-05); `close_verdict`, `close_panel`,
`close_dispute` and `sweep_dispute_remainder` once FINAL/OVERTURNED and the 30 day `CLAIM_GRACE` has passed (P1-11);
`close_void_window` at `void_at + VOID_REFUND_SECS` (P2-06).

## Sending (P5-02)

Every keeper transaction carries the priority fee, is re-broadcast with the same blockhash until it confirms or expires, and gets one fresh-blockhash
retry (after checking the first did not land). Items of a phase run `KEEPER_CONCURRENCY` at a time.

## Not covered

- Coin votes (`execute_vote`) and `collect_liquidity` after a market resolves or its refund window ends:
  no keeper action yet.
- Successful panel draws need registered resolvers (Silver rep, a pass, 10,000 points staked); the e2e
  test only reaches the refused draw. A completed lapse needs 6 h of real validator clock; the
  programs' LiteSVM tests cover it with a warped clock.
