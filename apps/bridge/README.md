# Onair Bridge

The Bridge runs on your PC while you stream. It reads your own game, signs each event with your feed key and
sends it to Onair, which settles your calls. Your feed key never leaves your PC.

Needs Node.js 22.18 or newer.

```sh
cd apps/bridge
npm install
```

## 1. Make your feed key

```sh
npm run bridge -- keygen
```

The key is kept in your system keychain. If there is none, it goes in an encrypted file and you choose a
passphrase. Then show the public part:

```sh
npm run bridge -- pubkey
```

Paste that public key into Onair Studio (Creator settings, Bridge key). Only the public key is ever shown.

## 2. Pick your game

**Lichess.** Go to https://lichess.org/account/oauth/token, create a token with no scopes, or with
"Read incoming challenges" so new games are found faster. The Bridge only reads. Then:

```sh
npm run bridge -- lichess-token        # paste the token; it is stored with your key
npm run bridge -- run --game lichess
```

Without a token, `--lichess-user <name>` follows your public games.

**Rocket League.** Close the game, open
`<Rocket League folder>/TAGame/Config/DefaultStatsAPI.ini` and set:

```ini
[TAGame.MatchStatsExporter_TA]
PacketSendRate=10
WebPort=49124
```

Start the game, then `npm run bridge -- run --game rocket-league --rl-player <your in-game name>`.
Rocket League calls stay off in Onair until they are cleared.

**CS2.** Off for now. It only starts with `--enable-cs2`, and `npm run bridge -- cs2-cfg` prints the config file.

## 3. While you stream

`run` opens a small page at http://127.0.0.1:47800 with your key fingerprint, the connection, open calls and
settles. Add `--relay wss://...` when Onair gives you a relay address; without one, signed events are written to a
local file.

Every run is recorded in `~/.onair-bridge/sessions`. To check one:

```sh
npm run bridge -- verify ~/.onair-bridge/sessions/<file>.jsonl --replay
```

## Developers

`npm test` runs everything against recorded fixtures (no tokens, no game). `npm run vectors` rewrites the
settle vectors that `cargo test -p onair-litesvm-tests --test bridge_feed` checks on chain. The wire format is in
`docs/build/BRIDGE_FEED.md`.

## RPC with a remote relay

A Bridge that talks to a relay that is not on this machine must have `ONAIR_RPC_URL` set: the settle message is bound to the proof config's cluster tag, which the
Bridge reads from chain. Without an RPC it would sign a zero tag, and once the admin sets a tag the settler refuses every one of its settles (calls stay open). The
Bridge now refuses to start in that configuration. A relay on `localhost` (a local test run) may go without.
