# Onair full build: waves

Branch `build/onair-v1` off the Nov 22 front end (tag `baseline-2026-11-22`). Work lands by wave through PRs;
nothing merges to `main` without Andrew's yes. Each wave ends with an Opus 5.5 review gate (tests, diff review,
invariants, banned words, red/amber/green).

| Wave | What | Output |
|---|---|---|
| 0 | Toolchain (Docker Anchor image, LiteSVM), workspace, frozen interfaces | this commit |
| 1 | Programs in parallel: core + proof; calls + Ride; perps + markets (pm-AMM); coins (DBC) + vaults | 7 programs, LiteSVM tests, math proptests |
| 2 | Off chain: TS SDK + `src/data/solana`; house runner (Botball, Engine Room, Higher or Lower, drand); indexer (Postgres); agent runner + AI gateway (Ollama/Claude); proof worker; Bridge | services with local fallbacks |
| 3 | Front end delta, same look: Ride rows and crash meter, Studio screens, resolver registry and disputes, Verify replay, coin sell, copy fixes, tilt and `?win=1` removed | UI on real services |
| 4 | Local end to end (validator + services + Playwright), then devnet deploy and soak | live devnet URL |

## Environment notes
- Devnet RPC is not reachable from the build sandbox, so devnet deploys run from a GitHub Action
  (`.github/workflows/devnet.yml`, wave 4) with a devnet-only deployer funded from the faucet.
- Hosted pieces (Hetzner, Supabase, LiveKit, Helius, Anthropic and Gemini keys) need Andrew's accounts; every
  service has a local fallback (Postgres in Docker, local WebSocket, Ollama, scripted agents) until then.
