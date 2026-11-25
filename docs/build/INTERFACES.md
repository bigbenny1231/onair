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
- **onair_proof**: `Verdict` [b"verdict", creator, subject] (creator = the onair_core `Creator` PDA that wrote it;
  changed in wave 1c, see below) with `grade` (F/C/R/M = 0..3), `outcome` (0 none, 1 yes, 2 no,
  3 void), `status` (pending, provisional, final, disputed, overturned), `evidence_root`, `drand_round`,
  `settled_at`, `dispute_ends_at`. Calls and markets read it to settle.
- **quorum_vaults**: `Vault` [b"vault", [kind], [mode]] (kind 0 Sentinel, 1 Oracle, 2 Tempo, 3 Herald),
  `Allowance` [b"allowance", vault, grantee_program]. CPI `draw(amount)` and `repay(amount, loss)` signed by the
  grantee program's PDA [b"onair_grantee"].

## Cross-program contracts (wave 1b integration)
These hold across all seven programs and are asserted by `tests/litesvm/tests/e2e.rs`.

### Caller PDAs
- Core `initialize` stores `config.calls_caller` = PDA([b"onair_caller"], calls program) and
  `config.proof_caller` = PDA([b"onair_caller"], proof program). Core `add_exposure`/`release_exposure` accept
  `calls_caller` or (wave 1g) PDA([b"onair_caller"], markets program), derived in code, not stored; proof's `record_pot` accepts only `core_config.calls_caller`; core `dispute_payout` accepts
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

### Verdict binding (wave 1c)
- Every proof record is keyed by the creator that wrote it: `Verdict` [b"verdict", creator, subject],
  `FrameRoot` [b"frames", creator, subject], `Commitment` [b"commit", creator, subject, [kind]], where `creator`
  is the onair_core `Creator` PDA (`[b"creator", authority]` under onair_core). Another creator writing about the
  same subject lands at its own address and can neither take nor block the real one.
- Readers derive the PDA from their own owner and then check the fields: calls from `stream.creator`
  (`verdict.subject == call`, `verdict.creator == stream.creator`, `verdict.mode == stream.mode`); markets
  `resolve` and perps `settle_outcome` from `Creator PDA(market_link.creator)` (`verdict.mode` must match).
  Proof instructions on an existing verdict use `[b"verdict", verdict.creator, verdict.subject]`.
- House calls settle only on Grade R with `verdict.drand_round == call.drand_round != 0` and the window
  `Commitment` (same creator, kind WINDOW) hash equal to `call.secret_hash`, revealed, committed at or before
  `lock_at`, with the same drand round. Any other verdict is refused (`HouseNeedsReplay`, `DrandMismatch`,
  `WindowMismatch`).
- No void while a verdict can still change: a house call past `reveal_deadline` voids (NO_REVEAL) only when its
  verdict is missing or no longer PENDING / DISPUTED / PROVISIONAL. `void_forward`: the runner may void only an
  OPEN call before `lock_at` (OPERATOR); anyone may void after `max(watch_ends_at, reveal_deadline) + 900 s`
  only if no verdict account exists (STALE); otherwise `VerdictInFlight` / `Unauthorized`. A dispute that is
  never ruled therefore keeps the call LOCKED.
- Perps latch an outcome only from a FINAL verdict (not PROVISIONAL), and `knockout` is refused once anything
  is latched.
- Markets: a VOID market's `collect_liquidity` (after `end_ts`) withdraws the whole LP position, redeems
  YES/NO pairs and repays the Oracle draw like a resolved one.

### Pot recording
- Proof needs the pot size to size dispute bonds (`clamp(pot * 10%, 5 units, 50 units)`). Calls `settle_call`
  CPIs proof `record_pot(mode, pot)` signed by its caller PDA when the verdict has no pot yet, is PROVISIONAL and
  the call's pot is non-zero. `record_call_pot` is the permissionless crank for the same CPI (any non-OPEN call).
- `open_dispute` is refused while `verdict.pot == 0` (`PotNotRecorded`) for every subject except a MarketLink
  owned by onair_markets: crank `record_call_pot` first, so the bond is sized on the real pot. A call delegated
  to the ER must be undelegated before its pot can be recorded. Market bonds are sized from the link's
  `lp_deposited` (wave 1d).
- `settle_feed` (+ Ed25519 precompile) and `settle_call` may share one transaction: the verdict PDA is known
  before it exists.

### Dispute payout rule
- When a dispute overturns a verdict after a call already settled on the original outcome, winners keep what
  they were paid: nothing is clawed back.
- The wronged side claims through calls `claim_dispute_payout`: `owed = entitled(corrected outcome) -
  received(original outcome)` per position; `cap` is the total owed on the call; `budget = dispute.slashed -
  dispute.reward`; the claim pays `owed * min(budget, cap) / cap`, so the dispute pool is shared pro rata and
  never overdrawn (`call.dispute_paid <= budget`). Calls CPIs core `dispute_payout` signed by its caller PDA into
  its escrow and credits the owner's wallet; `position.dispute_claimed` blocks a second claim.
- Ride riders whose block was busted by a verdict that is then overturned claim through `claim_ride_dispute_payout`
  (their shares x the rung's `rider_index`, same budget and cap as positions; the ride itself still steps and busts on the
  provisional verdict). Not covered: Sentinel seeds (they exist only on house streams, whose bond and slash are 0, so there is no
  budget to pay from; that needs a core/proof change), and riders of a voided rung that is later corrected (their block went back whole).
- Rent is recoverable: `close_position`, `close_call`, `close_ride_position`, `close_ride` (permissionless, rent to the payer recorded on the
  account, only once the verdict is FINAL or the 7-day grace after settling has passed; `close_call` sweeps rounding dust to the stream's protocol fees).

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

## Changes in wave 1c
Security fixes after the independent review. SDK and indexer agents: every item below changes an IDL.

Seeds (all onair_proof accounts, and every program that passes them):
- `Verdict`: [b"verdict", subject] -> [b"verdict", creator, subject]. Init contexts (`settle_feed`, `reveal`,
  `post_ai_verdict`) use the `creator` account; others use `verdict.creator`. In onair_calls (`settle_call`,
  `record_call_pot`, `claim_dispute_payout`, `void_forward`) the creator is `stream.creator`; onair_markets
  `resolve` and onair_perps `settle_outcome` use `verdict.creator` and check it equals the link creator's PDA
  (perps: subject = `perp_market.subject`, which the IDL cannot express).
- `FrameRoot` (`commit_frames`): [b"frames", subject] -> [b"frames", creator, subject].
- `Commitment` (`commit_questions`, `reveal`, `reveal_window`, the `settle_feed` window, the `settle_call`
  window): [b"commit", subject, [kind]] -> [b"commit", creator, subject, [kind]].

Accounts (all appended at the end of the instruction's list):
- onair_proof `draw_panel`: + `slot_hashes` (SysvarS1otHashes111111111111111111111111111).
- onair_proof `open_dispute`: + `subject` (address = `verdict.subject`).
- onair_calls `void_forward`: + `verdict` ([b"verdict", stream.creator, call] under onair_proof; may be empty).
- onair_perps `create_market`: + `pm_market` (address = `market_link.pm_market`; seeds the first mark sample).
- onair_perps `settle_outcome`: + `market_link` (address = `perp_market.market_link`), after `verdict`.

Instructions and types:
- onair_proof + `recommit_panel_slot()` (accounts `verdict` mut, `slot_hashes`), event `PanelSlotCommitted
  { verdict, old_slot, panel_slot }`.
- `Verdict` + `panel_slot: u64` (appended; the account grows by 8 bytes). `Panel.draw_slot` now holds
  `panel_slot`. Panel seed formula: `ONAIR_PANEL_V2` with the slot hash (SIGNED_MESSAGES.md section 4).
- `PerpMarket`: `_pad: [u8; 12]` -> `mark_weight_secs: u32, _pad: [u8; 8]` (same size). Opens need
  `mark_weight_secs >= max(twap_window, 15)`.

Errors (appended, existing codes unchanged):
- onair_proof: DrawTooEarly 6038, SlotHashUnavailable 6039, SlotHashAvailable 6040, BadSlotHashes 6041,
  PotNotRecorded 6042, WrongSubject 6043.
- onair_calls: HouseNeedsReplay 6041, VerdictInFlight 6042.
- onair_markets: WrongVerdict 6017, VoidBeforeEnd 6018.
- onair_perps: WrongVerdict 6029, MarkWarmingUp 6030.

Off-chain: proof-worker `framesPda(creator, subject)`; signed settle / commitment messages are unchanged.

## Changes in wave 1d
Second round of security fixes. Every item below that names an account, instruction, type or error changes an
IDL; nothing existing was reordered or renumbered.

Behaviour:
- N1 onair_calls `settle_call`: on a house stream the `window` account (still optional in the IDL, now an
  unchecked PDA [b"commit", stream.creator, call, [WINDOW]] under onair_proof) must be passed, or the call fails
  `WindowRequired`. A commitment missing at that PDA is proven on chain and still voids an expired house call;
  a missing account never does. Clients should always pass the PDA (non-house streams ignore it).
- N2 a verdict written under the wrong mode voids the subject instead of blocking it: calls `settle_call`
  voids with `void_reason::BAD_VERDICT` (6); markets `resolve` marks the link VOID; perps `settle_outcome`
  latches VOID. (Wave 1e: refused at write time when the subject is passed, and the void waits for FINAL.)
- markets `resolve` and perps `settle_outcome` accept OVERTURNED verdicts (they carry the panel's outcome);
  before, an overturned market could never resolve.
- N3 panel draws read a `DrawSnapshot` frozen at slot commit (SIGNED_MESSAGES.md section 4).
- N4 `lapse_review` / `lapse_dispute` after `LAPSE_SECS` (6 h) with no panel drawn: the original verdict stands
  (bond refunded); a PENDING Grade M verdict becomes FINAL VOID. Calls then settle or void normally. (Wave 1e:
  a lapsed dispute now ends FINAL VOID.)
- N5 pot guard by subject kind, not owner; market bonds from Oracle liquidity (section "Pot recording").

Accounts (appended):
- onair_proof `post_ai_verdict`: + `registry`, + `snapshot` (optional; init [b"snapshot", verdict], payer
  `verdict_key`; required exactly when the verdict goes PENDING, else `BadSnapshot`).
- onair_proof `open_dispute`: + `registry`, + `snapshot` (init, payer `disputer`).
- onair_proof `recommit_panel_slot`: + `registry`, + `snapshot` (mut; refilled from the registry).
- onair_proof `draw_panel`: + `snapshot` (mut, closed), + `snapshot_payer` (mut, = `snapshot.payer`).

Instructions, types, events:
- onair_proof + `lapse_review()` (accounts `verdict` mut, `panel` (empty review Panel PDA), `snapshot` mut,
  `snapshot_payer` mut).
- onair_proof + `lapse_dispute()` (accounts `proof_config`, `verdict` mut, `dispute` mut, `panel` (empty
  dispute Panel PDA), `snapshot` mut, `snapshot_payer` mut, `core_config`, `creator` mut, `proof_caller`,
  `proof_auth`, `escrow` mut, `disputer_token` mut, `core_program`, `token_program`).
- onair_proof + account `DrawSnapshot { verdict, payer, panel_slot, barred: [Pubkey; 3], entries:
  Vec<SnapEntry { wallet, weight }> (max 64), bump }`; + event `VerdictLapsed { verdict, kind, outcome }`;
  `dispute_status::LAPSED = 3`; `params::LAPSE_SECS = 21_600`; `params::MARKET_LINK_LP_OFFSET = 264`.
- onair_calls: `void_reason::BAD_VERDICT = 6`. The calls IDL no longer lists the `Commitment` type (the
  `window` account is unchecked).

Errors (appended):
- onair_proof: BadSnapshot 6044, LapseTooEarly 6045, PanelDrawn 6046.
- onair_calls: WindowRequired 6043.

## Changes in wave 1e
Third round of security fixes. IDL changes are limited to onair_proof: `registry` is now writable in
`post_ai_verdict`, `open_dispute` and `recommit_panel_slot`, and `registry` (mut, PDA [b"resolvers"]) is
appended as the last account of `lapse_review` and `lapse_dispute`. Everything else is behaviour and doc text.

- Item 1, write-time mode check: `settle_feed`, `reveal` and `post_ai_verdict` now require trailing (remaining)
  accounts: the subject first, then, when the subject is an onair_calls `Call`, its `Stream` (the key stored at
  `Call` byte offset 8). onair_proof reads the mode raw (owner and Anchor discriminator checked; a Call or
  Stream may also be owned by the delegation program while on the ER): `MarketLink` byte 85, `Stream` byte 112.
  A mismatch fails `BadMode`; a missing subject or the wrong Stream fails `WrongSubject`; a subject with no
  mode (any other account) is not checked. Clients (SDK `settleFeedIxs` and friends) must append these.
- Item 1, backstop: a wrong-mode verdict that still lands voids the subject only once it is FINAL (or
  OVERTURNED). Calls wait (`VerdictNotReady`), markets `resolve` fails `VerdictNotFinal`, perps
  `settle_outcome` fails `VerdictNotReady` while it is PROVISIONAL, so the creator cannot void early and skip
  the dispute window. `record_pot` no longer requires `mode == verdict.mode` (only `mode <= 1`), so such a
  verdict can be disputed and the creator's bond is at risk.
- Item 1, trading one's own subject: calls `place_call` / `join_ride` refuse `stream.authority`
  (`OwnStream`) and core-Excluded wallets; the house creator's wallet and feed key are core-Excluded, which
  perps `open` checks. Markets trade on pm-AMM directly and perps `open` takes no MarketLink, so a non-house
  market creator's own wallet is not refused there. Per-wallet refusals are cosmetic against a creator with a
  second wallet; protection rests on the write-time check, the dispute window and the bond.
- Item 2, pending-draw locks: when a snapshot is filled (PENDING `post_ai_verdict`, `open_dispute`,
  `recommit_panel_slot`), every entry with weight > 0 gets `RegistryEntry.open_seats += 1`; `draw_panel`,
  `lapse_review`, `lapse_dispute` and a recommit release them (`saturating_sub`). `unstake_resolver` needs
  `open_seats == 0` (`SeatOpen`), so a drawn resolver always still has its stake and `settle_seat` can run.
- Item 3, lapse to VOID: `lapse_dispute` now makes the verdict FINAL with outcome VOID (`original_outcome`
  keeps the creator's outcome); `VerdictLapsed.outcome` is VOID. A market, perp or unsettled call refunds
  everyone. A call that already settled on the PROVISIONAL verdict is unaffected (calls never re-read the
  verdict and nothing is clawed back). The disputer's bond is still refunded in full.
- Item 4, market slash: `open_dispute` on a market stores the bond's stake (Oracle liquidity) in `Verdict.pot`
  when it is 0, so an overturn slashes `min(bond_now, max(pot, bond))` on the same figure the bond used.
- Item 5, vault NAV (documented, not changed): a perp latch does not mark the expected loss, so quorum_vaults
  NAV counts outstanding draws at face value until each position settles. Keepers should settle every position
  of a latched perp (or apply `mark_nav`) before running `process_withdrawals`.

## Changes in wave 1f
Fourth round of security fixes. No account was added to any instruction and no type changed. IDL changes:
errors appended (onair_proof `SubjectNotReady` 6047, onair_calls `TooFewResolvers` 6044, onair_markets
`TooFewResolvers` 6019) and doc text.

- Item 1, no verdict ahead of the subject: `settle_feed`, `reveal` and `post_ai_verdict` refuse a trailing
  subject that is missing or a bare system account (`WrongSubject`), so a verdict cannot be written for a Call
  or MarketLink address that is not open yet (both PDAs are predictable). A Call must be past `lock_at` (raw
  offset 89) and a MarketLink past `end_ts` (raw offset 248), else `SubjectNotReady`. Subjects owned by any
  other program are not timed. Backstops on `Verdict.settled_at` (written from the clock at each write, and at
  a review tally): calls `settle_call` treats a verdict settled before `call.lock_at` like a wrong-mode one
  (waits while it can change, voids `BAD_VERDICT` once FINAL); markets `resolve` voids on one settled before
  `end_ts`; perps `settle_outcome` refuses one settled before the link's `end_ts` (`VerdictNotReady`), so the
  perp settles at its cut instead. Grade R house settles are unchanged (they land after the drand round,
  after lock). Writers must now wait for a market's end before any verdict, Void included.
- Item 2, no free void: `open_dispute` is refused (`NotEnoughResolvers`, no bond taken) when its snapshot has
  fewer than `MIN_PANEL` drawable resolvers; the verdict then follows its normal path. A dispute that opens can
  always be drawn (its resolvers are locked), by anyone, so a lapse to VOID needs everyone to leave it undrawn
  for `LAPSE_SECS`; keepers should draw. Real-mode `open_call` and markets `create_market` need the onair_proof
  ResolverRegistry as the first trailing account (not in the IDL) holding `params::REAL_MIN_RESOLVERS`
  (`MIN_PANEL + 3` = 6) resolvers with weight > 0, else `TooFewResolvers`. The gate is a program constant
  (no config account change). Play mode passes nothing and is not gated.
- Item 3: a snapshot with fewer than `MIN_PANEL` drawable entries takes no `open_seats` locks (and its
  release releases none), so a review nobody can draw never pins resolvers.

Client impact: Real-mode `open_call` / `create_market` must append the registry PDA [b"resolvers"] (onair_proof);
verdict writers must wait for lock (calls) or end (markets).

## Changes in wave 1g
Fifth round of security fixes. Only onair_markets changed its IDL; onair_proof, onair_calls, onair_perps and
onair_core changed doc text only (onair_perps' IDL copies MarketLink, so it shows `void_at` too).

onair_markets IDL and account changes:
- `MarketLink` appends `void_at: i64` (+8 bytes, INIT_SPACE grows; no older field moves, so proof's raw
  offsets 85/248/264 hold). Links created before this wave have no room for it and are not migrated (devnet).
- `deposit_liquidity` appends 3 accounts: `core_creator` (mut, PDA [b"creator", link.creator] under onair_core),
  `caller_auth` (PDA [b"onair_caller"] under markets), `onair_core_program`.
- `collect_liquidity` appends 4 accounts: `core_config` (PDA [b"config"] under onair_core), `core_creator`
  (mut, as above), `caller_auth`, `onair_core_program`. `pm_market`, `yes_mint`, `no_mint` and `pm_vault` are
  now unchecked in the IDL and checked against the pm-AMM market in the handler (`WrongTokenAccount`).
- New `refund_void(yes: u64, no: u64)`: holder (signer, payer), link, authority, pm_market, collateral_mint,
  yes_mint, no_mint, pm_vault, stage, lp_yes, lp_no (both init_if_needed), lp_position, holder_yes (optional,
  needed when yes > 0), holder_no (optional, needed when no > 0), holder_collateral, pm_amm_program,
  system_program, token_program. Emits `VoidRefunded { link, holder, yes, no, payout }`.
- New `void_stale()`: cranker (signer), link (mut), verdict (the link's verdict PDA under its creator).
  Emits `MarketResolved` with `verdict` = default.
- Errors appended: `RefundNotReady` 6020, `RefundWindowOpen` 6021, `NotStale` 6022, `VerdictInFlight` 6023.
- Constants: `VOID_REFUND_SECS` = 7 days, `MARKET_STALE_SECS` = 2 days.

Behaviour:
- Item 1, void is a refund: pm-AMM has no 50/50 resolution, so a void market (verdict VOID, a lapsed
  dispute or `void_stale`) refunds through onair_markets. From the market's end, `refund_void` takes YES and NO
  into the market escrow and pays (yes + no) / 2 of collateral; the first call withdraws the Oracle's LP into
  the escrow, and every YES+NO pair there is redeemed at 1. A refund the escrow cannot cover yet fails with
  `RefundNotReady` and moves nothing (try a smaller amount or later; the other side's refunds refill it).
  `collect_liquidity` on a void market waits until max(end_ts, void_at) + `VOID_REFUND_SECS`
  (`RefundWindowOpen`), then resolves pm-AMM to the side late holders hold on net (on a tie, the larger supply),
  so late holders claim on pm-AMM directly and nothing is left there but rounding dust. A lapse on a MarketLink
  keeps VOID (not original_outcome): VOID is now a fair refund, and keeping the original outcome would let a
  wrong verdict win whenever its dispute goes unheard, while anyone can draw a panel.
- Item 2, perps mark after the cut: `poke_mark` is refused at or after `cut_ts` (`PastCut`); each sample moves
  at most 10 points from the one before; a sample counts for at most window/3 (5 s of the 15 s average); and
  `settle_cut` takes the average at `cut_ts` and needs the whole window covered (`StaleMark`, then the perp
  settles on the verdict). Keepers must poke at least every 5 s up to the cut for a full-weight mark.
- Item 3, market bond: the Oracle liquidity a market draws is added to its creator's onair_core exposure at
  deposit (`ExposureCapExceeded` over bond x cap) and released at collect, so an overturn slashes the creator
  bond like a call. A void keeps the exposure until its refund window ends. `void_stale` voids an OPEN market
  with no verdict account at all `MARKET_STALE_SECS` after its end (permissionless); a market with any verdict
  resolves through `resolve` (`VerdictInFlight`).
- Item 4, er feature: `open_dispute` on a Call subject sizes the stake from the raw Call (yes_pool + no_pool at
  offsets 169/177) when that beats the recorded pot, for a Call owned by onair_calls or by the delegation
  program, so a delegated call stays disputable (`PotNotRecorded` only when both are 0).
- Item 5, panels: a review or dispute decides only with a majority of all seats, not of cast votes. A review
  without one becomes VOID PROVISIONAL (still disputable; a re-draw was rejected because a silent minority could
  stall it forever); a dispute without one leaves the verdict standing (UPHELD).
- Item 6: verdicts on non-house calls wait for `watch_ends_at` (raw offset 105; house calls still `lock_at`), in
  onair_proof `subject_gate` and in the calls `settle_call` backstop.

Client impact: pass the new accounts to `deposit_liquidity` / `collect_liquidity`; the house (and any market
creator) needs a bond covering market liquidity; add a refund UI (`refund_void`) for void markets and decode
`void_at`/`VoidRefunded`; perps keepers poke every 5 s and stop at the cut; creator-call verdict writers wait
for the watch end.

## Changes in wave 1h
Sixth round of security fixes. IDL changes are in onair_perps and onair_proof (onair_calls copies `Dispute`);
onair_markets changed doc text only.

onair_perps IDL and account changes:
- `PerpMarket._pad: [u8; 8]` is now `oi_cap: u64` (same offset and size; no migration). It is set at
  `create_market` to OI_CAP_BPS (1%) of the pm-AMM depth at the cut, `(l_zero >> 48) * isqrt(end_ts - cut_ts)`.
- `settle_outcome.verdict` is now optional (pass the program id for None): a market voided with no verdict
  account (onair_markets `void_stale`) settles without one.
- Errors appended: `MarkLagging` 6031, `OpenInterestCap` 6032. `BadCut` (6005) message changed.
- Public constants (not in the IDL): `MIN_CUT_GAP_SECS` 300, `CUT_GAP_DIVISOR` 4, `CUT_TWAP_SECS` 120,
  `CUT_GRACE_SECS` 300 (P2-07; was 3,600), `CUT_MIN_PARTIAL_SECS` 60, `PER_MARKET_DRAW_BPS` 2,500 (P2-05), `OI_CAP_BPS` 100; helpers `latest_cut(now, end_ts)`, `oi_cap_for`, `oi_fits`.

onair_proof IDL and account changes:
- `Dispute` appends `market_subject: bool` (+1 byte, INIT_SPACE grows). Disputes are short-lived; open ones from
  before this wave are not migrated (devnet).

Behaviour:
- Item 1, void drain: `collect_liquidity` on a void market resolves pm-AMM to the side the escrow holds in
  excess (on a tie, the larger supply) and claims it for the escrow before the stage goes back to the Oracle.
  Every escrow token then pays at least the 0.5 it cost, so the Oracle gets back at least half a unit per LP
  token it held at the void, whatever order holders refund, swap or collect in. Late holders who skipped the
  7-day refund window and hold the other side get 0; late holders of the winning side get 1.
- Item 2, cut mark: `create_market` needs `cut_ts <= latest_cut(now, end_ts)` = end minus max(300 s, a quarter of
  the time left). pm-AMM depth scales with sqrt(time left), so a 300 s gap keeps at least about 17x the depth
  of the old 1 s gap, and the quarter rule keeps at least half the depth of the creation time for long markets.
  Each sample is clamped to 10 points of the anchor (the mark one 15 s window earlier), not of the previous
  sample, so pokes in quick succession cannot walk it; `open` and `close` refuse with `MarkLagging` while the
  newest spot is a full step from its anchor. `settle_cut` averages the 120 s before the cut. `open` refuses
  with `OpenInterestCap` when a side's notional, valued at that side's price, passes 2 x `oi_cap` x price.
  The reviewer's attack (push, hold, sell after the cut) now loses at every push size (test
  `perp_cut_walk_attack_loses_money`: from -2.6 at 100 pushed to -1,063 at 10,000).
- Item 3, terminal states: `settle_cut` takes a partial-weight average once `CUT_GRACE_SECS` have passed after
  the cut (before that it still needs fresh pokes and a full 120 s, `StaleMark`); `settle_outcome` with no
  verdict latches VOID when the MarketLink is VOID (or collected after a void), returning collateral and the
  reserve. Every perp reaches CUT, a verdict outcome or VOID.
- Item 4: an overturned market verdict pays the whole slash to the disputer (bond back plus slash), since
  nothing pays a market's wronged side from the core dispute pool. Calls are unchanged (bond.min(slash), the
  rest claimed by the wronged side).
- Item 5: `lapse_review` already closed its snapshot to the payer; now tested to return the rent.
- Item 6, silent seats: after item 1 a VOID no longer drains the Oracle, and forcing VOID through silence needs
  3 of 5 seats, a majority that could decide the outcome outright. Not exploitable beyond that; unchanged.

Client impact: perps keepers poke every 5 s for at least the 120 s before the cut (a full-weight mark needs it)
and retry `open`/`close` after `MarkLagging`; perp creators pick `cut_ts <= latest_cut`; show `oi_cap` and
remaining room per side; pass `verdict` as None to `settle_outcome` for a void with no verdict; decode
`Dispute.market_subject`; tell market holders a void pays only through the refund window (late losers get 0).

## Zero-residual round, package P2 (quorum_vaults, onair_perps, onair_markets)

Layouts only grew at the end (re-initialise devnet accounts of the three programs: `Vault`, `Allowance` and
`MarketLink` are longer; `PerpMarket` is unchanged).

- quorum_vaults (P2-01, P2-02): `Allowance.exit_haircut_bps` (default 1,000, max 5,000; SetAllowance proposal's
  `adjust` sets it, 0 keeps it) and `Vault.exit_discount`, `nav_anchor`, `nav_anchor_at`. Withdrawals
  (`request_withdraw` cap and `process_withdrawals`) price lent funds at `1 - haircut`; deposits stay at par. A
  withdrawal that would leave free funds under 20% of NAV (`MIN_FREE_BPS`) stays queued. A quorum `MarkNav` is
  spaced 300 s (`MarkTooSoon`) and moves NAV at most 25% of base NAV (`MarkTooLarge`); after any mark-down deposits
  pay max(NAV, pre-mark NAV) for 24 h; while a withdrawal is queued a solo mark may raise NAV 0.5% of base per
  drift window. `set_allowance`: `vault` is now writable. `AllowanceSet` event: `exit_haircut_bps` appended.
- onair_perps (P2-03, P2-05, P2-07): new instruction `close_with_limit(min_payout: u64)` on the `Exit` accounts
  (`Slippage` when the payout is lower); `open` refuses `MarketDrawCap` (appended error) past 25% of the Tempo
  allowance's `max_outstanding` as the market's reserve; `CUT_GRACE_SECS` 300 and a post-grace `settle_cut`
  needs at least `CUT_MIN_PARTIAL_SECS` (60 s) of weight.
- onair_markets (P2-04, P2-06, P2-08, P2-09): `deposit_liquidity`'s first account (still named `admin`) may be the
  market's creator wallet or the Onair admin (`NotFunder` otherwise); a creator funder is capped at
  `max_creator_seed(mode)` per market (`SeedOverCap`); a new trailing optional account `payer_token` pays the
  seed-skew fee `skew_fee(seed, seed_price_bps)` on the first deposit of a non-house creator's market (`SkewFeeMissing`
  when due and absent; it sits in the stage and returns to the Oracle vault at collection). `MIN_SEED` is one
  whole unit (`min_seed(mode)`). `MarketLink` appends `seed_price_bps`, `void_yes`, `void_no` (the void winner is
  the side with more counted escrow tokens, so a donation cannot tilt it); `RefundVoid.link` is writable.

### Final round 3 (judge: house void, dispute budget, caps, veto, DAMM bind, quorum mark, tag, market bound, grace)
- onair_calls (R3-1) `settle_call`: a house verdict whose VOID the dispute system made of the operator's YES / NO verdict
  (`lapse_dispute`, or a panel majority for VOID; FINAL or OVERTURNED, outcome VOID, original outcome YES or NO) voids the call
  with reason VERDICT, no slash and no void-rate record. Only a missing / unusable / wrong-grade-round-window verdict is
  still a NO_REVEAL. (R3-2) `sweep_dispute_remainder` forfeits the whole budget of a verdict overturned BEFORE the call
  settled (the call settles on the corrected outcome, so no claim applies); `close_call` waits for it.
- onair_calls (R3-3): a house no-reveal void (settle_call or the stale void_forward) on a call with a Sentinel seed also
  slashes the seed block (2 x seed_each, clamped to the bond, after the players' share) and pays it into the escrow, booked
  to the Sentinel vault as a gain with the seed's repayment (the escrow and Sentinel accounts are already required then).
  `HouseVoidPenalized` appends `seed_bonus`; `void_penalty` stays the players' part. A crony group holding the whole players'
  pool therefore loses the seed block by withholding, more than it could win from the seed.
- onair_calls (R3-7): the top 20% of a call's player cap (house: `house_call_cap_bps`; Real: the pot cap) is an entry
  reserve: a stake that reaches into it is accepted only while the wallet's whole position stays within 2% of the cap.
  (R3-10) the reveal grace minimum is 120 s (was 30).
- onair_proof (R3-8): `update_extra_params` never replaces a non-zero cluster tag (`ClusterTagLive`); an all-zero
  `cluster_tag` argument keeps the current one. (R3-9) `set_market_verdict_secs(secs)` (admin, same accounts as
  `update_params`): the latest time after a market's end a non-VOID verdict may be written (0 = default 3 h, min 1 h, at most
  `EXIT_DELAY - dispute_window - 15 min`); `update_params` honours it; `ProofConfig.market_verdict_secs` appended.
- quorum_vaults (R3-4): the quorum MarkNav window cap is measured from a reference that catches up with `nav_adjust` by
  25% of base NAV per 24 h, linearly (no fixed window that restarts). Same fields, no layout change.
- onair_coins (R3-5): `veto_vote` also takes a stake while the vote is still open (counts twice; decided at `execute_vote`,
  which then ends the vote VETOED); a stake after the vote passed counts once. `Vote.veto_early` appended. (R3-6)
  `bind_damm_vault` is permissionless and binds only the base vault of the DAMM v2 pool derived from the coin's DBC config
  (`migration_option` 1, `migration_fee_option` -> `DAMM_V2_MIGRATION_CONFIGS`) and mints; its accounts are now
  `coin, dbc_config, damm_vault, damm_pool_authority, signer` (no `config`).

## Testing
- Pure math: unit and proptest tests in `crates/onair_math` (`cargo test -p onair-math`).
- Programs: LiteSVM tests in `tests/litesvm/tests/<program>.rs`, loading `target/deploy/*.so`
  (build first). Warp the clock for windows. Run: `cargo test -p onair-litesvm-tests --test <program>`.
- Invariants (plan "Devnet testing strategy"): payouts never exceed the pool; ride cash-outs never exceed the
  index; vault free + reserved + collateral covers every position; no call after lock; excluded wallets rejected.


### Final integration pass 2 (fin-r3 merged, wiring, last items)

- onair_coins `bind_damm_vault`: SDK `actions.coins.bindDammVaultIx(read, {signer, coin, dammVault})` reads the coin's `dbcConfig`; the keeper (`services/indexer/src/keeper/damm.ts`)
  derives with the same table (`DAMM_V2_MIGRATION_CONFIGS[migration_fee_option]`) and passes `dbc_config`; `DAMM_V2_CONFIGS` no longer exists.
- Keeper: OPEN dispute panels are drawn first in every pass; `lapse_dispute` only on the program's `NotEnoughResolvers`.
- House bundle: `bind.attestHead {seq, h}` (the AI gateway's decision-log head at the bind tick) is part of the open anchor's preimage (`openAnchorCommitment(openMsg, bindDigest, call, attestHead)`),
  attestations carry `log {seq, prev, h}`; `verify()` checks both (HOUSE_FEED.md). `scripts/verify-window.mjs` verifies a window offline.
- Studio perp template: the creator lists the perp itself (`admin.createCreatorPerpMarketIx`); `launchMarket({perp: {sym}})` refuses before any transaction when it cannot be listed.
- Pack key message v2 (v3 since off-chain round 2, SIGNED_MESSAGES.md section 9); `GET /v1/pack-backups/:commitment` needs the owner's indexer session.
- `scripts/chain/devnet-preflight.mjs` (step of devnet-bootstrap): the DAMM v2 migration config accounts exist on the cluster with the content DBC checks.
- devnet-bootstrap sets `set_market_verdict_secs(3 h)`; the web shows a veto on an open spend vote (counts double) and sizes the stake by phase.

### Final round 4 and off-chain round 2 (fin-r4, fin-off2, wiring)

Programs (fin-r4; `idls/` and the SDK `generated/` clients are regenerated, `sync-chain-codec --check` is clean):
- onair_calls (NF-A) `settle_call`: a house verdict whose dispute LAPSED (FINAL, outcome VOID, original outcome YES or NO) is replaced by its original outcome, goes through
  `house_verdict_check` (Grade R, drand round, window hash / creator / kind / committed_at) and `apply_outcome`, and settles YES / NO (SETTLED). Only a panel-decided VOID (OVERTURNED) voids
  without a slash. A lapse over a verdict that fails the house checks stays a NO_REVEAL slash. No instruction or account change. (NF-D) `slash_house_withhold`: a call with no Sentinel seed takes the
  bonus against a virtual seed equal to the players' stake (min(2 x seed, players) with seed = players), players first, clamped to the bond; it stays in the onair_core dispute pool. Seeded calls are unchanged.
  `HouseVoidPenalized.seed_bonus` reports the bonus in both cases; `void_penalty` stays the players' part.
- onair_coins (NF-B) `veto_vote`: a stake counts double only when made at least `ANTI_SNIPE_SECS` (300 s) before `ends_at`; one in the last window counts once (`veto_staked` only) and, like early
  stakes, acts at `execute_vote` (which now cancels on `veto_staked > 0 && veto_cancels`). (NF-G) `Vote` appends `last_vetoer: Pubkey` (+32 bytes), set on every veto stake; `VoteVetoed.vetoer` at
  `execute_vote` is that vetoer (it was the default key). New instruction (NF-C) `bind_damm_vault_from_pool()`: accounts `coin (mut), damm_config, damm_pool, damm_vault, damm_pool_authority, signer`;
  permissionless, idempotent, never re-points a bound coin (DAMM_MIGRATION.md). New errors at the end of the enum: `DammPoolNotMigrated`, `DammVaultBound`.
- onair_markets (NF-E): `MarketLink` appends `is_house: bool` (+1 byte after `creator_deposits`), set at `create_market` from the creator's core account.
- onair_perps (NF-E, NF-F): `create_market` on the creator path overwrites `args.is_house` with `link.is_house` (a house operator's own funded market is a house perp with the freeze guard; passing
  `is_house = true` is still `CreatorPerpTerms`) and `sym` with the first 16 bytes of the pm-AMM market name (admin keeps free text). New admin instruction `delist_market()`: accounts `admin (signer, mut,
  == core config admin), core_config, perp_market (mut, closed to rent_to), market_link, escrow (mut), grantee_auth, rent_to (mut, == market_link.creator), token_program`; it closes a perp that was never
  traded (`next_position_id` 0, no collateral, reserve, fees or open interest, not settled, empty escrow) and its escrow, so a squatted slot can be relisted. New event `PerpMarketDelisted {perp,
  market_link}`, new error `PerpInUse` (end of the enum).
- onair_proof: no change (a comment).

SDK and tooling for them:
- `actions.coins.bindDammVaultFromPoolIx`, `admin.delistPerpMarketIx({ admin, marketLink, marketCreator })` (the operator tooling is the SDK `admin.*` namespace; no screen exists for it, so none was added),
  `damm.bindMigratedDammVaultIx` returns the fallback instruction when the migrated config is not the table entry. `ERROR_COPY` has the friendly copy for `DammPoolNotMigrated`, `DammVaultBound`, `PerpInUse`.
- Keeper (`services/indexer/src/keeper/damm.ts`, `keeper.ts`): the same split. Table path (`bind_damm_vault`, `dbc_config`) when the pool derives from `DAMM_V2_MIGRATION_CONFIGS`; otherwise the DAMM
  config is the account of the DBC `migration_damm_v2` transaction that derives exactly the migrated pool, and the keeper sends `bind_damm_vault_from_pool` (the program re-verifies everything). A pool
  under neither is never bound.
- Indexer: events are stored by name as decoded from the IDL, so `PerpMarketDelisted` and `VoteVetoed` (with the real `vetoer`) need no mapping; a delisted perp's account disappears from `/v1/perps`
  like any closed account. The web shows `lastVetoer` on a vote (`CoinVoteView.lastVetoer`), and its veto hint says a stake in the vote's last 5 minutes counts once (`vetoDoubles`).

Off-chain (fin-off2):
- proof-worker: `GET /studio/config` adds `payer`, `callFeeLamports`, `minBondLamports`; new `POST /studio/credit` (signed `add_credit {feeTx}`, SIGNED_MESSAGES.md section 11); `open_call` can answer
  `credit_required`. Env: `PROOF_PAYER_MIN_BOND_LAMPORTS` (default 0.1 SOL; 0 = everyone covered, for a localnet) and `PROOF_PAYER_WALLET_SHARE` (default 0.2) added;
  `PROOF_PAYER_OPEN_SHARE`, `PROOF_PAYER_FIRST_CALLS`, `PROOF_PAYER_GUARANTEE_SHARE` removed (PROOF_WORKER.md).
- web: `VITE_PACK_APP_ID` (default `onair`, never change after launch) and `VITE_PACK_ORIGINS` (comma separated origins old v2 packs were sealed on); `ShowService.recoverIssues / frameFees / payFrameFees`;
  `StudioPort.sendLamports`; `verify()` result `seedPinned`. The follows session starts on an explicit Connect click for a wallet that would pop up a prompt, the token is kept for the tab in sessionStorage.
- house-sim: `PackSeed.call?`, `resolvePackSeed()`, `verify()` result `pinnedExceptSeed`, archive helpers `authenticateMemoTx / checkDayMemoChain / houseSignedOutcome`.
- indexer keeper: `KeeperOptions.alert`, `DISPUTE_STATUS_OFFSET` (open disputes only), seed-claim retries back off 30 s doubling to 1 h and alert after 6 failures; `verifiedFeed(..., openedAtS)` drops a
  feed value older than the call's `opened_at` (5 s slack); the relay requires the score event to follow the call's own event. WS follows pushes end with their session.
- `scripts/verify-window.mjs`: `--keeper`, authenticated `--memo-tx`, `--allow-unauthenticated-memo`; `scripts/ci/wait-devnet-chain.sh` orders runs by run id and fails closed.
- Program ids are rotated to `devnet/pubkeys.json` (`node scripts/chain/rotate-ids.mjs --check` must exit 0; DEVNET.md / devnet/README.md).


## Judge R5 fixes (ZR5)

- **onair_perps `delist_market`** gains three accounts at the end: `dust_to` (mut, token account of the escrow's mint: the admin's; whatever sits in the escrow is swept there before the escrow closes, so dust cannot block a delist), `delist_marker` (mut PDA `[b"delisted", market_link]`, created here, 1 byte, owner onair_perps) and `system_program`. Real position state (`next_position_id`, positions, collateral, reserve, fees, open interest, settle kind) still refuses (`PerpInUse`). New errors at the end of the enum: `RelistLocked`, `BadSweepAccount`. `PerpMarketDelisted` gains `swept: u64`.
- **onair_perps `create_market`** gains `delist_marker` (PDA `[b"delisted", market_link]`, read-only) as its last account. A creator listing needs it empty (`RelistLocked` after an admin delist); the admin ignores it. SDK: `pda.perps.delistMarker`, `admin.delistPerpMarketIx({ ..., mode?, dustTo? })` (default `dustTo` = the admin's token account of the mode's mint; it must exist).
- **onair_calls `Call.retained_forfeit: u64`** (appended): the seed bonus an unseeded house no-reveal void keeps in the onair_core dispute pool. `sweep_dispute_remainder` forfeits it with the void penalty remainder (so `sweep_dispute_pool` can take it) and `close_call` waits for that sweep (`remainder_pending`).
- **Gateway attestation v2** (`ONAIR/HOUSE/ATTEST/v2`): the signed message now also covers sha256(game so far), the decision mode and the log record (seq, prev, h). `SignedAttestation` gains `historyHash`, `mode`, `log` (signed, no longer optional). house-sim: `historyHashOf`, `attestDecisionKey`, `attestRecordHash`; `verify()` recomputes the record hash from the replayed game and chains records to the committed head.
- **Archive digest verification**: `authenticateDigestRows`, `scanKeeperHistory`; `checkDayMemoChain(digests: AuthDigest[], ...)` (authenticated digests; an identical re-post counts once). house-runner `ArchiveDigestPoster` takes `findMemo`.
- **proof-worker**: `PayerBudget.charge(wallet, tier, bond?)` returns the bucket that paid; `addCredit(wallet, lamports, feeTx, blockTime)`; ledger keeps fee signatures by on-chain age (30 days); `PROOF_PAYER_BOND_MULTIPLE` (default 0.5); `StudioWorker.hasCall`.
- **house-sim seedpin**: `resolvePackSeed` takes `readIndex`; `callNeverLocked`; `MAX_SEED_GAP` is 12. `CallView.voidReason` (web port).
