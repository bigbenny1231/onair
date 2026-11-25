# House feed: signed messages, replay bundles and the WebSocket feed

Owner: `packages/house-sim` (encoders, `verify()`) and `services/house-runner` (producer).
Every layout here is implemented once in `packages/house-sim/src/feed.ts` and checked byte for byte
by `packages/house-sim/test/protocol.test.ts`. If this file and the code ever differ, the code and its
golden test win, and this file needs fixing.

## Conventions

- Integers are **little-endian**. `u8 u16 u32 u64` unsigned, `i64` signed (two's complement).
- `[n]` is a fixed run of n raw bytes. `str16` is `u16 byteLength || UTF-8 bytes`.
- A tag is its ASCII bytes with no length prefix and no terminator (for example `ONAIR/HOUSE/OPEN/v1`, 19 bytes).
- `sha256` is SHA-256. Hex in JSON is lowercase with no `0x`.
- Signatures are Ed25519 (RFC 8032, 64 bytes) over the **raw message bytes** below, made with the house feed key.
  The public key is 32 bytes. Pin it from the on-chain house creator account and never from the feed itself.
- Channel ids: `botball = 0`, `engine-room = 1`, `hilo = 2`.
- Outcome codes: `YES = 1`, `NO = 2`, `VOID = 3`.

## Messages

### Open (sent at window open, 150 bytes)

```
"ONAIR/HOUSE/OPEN/v1"   19
u8   channel             1
u64  windowId            8
i64  openAtMs            8   unix ms
i64  lockAtMs            8   the call's on-chain lock_at (whole seconds, from the Call account after open_call)
u64  openTick            8   live sim tick when the open was sealed (informational: the start tick does not depend on it)
[32] secretHash         32   sha256("ONAIR/HOUSE/SECRET/v1" || secret32)
u16  questionId          2   table id (Botball 101-108, Engine Room 201-207) or pack index (Higher or Lower)
[32] questionHash       32   sha256(UTF-8 question text)
[32] configRoot         32   house config root (below)
```

The open message is signed only AFTER `open_call` has landed and the call's `lock_at` is read back from the chain, and `openAtMs`
/ `openTick` are informational: **the start tick is a pure function of chain data and the committed config**, so nothing the
operator signs can move it. The house clock is a config part per channel, `clock.<channel>` =
`{"epochMs":E,"baseTick":B,"hz":H}` (canonical text), written into the config root that is on chain before any window
opens (the runner refuses `open_call` until the config commit has gone through). Sim tick `B` happens at wall time `E` and the
channel ticks at `H` from there. With `round = lockRound(Call.lock_at)`:

```
startTick = B + ceil((roundTimeMs(round) + 3000 - E) * H / 1000)     (Engine Room: rounded up to an even tick)
```

If the beacon is not in hand at that tick the window voids; it never slides. The chain's `lock_at` must land 8 to 22 s after the
local open time (else the call is voided and no window plays: validator clock skew would fix a round that is already public).

**The snapshot hangs off the signed live checkpoint chain.** A bundle carries `liveAnchor`, a signed live checkpoint AT the start
tick, taken before the window reseeds, whose `stateHash` is the initial snapshot's hash (verify checks equality); checkpoint 0 links
to it by `prevDigest`. `livePrefix` holds the live checkpoints before it (oldest first, linked by `prevDigest`), the first at or before
the drand round's time on the committed clock (a checkpoint is signed at lock, before any round can exist). Anyone who recorded the live
feed can compare them. The open message and the bind-time live checkpoint are committed on chain at open (see Open anchor below), so the
operator can neither re-sign the open message nor bind a fictitious world; the live play between the bind and the start tick is replayed by
`verify()` (deterministic sims; LLM moves through the gateway's attestations).

`open_call` runs off the tick loop (phase `opening`, at most 10 s): the sim and the 2 s checkpoint stream keep running while it is
in flight. A timeout, a send error, a missing call record or an unreadable `lock_at` skips the window with an advisory `VOID` and
asks the chain adapter to reconcile: it looks for the call the open would have made (even one whose send errored but landed) and
voids it (`abandonOpen` / `voidCall`; before `lock_at` only; after that `settle_call` voids a house call with no verdict at the
reveal deadline). A beacon timeout never fires once the beacon signature is in hand, and is never earlier than the start time plus 1 s.

**Headline games (Engine Room, LLM vs LLM), zero-residual round (P4-01, P4-07, P4-11).** The model's move is picked by the AI gateway,
so the operator must not be able to choose or re-roll it. The gateway therefore **attests** every model move: it signs
`"ONAIR/HOUSE/ATTEST/v2" || [32] configRoot || u64 windowId || u64 ply || [32] sha256(FEN) || [32] sha256(moves joined by " ") || u8 mode (0 cloud, 1 local) || u64 log.seq || [32] log.prev || [32] log.h || u16 illegal || str16 modelId || str16 move` (ZR5 M2: the decision-log record and the game's hash are signed, and `verify()` recomputes the record hash `sha256(prev | seq | key | move | modelId | illegal | mode)` with `key = sha256(mode | sha256(FEN) | sha256(replayed moves))`, so a transposed history cannot give a second roll and a record number cannot be edited)
with an Ed25519 key whose public half is the config part `gateway.attest.key` (so it is on chain before air). `ply` is the sim tick at which the
move is played. The gateway is the only source of truth for what it signs (round 2): it derives the legal moves from the FEN itself (a request's
`legalMoves` is ignored), requires the FEN to be a real canonical position and the sent move list to replay from the standard start to it, ignores any caller
deadline (the route's committed deadline applies) and uses a fixed game id in the prompt. It decides each **position and game** once (key
`sha256(mode | sha256(FEN) | sha256(moves))`, not the ply or window, so asking again for another ply, window or after a restart returns the same move, and probing other
ply values consumes the same slot). The decisions are a **hash-chained log** (`attest.jsonl`, each line `h = sha256(prev | seq | key | move | modelId | illegal | mode)`, plus a
fsynced `attest.jsonl.head`): a deleted, edited or inserted line, a truncated file or a missing head stops the gateway from starting (fail closed); a torn last line (a crash
during an append, which never released a decision) is cut off and the next decision starts on a fresh line. Every answer carries `proof: {record: {seq, prev, h}, head}`
and the house runner keeps its own copy (`attest-witness.jsonl`), so a gateway whose log and head were both rewritten is refused. A timeout, a cap, a refusal or an
outage signs **nothing** (503, nothing cached; the Real-mode window voids). Only when the model itself gave no legal move under the gateway's own check three times (cloud) or once
(the deterministic local model) does it attest a **decline** (`move = "none"`), which means "play the engine's best move at `chess.llm-fallback-nodes` (2000) nodes",
which `verify()` recomputes. An unsigned `POST /v1/run headline_chess` answers from the same decision, so the model cannot be sampled for free. Route:
`POST /v1/attest/headline_move` on the gateway; the runner checks the signature, the position, the model id and the key itself before playing the move. The bundle carries `attestations` (every LLM ply from the bind tick
to the end of the window); `verify()` checks each signature against the pinned key, refuses a second attestation for one ply, requires
the signed input to equal the attested move, and replays the rest, including the live plies between the bind and the start tick, so the window can
be `pinned` and is labelled `trust: "gateway-attested"` (`display.trust` in the bundle, `trust` on the `phase` `open`/`watch` and `verdict`
events of a headline window).

**Independence (round 2): a signature by a key the operator named proves nothing against the operator** (the key and its fingerprint sit in the operator-authored config
root). So `verify()` labels a window `gateway-attested` and `pinned` only when the LLM moves have an independent check (`result.attestCheck`): **`rederived`** (the config
commits the local model, `gateway.headline.model` = `{mode: "ollama-greedy/1", model, manifest, spec}`, the Ollama manifest digest plus the hash of the fixed prompt, enum-constrained
output schema and greedy parameters `temperature 0, top_k 1, top_p 1, seed 0, num_ctx 4096, num_predict 24, num_thread 1`; `opts.rederiveMove` (house-sim `ollamaRederiver`, the
verifier's own Ollama) must give every attested move again, and a decline needs the model to give no legal move) or **`expected-key`** (the committed key equals
`opts.expectedAttestKey`, supplied from a source the operator does not control, e.g. a registry the independent signer publishes). Without either a signed window is
`operator-trusted` and never `pinned`. The config also commits the model ids an attestation may name (`gateway.headline.model-ids`); a verify() whose bundle names
another model fails. The runner's `HEADLINE_REAL_STREAMS` (default `off`) decides who may take calls on the headline game: `off` = **Play-mode streams only** (labelled
`operator-trusted`, unchanged), `rederivable` = Real-mode streams too, the headline game is played by the gateway's pinned local model under its own name, `independent-key` =
Real-mode streams too, with an attestation key held by an independent signer (the operator asserts it; the web must pass `expectedAttestKey`). A Real-mode stream still opens no headline call
while the gateway is down, and a window that loses an attestation mid-play is voided (`an LLM headline move was not attested by the
gateway on a Real-mode stream`), counted as a post-lock void. Without the key (no gateway, no `GATEWAY_ATTEST_KEY_FILE`, the fingerprint unreadable at
start) calls are on **Play-mode streams** only, labelled `operator-trusted`, never `pinned`. `HEADLINE_WINDOWS=false` cuts calls on it everywhere.
`GET /status` carries `trust` (per channel: `current`, and how many windows were played of each kind) as the single source for the web label.

**Headline schedule (P4-11).** Who plays the next game is not an operator action: the config part `chess.headline-schedule`
(`{"utc":"HH:MM","durationMs":3600000,"models":[a,b]}` or `none`) and the committed house clock decide it at the **first game boundary** after the
hour starts (`ChessSim.newGame` calls the same pairing function in the runner and in `verify()`), and the house engines return at the first boundary
after it ends; no extra LLM game runs. Windows that could contain the boundary count as headline windows (trust label, Real-mode rule above).

### Input (a coach card or an LLM chess move)

```
"ONAIR/HOUSE/INPUT/v1"  20
u8   channel             1
u64  windowId            8
u32  offset              4   tick offset inside the window (0 = window start)
u8   actor               1   Botball: 0 Red coach, 1 Blue coach. Engine Room: 0 White, 1 Black
str16 payload            2+n ASCII: "card:<id>" or "move:<uci>" or "move:<uci> ill:<n>"
```

Botball inputs are all at offset 0, one per team. Card ids: `press`, `overload_left`, `overload_right`,
`park_the_bus`, `counter`, `long_ball`. Engine Room inputs exist only in headline games (input players);
`ill:<n>` counts the model's illegal tries before this move (an engine fallback move keeps its count).

### Checkpoint (every 2 s, in and out of windows, 100 bytes)

```
"ONAIR/HOUSE/CKPT/v1"   19
u8   channel             1
u64  windowId            8   the window being played or opened (the last one between windows)
u64  tick                8   sim tick
[32] stateHash          32   channel state hash at that tick
[32] prevDigest         32   sha256 of the previous checkpoint message on this channel (32 zero bytes for the first ever)
```

One continuous chain per channel. A window holds exactly 16 checkpoints at offsets 0, 2 s, ..., 30 s minus 2 s
(Botball every 120 ticks at 60 Hz; Engine Room and Higher or Lower every 2 ticks at 1 Hz). Inside a bundle,
checkpoint i > 0 must link to checkpoint i-1; checkpoint 0 links into the live chain.

### Verdict (sent at verdict)

```
"ONAIR/HOUSE/VERDICT/v1" 22
u8   channel              1
u64  windowId             8
u64  drandRound           8
[48] drandSignature      48   BLS signature of that round (G1, compressed)
[32] secret              32   the window secret, revealed
[32] initialStateHash    32
[32] finalStateHash      32   state hash of the window's last checkpoint
[32] checkpointRoot      32   Merkle root over sha256(checkpoint message) for the window's 16 checkpoints
u8   outcome              1
u16  questionId           2
```

A voided window has no verdict message: the chain adapter calls `voidCall` instead.

## Hashes and draws

- **Window entropy** = `sha256(drandSignature48 || secret32)`. Botball reseeds its xoshiro128** PRNG with it at window
  start; Engine Room reseeds the engine players' tie-break PRNG.
- **Merkle**: `leaf = sha256(0x00 || item)`, `node = sha256(0x01 || left || right)`; an odd node moves up unchanged.
  A proof is a list of `{ hash, left }` steps from the leaf.
- **drand round at lock**: quicknet (`52db9ba70e0cc0f6eaf7803dd07447a1f5477735fd3f661792ba94600c84e971`, genesis
  1692803367, period 3 s, `bls-unchained-g1-rfc9380`). `round = max(1, ceil((lockAtMs + 2000 - genesis*1000) / 3000) + 1)`,
  the first round at or after lock + 2 s, so the beacon lands 2 to 5 s after lock. The signed message is
  `sha256(u64 big-endian round)`, hashed to G1 with DST `BLS_SIG_BLS12381G1_XMD:SHA-256_SSWU_RO_NUL_`.
  Real vector: round 123, signature `b75c69d0b72a5d906e854e808ba7e2accb1542ac355ae486d591aa9d43765482e26cd02df835d3546d23c4b13e0dfc92`.
- **Question draw** (Botball, Engine Room): `index = u32le(sha256("ONAIR/HOUSE/QPICK/v1" || u64 windowId || prevEntropy32)) mod n`,
  where prevEntropy is the previous played window's entropy (zeros at first). Anyone can recompute it.
- **Question table hash**: `sha256("ONAIR/HOUSE/QTABLE/v1" || u16 n || for each: u16 id || str16 text || str16 JSON(pred))`.
- **House config root**: `sha256("ONAIR/HOUSE/CONFIG/v1" || u16 n || for each part sorted by key: str16 key || [32] sha256(UTF-8 value))`.
  `timing` is `{OPEN_MS, WATCH_MS, VERDICT_MS, CHECKPOINT_MS, openTimeoutMs}`; `openTimeoutMs` (default 22000) bounds the chain's lock_at after the open and `verify()`'s
  bind replay (`openTimeoutMs + 5 s + 3 s`; legacy configs without it keep the old 68 s bound; a committed value over 300 s is ignored). `gateway.fingerprint` is
  `GET /v1/fingerprint` of the AI gateway (routes, models, prompts, schemas, deterministic screens): `verify(opts.expectedGatewayFingerprint)` pins it.
  `verify()` also **enforces** the parts it replays with: `sim.version`, `timing`, `sim.physics` + `questions.botball`, `sim.engine` + `questions.engine-room`,
  `hilo.dataset` must equal this verifier's own values or the bundle fails.
  Parts: `sim.version`, `sim.physics`, `sim.engine`, `timing`, `questions.botball`, `questions.engine-room`,
  `coach.prompt.red`, `coach.prompt.blue`, `coach.model`, `chess.config`, `chess.house-engines`,
  `chess.headline-models`, `chess.headline-schedule`, `chess.llm-fallback-nodes`, `hilo.dataset`, `gateway.fingerprint`, `gateway.attest.key`, `drand.chain`,
  and one `clock.<channel>` per running channel (values in `services/house-runner/src/runner.ts`, written to `DATA_DIR/config.json`).
- **Higher or Lower packs (P4-03)**: the operator no longer authors them. The public fact sets are the dataset; their Merkle root
  (`"ONAIR/HILO/DATASET/v1"` leaves) is the config part `hilo.dataset`. A pack is a pure function of (dataset root, a drand beacon signature, pack id, count):
  `packSeed = sha256("ONAIR/HILO/PACKSEED/v1" || datasetRoot || sig48 || u32 count || str16 packId)` where `packId` is **derived, `hilo-<round>`** (never free text: a free id could be ground
  offline until the first questions suit the operator; `derivePack` and `verify()` refuse any other id), salts `sha256("ONAIR/HILO/PACKSALT/v1" || packSeed || u32 i)`.
  The beacon is the lock round of the channel's latest window (fixed on chain, so it cannot be ground; the very first pack uses an already published round).
  The bundle's hilo question carries `seed: {round, signature, packId, count}`; `verify()` checks the BLS signature, that the round was published before
  the call locked (`opts.expectedPackSeedRound` pins it to chain data and is **required for a Higher or Lower window to be `pinned`**: the web passes the lock round of the channel's call
  immediately before the pack's first window; the first pack after a fresh start uses an already published round, so that window is only pinned when the web can name that round) and re-derives the whole pack, root and entry. Answer commitment `sha256("ONAIR/HILO/ANSWER/v1" || str16 answer || salt32)`;
  leaf item `"ONAIR/HILO/LEAF/v1" || u32 index || [32] sha256(canonicalQuestion) || [32] commitment`; the pack root is the
  Merkle root over the leaf items, committed (`commitPack`) before the pack's first question. Answers are decimal
  integers joined by commas. `canonicalQuestion` joins the question fields with U+001F (see `hilo/pack.ts`).

Golden vector (from the protocol test): the open message for botball, window 1, open 1764000000000, lock 1764000012000,
question 101, with secretHash = questionHash = configRoot = `sha256("a")`, hashes to
`ed69cd36abd71a12ec0c38ef93f8a2843b4961995f612f66c43774bb63f9b6de`.

## Replay bundle (`GET /bundles/<channel>/<windowId>.json`)

JSON, type `ReplayBundle` in `packages/house-sim/src/bundle.ts`: version, channel, windowId, feedKey, configRoot,
`configParts` (every part hashed into `configRoot`, so the committed clock can be read and the root recomputed), sim versions, drand chain, the signed open fields, the question (Botball/Engine Room: id, text, predicate; Higher or Lower:
the pack entry, its Merkle proof and the pack root), the drand round and signature, the revealed secret, the start tick,
the initial state (Botball: Rapier world snapshot plus game state; Engine Room: chess state; Higher or Lower: tick,
pack root, cursor), the signed inputs, the 16 signed checkpoints, the Higher or Lower reveal (answer, salt), the signed
verdict and an unverified `display` block (coach reasons, play-by-play, stats).

`verify(bundle, { expectedFeedKey, expectedConfigRoot, expectedPackRoot, chains, engine, expectedLockAtMs, expectedDrandRound,
expectedQuestionHash, call: { pubkey, secretHash }, configCommittedAtMs, callOpenedAtMs })` re-runs the window with the
same code the runner used and checks every signature, the seal, the drand round and BLS signature, each checkpoint
hash and link, the final hash, the root and the outcome. **Pass the on-chain Call fields** (`Call.lock_at x 1000`, `drand_round`,
`question_hash`, the call address and `secret_hash`, and the pinned config root): with them the lock time, round, question and window
commitment are the chain's, not the operator's claim, and `result.pinned` is true. Without them the bundle is only checked for
self-consistency. The browser's Botball and Higher or Lower verify should pass them; the Engine Room path in the browser
checks the signature chain only (it does not load the stockfish wasm), so it cannot pin anything beyond the checkpoint root and
should be labelled "signature chain only" until it runs `verify()` with an engine. CLI: `node packages/house-sim/scripts/verify-bundle.ts <file>`.

## Open anchor (P4-02)

At open the runner signs a live checkpoint **at the bind tick** (`bind.checkpoint` in the bundle): the bound world hangs off the public checkpoint stream, and
`verify()` requires its state hash to equal the bound state's hash and its tick to equal `bind.tick`. After `open_call` answers and the open message is sealed, the
runner commits `anchor = sha256("ONAIR/HOUSE/OPENANCHOR/v1" || openMessage || sha256(bindCheckpointMessage))` on chain with the existing
`onair_proof commit_questions` (kind CONFIG_ROOT, subject = base58(anchor), hash = anchor; no program change) in the `anchoring` phase, before the window
opens to bets; if it does not land within 6 s the call is voided before lock. The `phase` `open` event carries `openAnchor`. `verify()` recomputes it (`result.openAnchor`)
and `opts.expectedOpenAnchor` (read from the chain commitment) fails a re-signed open message; with `opts.call` a bundle without `bind.checkpoint` fails. `pinned` now REQUIRES
`expectedOpenAnchor` (the web reads it from chain: the **one** CONFIG_ROOT commit by the house feed key between `open_call` and `lock_call` of that call; an operator who posted alternates is
detectable because only the first is the anchor) and the anchor preimage includes the call's address (`openAnchorCommitment(openMsg, bindDigest, call)`, the call's 32 bytes when the chain adapter knows it). The relay's archive
of signed phase and checkpoint events (P5-08) lets anyone compare the checkpoint with what they recorded live.

**The AI gateway's decision-log head is committed with the anchor (headline windows).** At the bind tick the runner reads the head `{seq, h}` of
the gateway's hash-chained decision log as its own witness copy has it (`bind.attestHead` in the bundle), and the anchor's preimage ends with
`"ONAIR/HOUSE/ATTESTHEAD/v1" || u64 seq || [32] h`. The head is therefore on chain before the window's first LLM move is decided: a gateway whose log was
rewritten or truncated cannot later show the same head, and anyone who audits the gateway's log can compare it. Each attestation in the bundle carries the log line that fixed
it (`log: {seq, prev, h}`, unsigned metadata); `verify()` requires, with a pinned call, that a bundle with attestations has the head, that the head's recomputed anchor is
the chain's (`expectedOpenAnchor`), and that every attestation's log record is consistent: the gateway decides each (position, game so far) ONCE and answers a repeated position (every game's first move,
common openings) with its ORIGINAL record, issued before the window's head, so a record at or below the head is accepted as that earlier decision (it is inside the committed log), while every record ABOVE
the head must come after it and in play order, and no two plies share a record. A window with another head, none, or a new move decided out of order fails. No program change: it is the same single `commit_questions` commitment.

## Verifying a window yourself (`scripts/verify-window.mjs`)

An offline verifier that trusts nothing the operator serves:

```
node scripts/verify-window.mjs --bundle bundle.json --rpc https://api.devnet.solana.com --call <call address> \
  [--archive window.json --proof proof.json [--memo-tx <signature>] [--keeper <house keeper address>]] [--expected-attest-key <hex>]
node scripts/verify-window.mjs --bundle bundle.json --chain chain.json      # after reading the chain's facts yourself
```

With `--rpc` it reads the Call (lock time, drand round, question hash, window commitment), the stream's creator (the pinned house feed key), the config-root commitment, the
single open-anchor commitment between `open_call` and `lock_call`, the verdict (evidence root and outcome) and, for Higher or Lower, the pack seed round, then runs the same
`verify()` as the web app against them (`pinned` or not, and the trust label). With `--archive`, `--proof` and the daily digest memo it also checks the saved relay archive
of the window against the digest on chain (the window must hash to its leaf, the path must reach the day's root, the root must be the memo's). The memo is AUTHENTICATED: its transaction
must have succeeded, carry exactly one memo, be signed by the house keeper (`--keeper`, repeatable and pinned by you; with `--rpc` the call's stream operator and authority from the chain),
and be the only successful digest memo of that day in the keeper's history, whose `prevRoot` must be the previous day's root. Without `--memo-tx` the script finds it in the keeper's history.
A memo copied as text (`--memo`, `--memo-file`) is refused unless `--allow-unauthenticated-memo` says you accept that it only proves the window matches that text. For a verdict a dispute
overturned, the replay is compared with the house's ORIGINAL outcome (`original_outcome`), the one the house signed; a Higher or Lower pack's seed is pinned to the call its seed names
(`seed.call`), and the first pack after a restart (no earlier call) replays fine and is reported as "pack seed not pinned". It prints one line per check
and exits 0 only when every requested check passed. `--chain` takes the same facts as JSON (see the header of the script) for a verifier that reads them another way.

## Disputes and voids on chain (R3-1, R4 NF-A and NF-D)

- A house verdict whose dispute LAPSED (FINAL, outcome VOID, original outcome YES or NO) is not a void: `settle_call` replaces it with its original outcome, runs `house_verdict_check` (Grade R, the drand round,
  window hash, creator, kind, `committed_at`) and settles YES / NO. The outcome is a deterministic, chain-checked function of the revealed secret, so a lapse proves nothing about it: a griefer's dispute only
  delays settlement by `LAPSE_SECS` (the bond is refunded on lapse) and a crony group cannot void a losing house call by disputing it. Only a PANEL-decided VOID (the verdict OVERTURNED) voids with no slash and no
  void-rate record. A lapse over a verdict that fails the house checks stays a NO_REVEAL slash. `verify-window` compares an overturned verdict with the house's original outcome.
- A house no-reveal void slashes the operator's bond: the players' share first, then a bonus. Seeded calls: 2 x the Sentinel seed, repaid into the Sentinel vault with the seed. Calls with NO seed (R4): a virtual
  seed equal to the players' stake, bonus = min(2 x seed, players) kept in the onair_core dispute pool (nothing to repay it to), clamped to the bond with the players first. Withholding therefore costs a group up to
  2x the players' stake whether or not Sentinel seeded the call. `HouseVoidPenalized.seed_bonus` reports the bonus; `void_penalty` is the players' part.
- A house operator's creator perp (`onair_perps create_market` by the market's own creator) is a house perp (`MarketLink.is_house`), so the freeze guard applies; the symbol is the market's name, not free text.

## Void rate (P4-05)

`/status` per channel has `voidRate: {locked, postLockVoids, rate, cap, atCap}`: the post-lock void rate over the last `of` locked windows no older than the cooldown.
At the cap (`VOID_CAP_MAX` of `VOID_CAP_OF`, ledger defaults 3 of 20 as in P1-04; `VOID_COOLDOWN_MS`, default 1 h so voids age out) the runner stops opening house calls
(a `fault` event `void_cap` once, then a quiet pause) instead of running into the program's refusal. `GET /voids` (and `/voids/<channel>`) lists the voided windows newest
first (`channel, windowId, at, kind, reason`; `kind` is `post_lock` for faults); the full record stays at `/voids/<channel>/<id>.json`.

## Feed thread (P4-06)

With `FEED_WORKER` (default on) the HTTP and WebSocket feed and the heartbeat file run in a `worker_threads` worker fed by message passing (`src/feed-worker.ts`). The sim thread
posts events, the latest hello/status documents (every 500 ms) and a progress marker after every loop; the worker writes the heartbeat only while the sim loop has progressed within
10 s. A busy sim tick does not delay `/status` or the feed; a hung sim stops the heartbeat and the watchdog restarts the process.

## Window secret binding (RT-C-1) and void faults (RT-C-13)

**Bound secret.** The window secret is no longer a free random value. At open (before `open_call`, so before the drand round exists) the runner snapshots the live sim and derives

`secret = sha256("ONAIR/HOUSE/BIND/v1" || u8 channelId || u64 windowId || configRoot(32) || u64 bindTick || bindStateHash(32) || nonce(32))`

where `bindStateHash` is the sim state hash at `bindTick` (the same hash the live checkpoints carry). The on-chain window commitment `sha256("ONAIR_WINDOW_V1\0" || call || secret)` therefore pins the pre-beacon world; the live sim between `bindTick` and the start tick is deterministic (no inputs outside a window), so the initial world is a function of data committed before the beacon. The bundle carries `bind: { nonce, tick, state }`; `verify()` re-derives the secret from it, re-steps the sim from `bind.state` to `startTick` and requires the result to equal the live anchor's state hash. With `opts.call` supplied a bundle without `bind` fails ("window secret is bound to the pre-beacon live world"). Engine Room windows whose live play uses LLM input players are re-stepped from the gateway's attestations (see Headline games); without a pinned attestation key they cannot be re-stepped: the bind derivation is still checked but `pinned` stays false.

**Void faults.** A window voided after lock (beacon missing, start tick passed, runner restart, headline guard) is a fault, not a normal event. The runner emits `{type:"fault", kind:"post_lock_void", windowId, reason}`, logs `FAULT`, lists it under `/status` (`faults`, `postLockVoids` per channel) and writes `GET /voids/<channel>/<windowId>.json` (`kind`, `reason`, signed `open`, `drandRound`, `drandSignature`, `secret`, `bind`, `configRoot`). Anyone can run the window the house declined to play (entropy = sha256(beaconSig || secret); world = `bind.state` run to the start tick) and compare declined windows with outcomes. A failed settle emits `fault: settle_failed`. A restart during an open window writes the same record (secret only once lock time has passed).

**What still needs a program change for mainnet (RT-C-13).** The off-chain record only makes withholding detectable. To make it costly: (1) forfeit part of a house bond on a post-lock `void_call` / missed reveal deadline, paid to the opposing side; (2) a permissionless `reveal_window` so anyone holding `secret` can finish a window (the operator's secret is derivable from `bind`, which the runner could escrow to a second key); (3) forbid operator-controlled wallets on house markets; (4) cap the void rate per house key on chain.

## WebSocket feed (`ws://<host>:<port>/feed`)

- Server to client, once: `{ "type": "hello", feedKey, ephemeralKey, configRoot, drandChain, beacon, channels, status }`.
- Then every 100 ms: `{ "type": "batch", "t": <ms>, "events": [...] }`. Event types (all carry `channel`):
  `phase` (`open` with question, secretHash, openAtMs, lockAtMs, sig; `lock` with drandRound, roundAtMs;
  `watch` with drandSignature, startTick), `coach` (cards and one-line reasons, before lock), `input`
  (signed input), `checkpoint` (tick, stateHash, prevDigest, sig, inWindow), `verdict` (outcome, secret,
  checkpointRoot, finalStateHash, sig, bundleUrl, reveal; or `VOID` with a reason), `pbp` (play-by-play line),
  `frames` (Botball: 20 Hz `{tick, ball, cars[4], score, pause}`), `ply` and `game` (Engine Room), `hilo`
  (the public question and its commitment), `pack` (a newly committed pack, with its seed round and the dataset root).
- With `CHAIN_ADAPTER=solana`, the `watch` phase event and the `verdict` event also carry `call`: the base58
  address of the on-chain call for that window, so a browser can match a live window to its call and the relay
  can serve `/house/bundle/<call>`. Absent with the logging adapter.
- Client to server: `{ "type": "sub", "channels": ["botball"] }` filters the batches (default: all channels).
- The relay also keeps every window's signed events for disputers: `GET <relay>/house/archive/<channel>/<windowId>.json` returns
  `{channel, windowId, live, events, settled, truncated}` (`live`: the signed live checkpoints before the open; `events`: the window's
  phase, checkpoint, input, hilo and verdict events in arrival order). Bounded, and dropped 2 h after the verdict (`RELAY_ARCHIVE_*`).
- **Daily on-chain digest of the archive.** A window is sealed 30 s after its verdict (no event is added to it after that) and its leaf, `sha256(canonical JSON of
  {v:1, channel, windowId, live, events, settled, truncated})` (keys sorted, no spaces), goes into a per-UTC-day ledger that lives 60 days (`<RELAY_ARCHIVE_FILE>.digests.jsonl`),
  longer than the window itself. When a day is over its digest is the Merkle root of that day's leaves ordered by (channel, windowId) (leaf = `sha256(0x00 || item)`, node =
  `sha256(0x01 || l || r)`, an odd node moves up). The house runner (`ARCHIVE_DIGEST_RELAY_URL`, solana adapter) recomputes the root from the leaves and posts the SPL Memo
  `onair-archive-v1 <day> <count> <root> <prevRoot>` signed by the house keeper (`prevRoot` chains the days); see `archiveDigest` in its `/status`. The relay serves
  `GET /house/archive/digest` (days), `GET /house/archive/digest?day=YYYY-MM-DD` (leaves and root) and `GET /house/archive/proof/<channel>/<windowId>.json` (leaf, path, root).
  **How a disputer checks a window:** save `/house/archive/<channel>/<windowId>.json` while it is served; later fetch the proof and the day's memo (the house wallet's
  memo whose text starts `onair-archive-v1 <day>`), then `verifyArchiveWindow(window, proof, memoText)` from `@onair/house-sim` (`packages/house-sim/src/archive.ts`)
  says which step fails: the window no longer hashes to its leaf (it was changed), the path does not reach the day's root, or the root is not the one posted on chain.
  A window the operator never put in the archive is not covered (it has no leaf); a window served but absent from the next digest is itself the evidence.
- HTTP on the same port: `/health`, `/status`, `/feed-key`, `/bundles/<channel>/<id>.json`, `/voids`, `/voids/<channel>[/<id>.json]`,
  `/packs/<packId>.json` (public pack without answers; it also lists the seed round and the dataset root).

## AI gateway job protocol (what the house runner calls)

`POST {AI_GATEWAY_URL}/v1/run` with `Authorization: Bearer {AI_GATEWAY_TOKEN}` and
`{ "job": "coach_pick" | "headline_chess", "input", "requestId", "deadlineMs" }`; reply `200 { status, output, model, ... }` (only `status: "ok"` is used).
Also: `GET /v1/fingerprint` (read once at start: its `hash` becomes the config part `gateway.fingerprint`, its `attestKey` the part `gateway.attest.key`),
`POST /v1/attest/headline_move` `{ configRoot, windowId, ply, fen, history, mode? }` (`legalMoves`, `side`, `gameId` and `deadlineMs` are ignored if sent) -> `{ attestation: {windowId, ply, positionHash, illegal, modelId, move, sig}, key, proof }`, 503 when the model could not answer (nothing signed)
(the gateway needs `GATEWAY_ATTEST_KEY_FILE`, a 32-byte Ed25519 seed as 64 hex characters in a mounted file, mode 0600; without it the route answers 503),
`POST /v1/question_screen` `{ question, context? }` -> `{ pass, reasons, matches }` (deterministic grader-phrase and injection screen for agents), `GET /v1/limits`
(`verdictFrames`: min 2, max 8, creator Grade M default 6). A second gateway instance on the same ledger or attestation cache refuses to start (single-writer lease).
The runner aborts after 2 s (`AI_DEADLINE_MS`) and falls back: scripted coach pick, or an engine move at 2000 nodes.
The coach system prompt is frozen (`coachPrompt()` in house-sim) and its hash is part of the config root through the gateway fingerprint.

## Workspaces

The root `package.json` needs no workspace entry: `services/house-runner` depends on `@onair/house-sim` with
`file:../../packages/house-sim`, and the web app can do the same when it adds the renderer and Verify replay.
