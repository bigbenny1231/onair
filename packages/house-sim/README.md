# @onair/house-sim

Deterministic sims for Onair's house channels, the replay bundle format and a pure `verify(bundle)`.
Browser and Node safe (the `./node` entry adds the stockfish child-process transport).

- **Botball**: two teams of two robot cars on Rapier 2D (deterministic build), fixed 60 Hz tick, six tactic cards.
- **Engine Room**: chess.js plus single-thread stockfish.wasm at fixed node counts (`ucinewgame` before every search,
  so results repeat exactly). Off hours: Stockfish Deep (40k nodes) against Stockfish Quick (600 nodes); headline
  games use input players (LLM moves recorded as signed inputs, each attested once by the AI gateway's committed key; `verify()` checks the
  attestations and replays the rest. `result.trust` says `gateway-attested` only when the moves have an independent check (`result.attestCheck`: `rederived` by the committed local model
  through `opts.rederiveMove`, or `expected-key` = `opts.expectedAttestKey` from a source the operator does not control); a signature by a key only the operator named is `operator-trusted`.
  `pinned` needs `opts.expectedOpenAnchor` (and `opts.expectedPackSeedRound` for Higher or Lower) as well as the call fields). The headline schedule is part of the
  committed config and applied inside the sim at game boundaries (`chess/pairing.ts`).
- **Higher or Lower Live**: packs of questions committed as a Merkle root, each answer sealed with a salted hash and
  revealed at its verdict. A pack is derived from the committed public dataset (config part `hilo.dataset`) and a drand beacon
  (`hilo/dataset.ts`), not authored by the operator; `verify()` re-derives it.

Byte layouts, entropy, the drand rule and the bundle format: `docs/build/HOUSE_FEED.md`.

```
npm install
npm test            # vitest: replay, determinism, protocol, browser bundle
npm run typecheck
node scripts/calibrate.ts 300 100          # measure question base rates (WRITE=1 writes src/calibration.ts)
node scripts/verify-bundle.ts <bundle.json> [--feed-key <hex>] [--local-test-chain <seed>]
```

## Notes

- Question base rates are measured at the live cadence (`src/calibration.ts`); the protocol test keeps every
  committed question between 30% and 60%.
- Botball is tuned to a goal about every 31 to 32 s, not the 45 to 60 s in the plan: with 30 s windows, a 45 to 60 s
  goal rate puts "Goal in the next 30 s?" near 40% but drives the per-team "concedes" questions to about 20%, below
  the 30% floor. At about 32 s both kinds sit inside 30 to 60% (101: 57%, 102: 33%, 103: 35%).
- `LocalTestBeacon` is a BLS key with the drand scheme for tests and offline runs. It is clearly labelled, has its
  own chain hash and never verifies against quicknet; `verify()` accepts only quicknet unless told otherwise.
- The Playwright cross-check (same Botball hashes in headless Chromium as in Node) skips when no Chromium build is
  installed; the browser bundle check (no Node built-ins) always runs.
- Stockfish is GPL v3; see the repo `CREDITS.md`.
