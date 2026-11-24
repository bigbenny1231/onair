# @onair/sdk

Typed TypeScript clients for the seven Onair programs (Codama from `idls/`, on `@solana/kit` 8) and a small
hand-written layer that the app, the indexer and the services share. Browser-safe (no `node:` imports in `src/`).

```ts
import { Onair, actions, pda, toBase, parseEvents } from "@onair/sdk";

const onair = new Onair({ rpcUrl: "http://127.0.0.1:8899" });
const ix = await actions.calls.placeCallIx(onair.read, { owner: me.address, signer: me, stream, call, side: "YES", amount: toBase("play", 100) });
const { signature, events } = await onair.send([ix], me);   // events: decoded Anchor events from the logs
```

## Stable API
Everything below is the supported surface. Anything else (`callsClient`, `coreClient`, ... namespaces of
generated code) works but follows the IDLs and can change when they do.

| Area | Exports |
|---|---|
| Connection | `Onair` (`client`, `read`, `list`, `actions`, `send`, `now`, `exists`), `OnairClient`, `OnairTxError` (`code` = Anchor error name, `logs`), `txComputeUnits(logs)` |
| Constants | `PROGRAM_IDS`, `MODE`, `SIDE`, `CALL_PHASE`, `RIDE_STATUS`, `GRADE`, `GRADE_LETTER`, `OUTCOME`, `VERDICT_STATUS`, `PANEL_KIND`, `COMMIT_KIND`, `DISPUTE_STATUS` (incl. `LAPSED`), `LAPSE_SECS`, `VOID_REASON` (incl. `BAD_VERDICT`), `PERP_SIDE`, `VAULT_KIND`, `PTS_DECIMALS`, `SOL_DECIMALS`, `PTS_PER_SOL`, `NATIVE_MINT`, `TOKEN_PROGRAM`, `TOKEN_2022_PROGRAM` |
| PDAs | `pda.core.*`, `pda.calls.*`, `pda.proof.*`, `pda.vaults.*`, `pda.markets.*`, `pda.pmAmm.*`, `pda.perps.*`, `pda.coins.*`, `pda.dbc.*`, `pda.proof.snapshot(verdict)`, `pda.ata(owner, mint, tokenProgram?)`; `setProgramIds` for a redeploy |
| Reads | `reader(rpc)` single accounts (`call`, `stream`, `ride`, `position`, `wallet`, `verdict`, `frameRoot`, `perpMarket`, `perpPosition`, `marketLink`, `pmMarket`, `coin`, `vault`, ... null when missing); `lister(rpc)` getProgramAccounts listings (`callsOf(stream)`, `positionsOf(owner)`, `ridersOf(owner)`, `perpPositionsOf(owner)`, `resolvers()`, `disputes()`, ...); `decode.*` |
| User actions | `actions.calls`: `depositIxs`, `withdrawIx`, `placeCallIx`, `claimIx`, `joinRideIx`, `cashOutIx`, `createSessionIx`, `revokeSessionIx` · `actions.core`: `claimDailyIx`, `registerCreatorIx`, `postBondIxs`, `withdrawBondIx` · `actions.proof`: `openDisputeIxs(read, …)` (a call needs its pot recorded first; freezes a DrawSnapshot the disputer pays for), `stakeResolverIx`, `unstakeResolverIx`, `voteIx(read, …)`, `lapseReviewIx(read, verdict)`, `lapseDisputeIx(read, { verdict })` (anyone, after `LAPSE_SECS`) · `actions.trade`: `openPerpIxs`, `closePerpIx`, `pokeMarkIx`, `marketBuyIxs`, `marketSellIxs`, `coinBuyIxs`, `coinSellIxs` |
| Play / Real | `toBase(mode, amount)`, `fromBase`, `toSolEq` (Play pts / 100), `modeMint`, `modeTokenAccount`, `wrapSolIxs`, `unwrapSolIxs`, `ensureAtaIx` |
| Sessions | `planSession({ owner, nowSecs, ttlSecs, spendCap })` → `{ plan, ixs }`, `endSessionIxs`, `isLive` |
| Events | `parseEvents(logs)`, `decodeEvent(bytes)`, `findEvent(events, name)` |
| Math | `math.payout`, `math.feeSplit` (2% from the losing pool), `math.multiplier`, `math.rideShares` / `rideValue` / `applyStep`, `math.disputeBond` (exact bigint mirrors of `onair_math`) |
| Proof subjects | `verdictSubjectAccounts(read, subject, stream?)` and `withRemaining(ix, addrs)` (the trailing accounts settle_feed, reveal and post_ai_verdict need since wave 1e; a missing one fails WrongSubject, a wrong mode BadMode), `subjectCreator(read, subject)` (the Creator PDA that seeds Verdict / FrameRoot / Commitment: `stream.creator` for a call, `pda.core.creator(link.creator)` for a market or perp), `subjectProofPdas`; `pda.proof.verdict(creator, subject)`, `pda.proof.frames(creator, subject)`, `pda.proof.commit(creator, subject, kind)` |
| Wave 1f | `realOpenAccounts(mode)` (Real `open_call` / `create_market` carry the resolver registry PDA as a trailing account; `admin.openCallIx` and `admin.createMarketIx` add it for you, Play is unchanged), `realOpenReady(read)` → `{ ok, staked, needed }` (`REAL_MIN_RESOLVERS` = 6 staked resolvers, `TooFewResolvers` otherwise), `subjectReadyAt` / `assertSubjectReady` (verdicts wait for a call's `lock_at` or a market's `end_ts`: `SubjectNotReady`), `stakedResolvers`, `drawableResolvers` / `disputeHearable` (`MIN_PANEL` = 3; `openDisputeIxs` refuses with `NotEnoughResolvers` before sending, `preflight: false` to skip), `ERROR_COPY` / `friendlyError(code)` (the copy `OnairTxError.message` uses), `admin.updateReputationIx` |
| Wave 1g | Market liquidity counts against the market creator's core bond: `bondFor(exposure)` (125% at the default 80% cap), `bondCheck` / `creatorBondCheck(read, { creator, mode, amount })` → `{ ok, room, need, short }` and `bondShortMessage(check, who)` for plain copy (`ExposureCapExceeded` otherwise). `admin.depositLiquidityIx` / `collectLiquidityIx` take the market's `creator` (they add its Creator PDA, `pda.markets.callerAuth()` and `onair_core`), `admin.resolveMarketIx`, `admin.voidStaleIx` (an open market with no verdict 2 days after its end voids), `actions.trade.refundVoidIxs(read, { holder, link })` (each YES or NO token of a voided market refunds 0.5 collateral for 7 days from `max(end_ts, void_at)`; holder YES / NO accounts are passed only for the side handed in), `voidRefundState(link)`, `MARKET_STATUS`. `subjectReadyAt` now waits for a creator call's `watch_ends_at` (house calls keep `lock_at`) |
| Wave 1h | Perp cuts and open interest: `latestCut(now, endTs)` (end minus max(300 s, a quarter of the time left); a later `cutTs` to `admin.createPerpMarketIx` is `BadCut`) and `cutCheck`; `PerpMarket.oiCap` (was padding, 1% of the pool depth at the cut) with `sideCap` / `oiRoom(perp, yesPpm)` → cap, open notional and room per side (a side carries up to 2 × `oiCap` × its price). Friendly copy for `MarkLagging` (retry after a fresh poke) and `OpenInterestCap`. `settle_outcome`'s `verdict` is optional (a void with no verdict passes none), `Dispute.marketSubject` decodes. Constants `MIN_CUT_GAP_SECS`, `CUT_GAP_DIVISOR`, `CUT_TWAP_SECS`, `CUT_GRACE_SECS`, `OI_CAP_BPS`, `PPM` |
| Frames | `frameLeaf`, `frameMerkleRoot`, `frameProofShape`, `verifyFrameProof` (same rule as the proof worker and `onair_proof`) |
| Operators | `admin.*` (bootstrap, vaults and allowances, markets, perp markets, streams, open / lock / settle calls, rides; `settleCallIx` always passes the window PDA on house streams) and `settle.*` (`settleMessage`, `ed25519Ix`, `settleFeedIxs` (takes `read` or `stream`: wave 1e appends the subject and a call's Stream as trailing accounts), `finalizeIx(creator, subject)`, `postAiVerdictIx` (passes the DrawSnapshot only when the verdict goes PENDING), `drawPanelIx`, `recommitPanelSlotIx`, `lapseReviewIx`, `lapseDisputeIx`); `admin.createPerpMarketIx` takes `pmMarket` |

Amounts are base units as `bigint` (pts 6 decimals, wSOL 9). Modes are `"play" | "real"` or `0 | 1`.
Perp opens are refused (MarkWarmingUp) until the mark covers max(TWAP window, 15 s); bundle `pokeMarkIx`
in front of open and close. pm-AMM buys and sells can use close to 600k CU: send them with 1M.
Real-mode builders take `wrapLamports` to wrap SOL in the same transaction. Session keys sign only
`place_call`, `join_ride` and `cash_out`; everything else needs the owner.

`settle.ts` holds the proof settlement builders alone, so a new `onair_proof` IDL only touches that file and
`src/generated/proof` (run `npm run generate`).

## Tests
- `npm test` (in this folder): 40 unit tests, no validator (PDAs, event round trips incl. VerdictLapsed, units,
  math, the 123-byte settle message, the proof worker's Merkle vectors, the wave 1d proof builders' accounts, the
  wave 1f registry append, resolver counts, dispute preflight, subject ready times and error copy, and the wave 1g bond math, liquidity / refund / void_stale builders and
  VoidRefunded, and the wave 1h cut gap, open interest room, perps error copy and new account fields).
- `npm run test:e2e`: solana-test-validator in Docker (`solanafoundation/anchor:v1.0.2`) with every program
  from `target/deploy` at its real address. Bootstrap, creator + bond + stream, two opposite calls (one via a
  session key), Grade F settle, claims with the 2% fee from the losing pool, a call refused after lock, Ride
  join and cash out at the stepped index, Tempo and Oracle vaults, a pm-AMM market, a perp open and close, a
  market buy and sell, a perp open refused during the mark warmup; a PENDING Grade M verdict and a dispute each
  freezing a DrawSnapshot, draws refused NotEnoughResolvers (no resolvers), lapses refused LapseTooEarly, and
  wrong-mode verdicts refused when written (BadMode; WrongSubject without the Stream). Writes compute units per transaction to
  `target/sdk-e2e-cu.txt`.
  Wave 1f: verdicts refused before lock (SubjectNotReady) and for a missing subject (WrongSubject), a dispute
  with no resolvers refused before and on chain with no bond taken, a Real open refused TooFewResolvers until
  six resolvers stake (`test/resolvers.ts`), then a dispute snapshot of six and a drawn dispute panel.
  Wave 1g: a liquidity deposit refused until the creator posts a 125% Real bond, refund_void refused on an open
  market (NotResolved) and void_stale refused before 2 days (NotStale).
  Wave 1h: a perp cut too close to the market end refused (BadCut), the perp's open interest cap set at listing
  and the room per side after an open; the keeper pokes through the mark warmup.

## Regenerating
`npm run generate` rebuilds `src/generated/*` from `idls/*.json` (DBC is trimmed to `swap` and its two
accounts). PDA hints Anchor cannot express are derived by hand in `src/pda.ts`.
