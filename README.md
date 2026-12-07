# Onair

**Watch live. Call the moment.** Onair turns live video into Solana prediction markets. While a stream or a house game show is on air, viewers get 20-second Yes or No calls on what happens next. Each call locks on chain, the next 30 seconds of play decide it, and a signed result settles it on chain. Around the calls sit pm-AMM markets on how a show ends, odds perps on those markets' live probability, and a Show Coin for every creator.

Live on Solana **devnet** with free Play points: no real money, no mainnet. Every call, trade and coin you see is a real devnet transaction read back through the Onair indexer; the live build never falls back to sample data.

**Live app:** https://bigbenny1231.github.io/onair/

## For judges: try it in 60 seconds
1. Open the [live app](https://bigbenny1231.github.io/onair/) on a phone or desktop. A wallet is made for you in the browser, and your first call offers 1,000 free Play points; nothing to install.
2. Tap **Botball** (two AI-coached robot car teams). Rooms run only while someone watches, so the first call opens a few seconds after you arrive.
3. While the call shows **Live call** (20 s), tap **Yes** or **No** and hold to confirm. The call locks on chain, a public drand beacon starts the 30-second window, the house signs the result, and the program checks that signature before it pays out.
4. Open **Markets**: buy Yes or No on how a room's match ends (pm-AMM), or open a 2x long or short odds perp on that market's probability.
5. Open **Coins** or **Go live** to see the creator side: sign up, post a bond, launch a screened Show Coin, go live from OBS or straight from a phone browser.
6. [How the rooms work](https://bigbenny1231.github.io/onair/#/how-it-works) explains rounds, payouts and what the AI does and does not do.

## What was built during the hackathon (Dec 1 to 8, 2026)
Onair existed before the hackathon: the front end (Nov 22) and the seven Anchor programs, first off-chain services and first devnet deploy (Nov 24 to 30). The hackathon work took it from "deployed" to "live end to end on public devnet". [PRIOR_WORK.md](PRIOR_WORK.md) has the split, and pull requests #11 onward are the dated record:
- A real server for devnet (Hetzner): indexer and API on Postgres, house runner, keeper, settler, media server, one-tap deploy, an RPC gate for app traffic.
- The app switched from sample data to live chain data: real holder counts, prices, marks and positions.
- House calls opened and settled on chain by the house runner, a program upgrade to the 20-second call window, and house markets resolved from game results.
- AI coaches in Botball and an AI headline chess game in the Engine Room, under a hard monthly AI budget, running only while someone watches.
- Creator sign-up, fair-play bonds and Show Coin launches with AI screening.
- Live video: OBS over RTMP or a phone camera over WHIP, HLS for viewers.
- Odds perps live on public devnet with 2-second keeper marks, a three-week market and perp for every house room, and browser end-to-end tests.
- Judge-readiness pass (Dec 7): a corner referee for Botball (house-sim 0.1.1, old rounds still replay), rounds nobody called show their real result, and this README.

## Why Solana
A 20-second call only works if a bet confirms in under a second and costs a fraction of a cent, with many small bets a minute in every room. Calls, markets, perps and coins all settle on Solana; the house result is an Ed25519-signed message checked on chain through the instructions sysvar, and randomness comes from drand at lock.

## Programs on devnet
| Program | What it does | Address |
|---|---|---|
| onair_core | Play points, creator bonds, passes, reputation | [7bGjfPuW...](https://explorer.solana.com/address/7bGjfPuWL5GWKnGEDg4e25b1NZ4SgoPcZZCNXrCbSr79?cluster=devnet) |
| onair_calls | 20-second parimutuel calls, session keys, fee split | [7JugJKGo...](https://explorer.solana.com/address/7JugJKGoX7FBpsPNQ7vAUL7UEwubkV5Wob4dNVhP5bSk?cluster=devnet) |
| onair_proof | Signed verdicts, resolver staking, disputes | [TEX3wPwX...](https://explorer.solana.com/address/TEX3wPwX2XiMc6urY5HWs8YVvpHXv3NqbV6m56pDW4Q?cluster=devnet) |
| onair_markets | Segment and season markets, a thin wrapper over pm-AMM by CPI | [HB9SVUvB...](https://explorer.solana.com/address/HB9SVUvBKM1FnhgZMEA58qKN9Ub4MY9U5eeiUpmXh5ho?cluster=devnet) |
| onair_perps | Odds perps: knock-out, max gain reserved at open, hourly borrow | [D7WbCCyy...](https://explorer.solana.com/address/D7WbCCyyMBotsKHwyCjoTfk4cNELMXqK25BpkxAFFUyC?cluster=devnet) |
| onair_coins | Show Coins over Meteora Dynamic Bonding Curve, screened before listing | [2XuwhpuiM...](https://explorer.solana.com/address/2XuwhpuiMRNDdnuAqo3zP2K5JLbMSEyy1fRmZDfaniwW?cluster=devnet) |
| quorum_vaults | M-of-N agent vaults that seed liquidity | [BJ6UfFm5...](https://explorer.solana.com/address/BJ6UfFm5ZBMBHQATPutECdGc1GmeKxEMBZLBufxaBfWy?cluster=devnet) |

Every other devnet address (house streams, markets, perps, vaults, keeper) is in [devnet/deployed.json](devnet/deployed.json) and [devnet/bootstrap.json](devnet/bootstrap.json).

## How it fits together
```mermaid
flowchart LR
  V[Viewer app<br/>React + Vite] -- calls, trades, coins --> P[(Solana devnet<br/>7 Anchor programs)]
  V -- reads --> I[Indexer + API<br/>Postgres]
  I -- watches --> P
  H[House runner<br/>Botball, chess, Higher or Lower] -- open, lock, signed verdict --> P
  H -- 20 Hz feed + checkpoints --> R[Relay] --> V
  K[Keeper] -- perp marks every 2 s, settles --> P
  M[pm-AMM] <-- CPI --- P
  C[Creator<br/>OBS or phone] -- RTMP / WHIP --> MS[Media server] -- HLS --> V
```
House rooms are deterministic: the runner signs a state checkpoint every 2 seconds, and anyone can replay a round from its bundle and check the result (the room's **Proof** button runs that check in the browser).

## pm-AMM integration
Segment and season markets are pm-AMM pools opened through `onair_markets` by CPI; half of the 1% swap fee goes to the stream's creator through a permissionless `route_fees` instruction. Odds perps in `onair_perps` mark to a time-weighted pm-AMM price of their market, so the two products share one price. Each house room has a 30,000-point pm-AMM market and an odds perp with about 500 points of room per side, open through judging (perps trade until Dec 18, markets close Dec 27).

RPC: the server's chain reads and the app's RPC gate run on a Helius devnet endpoint (Helius free RPC bounty).

## Run it yourself
```bash
npm install
npm run dev        # http://localhost:5173
npm run build      # tsc -b && vite build  -> dist/
npm run preview    # serve dist on :4173
node scripts/review.mjs review            # screenshots (1440 + 390) and 5 flow videos -> review/
node scripts/review.mjs review --shots    # or --videos, --only=<name>
```
Requirements: Node 20+. The review script needs Playwright's chromium and ffmpeg.

Live build: https://bigbenny1231.github.io/onair/ (GitHub Pages, HashRouter, so routes look like `/#/live/night-run`).

### Demo controls
Params work before or after the hash, e.g. `/#/live/botball?call=12`.
- `?call=12`: in the sample build only, how long a call stays open, in seconds (default 12). On chain a call stays open 20 s (`OPEN_SECS`), then a 30-second watch window and a short verdict.
- `?nosting`: skip the ONAIR intro sting (it plays once per browser session and never under reduced motion).
- `/#/kit`: the design-system sheet (icons, coin marks by tier, creator marks, identicons, vault marks, ticker).
- Shortcuts:
  - `⌘K` / `Ctrl K`: command palette
  - `Y` / `N`: call Yes or No on the focused live call
  - Hold `Enter` / `Space`: confirm
  - `g` then `h|l|m|c|p`: go to Home, Live, Markets, Coins or your positions
  - `?`: list all shortcuts
- Play / Real switch in the header:
  - Play uses free points (1 SOL = 100 pts).
  - Real asks for an on-chain eligibility attestation first, and uses devnet test SOL with no value.
- First visit shows onboarding. Clear `localStorage["onair.onboarded"]` to see it again.

## Stack
Vite 8 · React 18 · TypeScript · Tailwind 3 (driven by a token layer) · Framer Motion (springs, shared-element `layoutId`, route transitions, reduced motion via `MotionConfig`) · Radix Dialog and vaul (desktop modal / mobile drag sheet) · cmdk · lightweight-charts v5 · GSAP 3 (intro sting and broadcast build-in only, lazy chunk) · zustand · canvas-confetti · Geist / Geist Mono / Inter Tight.

## Layout
```
src/
  design/tokens.ts     Single source for colour, type scale, radii, shadows, springs and easings (Tailwind config imports it)
  styles.css           Surfaces (glass / grain / glow), skeleton, broadcast textures, reduced-motion rules
  data/
    types.ts           Domain types (Stream, LiveCall, Perp, Coin, Vault, Proof, Position…)
    services/contracts.ts   The Services interface; each method notes its production Solana mapping
    math.ts timing.ts  Payout, Ride, perp and curve math; call phase timing
    mock/              Mock implementation: call engine (open→closed→watch→resolving→resolved), house tick feed, ledger, curves, perps
    fixtures.ts        Fictional creators, streams (creator and house), markets, coins and vaults
    index.ts           `api` (the active Services) plus hooks: useResource, useLiveCall, useChat, useWallet, useMark
  state/ui.ts          UI-only state (mode, sheets, toasts, palette, the moment)
  hooks/               media queries, tweening, rAF countdown, hotkeys, haptics
  components/
    icons/             The Onair icon set: 24-grid, round caps, optical stroke by size (one <Icon name> API)
    marks/             Generative SVG marks: CoinMark (metal rim, guilloché, engraved glyph, tier rings), CreatorMark (live ring, verified), Identicon (resolver/agent/holder), VaultMark, IconTile
    ui/                Button, Chip, Segmented, Tabs, Sheet, HoldButton, Toaster, Ticker (odometer digits), Sparkline…
    broadcast/         ON AIR bug, CountdownRing, SplitBar, LiveCallGraphic, LowerThird, OddsTicker
    flows/             CallPanel, CallSheet, RidePanel, Moment (result, Ride it, share card), Proof / Eligibility / Onboarding / Vault sheets
    house/             House channel renderers (Botball, chess, Higher or Lower) and the coach strip
    stream/ charts/ media/ layout/ brand/
  routes/              Home, Live (desktop grid / mobile swipe feed), StreamRoom, Markets (+ perp detail), Coins (+ curve), positions and vaults, Studio (9 tabs), Resolvers
```

## Data layer and how to swap it
UI code only talks to `api` and hooks from `@/data`. `api` must satisfy `Services` in `data/services/contracts.ts`.

| Service | Mock | Production mapping |
|---|---|---|
| streams | fixtures | Stream registry plus indexer / CDN (HLS); house channels drawn from the tick feed |
| calls | `mock/engine.ts`: open 20 s, lock, 30 s watch, about 4 s verdict | Parimutuel call program; multiplier 1 + 0.98 x losing / winning, no floor; voided calls refund |
| ride | rolls a win into the next call, rung by rung | Ride program; step 1 + 0.98 x bust / survive |
| markets | constant-product stand-in | pm-AMM segment, stream and season markets |
| perps | random-walk marks at 1 Hz, knock-out and gain cap | Turbo odds perps: knock-out, max gain reserved at open, hourly borrow |
| coins | bonding curve `p = 1e-8·s^1.6`, buy and sell | Show Coin curve program, graduation at 47M |
| vaults | NAV series and a signed agent log | Quorum agent vaults |
| proof | grade F / C / R / M proof object, replay bundle | Proof account, checkpoint or frame root, drand round |
| resolvers | registry, disputes and votes | Resolver staking and dispute program; bond 10% of pot, 5 to 50 SOL |
| studio, shows | go live, connect a game, bond, coin, sealed show pack | Creator programs; show pack commit and reveal |
| house | seeded sims, checkpoints every 2 s | House runner with a bonded feed key |
| wallet | in-memory ledger (Play pts / Real devnet SOL) | Wallet adapter and token accounts; eligibility via attestation |

`VITE_DATA=solana` (with `VITE_INDEXER_URL`) selects `src/data/solana`; any other build uses the sample layer. Subscriptions (`subscribe…`) are push-based, so websockets or Solana account subscriptions drop straight in.

## Design principles
- Broadcast language: tally-red ON AIR, lower thirds, odds ticker, a live call graphic that wipes in and out.
- One core loop with as few taps as possible: see call → Yes/No → hold to confirm → moment.
- Fast feedback: optimistic toasts, haptics, tweened split bars, odometer tickers, countdown rings.
- Signature motion: intro sting, stream-room broadcast build-in (veil, scan, corners, lower third, ticker wipe), call resolution choreography (lock → verifier → stamp → next call).
- Motion honours `prefers-reduced-motion`. Video is not fetched until on screen (hero after load) and only plays in view.
- Performance: every route but Home is a lazy chunk; sheets, palette and the moment overlay load after first paint; below-fold Home sections mount as they approach the viewport.

## Review artefacts
- `review/screens`: d-* (1440×900) and m-* (390×844), plus full-page variants and sheets.
- `review/videos`: 01 sting→landing→stream, 02 call and result, 03 mobile feed, 04 perp trade, 05 coin buy (mp4).
- `scripts/shots-docker.sh dist review/after`: 1440 and 390 screenshots in the Playwright container.

The sample data layer (`src/data/mock`, used only by builds with no chain set) uses fictional names and numbers. See CREDITS.md for open-source parts and media licences.
