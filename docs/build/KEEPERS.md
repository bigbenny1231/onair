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

## One pass

Every decision is made from fresh chain reads in that pass, in this order:

| Area | Condition | Instruction |
|---|---|---|
| calls | OPEN and now >= lock_at | `lock_call`, then the same pass carries on to settlement |
| calls | LOCKED, usable verdict (PROVISIONAL, FINAL or OVERTURNED with an outcome) and the watch window over, or a VOID verdict | `settle_call` |
| calls | LOCKED house call, no verdict account, now > reveal_deadline | `settle_call` (voids with NO_REVEAL) |
| calls | LOCKED creator call, no verdict account, now > max(watch end, reveal deadline) + 900 s | `void_forward` (STALE) |
| calls | SETTLED, verdict PROVISIONAL with pot 0, pools non-empty | `record_call_pot` (open_dispute needs the pot) |
| verdicts | PROVISIONAL and now >= dispute_ends_at (10 minute window) | `finalize` |
| verdicts | PENDING grade M (review) or DISPUTED (dispute), panel slot passed, no panel yet | `draw_panel` |
| verdicts | that draw refused with SlotHashUnavailable (slot older than SlotHashes' 512) | `recommit_panel_slot` |
| panels | not tallied, every seat voted or closes_at passed | `tally_panel` (review) or `rule_dispute` (dispute) |
| panels | tallied, seat not settled | `settle_seat` per seat |
| perps | market latched (settle_kind 1 cut, 2 or 3 outcome) | `settle_cut` / `settle_outcome` per position |
| perps | subject's verdict FINAL with an outcome | `settle_outcome` (perps latch only on FINAL) |
| perps | cut_ts passed | `settle_cut` |
| perps | mark crossed the position's knock-out | `knockout` |

The keeper never voids a call whose verdict account exists (void_forward refuses with
VerdictInFlight; the call settles from the verdict instead), and never voids a call before it is
stale. House calls with a verdict are settled by the house runner itself: it sends `reveal_window`
alone, then `[ed25519, settle_feed, settle_call]` in one transaction (measured 76,511 CU with the
compute budget instruction), so no stale or void path depends on the keeper there. Creator verdicts
come from the creator's feed or the AI verdict service; the keeper settles them on its next pass.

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
idempotent re-runs and concurrent finalization (see `test/e2e.validator.test.ts`).

## Not covered

- Market link resolution (`onair_markets` resolve) and coin votes (`execute_vote`): no keeper action yet.
- Perps mark updates (`poke_mark`) come from the perps feed, not the keeper.
- Panel draws need registered resolvers; the e2e test does not exercise them.
