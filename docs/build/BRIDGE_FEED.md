# Bridge feed: signed game events, settles and the relay protocol

Owner: `apps/bridge`. Every layout here is implemented once in `apps/bridge/src/protocol.ts`; the relay-side
reference checker is `FeedChecker` in the same file and the tests run every frame through it. If this file and
the code differ, the code and its tests win.

The Bridge runs on the streamer's PC. It reads the streamer's own game (Lichess, Rocket League Stats API, CS2
game state once cleared), signs each event with the creator's **feed key** (the `feed_key` on the `Creator`
account in `onair_core`, set by `register_creator` or `set_feed_key`), and signs Grade F settles in the exact
`onair_proof` message format (SIGNED_MESSAGES.md), so the relay or proof worker only forwards them.

## Conventions

Same as HOUSE_FEED.md: little-endian integers, `[n]` fixed bytes, `str16` = `u16 len || UTF-8`, ASCII tags with no
prefix or terminator, Ed25519 (RFC 8032) over the raw message bytes, lowercase hex without `0x`.
Game codes: `lichess = 0`, `rocket-league = 1`, `cs2 = 2`. Outcomes: `YES = 1`, `NO = 2`, `VOID = 3`.

## Messages

### Session (one per connection, 152 bytes)

```
"ONAIR/BRIDGE/SESSION/v1"  23
[32] programId              32   onair_proof program id (binds the feed to one deployment)
[16] sessionId              16   random per Bridge run
u8   game                    1
i64  startedAtMs             8
u64  nextSeq                 8   first event seq this connection carries (1 for a new session)
[32] prevDigest             32   sha256 of event nextSeq-1 (zeros when nextSeq = 1)
[32] relayNonce             32   from the relay's hello: a recorded session cannot be replayed to a relay
```

### Event

```
"ONAIR/BRIDGE/EVENT/v1"    21
[16] sessionId              16
u64  seq                     8   1, 2, 3, ... per session, no gaps
i64  atMs                    8   Bridge clock (monotonic, corrected by the relay's serverTimeMs)
u8   game                    1
u8   kind                    1   table below
[32] prevDigest             32   sha256 of the previous event message (zeros for seq 1): a hash chain
str16 payload               2+n  canonical JSON (keys sorted, no spaces); decoders reject anything else
```

Kinds: `status 0` (up / down / gap), `call 1`, `settle 2`, `cancel 3`; chess `game_start 10, move 11, check 12,
capture 13, game_end 14, resync 15`; Rocket League `goal 20, save 21, demo 22, match_start 23, match_end 24,
shot 25, assist 26`; CS2 `round_start 30, round_end 31, kill 32, bomb_planted 33, bomb_defused 34,
bomb_exploded 35`. Chess move payloads carry `tMs` when the move time is known (the public Lichess game stream
is 3 plies behind; the Bridge dates ply k by the arrival of ply k-3 and keeps a watermark) and `undated: true`
for the first plies after joining, which can never settle a window call.

Calls, cancels and settles are events too, so the chain records every decision. A `settle` event payload holds
`subject, mode, template, outcome, reason, evidenceRoot, leaves, settleMsg, judgedAt, watermark, maxLagMs`.

### Settle (on chain, 123 bytes)

Exactly `messages::settle_message` in `onair_proof` with `grade = 0` (F) and `drand_round = 0`:
`"ONAIR_SETTLE_V1\0" | programId | grade | mode | subject | outcome | evidenceRoot | u64 drandRound`.

`evidenceRoot` = Merkle root (house rule: leaf `sha256(0x00 || sha256(msg))`, node `sha256(0x01 || l || r)`, an
odd node moves up) over the event messages listed in `leaves`, in order. The first leaf is always the call event;
the rest are the events that decided it (at most 2000).

The Bridge also gives the ready-made Ed25519 precompile instruction data (`ed25519Ix`): `[1, 0, sigOff 48, 0xFFFF,
pkOff 16, 0xFFFF, msgOff 112, 123, 0xFFFF] | pubkey | signature | message`. Put it in the same transaction as
`settle_feed`. `tests/litesvm/tests/bridge_feed.rs` sends Bridge-signed vectors through `settle_feed` unchanged.

## Relay protocol (JSON over WebSocket)

The Bridge connects to `<relayUrl>?feedKey=<base58>&sessionId=<hex>` (`wss://` except on localhost).

Relay to Bridge:

| type | fields | meaning |
| --- | --- | --- |
| `hello` | `nonce` (hex 32), `serverTimeMs?`, `resume?: {sessionId, nextSeq}` | first message. `resume` = what the relay already holds |
| `ack` | `seq` | cumulative: every event up to `seq` is stored |
| `settle_ack` | `subject` | the verdict for `subject` is confirmed on chain (or the chain refused it for good, and the relay told the rooms). Sent only after that, never when the settle was merely queued; a Bridge that has not seen it keeps the settle and resends it, and the relay answers a settle it has already finished at once |
| `call` | `call: {subject, mode, template, params?, question?, watchAt, watchEndsAt}` | open a call (ms timestamps). Sent by the relay for every OPEN or LOCKED call on the creator's own (non-house) streams, read from chain through the indexer (`GET /v1/creators/:id/bridge-calls`): `subject` is the Call account, `mode` the stream's mode, `watchAt` / `watchEndsAt` the call's `watch_starts_at` / `watch_ends_at` in ms. `template`, `params`, `question` come from the question meta the operator published for the call's `question_hash` (`POST /v1/admin/meta`, kind `question`, `{text, template, params?}`); a call with no template published is not sent (it refunds). Sent again on every new connection; a repeat answers `call_rejected` "already open" |
| `cancel` | `subject` | cancel a call |
| `error` | `message` | the relay is closing the connection |

Bridge to relay: `session {feedKey, sessionId, game, msg, sig, bridgeVersion}`, then
`event {seq, msg, sig, event}` and `settle {seq, subject, mode, outcome, evidenceRoot, leaves, settleMsg,
settleSig, ed25519Ix}`; `call_rejected {subject, reason}` when a call is not valid for this game.

### What a relay must check (FeedChecker)

1. Take the expected feed key from the creator account on chain, never from the frame.
2. Session: good signature, this deployment's program id, the nonce it just sent. A new session starts at seq 1
   with zero prevDigest; a resume must match a seq and digest the relay already holds.
3. Event: good signature, same session, seq = expected (replay and gap are refused), prevDigest = digest of the
   previous event, atMs never goes backwards and is not more than 30 s in the future, frame seq = signed seq.
4. Settle: good signature, Grade F and round 0, every leaf is a received event and the leaves give the
   evidenceRoot, the settle event at `seq` records this exact `settleMsg`, and `ed25519Ix` is the precompile data
   for it. On chain the `Verdict` PDA is per subject, so a settle cannot land twice.

## Grade F cross-check feed (the creator's signed scoreboard)

A Grade F call settles on the creator's signed feed, and a frame of the stream's scoreboard is cross-checked against that same feed by the
agents (`crossCheckFeed`: a disagreement drops the call to grade M). The feed value to compare with is the creator's own signed
scoreboard, recorded per call at verdict time:

1. The relay keeps, per Bridge session, the latest score-bearing events with the Bridge's signature: Rocket League `match_end`
   (`score: [blue, orange]`), CS2 `round_end` / `match_end` (`ct`, `t`). Lichess has no scoreboard, so a chess call has no feed value and no cross-check.
2. When it accepts a settle it picks the latest such event with a seq below the settle's decision event and posts
   `{subject, message, signature}` to the indexer (`POST /v1/feed-values`, internal token; retried until the indexer answers and again when the chain result arrives).
3. The indexer stores it (first write wins), reads the numbers out of the signed message itself (`services/indexer/src/feed-score.ts`) and,
   when it serves a call, verifies the signature under the key that signed the on-chain `settle_feed` (`feed_sigs.feed_key`, which `onair_proof` matched to the creator's
   `feed_key`). A value that does not verify, or from an event after the settle, is served as `feed: null`. The same record is on the call's proof view as `feedScoreboard`,
   so anyone can re-check message and signature.
4. The agents' feeder (`tickFeedChecks`) reads `GET /v1/events?kind=feed_checks`, takes the call's last committed frame from the proof worker
   (re-hashed), and sends frame + feed to `crossCheckFeed`. `home` is the first team in `label` (`blue-orange`, `ct-t`). A settle with no
   recorded scoreboard is waited for `FEED_GRACE_MS` (default 120 s) and then skipped; an abandoned match is skipped.

Why this source: it is the one value that is already signed by the creator's feed key, carried by the relay, and bound to the chain by the settle
signature, so it needs no new key, no new trust in the relay (the indexer re-verifies) and no program change. A settle's leaves are not used
because windowed templates do not always include the end event.

## Delivery and records

- The Bridge keeps every unacknowledged frame and an outbox file per session; on reconnect it resends from the
  relay's resume point. Outboxes left from a crash are sent on the next start. With no relay configured, frames
  go to a local JSONL log.
- Each run records `sessions/<time>-<id>.jsonl`: header, every raw source record, every signed event and settle.
  `onair-bridge verify <file> --replay` checks signatures, chain, roots and re-judges every settle from the raw
  records.

## What the Bridge checks about a relay call

A relay call is signed only after the Bridge reads the Call (and its Stream and Creator) from chain: not a house stream, not
settled, the creator's feed key is this Bridge's, the mode matches, and **`sha256(question) == Call.question_hash`** where the
question is recomputed from the call's template and params (the relay's own question text is ignored; every param that changes
judging is in the question text, e.g. `chess.flag {who:"either"}` reads "Either player flags in the next 30 s?"). A different
template or params than the creator posted is refused. The Bridge judges the **chain's** `[watch_starts_at, watch_ends_at]`
(a relay window must be within 1 s of it, else the call is refused); the relay's times are never used for judging.

**Settled-subjects ledger** (`settled-subjects.jsonl`): one record per line, `<8 hex checksum> <json>`, fsynced before the settle is
signed (`signing`) and again once the frame is recorded and queued (`sent`). A torn last line is cut off on load; a line whose
checksum fails is skipped; the older plain-JSON lines are still read. A disk error leaves the call open (retried after 5 s) and
the Bridge keeps running. A subject that is `signing` with no `sent` (a crash in between) may finish after a restart, but only
for the SAME outcome; any other decision signs nothing. Two Bridges on one data dir are not supported (no lock): give each its own.

**Frame size.** A settle frame carries `leafMessages` inline only while the whole frame is at most 192 KB. The relay already keeps
the leaf messages itself (from the event frames it checked, `GET /relay/settles/<subject>/leaves`), so a frame without them loses
nothing; the relay must accept a settle frame with no `leafMessages` (it does). If the relay closes with 1009 (message too big) the
Bridge drops the inline leaves from every settle frame and never replays an oversize frame.

## Call templates

`chess.win`, `chess.queens_off`, `chess.flag {who}`, `chess.check {by}`, `chess.capture {by, piece}`,
`rl.goal {team}`, `rl.save`, `rl.demo`, `rl.match_win {team}`, `cs2.round_win {team}`, `cs2.kill`,
`cs2.bomb_planted`. Window templates say YES on a matching event inside `[watchAt, watchEndsAt]`, NO once the
feed has passed the window end, VOID if the feed was down, gapped or resynced in the window, if nothing was being
played, or if the feed never catches up within `maxLagMs`. Until templates (`*.win`, `*.match_win`,
`*.round_win`) wait for the end event.

## Settling on chain (relay and settler)

1. The relay checks the settle frame (FeedChecker, plus: the frame's `subject`, `mode`, `outcome` and `evidenceRoot`
   equal the signed `settleMsg`, and the first leaf is that subject's own `call` event).
2. It writes the settle to its durable queue (`RELAY_SETTLE_QUEUE`, a JSON file on a volume; survives restarts) together
   with the evidence-leaf messages taken from the checked session, and hands it to every connected settler
   (`WS /settlers`, `Authorization: Bearer RELAY_SETTLE_TOKEN`; `?token=` still works). Unfinished settles are re-sent
   to settlers on connect and every 20 s. A settle older than 24 h is refused and the Bridge acked.
3. The settler (`services/indexer/src/settler`) re-checks the frame against chain (the call exists on a non-house stream,
   the mode matches, the signing key is the creator's `feed_key`), skips it when the Verdict already exists, waits for
   the watch window to end, then sends `[Ed25519 precompile, settle_feed]` built from the Bridge's own signature, signed
   only by the settler's fee payer (`SETTLER_KEYPAIR`, `SOLANA_RPC_URL`). It retries transient failures.
4. It tells the relay `{"type":"settled","subject","signature"}` once the transaction is confirmed (or
   `{"type":"rejected","subject","reason"}` when the chain can never take it). Only then does the relay send
   `settle_ack` to the Bridge. The keeper cranks `settle_call` once the verdict exists.

Evidence for disputers: `GET /relay/settles/<subject>/leaves` returns `{subject, evidenceRoot, leaves, leafMessages}`
(hex of each leaf event message, in `leaves` order); they rebuild `evidenceRoot` from it.
