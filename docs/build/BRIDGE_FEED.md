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
| `settle_ack` | `subject` | the settle was accepted (forwarded or queued for chain) |
| `call` | `call: {subject, mode, template, params?, question?, watchAt, watchEndsAt}` | open a call (ms timestamps) |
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

## Delivery and records

- The Bridge keeps every unacknowledged frame and an outbox file per session; on reconnect it resends from the
  relay's resume point. Outboxes left from a crash are sent on the next start. With no relay configured, frames
  go to a local JSONL log.
- Each run records `sessions/<time>-<id>.jsonl`: header, every raw source record, every signed event and settle.
  `onair-bridge verify <file> --replay` checks signatures, chain, roots and re-judges every settle from the raw
  records.

## Call templates

`chess.win`, `chess.queens_off`, `chess.flag {who}`, `chess.check {by}`, `chess.capture {by, piece}`,
`rl.goal {team}`, `rl.save`, `rl.demo`, `rl.match_win {team}`, `cs2.round_win {team}`, `cs2.kill`,
`cs2.bomb_planted`. Window templates say YES on a matching event inside `[watchAt, watchEndsAt]`, NO once the
feed has passed the window end, VOID if the feed was down, gapped or resynced in the window, if nothing was being
played, or if the feed never catches up within `maxLagMs`. Until templates (`*.win`, `*.match_win`,
`*.round_win`) wait for the end event.
