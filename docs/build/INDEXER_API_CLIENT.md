> Client-side expectations written by the src/data/solana build. The served API is docs/build/INDEXER_API.md; wave 3 aligns the two.

# Indexer REST API (read side for the app)

The app's Solana data layer (`src/data/solana`, `VITE_DATA=solana`) reads from this API at `VITE_INDEXER_URL`.
Writes never go through the indexer: the browser builds instructions with `@onair/sdk` and sends them over RPC.
Live updates come from RPC websocket `accountSubscribe` on the accounts below, not from the indexer.

With no `VITE_INDEXER_URL` the app falls back to `getProgramAccounts` and single-account reads through the
SDK `lister` / `reader` (same shapes, slower, no history or 30-day PnL), and loads the catalog from
`VITE_CATALOG_URL` (default `./catalog.json`).

## Conventions
- JSON, `GET` only, no auth. CORS open for the app origin.
- Addresses are base58 strings. Token amounts are **base units as decimal strings** (Play pts have 6 decimals,
  Real wSOL 9) with a `mode` of `"play"` or `"real"` next to them. Times are unix **seconds**.
- Enum values are the on-chain codes from `@onair/sdk` constants (`CALL_PHASE`, `OUTCOME`, `VERDICT_STATUS`,
  `GRADE`, `DISPUTE_STATUS`, `SIDE`, `PERP_SIDE`). `outcome` 0 = none, 1 = YES, 2 = NO, 3 = void.
- Lists take `?limit=` (default 50, max 200) and `?before=` (cursor from the last item's `cursor`).
- Errors: HTTP status plus `{ "error": "message" }`. Unknown account: 404.

## Catalog
`GET /v1/catalog` maps the app's ids to on-chain accounts, one per mode where the thing exists in that mode.
```json
{ "cluster": "devnet",
  "streams": [{ "id": "botball", "play": "<Stream>", "real": "<Stream>" }],
  "markets": [{ "id": "m1", "play": "<MarketLink>", "real": "<MarketLink>" }],
  "perps":   [{ "sym": "BOTS-SWEEP", "play": "<PerpMarket>", "real": "<PerpMarket>" }],
  "coins":   [{ "sym": "NOVA", "play": "<base mint>", "real": "<base mint>" }],
  "vaults":  [{ "id": "tempo", "kind": 2 }] }
```
Display data (titles, posters, perks) stays in the app for now. The static `catalog.json` has the same shape.

## Calls and rides
| Route | Response |
|---|---|
| `GET /v1/streams/:stream/calls` | newest first: `{ address, index, phase, outcome, question, questionHash, openedAt, lockAt, watchStartsAt, watchEndsAt, drandRound, yesPool, noPool, ride, mode, settledAt }` |
| `GET /v1/streams/:stream/rides/current` | `{ address, id, status, surviveSide, question, index, rungs, riders, balance, rungCall, history: [{ rung, call, survived, step }] }` or 404 |
| `GET /v1/questions/:questionHash` | `{ text }` (hex sha256; the question text travels off chain) |

`question` is the text whose sha256 is `questionHash`, when the runner or host published it; else `null`.
`step` is the ride index multiplier for that rung as a decimal string (e.g. `"1.874"`).

## Wallets
| Route | Response |
|---|---|
| `GET /v1/wallets/:owner` | `{ balances: { play, real }, eligible, pnl30: { play, real } }` (internal `onair_calls` Wallet balances; `eligible` = holds the eligibility pass) |
| `GET /v1/wallets/:owner/positions?mode=` | newest first, one list across products (below) |

Position item: `{ id, kind, mode, status, at, tx, ... }` with `kind`:
- `call`: `call, stream, side, amount, payout, claimed` (`status` open, won, lost, closed for void refund)
- `ride`: `ride, stream, stake, shares, entryIndex, cashedOut, payout, rungs`
- `perp`: `position, market, sym, side, leverage, collateral, notional, entry, koYes, maxGain, closedPnl` (`entry`/`koYes` in YES ppm)
- `market`: `link, side, shares, cost, proceeds`
- `coin`: `mint, sym, amount, cost`
- `vault`: `vault, kind, shares, deposited`

`id` is the account address (call/ride/perp) or `link:side` / `mint` / `vault`. `tx` is the opening signature.

## Markets, perps, coins, vaults
| Route | Response |
|---|---|
| `GET /v1/markets` | `{ link, pmMarket, stream, mode, kind, status, outcome, yesPriceBps, volume, endTs }` |
| `GET /v1/perps` | `{ address, sym, mode, mark, change24h, oiLong, oiShort, borrowBpsHour, moment, settled }` (`mark` YES ppm) |
| `GET /v1/perps/:address/marks?from=` | `[{ time, value }]` (`value` YES ppm, one per mark update) |
| `GET /v1/coins` | `{ mint, sym, mode, supply, holders, change24h, graduated, topHolders: [{ owner, amount }] }` |
| `GET /v1/vaults` | `{ address, kind, mode, tvl, navChange30d, drawdown, agents, quorum: [m, n], series: [nav] }` |
| `GET /v1/vaults/log` | `{ id, vault, agent, text, signed: [m, n], tx, at }` newest first |

## Proof, resolvers, disputes
| Route | Response |
|---|---|
| `GET /v1/proofs/:subject` | `{ subject, grade, status, outcome, confidenceBps, modelsAgree, evidenceRoot, frameRoot, frameCount, drandRound, settledAt, disputeEndsAt, slot, tx, feedSig, panel: [{ wallet, vote, stake }] }` |
| `GET /v1/resolvers` | `{ wallet, stake, votesCorrect, votesWrong, votesMissed, joinedAt, onPanel }` |
| `GET /v1/disputes` | `{ address, subject, call, question, disputer, bond, mode, status, openedAt, endsAt, votes: { uphold, reject }, panel }` |

`subject` is the call address. Hex fields (`evidenceRoot`, `frameRoot`) are lower-case, 64 chars.
