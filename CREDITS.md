# Credits

## Stock video
All clips are from **Mixkit** (https://mixkit.co) under the **Mixkit Free License**: free for commercial and non-commercial use, and no attribution is required (credited here anyway). Clips with Mixkit's Restricted License were excluded. Each clip was trimmed to 10s, re-encoded to H.264 (CRF 27–32, no audio, faststart) and given a JPEG poster frame. Clips are stand-ins for fictional shows. They do not depict the real creators named in the fixtures, because every name in the app is fictional.

| File (public/media) | Mixkit id | Source page |
|---|---|---|
| festival-dj | 4187 | https://mixkit.co/free-stock-video/dj-playing-on-a-stage-with-led-screens-4187/ |
| festival-crowd | 4026 | https://mixkit.co/free-stock-video/ (id 4026) |
| night-market | 2011 | https://mixkit.co/free-stock-video/chinatown-at-night-2011/ |
| city-walk-vertical | 40746 | https://mixkit.co/free-stock-video/ (id 40746) |
| strawberry-drop | 10438 | https://mixkit.co/free-stock-video/ (id 10438) |
| kitchen-grill | 4678 | https://mixkit.co/free-stock-video/ (id 4678) |
| ranked-hands | 51616 | https://mixkit.co/free-stock-video/ (id 51616) |
| ranked-streamer | 51614 | https://mixkit.co/free-stock-video/ (id 51614) |
| dunk | 44454 | https://mixkit.co/free-stock-video/ (id 44454) |
| skate-bowl | 1367 | https://mixkit.co/free-stock-video/ (id 1367) |
| pour-duel-vertical | 52415 | https://mixkit.co/free-stock-video/ (id 52415) |
| crosswalk | 4437 | https://mixkit.co/free-stock-video/ (id 4437) |
| pizza-clock | 42469 | https://mixkit.co/free-stock-video/ (id 42469) |
| guitar-vertical | 41310 | https://mixkit.co/free-stock-video/ (id 41310) |
| alley | 3558 | https://mixkit.co/free-stock-video/ (id 3558) |

License: https://mixkit.co/license/#videoFree

## Fonts (self-hosted via Fontsource, SIL Open Font License 1.1)
- Geist and Geist Mono by Vercel
- Inter Tight by Rasmus Andersson

## Libraries
React, Vite, Tailwind CSS, Framer Motion, GSAP (GreenSock standard "no charge" license), Radix UI, vaul, cmdk, zustand, canvas-confetti, and lightweight-charts by TradingView (Apache-2.0). The in-chart logo is off; every chart and the footer carry a visible "Charts by TradingView" link to https://www.tradingview.com/ as its NOTICE asks. All are under their respective licenses.

Icons and marks (coins, creators, identicons, vaults) are original to this project.

## House channels (packages/house-sim, services/house-runner)
- **Stockfish 19** (GPL v3) via **stockfish.js / stockfish.wasm** 19.0.1, lite single-thread build, used as the Engine Room players and judge. Source: https://github.com/official-stockfish/Stockfish and https://github.com/nmrugg/stockfish.js. It runs as a separate engine process (Node) or Web Worker (browser) speaking UCI; the unmodified engine files ship from the `stockfish` npm package with their license.
- **Rapier 2D** (`@dimforge/rapier2d-deterministic-compat` 0.21.0, Apache-2.0) by Dimforge, cross-platform deterministic build: https://github.com/dimforge/rapier.js
- **chess.js** 1.4.0 (BSD-2-Clause): https://github.com/jhlywa/chess.js
- **noble-curves / noble-hashes** 2.4.0 (MIT) by Paul Miller, for Ed25519, BLS12-381 and SHA-256: https://github.com/paulmillr/noble-curves
- **drand quicknet** public randomness by the League of Entropy: https://drand.love. The round 123 test vector matches https://github.com/noislabs/drand-verify.
- **ws** 8.23.0 (MIT): https://github.com/websockets/ws
- Higher or Lower fact sets: 2020 US census city populations (US Census Bureau), mountain heights and river lengths from public reference figures.

## Market and coin designs
- **pm-AMM** (Moallemi and Robinson, Paradigm, "pm-AMM: A Uniform AMM for Prediction Markets", 2024): the prediction-market AMM
  curve that `onair_markets` implements and the perps mark is read from. https://www.paradigm.xyz/2024/11/pm-amm
- **Meteora Dynamic Bonding Curve (DBC) and DAMM v2** by Meteora: show coins launch on a DBC pool and migrate to DAMM v2; `onair_coins`
  and the keepers call those programs. https://docs.meteora.ag
- **MagicBlock ephemeral rollups SDK** 0.18.0 (optional `er` feature of `onair_calls`, not in the devnet build): https://github.com/magicblock-labs/ephemeral-rollups-sdk

## Server (deploy/)
- **MediaMTX** 1.12.3 (MIT) by bluenviron: live video ingest (RTMP, WHIP) and HLS. https://github.com/bluenviron/mediamtx
- **Caddy** (Apache-2.0): HTTPS and the reverse proxy. https://caddyserver.com
- **PostgreSQL** 17 (PostgreSQL License): the indexer's database. https://www.postgresql.org
- **werift** 0.27.0 (MIT), CI only: a WebRTC client for the media rehearsal. https://github.com/shinyoshiaki/werift-webrtc

## Proof worker (services/proof-worker)
- **FFmpeg** 7.1.1 (GPL v2+ build with libx264): frame grabs and Verify clip segments. The Docker image copies the static `ffmpeg`/`ffprobe` binaries from `mwader/static-ffmpeg` (https://github.com/wader/static-ffmpeg); FFmpeg source: https://ffmpeg.org. It runs as a separate process.
- **@solana/kit** 8.6 (MIT) by Anza: https://github.com/anza-xyz/kit
- **livekit-server-sdk** 2.20 (Apache-2.0) by LiveKit: https://github.com/livekit/node-sdks
