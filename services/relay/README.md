# Onair relay

One WebSocket service between the browsers, the house runner and creators' Onair Bridges. It holds no
keys and writes nothing on chain.

```sh
cd services/relay && npm install && npm test && npm run typecheck
HOUSE_FEED_URL=ws://127.0.0.1:8090/feed INDEXER_URL=http://127.0.0.1:8080 node src/main.ts
```

## Routes

| Path | What |
|---|---|
| `WS /house` | the house runner feed (docs/build/HOUSE_FEED.md), fanned out. A browser gets the upstream `hello` (with `relay: true`), then one `batch` with `snapshot: true` holding the open window (phase, coach picks, Higher or Lower question, last verdicts, last chess ply), then live batches. `{"type":"sub","channels":[...]}` filters channels. |
| `WS /chat` | room chat, below |
| `WS /bridge?feedKey=<base58>&sessionId=<32 hex>` | Onair Bridge feeds (docs/build/BRIDGE_FEED.md) |
| `WS /settlers?token=` | accepted Bridge settles, for whoever submits `settle_feed` (bearer `RELAY_SETTLE_TOKEN`) |
| `GET /health`, `/status`, `/presence` | liveness, counters, sockets per chat room |
| `GET /house/verdicts` | recent settled house windows with their call accounts |
| `GET /house/bundle/<call>` | the replay bundle of a settled house call, from the house runner |

## Chat

No accounts. On connect the relay sends `{"type":"hello","nonce":<64 hex>,"auth":"ONAIR/CHAT/AUTH/v1","maxLen":280}`.
To post, the browser signs in once per socket by signing, with its wallet's `signMessage`, the UTF-8 text

```
ONAIR/CHAT/AUTH/v1
wallet: <base58 address>
nonce: <nonce from hello>
```

and sending `{"type":"auth","wallet","sig":<128 hex>}` (docs/build/SIGNED_MESSAGES.md section 8). The nonce
is new per socket and rotates after a sign-in, so a captured signature signs in nowhere else. Anyone may
`{"type":"join","room"}` and watch; rooms are the app's stream ids (`botball`, ...) or stream addresses.
`{"type":"msg","room","text","id"}` posts. Each line passes a length cap, a token bucket per wallet
(`RELAY_CHAT_BURST`, `RELAY_CHAT_REFILL_MS`), a 15 s repeat filter and moderation:

- `RELAY_MODERATION=logging` (default): every line is shown and logged.
- `RELAY_MODERATION=gateway`: services/ai-gateway `chat_moderation` (local Qwen3Guard first, borderline lines
  escalated); the answer is show, hide (`{"type":"hidden"}` to the sender) or hold (`{"type":"held"}`). When the
  gateway fails, `RELAY_MODERATION_ON_ERROR` decides (`hold` by default).

Room lines: `msg` (with `badges: {holder, resolver, creator, coins}` from the indexer's `/v1/badges`),
`call` (each on-chain `CallPlaced` for that stream, from the indexer's `events` push), `bridge` (accepted
Bridge events of the stream's creator) and `system`.

## Bridge feeds

The expected feed key is the `feed_key` of a creator account, read through the indexer; a key on no creator
account is refused. Every frame goes through `FeedChecker` from apps/bridge, so the relay accepts exactly what
the Bridge protocol allows (signatures, program id, this hello's nonce, no replay or gap, intact chain, sane
clock, settles whose leaves, root, decision event and precompile data match). Events are acked and posted to
the creator's stream rooms. Settles are handed once per subject to `/settlers` subscribers and/or POSTed to
`RELAY_SETTLE_URL`; with neither, they are queued (up to 1000) for the next settler. Sessions live in memory,
so a reconnecting Bridge resumes at the relay's seq; a relay restart starts sessions over.
