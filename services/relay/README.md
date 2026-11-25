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
| `WS /settlers` | accepted Bridge settles for the settler (`Authorization: Bearer RELAY_SETTLE_TOKEN`); the settler answers `{type:"settled"\|"rejected",subject,...}` |
| `GET /health`, `/status`, `/presence` | liveness, counters, sockets per chat room |
| `GET /settles/<subject>/leaves` | the evidence-leaf event messages of a Bridge settle, for disputers |
| `GET /house/verdicts` | recent settled house windows with their call accounts |
| `GET /house/bundle/<call>` | the replay bundle of a settled house call, from the house runner |
| `GET /house/archive/<channel>/<windowId>.json` | the signed phase / checkpoint / input / hilo / verdict events of one house window, plus the live checkpoints before its open (P5-08), so a disputer who did not record the feed can show the operator's own signatures. Bounded (`RELAY_ARCHIVE_MAX_WINDOWS`, `RELAY_ARCHIVE_MAX_BYTES`) and dropped `RELAY_ARCHIVE_RETENTION_MS` (default 2 h) after the verdict |

## Chat

No accounts. On connect the relay sends `{"type":"hello","nonce":<64 hex>,"auth":"ONAIR/CHAT/AUTH/v1","origin":"wss://<relay host>","maxLen":280}`.
To post, the browser signs in once per socket by signing, with its wallet's `signMessage`, the UTF-8 text

```
ONAIR/CHAT/AUTH/v1
wallet: <base58 address>
nonce: <nonce from hello>
relay: <origin from hello>
```

The `relay:` line is the relay's public WebSocket origin (`RELAY_PUBLIC_ORIGIN`, e.g. `wss://onair.example.com`; http(s) is
accepted and mapped to ws(s)). The browser signs the origin of the URL it dialled (`new URL(VITE_RELAY_URL).origin`) and
refuses a hello that names another, so a sign-in captured by a look-alike relay is useless on this one.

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
the creator's stream rooms. Open calls of the creator's streams are sent to the Bridge as `call` frames (from the indexer, i.e. from chain).
Settles are written to a durable queue first, handed to the settler on `/settlers`, and acked to the Bridge only
after the settler reports the verdict on chain (docs/build/BRIDGE_FEED.md, "Settling on chain"). Sessions exist only
after a valid session frame and are kept in memory (LRU, live sockets pinned), so a reconnecting Bridge resumes at the
relay's seq; a relay restart starts sessions over but keeps the settle queue.

## Configuration

| Variable | Default | What |
|---|---|---|
| `RELAY_SETTLE_TOKEN` | empty | bearer token for `/settlers` (required for settling) |
| `RELAY_SETTLE_QUEUE` | empty (memory only) | durable settle queue file, e.g. `/data/settle-queue.json` |
| `RELAY_SETTLE_URL` | empty | optional HTTP settler; it confirms with `{"settled":true}` |
| `RELAY_MODERATION` | `gateway` | `logging` shows and logs every line (dev) |
| `RELAY_PUBLIC_ORIGIN` | `ws://localhost:<port>` (dev) | the relay's public WebSocket origin, e.g. `wss://onair.example.com`; chat sign-ins name it (see Chat) |
| `RELAY_ALLOW_FIXTURE_KEY` | `false` | `true` lets the Bridge test vectors' public feed key connect (development only) |
| `RELAY_ARCHIVE_MAX_WINDOWS` / `_MAX_BYTES` / `_RETENTION_MS` | 120 / 64 MiB / 2 h | the house dispute archive's bounds |
| `INDEXER_INTERNAL_TOKEN` | empty | bearer token sent on every indexer request (and used for the admin write when set) |
| `RELAY_CORS_ORIGIN` | empty | allowed browser origins, comma separated; empty = own host and loopback; `*` = any |

The settler (payer key `SETTLER_KEYPAIR`, `SOLANA_RPC_URL`, `RELAY_WS_URL`) is `services/indexer/src/settler`; see
deploy/README.md. The relay itself holds no key.
