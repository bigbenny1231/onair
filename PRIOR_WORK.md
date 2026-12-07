# Prior work

The Solana Foundation "Perps and Prediction Markets" hackathon runs Dec 1-8, 2026. Onair existed before it; this file says what was
there and what was added during the hackathon. The git history has every commit with its date.

## Before Dec 1 (built Nov 22-30, 2026)
The last commit before the hackathon is `3bf500a` (Nov 30, 2026). By then the repository had:
- The front end: every screen, motion and broadcast element, the typed service contracts and a sample data layer (tag
  `baseline-2026-11-22`, commit d132215, Nov 22).
- The Anchor programs: calls, markets (pm-AMM), perps, coins, core, proof and quorum vaults, with their tests.
- First versions of the off-chain services: indexer, house runner, proof worker and agents, and the app's Solana data layer.
- A devnet bootstrap: programs deployed and protocol accounts set up on devnet (Nov 30).

## Added during the hackathon (Dec 1 onward)
Pull requests #11 onward on `main`, each merged with its date:
- A real server for devnet: Caddy, Postgres, the indexer, the house runner, keeper and settler on a Hetzner box, with a one-tap
  deploy workflow and an RPC gate for the app.
- The live app on devnet with no sample data: indexer reads, real holder counts and prices, creator sign-up, bonds, coin launches with
  AI coin screening, and fixes from full sweeps against public devnet.
- House calls opened on chain by the house runner; a 20 s call window (program upgrade, rebuilt as SBPF v3).
- AI play in the house rooms (AI coaches in Botball, AI-headline chess) only while someone watches, and a "How the rooms work" page.
- Live video: OBS over RTMP and a phone camera over WHIP through MediaMTX, HLS for viewers, AAC audio for older iPhones, and an
  honest connection status on the phone.
- Perps open on public devnet: steady keeper mark updates, and a perp chart with a day of history.
- Browser end-to-end tests, media and devnet rehearsals in CI.
- A three-week pm-AMM market and odds perp for every house room, so they stay open through judging (#33), and room display fixes (#34).
- Judge-readiness pass (Dec 7): a Botball corner referee (house-sim 0.1.1, version-gated so older rounds still replay), rounds nobody called show their real result, test accounts left out of discovery, perps named by the question they track, and a README for judges.

Open-source parts are credited in CREDITS.md.
