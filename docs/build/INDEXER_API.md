# Indexer API

`services/indexer` follows the seven Onair programs (onair_core, onair_calls, onair_proof,
onair_markets, onair_perps, onair_coins, quorum_vaults) over RPC, decodes every event and account
from the Anchor IDLs in `idls/`, stores them in Postgres, and serves a read API in the front end's
contract shapes (`src/data/services/contracts.ts`, `src/data/types.ts`). Through Caddy it is at
`https://$ONAIR_DOMAIN/api/*` (the `/api` prefix is stripped); inside compose at `http://indexer:8080`.

All responses are JSON. Amounts are SOL-equivalent numbers: Play points are base units / 1e8
(1e6 per point, 100 points per SOL-equivalent), Real is lamports / 1e9. Times are unix
milliseconds unless a field says otherwise. Addresses are base58. Errors are
`{ "error": "<message>" }` with status 400 (bad parameter), 401, 404, 413 or 500.

## Ingestion and finality

- Accounts: `getProgramAccounts` per program on start, then `programSubscribe` per program. A row
  keeps the newest slot only; a closed account (or one that no longer decodes) is deleted. Every
  account type in the IDLs is stored, including onair_proof `DrawSnapshot` (the frozen registry a
  pending panel draws from; it exists from the panel slot's commit until draw_panel or a lapse closes it).
- Transactions: `getSignaturesForAddress` backfill from the stored cursor on start and after every
  websocket reconnect, then `logsSubscribe` per program. Each signature is fetched once, its Anchor
  events stored in order (`seq`), and a settle_feed's Ed25519 precompile signature stored with its
  subject (`feedSig`, `feedKey` on proofs).
- Commitment: everything is ingested at `confirmed`. A finality pass (every `INDEXER_FINALITY_MS`)
  marks transactions `finalized`, or, once the cluster has finalized past a transaction's slot
  without it, deletes it with its events and re-reads every account it touched. Events carry
  `status: "confirmed" | "finalized"`; clients that need settled history filter on `finalized`.
- Labels that are not on chain (titles, question text, handles, coin supply) come from
  `POST /v1/admin/meta`. Without them the views fall back to short addresses and defaults.

## REST

| Route | Response | Contract |
|---|---|---|
| `GET /healthz` | `{ ok, stored }` (transactions stored since start) | |
| `GET /v1/catalog` | `Catalog` (app ids to accounts, below) | app catalog |
| `GET /v1/questions/:hash` | `{ text }` for a question hash (64 lower-case hex), 404 when unpublished | question text |
| `GET /v1/badges/:addr?stream=` | `Badges` (below) | chat badges |
| `GET /v1/streams` | `Stream[]` | `StreamService.list` |
| `GET /v1/streams/:id` | `Stream` | `StreamService.get` |
| `GET /v1/streams/:id/call` | `LiveCall`, the stream's newest call | `CallService` current call |
| `GET /v1/streams/:id/calls?limit=50` | `LiveCall[]`, newest first (max 500) | call history |
| `GET /v1/streams/:id/creator-fees?since=<unix ms>` | `{ stream, since, mode, fee, feeBase, calls }`: creator_fee summed over the stream's CallSettled events since the time (default 30 days, at most a year back; `fee` SOL-equivalent, `feeBase` the raw u64 sum); 404 for a stream it does not know | Studio earnings |
| `GET /v1/streams/:id/ride` | `RideRound`, the stream's newest ride | `RideService` |
| `GET /v1/streams/:id/markets` | `SegmentMarket[]` | `StreamService.segmentMarkets` |
| `GET /v1/creators`, `/v1/creators/:id` | `Creator[]`, `Creator` | |
| `GET /v1/creators/:id/bridge-calls` | open calls on the creator's own streams: `{subject, streamId, mode, questionHash, question?, template?, params?, watchAt, watchEndsAt}[]` (the relay sends these to the Bridge) | |
| `GET /v1/calls/:id` | `LiveCall` | |
| `GET /v1/rides?stream=` | `RideRound[]` | |
| `GET /v1/markets?stream=` | `SegmentMarket[]` | `MarketService.list` |
| `GET /v1/perps` | `Perp[]` | `PerpService.list` |
| `GET /v1/coins` | `Coin[]` | `CoinService.list` |
| `GET /v1/vaults` | `Vault[]` | `VaultService.list` |
| `GET /v1/vaults/log?vault=&limit=100` | `VaultLogEntry[]` (max 1000) | vault agent log |
| `GET /v1/proofs/:callId` | `Proof` | `ProofService.get` |
| `GET /v1/resolvers` | `Resolver[]`, one row per Resolver account with its `address`, its pool (`mode`) and `stake` at that pool's scale | `ResolverService.list` |
| `GET /v1/disputes` | `Dispute[]` | `ResolverService.disputes` |
| `GET /v1/wallets/:addr` | `WalletState` without `eligible` | `WalletService` |
| `GET /v1/leaderboard?mode=play&days=30&limit=50` | `LeaderRow[]` | leaderboard |
| `GET /v1/events?program=&name=&signature=&sinceSlot=&limit=200` | `EventRow[]`, newest first (max 5000) | raw feed |
| `POST /v1/admin/meta` | `{ ok, count }` | operator labels |

### Shapes

`LiveCall`: `{ id, streamId, question, opensAt, closesAt, lockAt, watchAt, watchEndsAt, yesPool,
noPool, status, outcome?, voided?, result?, voidReason?, history, drandRound? }`. `status` follows the clock and the call
phase: `open` (before lock_at), `closed` (locked, before the watch window), `watch`, `resolving`
(watch over, no settlement yet), `resolved` (settled or voided). `outcome` is `"YES" | "NO"` once
settled; `voided: true` for a voided call. A call voided only because nobody called it (`void_reason`
NO_CALLERS 2) or nobody called the winning side (NO_WINNERS 3) still has a signed Verdict: its side is
`result` (`"YES" | "NO"`) with `voidReason` `"no_callers" | "no_winners"`, and `voided` stays true (every
stake was refunded). A true void (operator, stale, no reveal, a VOID verdict) has neither. `history`
holds the stream's last ten results, oldest first: settled outcomes and those verdict sides.

`Stream`: `{ id, title, creatorId, category, kind: "house" | "creator", renderer, video, poster,
vertical?, viewers, coin?, tagline, markets, segment, grade, bust?, mode: "play" | "real" }`.
`markets` counts open market links.

`Creator`: `{ id, name, handle, hue, verified, coin?, bond, exposure, exposureCap, house?, authority,
feedKey }`. `exposureCap` is bond times the core config's exposure cap. `authority` is the creator's
wallet and `feedKey` the Ed25519 key that signs its feed (base58); the app pins house replays to it.

`RideRound`: `{ id, streamId, question, rung, index, riders, survivePool, bustPool, phase:
"boarding" | "locked" | "watch" | "verdict" | "bust", history: [{ rung, step, survived, callId }],
nextStep, callId, status: "active" | "busted" | "ended" }`. `index` is the ride index (1.0 at start).

`SegmentMarket`: `{ id, streamId, question, yes, volume, closesIn, kind: "Segment" | "Stream" |
"Season", resolved, status: "open" | "resolved" | "void" | "collected", voided?, voidAt?, refundEndsAt?,
refunds?, refunded? }`. `yes` comes from meta while the market is open (the pm-AMM reserves are not
indexed), 1 or 0 once resolved, 0.5 when voided. Wave 1g: `voidAt` is `MarketLink.void_at` (ms);
`refundEndsAt` (ms) is 7 days after `max(end_ts, void_at)`, while each YES or NO token refunds 0.5;
`refunds` and `refunded` (SOL-equivalent) total the market's `VoidRefunded` events.

`Perp`: `{ sym, id, title, streamId, mark, change24h, oi, borrowPerHour, moment, series: [{ time,
value }], settled }`. `mark` and `series[].value` are cents (ppm / 10 000); `series[].time` is unix
seconds from `MarkPoked` events. Wave 1h adds `oiCap`, `oiLong`, `oiShort`, `sideCap: { long, short }`
and `room: { long, short }`, all in the market's units like `oi`. `oiCap` is 1% of the pool depth at the
cut; a side may carry up to 2 x oiCap x its price (YES for long, NO for short), so `room` is that cap
minus the side's open notional at the current mark (0 when full; opens past it are refused
`OpenInterestCap`). `twapSecs` is `PerpMarket.twap_window_secs` (the window the mark averages pm-AMM spot over; null when
unset), `markEverySecs` the median gap between the last 21 `MarkPoked` samples (null with fewer than three), and
`lastMarkAt` (ms) `PerpMarket.last_mark_ts` (null before the first mark).

`Coin`: `{ sym, mint, name, creatorId, hue, pitch, supply, maxSupply, holders, holdersSource?, holdersAt?,
change24h, changeBasis?, changeSince?, price?, priceAt?, perks, votes: [{ id, q, options, split, endsIn, spawnsMarket }],
fund?: { title, raised, goal, backers }, topHolders }`. Holders, top holders, price and change are read off the chain by the
coin-stats loop (`src/coin-stats.ts`, table `coin_stats` / `coin_prices`; `INDEXER_COIN_STATS_MS`, default 60 000, 0 = off;
`INDEXER_COIN_SAMPLE_SECS`, default 300):

- `holders`: wallets holding the coin, from the mint's token accounts (Show Coins are Token-2022: `getProgramAccounts` on the
  mint's owner program with a memcmp on the mint at offset 0; the classic Token program adds dataSize 165). An account counts
  when it is initialized or frozen with amount > 0 and its owner is an on-curve key; off-curve owners (program addresses: the
  DBC pool's base vault, the DAMM vault, the holder fund, vote escrows) are left out, and the pool's base vault and
  `Coin.damm_base_vault` are left out by address too. Tokens locked in a holder vote (`VoteLock`) or staked against a spend vote
  (`VetoStake`) are counted for the voter / vetoer. A wallet counts once. `holdersSource` is `"chain"` (this count) or `"meta"`
  (numbers an admin published, only when the chain has not been read); `holders: null` = unknown, `0` = nobody holds any.
  `topHolders`: the ten largest, `{ wallet, name, amount }` with `amount` in millions of tokens. A coin's holders are read again
  when its pool's sqrt price moved (a swap; the DBC program itself is not followed), on an onair_coins vote / veto event, and at
  least every 5 minutes, but never twice within 60 s, at most 10 mints a pass (longest unread first), and only with the pool and
  its config read; the scan fetches a 77-byte slice per account (owner, amount, state). A failing read backs off per mint
  (doubling from one pass up to 30 minutes). A count older than an hour is served as unknown (or the meta numbers).
  `INDEXER_COIN_STATS_MS` is 0 (off) or at least 5000.
- `price`: SOL-equivalent per whole token from the DBC pool's sqrt price, `(sqrtPrice / 2^64)^2 x 10^decimals / quotePerSol`
  (Play 1e8, Real 1e9: the app's `coinCurve.ts priceAtSqrt`); absent once the pool migrated.
- `change24h` (percent): `(price now - price then) / price then`. `changeBasis: "24h"` measures against the stored sample
  nearest to 24 h ago (within an hour); a coin younger than 24 h is measured since launch against the price at the pool
  config's `sqrt_start_price` (`changeBasis: "since_launch"`). `changeSince` (ms) is the reference time. `null` when the
  indexer has no sample that old, the current price is over 15 minutes old, or the pool migrated.

`Vault`: `{ id, kind, name, tagline, navChange30d, tvl, agents, quorum: [threshold, signers], risk,
drawdown, alloc: [[label, amount]], series, log: [[hh:mm:ss, text]], mode, paused }`. `kind` is the
on-chain vault kind (0 sentinel, 1 oracle, 2 tempo, 3 herald); `navChange30d` and `drawdown` are
fractions.
`VaultLogEntry`: `{ id, vault, agent, text, signed: [approvals, signers], tx, at }`.

`Proof`: `{ callId, question, outcome, confidence, grade: "F" | "R" | "M", steps: [{ key, label,
detail, state: "done" | "active" | "todo" }], frames, resolvers: [{ name, vote, stake }], feedSig?,
feedKey?, root: { kind: "checkpoint" | "frame", hash }, drandRound?, disputeEndsAt, slot, sig,
status: "pending" | "provisional" | "final" | "disputed" | "overturned", lapsed?, voided?, mode }`.
`lapsed: true` (and a verdict step detail saying which panel was never drawn) when a `VerdictLapsed`
event exists for the verdict; a lapsed review or (since wave 1e) a lapsed dispute is `final` with
outcome VOID. `voided: true` whenever the verdict's outcome is VOID (the subject refunds; `outcome`
stays a side for the contract type, so read `voided` first). Wave 1g: a review panel without a majority of all
its seats ends VOID PROVISIONAL, which is still disputable: `voidProvisional: true`, `status: "provisional"`, and
the verdict step says so. Since wave 1f no verdict exists for a call before its
lock (since wave 1g, a creator call before its watch end) or for a market before its end (the program refuses the write). The verdict is
found by its `subject` field, so the creator-seeded verdict PDA needs no derivation here.

`Resolver`: `{ name, wallet, tier, stake, accuracy, votes, house?, status: "panel" | "active" }`.

`Dispute`: `{ id, callId, question, bond, opener, status: "open" | "upheld" | "rejected", lapsed?, voided?, endsAt,
votes: { uphold, reject }, panel, marketSubject }`. `marketSubject` (wave 1h) is true when the dispute is
about a market's verdict rather than a call's; an overturned market verdict pays the whole slash to the
disputer. On chain a dispute that OVERTURNED the verdict shows as
`upheld` (the opener was right) and one where the verdict stood (UPHELD) as `rejected`. A LAPSED
dispute (no panel drawn within 6 h; since wave 1e the verdict becomes VOID, anything unpaid refunds, and
the bond goes back) has `lapsed: true, voided: true`; its status is `upheld` when the opener claimed VOID,
otherwise `rejected`.
Since wave 1f a dispute fewer than 3 resolvers could hear is refused when opened (no bond taken), so it
never appears here and the verdict keeps its normal path.

`WalletState`: `{ address, balance: { play, real }, positions: Position[], pnl30: { play, real } }`.
Positions cover calls (`kind: "call"`, status `open | pending | won | lost | closed`), rides and
perps (open positions and `PositionClosed` events), newest first.

`LeaderRow`: `{ rank, wallet, name, pnl, wins, calls, staked, winRate }`, from settled calls in the
window, Play and Real ranked separately.

`Catalog`: `{ streams: [{ id, play?, real? }], markets: [{ id, play?, real? }], perps: [{ sym, play?,
real? }], coins: [{ sym, play?, real? }], vaults: [{ id, kind }] }`. Each entry maps an app id to the
account (base mint for coins) in each mode where it exists. Streams and markets are named by the
`slug` in their meta, perps by their on-chain symbol, coins by the `sym` meta, vaults by kind.
Accounts with no name are left out.

`Badges`: `{ wallet, holder, coins: [{ mint, sym }], resolver, creator }`. `holder` is true when the
wallet holds the stream's Show Coin (any indexed Show Coin when no `stream` is given or the stream has
none); token holdings are read over RPC, the rest from indexed accounts. The relay uses it for chat
badges.

`EventRow`: `{ signature, seq, slot, block_time, status, program, name, data }`. `data` is the
decoded event with u64/i64 as decimal strings and byte arrays as hex. Indexed events include every
event in the IDLs, for example `CallOpened`, `CallPlaced`, `CallSettled`, `CallVoided`,
`VerdictSettled`, `AiVerdictPosted`, `DisputeOpened`, `PanelDrawn`, `PanelSlotCommitted`, `VerdictLapsed`,
`MarkPoked`, `PositionClosed` and the quorum_vaults proposal events.

### Admin meta

`POST /v1/admin/meta` with `Authorization: Bearer $INDEXER_ADMIN_TOKEN` (disabled when unset).
Body: one item `{ "kind", "id", "data" }` or `{ "items": [...] }`, at most 64 KB. `kind` is one of
`stream`, `creator`, `question`, `market`, `perp`, `coin`, `resolver`; `data` is merged into what is
stored. `question` items are keyed by the question hash (hex) and hold `{ text }`; coins by base
mint; resolvers by wallet; the rest by account address.

### Internal routes (bearer token, P5-10)

`Authorization: Bearer $INDEXER_INTERNAL_TOKEN` (24+ characters; unset = these routes answer 401 to everyone). They are
internal only: Caddy never proxies them (`/api/v1/admin*`, `/api/v1/vault-state`, `/api/v1/internal*`, and any request carrying
`compact`, `open=1` or `kind=` is answered 404 at the edge). The relay, agents and house send the token; `POST /v1/admin/meta` also
takes the older `INDEXER_ADMIN_TOKEN`. u64 values are decimal strings.

| Route | Answer |
|---|---|
| `GET /v1/vault-state` | `[{ address, kind, mode, free, reserved, outstanding, paused, totalLoss, totalGain, slot }]` (the vault agents' inputs; replaces a Vault getProgramAccounts scan) |
| `GET /v1/perps?compact=1` | `[{ market, tempoVault, reserved, openInterest, cap, settled, slot }]` |
| `GET /v1/markets?open=1` | `[{ link, mode, status, endTs, lpDeposited, lpReturned, stage, creator, slot }]` for open markets and any with liquidity still lent out |
| `GET /v1/events?kind=feed_checks&sinceSlot=&limit=` | Grade F `VerdictSettled` events as `{ subject, outcome, status, mode, evidenceRoot, settledAt, disputeEndsAt, creator, signature, slot, feed }`: the FeedChecker's scoreboard cross-check requests. `feed` is the creator's own signed scoreboard at verdict time `{ home, away, label, game, kind, seq, atMs, abandoned, message, signature, feedKey }` (parsed from the signed Bridge event and verified under the key that signed the on-chain settle) or `null` when none was recorded or it does not verify |
| `POST /v1/feed-values` | `{ subject, message, signature }` (event hex, Ed25519 hex): the relay records the latest score-bearing Bridge event before a settle. Internal token only (404 at the edge). First write wins. Answers `{ ok, stored, same }` |
| `GET /v1/events?kind=milestones` | Herald's milestone state: `{ coin, fund, milestoneId, approvedByVote, requested, released: false, creator, quoteMint }` for the next milestone of every funded, raising CreatorFund |
| `GET /v1/events?kind=fee_sweeps` | per coin `{ coin, baseMint, mode, pool, holderFund, holderFundIn, holderFundOut, accrued, baseFee, quoteFee }`; `accrued` (= `quoteFee`) is the DBC pool's partner quote fee read by RPC (null when the pool cannot be read) |

### Aggregate routes: abuse bounds (P5-19)

Every aggregate route (`catalog`, `streams`, `creators`, `markets`, `streams/:id/markets`, `rides`, `perps`, `coins`, `vaults`,
`resolvers`, `disputes`, `leaderboard`) answers from a 2 s cache with one shared computation per key, takes a token from the
caller's generous per-address reads bucket, and only a cache MISS takes one from the compute bucket. At most `scanConcurrency` (4)
aggregate computations run at once across all routes (more answer 503). A `stream` that is not in the indexed set is answered
(`[]`) from memory: no query and no cache entry, so random keys cost nothing and cannot evict hot entries (the cache is a segmented
LRU: a key hit twice is protected from one-shot keys).

### Pack backups (P5-07)

The browser stores a wallet-key-encrypted copy of a pack's answers so losing localStorage does not lose them. Only ciphertext is stored.

- `PUT /v1/pack-backups/:commitment` (`:commitment` = 64 lowercase hex, the `hash` of the pack's on-chain Commitment). Body
  `{ message, signature, ciphertext }`: `ciphertext` is base64, 1 to 8192 bytes; `message` is JSON
  `{ "domain": "onair-pack-backup-v1", "wallet", "commitment", "ciphertextSha256" (hex sha256 of the raw ciphertext), "ts" (unix s), "nonce" }`
  signed by the wallet (Ed25519, 64 bytes hex). `ts` must be within 300 s, newer than any stored backup, and later than the
  service start; the wallet must be the authority of the creator that committed that hash FIRST (a later copy of the hash by another
  creator is not the owner). Replace semantics. 20 per minute per address, 10 per wallet.
- `GET /v1/pack-backups/:commitment` returns `{ commitment, ciphertext, wallet, ts }` or 404 (ciphertext only; 120 per minute per address). It needs the storing wallet's session token (`Authorization: Bearer`, from `POST /v1/follows/session`): 401 without one, 403 for another wallet's session.

### Follows (P5-15)

- `POST /v1/follows` and `DELETE /v1/follows`: body `{ message, signature }`, `message` JSON
  `{ "domain": "onair-follow-v1", "wallet", "stream", "action": "follow" | "unfollow" (must match the method), "ts", "nonce" }`
  signed by `wallet` (same freshness and replay rules as `POST /v1/questions`; send a random `nonce` so two identical actions in
  one second are not taken for a replay). The stream must be indexed; at most 200 streams per wallet (409 past it).
- **Follows are private.** `POST /v1/follows/session` takes `{ message, signature }` with `message` JSON `{ domain: "onair-follows-session-v1", wallet, ts, nonce }`
  signed by the wallet (the same freshness and replay rules as the other signed messages) and answers `{ token, expiresAt }`: a random bearer token (kept as its sha256, in
  memory, so an indexer restart asks the wallet again), valid `INDEXER_FOLLOW_SESSION_TTL_S` (default 7200 s), at most 8 per wallet. `POST` / `DELETE /v1/follows` answer with a
  fresh `session` too (the wallet signed anyway). `GET /v1/follows/me` with `Authorization: Bearer <token>` returns `[{ stream, since }]` of THAT wallet (401 without a valid
  token, `Cache-Control: private, no-store`). `GET /v1/follows/:wallet` answers only with that wallet's own token. The WebSocket topic `follows:<wallet>` needs the token too:
  send `{ "subscribe": ["follows:<wallet>"], "token": "<token>" }`. `INDEXER_FOLLOWS_PUBLIC=true` makes the per-wallet list and the topic public again (the old behaviour).
  The web app reads with the token inside its existing UI: the signature of a follow / unfollow starts the session, a wallet that signs silently starts one itself, and a
  wallet that would show a popup is never asked just to read (it shows this device's own copy of the list).
- WebSocket topics: `live:<stream>` and `follows:<wallet>` push `{ "type": "live", "stream", "call", "at" }` when the stream opens a
  call after 10 minutes without one (`follows:<wallet>` for every stream that wallet follows).

## App client

The app's Solana data layer (`src/data/solana`, `VITE_DATA=solana`) reads this API at
`VITE_INDEXER_URL` through `src/data/solana/indexer.ts`, and builds and sends every write itself with
`@onair/sdk` over RPC. Without `VITE_INDEXER_URL` it reads single accounts through the SDK and loads
the catalog from `VITE_CATALOG_URL` (default `./catalog.json`, same shape as `Catalog`).

| Client method | Route | Used for |
|---|---|---|
| `catalog` | `/v1/catalog` | app ids to accounts |
| `calls`, `question` | `/v1/streams/:id/calls`, `/v1/questions/:hash` | call history, question text |
| `currentRide` | `/v1/streams/:id/ride` | Ride |
| `wallet`, `leaderboard` | `/v1/wallets/:addr`, `/v1/leaderboard` | Portfolio positions, 30-day pnl and rank |
| `markets`, `perps`, `coins`, `vaults`, `vaultLog` | same names under `/v1` | product views |
| `proof`, `resolvers`, `disputes` | `/v1/proofs/:callId`, `/v1/resolvers`, `/v1/disputes` | proof and resolver views |
| `creator`, `badges` | `/v1/creators/:id`, `/v1/badges/:addr` | house feed key, chat badges |

Live house frames and chat come from the relay (`services/relay`, `VITE_RELAY_URL`), not from here.

## WebSocket push

`GET /v1/ws` upgrades. Send `{"subscribe": ["call:<stream>", ...]}` (or `unsubscribe`); the server
answers `{"subscribed": [...]}` and then pushes `{"topic", "data"}` with the REST shapes. At most 64
topics per socket, messages up to 16 KB.

| Topic | Pushed | Data |
|---|---|---|
| `call:<stream>` | on any Call account change, and every second (status follows the clock) | `LiveCall` |
| `ride:<stream>` | on a RideRound change | `RideRound` |
| `events` | every stored event | `EventRow` |
| `vaultlog` | on any quorum_vaults event | last 20 `VaultLogEntry` |
| `disputes` | on a Dispute or Panel change | `Dispute[]` |
| `wallet:<addr>` | on any account change whose `owner` is the wallet | `WalletState` |
| `live:<stream>` | a stream opens a call after 10 minutes without one | `{ type: "live", stream, call, at }` |
| `follows:<addr>` | the same, for every stream the wallet follows | same |

Bursts are coalesced: one recompute per topic per 150 ms.

## Running

```
cd services/indexer
DATABASE_URL=postgres://... SOLANA_RPC_URL=http://127.0.0.1:8899 npm start   # migrates, ingests, serves
npm run migrate                                                              # migrations only
```

| Variable | Default | |
|---|---|---|
| `DATABASE_URL` | required | Postgres |
| `SOLANA_RPC_URL` | required | HTTP RPC |
| `SOLANA_WS_URL` | RPC URL with port + 1 | websocket subscriptions |
| `PORT`, `HOST` | 8790, 0.0.0.0 | compose sets 8080 |
| `INDEXER_ADMIN_TOKEN` | unset | enables `POST /v1/admin/meta` |
| `INDEXER_INTERNAL_TOKEN` | unset | bearer token of the internal routes (admin meta, the agents' compact views); 24+ characters |
| `INDEXER_CORS_ORIGIN` | `*` | |
| `ONAIR_PROGRAM_IDS` | ids in the IDLs | JSON map of program name to id |
| `INDEXER_BACKFILL_LIMIT` | 20000 | signatures per program per backfill, newest first |
| `INDEXER_FINALITY_MS` | 4000 | finality pass period |

Tables (`migrations/`): `txs`, `events` (cascade on tx delete), `accounts`, `cursors`,
`feed_sigs`, `offchain_meta`, `follows` (003), `schema_migrations`.

## Shared chain code

`services/indexer/src/chain/` holds the canonical IDL codec (`idl-codec.ts`), the generated IDL
module (`idls.ts`), the RPC client with PDA helpers (`onair-client.ts`) and the instruction
builders (`onair-ix.ts`, the one place that wires instruction accounts). `node
scripts/sync-chain-codec.mjs` regenerates `idls.ts` from `idls/*.json` and copies all four files to
`services/house-runner/src/chain` and `services/agents/src/chain`; `--check` fails on drift and runs
in the indexer unit tests. After an IDL change: rebuild the programs, run the sync script, adjust
`onair-ix.ts` if an instruction's accounts changed.
