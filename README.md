# Onair: production front end

**Watch live. Call the moment. Get paid.** Live streams become Solana prediction markets: 30-second live calls, segment markets, odds perps, show coins and streamer bonds.

This is the real app shell and design system, not a mockup. Every screen runs on a **mock data layer** behind typed service contracts. To go live, you swap one module for the Solana and indexer implementation, and no UI code changes.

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
Params work before or after the hash, e.g. `/#/live/fruit-machine?call=12&win=1`.
- `?call=12`: live call length in seconds (default 30).
- `?win=1`: force the next call you make to resolve in your favour, for demoing the win moment.
- `?nosting`: skip the ONAIR intro sting (it plays once per browser session and never under reduced motion).
- `/#/kit`: the design-system sheet (icons, coin marks by tier, creator marks, identicons, vault marks, ticker).
- Shortcuts:
  - `⌘K` / `Ctrl K`: command palette
  - `Y` / `N`: call Yes or No on the focused live call
  - Hold `Enter` / `Space`: confirm
  - `g` then `h|l|m|c|p`: go to Home, Live, Markets, Coins or Portfolio
  - `?`: list all shortcuts
- Play / Real switch in the header:
  - Play uses free points (1 SOL = 100 pts).
  - Real runs a mock eligibility check (region, age and wallet) first.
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
    mock/              Mock implementation: call engine (open→closed→resolving→resolved), ledger, curves, perps
    fixtures.ts        Fictional creators, streams, markets, coins and vaults
    index.ts           `api` (the active Services) plus hooks: useResource, useLiveCall, useChat, useWallet, useMark
  state/ui.ts          UI-only state (mode, sheets, toasts, palette, the moment)
  hooks/               media queries, tweening, rAF countdown, hotkeys, haptics
  components/
    icons/             The Onair icon set: 24-grid, round caps, optical stroke by size (one <Icon name> API)
    marks/             Generative SVG marks: CoinMark (metal rim, guilloché, engraved glyph, tier rings), CreatorMark (live ring, verified), Identicon (resolver/agent/holder), VaultMark, IconTile
    ui/                Button, Chip, Segmented, Tabs, Sheet, HoldButton, Toaster, Ticker (odometer digits), Sparkline…
    broadcast/         ON AIR bug, CountdownRing, SplitBar, LiveCallGraphic, LowerThird, OddsTicker
    flows/             CallPanel, CallSheet, Moment (win/loss + share card), Proof / Eligibility / Onboarding / Vault sheets
    stream/ charts/ media/ layout/ brand/
  routes/              Home, Live (desktop grid / mobile swipe feed), StreamRoom, Markets (+ perp detail), Coins (+ curve), Portfolio (+ Earn), Studio
```

## Data layer and how to swap it
UI code only talks to `api` and hooks from `@/data`. `api` must satisfy `Services` in `data/services/contracts.ts`.

| Service | Mock | Production mapping |
|---|---|---|
| streams | fixtures | Stream registry program plus indexer / CDN (HLS) |
| calls | `mock/engine.ts` timer, pool flow and resolution | Parimutuel call program; resolution via Proof of Moment (frame-hash commits, AI verdict, resolver quorum, dispute window) |
| perps | random-walk marks at 1 Hz | Odds-perp program; mark = TWAP of AMM and live calls |
| coins | bonding curve `p = 1e-8·s^1.6` | Show Coin curve program with graduation; perks, votes and fundraising gated on holdings |
| vaults | static APYs | Earn vault program (LP to call pools, bonds) |
| proof | generated proof object | Proof account and archival frame store |
| wallet | in-memory ledger (Play pts / Real SOL) | Wallet adapter and token accounts; eligibility via attestation |

To ship, implement `Services` (e.g. `data/solana/index.ts`) and change the one import in `data/index.ts`. Subscriptions (`subscribe…`) are push-based, so websockets or Solana account subscriptions drop straight in.

## Design principles
- Broadcast language: tally-red ON AIR, lower thirds, odds ticker, a live call graphic that wipes in and out.
- One core loop with as few taps as possible: see call → Yes/No → hold to confirm → moment.
- Fast feedback: optimistic toasts, haptics, tweened split bars, odometer tickers, countdown rings.
- Signature motion: intro sting, stream-room broadcast build-in (veil, scan, corners, lower third, ticker wipe), call resolution choreography (lock → verifier → stamp → next call).
- Motion honours `prefers-reduced-motion`. Video is not fetched until on screen (hero after load) and only plays in view.
- Performance: every route but Home is a lazy chunk; sheets, palette and the moment overlay load after first paint; below-fold Home sections mount as they approach the viewport.

## Review artefacts
- `review/screens`: d-* (1440×900) and m-* (390×844), plus full-page variants and sheets.
- `review/videos`: 01 sting→landing→stream, 02 call and win, 03 mobile feed, 04 perp trade, 05 coin buy (mp4).

All names, numbers and markets are fictional. See CREDITS.md for media licences.
