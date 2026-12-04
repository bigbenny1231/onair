# @onair/house-runner

One Node 22 process that runs Botball, Engine Room and Higher or Lower Live on a fixed tick, opens a call per
window, fixes entropy with a drand quicknet round at lock mixed with a secret sealed at open, signs a checkpoint every
2 s with the house feed key, streams batched state over its own WebSocket and writes a replay bundle per window.

```
npm install
npm start                        # runner (node src/main.ts)
npm run watchdog                 # runner under the watchdog (restarts, resumes from the last committed window)
npm test                         # vitest: timing, commit/reveal, checkpoints, bundles verify, void, resume, AI fallback, feed, watchdog
npm run typecheck
```

Window cycle: open 20 s (the call opens on chain first and the drand round comes from the chain's `lock_at`), lock, drand round 2 to 5 s later, watch 30 s from a start tick fixed at open (the round's time + 3 s; no beacon in hand at that tick voids the window, it never slides), verdict 4 s.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `HOUSE_FEED_KEY_FILE` | (none) | 32-byte Ed25519 seed as hex, mode 0600, house box only. Without it an in-memory key is made per process (local runs; bundles then only verify against that run's key). |
| `DATA_DIR` | `./data` | bundles, state, private pack secrets, chain call log |
| `PORT`, `HOST` | `8787`, `0.0.0.0` | HTTP + WebSocket (`/feed`) |
| `PUBLIC_BASE_URL` | `http://localhost:PORT` | written into settle calls as the bundle URL |
| `BEACON_MODE` | `drand` | `local` uses the LOCAL TEST BEACON (not drand) for offline runs |
| `HOUSE_CLOCK` | `system` | `chain` times windows from the local validator's Clock sysvar instead of wall time. Only with `BEACON_MODE=local`, `CHAIN_ADAPTER=solana` and `SOLANA_RPC_URL`: a loaded solana-test-validator lags wall time by a second or two, which would make the runner and `lock_call` fix different beacon rounds and void every window. Used by `scripts/dev/fullstack.sh` |
| `DRAND_URLS` | api.drand.sh, drand.cloudflare.com, api2/api3.drand.sh | relays, tried in order; every round is BLS-verified |
| `AI_GATEWAY_URL`, `AI_GATEWAY_TOKEN` | (none) | AI coaches and headline chess via the gateway's `POST /v1/run` (`coach_pick`, `headline_chess`); without it coaches are scripted and chess is engine only |
| `AI_DEADLINE_MS` | `2000` | per-call deadline before the fallback |
| `COACH_MODEL`, `HEADLINE_WHITE_MODEL`, `HEADLINE_BLACK_MODEL` | `claude-haiku-5-5`, `claude-haiku-5-5`, `gemini-flash` | model names passed to the gateway |
| `ENGINE_HEADLINE_UTC` | `01:00` | daily headline game start (needs the gateway) |
| `HOUSE_CHANNELS` | `botball,engine-room,hilo` | which channels to run |
| `HEADLINE_WINDOWS` | `true` | `false` cuts calls on LLM headline games. On, a Play-mode stream always takes calls (labelled `operator-trusted`, or `gateway-attested` when the move check below is independent). The game airs live either way |
| `HEADLINE_REAL_STREAMS` | `off` | P4-01: whether Real-mode streams take calls on the headline game. A gateway signature by a key the operator named proves nothing against the operator, so it needs an independent check: `off` = Play-mode streams only (default); `rederivable` = the gateway's pinned local model plays (greedy, manifest digest committed in the config root) and anyone re-derives every move; `independent-key` = the attestation key is held by a signer the operator does not control (the web verifies against `expectedAttestKey`). The runner keeps its own witness of the gateway's decision log (`attest-witness.jsonl` in `DATA_DIR`) |
| `OPEN_TIMEOUT_MS` | `30000` | longest an open may take from bind to lock (at least 25000: the program locks 20 s after the open); committed in the config root (`timing.openTimeoutMs`) and the bound for verify()'s bind replay |
| `VOID_CAP_MAX`, `VOID_CAP_OF`, `VOID_COOLDOWN_MS` | `3`, `20`, `3600000` | stop opening house calls when `MAX` of the last `OF` locked windows were voided after lock (ledger defaults of the on-chain cap, P1-04); the record starts over `VOID_COOLDOWN_MS` after the NEWEST of them, like the program (`house_void_gate`). `/status` shows `voidRate`, `/voids` lists them |
| `FEED_WORKER` | `true` | serve the feed and write the heartbeat from a worker thread (a busy sim never delays `/status`); `false` serves in-process |
| `HOUSE_IDLE_PAUSE_MS` | `300000` | a channel stops opening windows this long after the last viewer, and opens again within one window of the next (`0` = always on). Viewers: browsers on `/feed` through the proxy, the relay's `POST /viewers` heartbeat. `/status` shows `demand`, `paused: "waiting for viewers"` and `warmingUp` |
| `HOUSE_VIEWERS_TOKEN` | (none) | bearer token for `POST /viewers` (body `{"channels":{"botball":2,...}}` or `{"viewers":n}`); without it only a direct internal call without `X-Forwarded-For` is accepted |
| `HOUSE_STAGGER_MS` | `19000` | the 2nd and 3rd channel's first open is this much (and twice this much) later; the committed clock parts do not change |
| `HOUSE_KEEPER_MIN_LAMPORTS` | `50000000` | below this keeper balance no window opens (`paused: "house keeper out of SOL"`); the balance, the estimate per window (about 0.011 SOL, rent that is never refunded) and the windows left show in `/status` under `chain` and `keeperLamports` |
| `HOUSE_SETTLE_PRIORITY_FEE` | `100000` | micro-lamports per compute unit on settle sends (they are also re-broadcast every 2 s, retried on a fresh blockhash, and the step retried until 15 s before the reveal deadline) |
| `HOUSE_BUNDLE_RETENTION_HOURS` | `72` | replay bundles older than this are deleted every 10 minutes (the newest 50 per channel stay; `0` keeps everything); voids, state and packs are never pruned |
| `STOP_DRAIN_MS` | `110000` | drain budget on SIGTERM (at most 120000); compose `stop_grace_period` must be 150 s |
| `LOCAL_BEACON_SEED` | random per process | seed of the LOCAL TEST BEACON (`BEACON_MODE=local`, which is refused against a non-local RPC unless `ONAIR_CLUSTER=localnet`) |
| `BOTBALL_MATCH_WINDOWS` | `20` | windows per match before a fresh kickoff |
| `HOUSE_MARKET_RULES` | (none) | `<link>:<ruleId>,...`: house markets (onair_markets MarketLinks on a house stream) whose verdict the runner writes itself (`src/market-resolver.ts`). At the first signed checkpoint of the rule's channel at or after the market's `end_ts` it fixes the observation (Botball: match, score, tick, checkpoint) in `DATA_DIR/markets/<link>.json` (public at `/markets/<link>.json`), decides the outcome by the rule (`botball.blue-leads-at-end.v1`: YES if Blue leads, NO if Red leads, VOID on a tie) and sends `settle_feed` grade F (evidence root = sha256 of the record's `evidence`), once, only while no verdict exists and, for YES / NO, within ProofConfig's market verdict bound (3 h); a YES / NO that missed the bound is written as VOID instead (refunds at 0.5; the record's `lateVoid` says so). Links are listed every 5 minutes, verdicts tried every minute. The keeper finalizes it after the 600 s dispute window and resolves the market. A house market without a rule is left alone |

Node's `fetch` ignores `HTTPS_PROXY`; behind a proxy set `NODE_USE_ENV_PROXY=1` (Node 22.21+).

## Chain

`ChainAdapter` (`src/infra.ts`) lists every write: `commitHouseConfig`, `commitPack`, `openCall`, `lockCall`,
`settle`, `voidCall`. This wave ships `LoggingChainAdapter`, which appends each call as a JSON line to
`DATA_DIR/chain-calls.jsonl`. The Solana adapter (onair_calls, onair_proof) plugs in behind the same interface.

## Resume

After every verdict or void the channel writes `DATA_DIR/state/<channel>.json` (sim snapshot, next window id, previous
entropy, checkpoint chain head). A window that was open when the process died is voided on restart (its secret lived only
in memory) and its id is not reused.
