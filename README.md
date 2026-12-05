# Onair: production front end

**Watch live. Call the moment.** Live streams and house channels become Solana prediction markets: 30-second calls, Ride, segment markets, odds perps, show coins and streamer bonds. Real mode runs on devnet test SOL, which has no value.

This is the real app. The live build reads Solana devnet through the Onair indexer and every call, bet, coin and perp trade is a real devnet transaction; it never falls back to sample data. Every screen sits behind typed service contracts with two implementations: `src/data/solana` (devnet or a local validator) and `src/data/mock` (a sample data layer, used only by builds with no chain set, for offline demos and screenshots).

## Run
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
  - Real runs a mock eligibility check (region, age and wallet) first, and uses devnet test SOL with no value.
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

To ship, implement `Services` (e.g. `data/solana/index.ts`) and change the one import in `data/index.ts` (planned behind `VITE_DATA=solana`). Subscriptions (`subscribe…`) are push-based, so websockets or Solana account subscriptions drop straight in.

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

All names, numbers and markets are fictional. See CREDITS.md for media licences.
