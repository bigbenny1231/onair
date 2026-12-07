/**
 * Services on Solana: the same contracts as mock/, backed by a ChainPort (sdkPort.ts on @onair/sdk), the
 * indexer REST API (indexer.ts) and RPC websocket subscriptions. Money paths (calls, rides, markets, perps,
 * coins, vaults, bonds, resolvers, disputes, wallet, proof) read and write the chain. The house feed, coach
 * cards, replay bundles and room chat come from services/relay (relay.ts, house.ts); with no relay the house
 * channels show an offline state (no simulated feed). What has no chain or relay side here (LiveKit go-live,
 * Bridge keys and show packs, all Studio's) still comes from `base`.
 *
 * Units: the UI shows Play in pts and Real in SOL; pools, bonds and exposure in SOL-equivalent (pts / 100).
 * The chain holds base units (pts 6 dp, lamports 9 dp); @onair/sdk toBase / fromBase / toSolEq convert.
 */
import { CALL_PHASE, DISPUTE_STATUS, FUND_STATUS, fromBase, GRADE_LETTER, MARKET_STATUS, math, dbcMath, OUTCOME, RESOLVER_EXIT_DELAY_SECS, RIDE_STATUS, toBase, toSolEq, VERDICT_STATUS, VOID_REFUND_SECS, VOTE_ACTION, VOTE_STATUS } from "@onair/sdk";
import { pmAmmPricePpm } from "./pmamm";
import { curveFigures, decimalsOf, estimateView, type CoinCurveFigures } from "./coinCurve";
import { bumpCatalog, hueColor, publishedPerks } from "../dynamic";
import { coins as fxCoins, perps as fxPerps, questions as fxQuestions, segmentMarkets as fxMarkets, streams as fxStreams } from "../fixtures";
import { browserStorage, savePerkEdit, withSavedPerks } from "./profileStore";
import { disputeBond, fromUnit, payoutMultiplier, perpPnl, perpQuote, toUnit, winPayout } from "../math";
import { LOCK_MS } from "../timing";
import type { ChatMsg, Services, StudioState, Unsub, WalletState } from "../services/contracts";
import type { CallStatus, ChainFundState, Coin, Dispute, LiveCall, Mode, Perp, Position, Proof, ProofStep, Resolver, Ride, SegmentMarket, Side, Vault, VaultLogEntry, Vote } from "../types";
import { changeKnown, holdersKnown, type Catalog, type Indexer, type IxPosition } from "./indexer";
import { solanaHouse } from "./house";
import { CHANNEL_OF, type ChatClient, type HouseFeed } from "./relay";
import type { CallView, ChainPort, FundStatus, RideView, TxResult } from "./port";
import { plainError } from "@/lib/rpcErrors";
import { voidReasonOf } from "@/lib/callResult";
import { verifyClip as runVerifyClip, type ProofFetch } from "./proofCheck";

const MARKET_VOID = MARKET_STATUS.VOID, MARKET_COLLECTED = MARKET_STATUS.COLLECTED;
/** Real-mode sales whose follow-up unwrap did not go through: the proceeds wait in the owner's wSOL account. */
const UNWRAP_NOTE = "Sold. The proceeds are in a wrapped SOL account: Withdraw (Portfolio) turns them into SOL.";

export interface ModeSource { get(): Mode; subscribe(cb: () => void): Unsub }
/** What the chain has no side for: the static catalog and the studio / show / house fallbacks. The mock layer satisfies it in tests. */
export type BaseServices = { streams: Pick<Services["streams"], "list" | "get" | "creator">; coins: Pick<Services["coins"], "curvePrice"> } & Pick<Services, "studio" | "shows" | "house">;
export interface SolanaDeps {
  port: ChainPort; indexer: Indexer; catalog: Promise<Catalog>; base: BaseServices; mode: ModeSource;
  proofUrl: string; fetch?: ProofFetch; now?: () => number;
  /** services/relay: live house feed and room chat (absent: local sim, no chat). */
  feed?: HouseFeed; chat?: ChatClient; relayUrl?: string; liveUrl?: string; cluster?: "devnet" | "localnet" | "mainnet";
  /** Trust the relay-supplied drand chain key (explicit localnet on a loopback RPC only; see HouseDeps.trustRelayDrand). */
  trustRelayDrand?: boolean;
  /** Poll interval for things with no account to subscribe to (ms). */
  pollMs?: number;
  /** The agents service base (its GET /text/:hash serves the text of a fund title or a vote question; the indexer serves call questions). */
  textUrl?: string;
  /** Studio + Show services on chain (studio.ts); without it they fall back to `base`. */
  studio?: { studio: Services["studio"]; shows: Services["shows"] };
  /** Loads the catalog again (the indexer, else the catalog file): streams and coins a creator published after this page loaded. */
  reloadCatalog?: () => Promise<Catalog>;
  /** Tell the person something (toast): claimed wins and refunds, a payout that is waiting. */
  notify?: (t: { title: string; body?: string; tone?: "yes" | "no" | "tally" | "neutral" }) => void;
  /** The Show Coin ticker a wallet created (its StudioPort coinOf); used to refuse perk edits by anyone else. */
  coinSymbolOf?: (owner: string) => Promise<string | undefined>;
}

/** DBC Show Coin base mints use 6 decimals unless the pool's config states others (coinDecimals reads them once the pool was read). */
const COIN_DECIMALS = 6;
const money = (v: number, m: Mode) => (m === "play" ? `${Math.round(v).toLocaleString("en-US")} pts` : `${v.toFixed(3)} SOL`);
const shortAddr = (a: string) => (a.length > 8 ? `${a.slice(0, 4)}…${a.slice(-3)}` : a);
const sideOf = (o: number): Side | undefined => (o === OUTCOME.YES ? "YES" : o === OUTCOME.NO ? "NO" : undefined);
const sideCode = (s: Side) => (s === "YES" ? OUTCOME.YES : OUTCOME.NO);
const round = (v: number, mode: Mode) => +v.toFixed(mode === "play" ? 0 : 4);
const ui = (mode: Mode, base: bigint) => fromBase(mode, base);
const sol = (mode: Mode, base: bigint) => toSolEq(mode, base);
/** Placeholder texts the indexer serves when nobody published a question's text. */
/** Shown when no source gives a text that hashes to the call's on-chain question hash. */
export const UNVERIFIED = "Checking the question…";
const defaultQuestion = (q?: string | null) => !q || /^Call #\d+$/.test(q) || q === "Survives the next rung?";

/** Background reads must never surface as unhandled rejections (RPC down, account missing). */
const quiet = (p: Promise<unknown>) => p.catch(() => undefined);

class Hub<T> {
  private s = new Set<(v: T) => void>();
  on(cb: (v: T) => void): Unsub { this.s.add(cb); return () => { this.s.delete(cb); }; }
  emit(v: T) { this.s.forEach((cb) => cb(v)); }
}

async function sha256HexBytes(text: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Pending positions older than 10 minutes are dropped: a send that never landed must not stay on screen. */
export const reapPending = (positions: Position[], nowMs: number): Position[] => positions.filter((p) => !(p.status === "pending" && nowMs - p.at > 10 * 60_000));

export function createSolanaServices(d: SolanaDeps): Services {
  const { port, indexer, base, mode } = d;
  // The chain's clock decides lock, watch and verdict timing (the device clock can be minutes off); d.now only moves it later (tests).
  const now = () => { const chain = port.nowSecs() * 1000; return d.now ? Math.max(d.now(), chain) : chain; };
  const pollMs = d.pollMs ?? 5000;
  let catalog: Catalog = { streams: [], markets: [], perps: [], coins: [], vaults: [] };
  /**
   * The catalog (from the indexer or a catalog file) only NAMES accounts: every address is pinned to the program-owned account it must be
   * before it is used for a transaction (RT-E-3). An entry that fails is dropped, so nothing is built for it.
   */
  const pinnedOk = new Set<string>();
  async function pinCatalog(c: Catalog): Promise<Catalog> {
    if (!port.pinCatalogAddress) return c;
    const raw = port.pinCatalogAddress.bind(port);
    // Only a pass is remembered: a refreshed catalog pins just the accounts it did not have before (the public RPC is shared).
    const pin = async (...a: Parameters<typeof raw>) => { const k = JSON.stringify(a); if (pinnedOk.has(k)) return true; const r = await raw(...a); if (r !== false) pinnedOk.add(k); return r; };
    type Opts = { house?: boolean; stream?: string; streams?: string[]; label?: string; sym?: string };
    const keep = async <T extends Partial<Record<Mode, string>>>(items: T[], kind: "stream" | "market" | "perp" | "coin", opts: (x: T, m: Mode) => Opts | null = () => ({})): Promise<T[]> =>
      Promise.all(items.map(async (x) => {
        const out = { ...x } as T;
        for (const m of ["play", "real"] as Mode[]) {
          const a = x[m]; if (!a) continue;
          const o = opts(x, m);
          if (o === null || (await pin(kind, a, m, o)) === false) delete out[m];
        }
        return out;
      })).then((xs) => xs.filter((x) => x.play || x.real));
    // Streams first: the other kinds are then bound to the pinned stream address of the entry the app's own list puts them on (RT-E-3).
    const streams = await keep(c.streams, "stream", (x) => ({ house: x.id in CHANNEL_OF, label: x.id }));
    const streamOf = (sid: string | undefined, m: Mode) => streams.find((s) => s.id === sid)?.[m];
    const onStream = (sid: string | undefined) => (_x: unknown, m: Mode): Opts | null => {
      const stream = streamOf(sid, m);
      return stream ? { stream, house: !!sid && sid in CHANNEL_OF } : null; // no pinned stream for it: nothing to hang the entry on
    };
    // A market or perp hangs on the stream the indexer names for it (the pin then checks the account really points there); an entry the
    // indexer does not describe falls back to the app's own list of which stream carries it.
    const [ixMarkets, ixPerps] = await Promise.all([indexer.markets().catch(() => undefined), indexer.perps().catch(() => undefined)]);
    const onStreamAddr = (addr: string | undefined, m: Mode): Opts | null => {
      const e = addr ? streams.find((s) => s[m] === addr) : undefined;
      return e ? { stream: addr!, house: e.id in CHANNEL_OF } : null;
    };
    const [markets, perps, coins] = await Promise.all([
      keep(c.markets, "market", (x, m) => { const r = ixMarkets?.find((y) => y.id === x[m]); return r?.streamId ? onStreamAddr(r.streamId, m) : onStream(fxMarkets.find((f) => f.id === x.id)?.streamId)(x, m); }),
      keep(c.perps, "perp", (x, m) => { const r = ixPerps?.find((y) => y.id === x[m]); return r?.streamId ? onStreamAddr(r.streamId, m) : onStream(fxPerps.find((f) => f.sym === x.sym)?.streamId)(x, m); }),
      // A coin is bound only to the creator streams that list it: never to a house channel (whose fixture may still carry a demo symbol that a
      // creator's real coin shares), so a creator's $BOTS is neither attached to Botball nor dropped because Botball's account holds another mint.
      keep(c.coins, "coin", (x, m) => ({ sym: x.sym, streams: fxStreams.filter((s) => s.coin === x.sym && s.kind !== "house" && !(s.id in CHANNEL_OF)).map((s) => streamOf(s.id, m)).filter((a): a is string => !!a) })),
    ]);
    return { ...c, streams, markets, perps, coins };
  }
  const ready = d.catalog.then(async (c) => { catalog = await pinCatalog(c).catch(() => ({ ...c, streams: [], markets: [], perps: [], coins: [] })); return catalog; });

  /** Pick up streams and coins published since the last look (data/index.ts calls this when the indexer's lists changed). */
  let lastCatalog = "";
  /** True when every entry was pinned; false when some were dropped (a 429 while pinning): the caller asks again soon. */
  async function refreshCatalog(): Promise<boolean> {
    await ready;
    if (!d.reloadCatalog) return true;
    const c = await d.reloadCatalog();
    const sig = JSON.stringify(c);
    if (sig === lastCatalog) return true;
    if (!c.streams.length) return true;
    const pinned = await pinCatalog(c).catch(() => undefined);
    if (!pinned) return false;
    const count = (x: Catalog) => [x.streams, x.markets, x.perps, x.coins].reduce((n, l) => n + l.reduce((m, e) => m + (e.play ? 1 : 0) + (e.real ? 1 : 0), 0), 0);
    catalog = pinned;
    // A coin a view asked about before this page's catalog had its mint (launched after the page loaded): read its pool now.
    readWantedCoins();
    const whole = count(pinned) >= count(c);
    if (whole) lastCatalog = sig; // a partial pin is tried again, only the missing accounts cost RPC (passes are remembered)
    return whole;
  }

  const addrOf = (list: ({ [k: string]: unknown } & Partial<Record<Mode, string>>)[], key: string, k: string, m: Mode) => list.find((x) => x[key] === k)?.[m];
  const streamAddr = (id: string, m: Mode) => addrOf(catalog.streams, "id", id, m);
  const streamIdOf = (addr: string) => catalog.streams.find((s) => s.play === addr || s.real === addr)?.id;

  // ---------------------------------------------------------------- wallet state
  let wallet: WalletState = { balance: { play: 0, real: 0 }, positions: [], address: "", eligible: false, pnl30: { play: 0, real: 0 } };
  const walletHub = new Hub<void>();
  const setWallet = (p: Partial<WalletState>) => { wallet = { ...wallet, ...p }; walletHub.emit(); };
  const addPosition = (p: Position) => setWallet({ positions: [p, ...wallet.positions.filter((x) => x.id !== p.id)] });
  const updatePosition = (id: string, patch: Partial<Position>) => setWallet({ positions: wallet.positions.map((p) => (p.id === id ? { ...p, ...patch } : p)) });
  const positionById = (id: string) => wallet.positions.find((p) => p.id === id);

  async function refreshWallet() {
    const owner = port.owner();
    if (!owner) return;
    const md = mode.get();
    // Best effort: a 429 on one read must not drop the rest, nor fail the connect that just minted the points. A read that fails keeps the last value.
    const ok = <T,>(p: Promise<T> | undefined): Promise<T | undefined> => (p ?? Promise.resolve(undefined)).then((v) => v, () => undefined);
    const [bal, eligible, ix, board, app, wsol, fee] = await Promise.all([ok(port.balances(owner)), ok(port.eligible(owner)), ok(indexer.wallet(owner)), ok(indexer.leaderboard(md, 30, 500)), ok(port.appBalances(owner)), ok(port.wrappedSol?.(owner)), ok(port.walletKind?.() === "burner" ? port.lamports?.(owner) : undefined)]);
    const patch: Partial<WalletState> = { address: shortAddr(owner), freePoints: port.walletKind?.() !== "standard", testWallet: port.walletKind?.() === "burner" };
    if (bal) patch.balance = { play: ui("play", bal.play), real: ui("real", bal.real) };
    if (eligible !== undefined) patch.eligible = eligible;
    if (wsol !== undefined) patch.wrappedSol = ui("real", wsol);
    if (app) patch.appWallet = { play: ui("play", app.play), real: ui("real", app.real) };
    if (fee !== undefined) patch.feeSol = Number(fee) / 1e9;
    if (board) patch.rank = board.find((r) => r.wallet === owner)?.rank;
    // Reap pending positions older than 10 minutes even when the indexer is down: a send that never landed must not stay on screen.
    const reaped = reapPending(wallet.positions, now());
    if (reaped.length !== wallet.positions.length) patch.positions = reaped;
    if (ix) {
      patch.pnl30 = { play: round(toUnit(ix.pnl30.play, "play"), "play"), real: round(ix.pnl30.real, "real") };
      // Indexed positions are the record once a transaction lands; keep local ones the indexer has not seen yet.
      const served = ix.positions.map(fromIndexerPosition);
      const ids = new Set(served.map((p) => p.id));
      const addrOfKey = (k?: string) => calls.get(k ?? "")?.address ?? k;
      const callsSeen = new Set(served.filter((p) => p.kind === "call").map((p) => addrOfKey(p.callId)));
      const ridesSeen = new Set(served.filter((p) => p.kind === "ride").map((p) => p.rideId));
      const keep = (patch.positions ?? wallet.positions).filter((p) => !ids.has(p.id) && !(p.kind === "call" && callsSeen.has(addrOfKey(p.callId))) && !(p.kind === "ride" && ridesSeen.has(p.rideId)));
      const merged = served.map((p) => {
        const mine = wallet.positions.find((x) => x.id === p.id) ?? wallet.positions.find((x) => x.kind === p.kind && ((p.kind === "call" && addrOfKey(x.callId) === addrOfKey(p.callId)) || (p.kind === "ride" && x.rideId === p.rideId)));
        if (!mine) return p;
        // A perp this session closed (its close landed) stays closed while the indexer still lists it open: the indexer only drops it once it
        // has ingested the close, which on a busy public RPC can take a while.
        if (p.kind === "perp" && p.status === "open" && mine.status === "closed") return mine;
        const closedPerp = p.kind === "perp" && p.status === "closed" ? { sym: mine.sym, side: mine.side, size: mine.size, lev: mine.lev, entry: mine.entry } : {};
        return { ...p, label: mine.label, tx: p.tx ?? mine.tx, ...closedPerp };
      });
      patch.positions = [...merged, ...keep].sort((a, b) => b.at - a.at);
      void quiet(scanClaims(owner, served, addrOfKey));
    }
    setWallet(patch);
    // The indexer has no market (pm-AMM) positions: they are rebuilt from the wallet's YES / NO outcome tokens, so Sell and Portfolio work after a reload.
    void quiet(restoreMarketPositions(owner, md));
  }
  /** Market positions this session bought, sold or refunded, and when: a balance read that started before such a trade must not undo it. */
  const marketTouched = new Map<string, number>();
  /** The exact outcome tokens (base units) behind a market position, when known: a sale sends exactly these (no float round trip). */
  const marketSharesBase = new Map<string, bigint>();
  async function restoreMarketPositions(owner: string, md: Mode) {
    if (!port.marketShares) return;
    await ready;
    const entries = catalog.markets.filter((e) => e[md]).map((e) => ({ id: e.id, link: e[md]! }));
    if (!entries.length) return;
    const started = now();
    const held = await port.marketShares(owner, entries.map((e) => e.link));
    if (port.owner() !== owner || mode.get() !== md) return; // the wallet or the mode changed while reading
    const ix = entries.some((e) => !marketInfo.has(e.id)) ? await indexer.markets().catch(() => undefined) : undefined;
    let positions = wallet.positions; let changed = false;
    for (const { id, link } of entries) {
      const h = held[link];
      if (!h) continue; // unread: keep what is on screen
      for (const side of ["YES", "NO"] as const) {
        const base = side === "YES" ? h.yes : h.no;
        const pid = `${link}:${side}`;
        const touched = marketTouched.get(pid);
        if (touched !== undefined && touched >= started - 5_000) continue;
        const cur = positions.find((p) => p.id === pid);
        if (base <= 0n || cur?.status === "pending") continue;
        const shares = sol(md, base);
        marketSharesBase.set(pid, base);
        if (cur?.status === "open") {
          if (cur.shares !== shares) { positions = positions.map((p) => (p.id === pid ? { ...p, shares } : p)); changed = true; }
          continue;
        }
        // Held on chain, not on screen (a reload, another tab): what it cost is not known here, so it is valued at the market's price now.
        const row = ix?.find((x) => x.id === link);
        const info = marketInfo.get(id) ?? (row ? { question: (row.question ?? "").trim() || "Untitled market", streamId: (row.streamId ? streamIdOf(row.streamId) : undefined) ?? fxMarkets.find((f) => f.id === id)?.streamId } : undefined);
        const st = marketState.get(id);
        const yes = st && st.mode === md ? st.yes : 50;
        const px = side === "YES" ? yes : 100 - yes;
        const position: Position = { id: pid, kind: "market", label: info?.question ?? id, side, size: round(toUnit((shares * px) / 100, md), md), entry: px, shares, marketId: id, streamId: info?.streamId, status: "open", mode: md, at: now() };
        positions = [position, ...positions.filter((p) => p.id !== pid)];
        changed = true;
      }
    }
    if (changed) setWallet({ positions });
  }
  // ---- claims: settled wins pay into the app wallet on claim, and an overturned verdict owes wronged positions a share of the dispute pool.
  const doneClaims = new Set<string>();
  const dueWins = new Set<string>();
  const dueInfo = new Map<string, { refund: boolean; amount: number; mode: Mode }>();
  const said = new Set<string>();
  const dueDisputes = new Map<string, { call: string; ride?: string }>();
  async function scanClaims(owner: string, served: Position[], addrOfKey: (k?: string) => string | undefined) {
    for (const p of served.slice(0, 20)) {
      if (p.kind === "call" && p.callId && (p.status === "won" || p.status === "closed" || p.status === "lost")) {
        const call = addrOfKey(p.callId) ?? p.callId;
        if (doneClaims.has(call)) continue;
        const [pos, v] = await Promise.all([port.callPosition(call, owner), port.verdict(call)]);
        if (!pos) continue;
        if (p.status !== "lost" && !pos.claimed) { dueWins.add(call); dueInfo.set(call, { refund: p.status === "closed", amount: p.payout ?? p.size, mode: p.mode }); } else dueWins.delete(call);
        const overturned = !!v && v.status === VERDICT_STATUS.OVERTURNED && v.originalOutcome !== undefined && v.outcome !== v.originalOutcome;
        if (overturned && !pos.disputeClaimed) dueDisputes.set(call, { call }); else dueDisputes.delete(call);
        if ((pos.claimed || p.status === "lost") && (!v || v.status === VERDICT_STATUS.FINAL)) doneClaims.add(call);
      } else if (p.kind === "ride" && p.rideId && p.status === "lost") {
        const rv = await port.ride(p.rideId);
        if (!rv || rv.status !== RIDE_STATUS.BUSTED || !rv.rungCall) continue;
        const [v, rider] = await Promise.all([port.verdict(rv.rungCall), port.rider(p.rideId, owner)]);
        const overturned = !!v && v.status === VERDICT_STATUS.OVERTURNED && v.originalOutcome !== undefined && v.outcome !== v.originalOutcome;
        const k = `ride:${p.rideId}`;
        if (overturned && rider && !rider.disputeClaimed) dueDisputes.set(k, { call: rv.rungCall, ride: p.rideId }); else dueDisputes.delete(k);
      }
    }
    // Without a live session key or a burner, claiming opens a wallet popup: the user claims on purpose (Portfolio), nothing pops up unasked.
    if (port.canSignSilently()) for (const call of [...dueWins]) void quiet(claimDue(call, owner));
    setWallet({ claimable: { wins: dueWins.size, disputes: dueDisputes.size } });
  }
  const claimTries = new Map<string, number>(); // call → attempts (at most 3)
  const claiming = new Set<string>();
  const claimedToast = (call: string) => {
    const i = dueInfo.get(call);
    d.notify?.(i?.refund
      ? { title: "Refunded", body: `${money(i.amount, i.mode)} is back in your balance`, tone: "neutral" }
      : { title: "You won", body: i ? `${money(i.amount, i.mode)} added to your balance` : "Your payout was added to your balance", tone: "yes" });
  };
  async function claimDue(call: string, owner: string) {
    const n = claimTries.get(call) ?? 0;
    if (n >= 3 || claiming.has(call)) return;
    claiming.add(call);
    try {
      const pos = await port.callPosition(call, owner);
      if (!pos || pos.claimed) { claimTries.set(call, 3); return; }
      claimTries.set(call, n + 1);
      await port.claim({ call, owner });
      claimTries.set(call, 3);
      dueWins.delete(call);
      claimedToast(call);
      afterTx();
    } catch {
      /* tried again on a later refresh; after the third try the person is told a payout is waiting */
      if ((claimTries.get(call) ?? 0) >= 3 && dueWins.has(call) && !said.has(call)) { said.add(call); d.notify?.({ title: "A payout is waiting", body: "Open Portfolio and tap Claim to collect it.", tone: "tally" }); }
    } finally { claiming.delete(call); }
  }
  port.onOwner(() => {
    void quiet(refreshWallet());
    // A wallet that connects after the coin views loaded (a reload reconnects late): read what it holds of each coin now, not at the next list poll.
    held.clear();
    void ready.then(() => { const md = mode.get(); for (const e of catalog.coins) if (e[md]) void quiet(refreshHeld(e.sym, md)); });
  });
  // Slow and only while the page is visible: the public RPC is shared by every phone, and account subscriptions push the changes that matter.
  const walletPoll = setInterval(() => { if (port.owner() && !(typeof document !== "undefined" && document.hidden)) void quiet(refreshWallet()); }, pollMs * 6);
  void walletPoll;

  async function ensureOwner() { return port.owner() ?? (await port.connect()); }
  const receipt = (tx: TxResult, position: Position) => ({ ok: true as const, tx: tx.signature, at: now(), position: { ...position, status: "open" as const, tx: tx.signature } });
  const afterTx = () => { void quiet(refreshWallet()); };

  // ---------------------------------------------------------------- calls: registry, questions, live state
  const calls = new Map<string, { address: string; stream: string; streamId: string; mode: Mode; view?: CallView; live?: LiveCall }>();
  const callKey = (v: { index: number; stream: string }) => `#${v.index}·${v.stream.slice(0, 4)}`;
  /** The UI key for a call address: the one the live view registered, else the address itself. */
  function keyFor(address: string, stream: string, streamId: string | undefined, m: Mode): string {
    for (const [k, c] of calls) if (c.address === address) return k;
    calls.set(address, { address, stream, streamId: streamId ?? "", mode: m });
    return address;
  }
  /**
   * The question text for a call. The chain holds only sha256(text), so a text is shown ONLY when it hashes to that on-chain hash:
   * the indexer, the relay feed and the catalog are all untrusted sources of the TEXT (RT-E-2). With none that matches, the call shows
   * UNVERIFIED and cannot be placed. A verified text is cached under its hash, so a lie can never be cached.
   */
  const qCache = new Map<string, string>();
  async function questionFor(streamId: string, hash: string, fromIx?: string | null): Promise<string> {
    const h = hash.toLowerCase();
    if (qCache.has(h)) return qCache.get(h)!;
    const fits = async (t?: string | null) => !!t && !defaultQuestion(t) && (await sha256HexBytes(t)) === h;
    const known = [d.feed?.questions.get(hash), ...(fxQuestions[streamId] ?? []), ...(fxStreams.find((s) => s.id === streamId)?.bust ? [fxStreams.find((s) => s.id === streamId)!.bust!] : []), fromIx];
    for (const q of known) if (await fits(q)) { qCache.set(h, q!); return q!; }
    const t = (await indexer.question(hash))?.text;
    if (await fits(t)) { qCache.set(h, t!); return t!; }
    return UNVERIFIED;
  }

  function statusOf(v: CallView, at: number): CallStatus {
    if (v.phase === CALL_PHASE.SETTLED || v.phase === CALL_PHASE.VOIDED) return "resolved";
    const lock = v.lockAt * 1000, watch = v.watchStartsAt ? v.watchStartsAt * 1000 : lock + LOCK_MS, end = v.watchEndsAt * 1000;
    if (at < lock) return v.phase === CALL_PHASE.OPEN ? "open" : "closed";
    if (at < watch) return "closed";
    if (at < end) return "watch";
    return "resolving";
  }
  /** Why a VOIDED call refunded although its verdict was a side: nobody called it, or nobody called the winning side. */
  const refundReason = (v: CallView) => (v.phase === CALL_PHASE.VOIDED ? voidReasonOf(v.voidReason) : undefined);
  function toLive(v: CallView, streamId: string, question: string, history: Side[], result?: Side): LiveCall {
    const lock = v.lockAt * 1000, watch = v.watchStartsAt ? v.watchStartsAt * 1000 : lock + LOCK_MS;
    const voided = v.phase === CALL_PHASE.VOIDED || v.outcome === OUTCOME.VOID;
    const reason = voided ? refundReason(v) : undefined;
    return {
      id: callKey(v), streamId, question, opensAt: v.openedAt * 1000, closesAt: lock, lockAt: lock, watchAt: watch, watchEndsAt: v.watchEndsAt * 1000,
      yesPool: sol(v.mode, v.yesPool), noPool: sol(v.mode, v.noPool), status: statusOf(v, now()),
      outcome: sideOf(v.outcome), voided, history, drandRound: v.drandRound || undefined,
      ...(reason && result ? { result, voidReason: reason } : {}),
    };
  }
  /** The house feed's verdict for a call address (the relay is untrusted: only ever a label on a refunded round, never a payout). */
  const feedSide = (address: string): Side | undefined => { const o = d.feed?.byCall.get(address)?.outcome; return o === "YES" || o === "NO" ? o : undefined; };

  /** Settle local call positions once a call's verdict lands on chain; claims go to the internal wallet. */
  const settled = new Set<string>();
  async function onResolved(key: string, v: CallView) {
    const owner = port.owner();
    if (settled.has(key) || !owner) return;
    settled.add(key);
    const mine = wallet.positions.filter((p) => p.kind === "call" && p.callId === key && p.status === "open");
    const pos = await port.callPosition(v.address, owner);
    if (!mine.length && !pos) return;
    const voided = v.phase === CALL_PHASE.VOIDED || v.outcome === OUTCOME.VOID;
    const out = sideOf(v.outcome);
    for (const p of mine) {
      if (voided || !out) { updatePosition(p.id, { status: "closed", payout: p.size }); continue; }
      const won = p.side === out;
      const payout = won ? round(winPayout(p.size, sol(v.mode, v.yesPool), sol(v.mode, v.noPool), p.side as Side), p.mode) : 0;
      updatePosition(p.id, { status: won ? "won" : "lost", payout });
    }
    if (pos && !pos.claimed) await claimDue(v.address, owner);
    afterTx();
  }

  async function historyFor(streamAddress: string, current: string, index: number): Promise<Side[]> {
    const ix = await indexer.calls(streamAddress, 12);
    // A round voided only because nobody called it still had a result (the indexer attaches it as `result`): it fills the chips too.
    if (ix) return ix.filter((c) => c.id !== current && c.status === "resolved").map((c) => (c.voided ? (c.voidReason ? c.result : undefined) : c.outcome)).filter((x): x is Side => x === "YES" || x === "NO").slice(0, 10).reverse();
    const out: Side[] = [];
    for (let i = index - 1; i >= Math.max(0, index - 10); i--) {
      const { view } = await port.callAt(streamAddress, i);
      const s = view && (sideOf(view.outcome) ?? (refundReason(view) ? feedSide(view.address) : undefined));
      if (s) out.unshift(s);
    }
    return out;
  }

  function subscribeCall(streamId: string, cb: (c: LiveCall) => void): Unsub {
    let alive = true; let subs: Unsub[] = []; let cur: { key: string; view: CallView; question: string; history: Side[]; result?: Side } | undefined;
    const drop = () => { subs.forEach((u) => u()); subs = []; };
    const emit = () => {
      if (!cur || !alive) return;
      // A round voided for want of callers keeps its verdict's side: the indexer's (or the chain's) once read, else the house feed's.
      const live = toLive(cur.view, streamId, cur.question, cur.history, cur.result ?? (refundReason(cur.view) ? feedSide(cur.view.address) : undefined));
      const reg = calls.get(cur.key); if (reg) reg.live = live;
      cb(live);
      if (live.status === "resolved") void quiet(onResolved(cur.key, cur.view));
    };
    /** The verdict side of the current call once it voided for want of callers: the indexer's `result`, else the Verdict account on chain. */
    const resultAsked = new Set<string>();
    const resultTries = new Map<string, number>();
    const learnResult = async (sAddr: string) => {
      const c = cur;
      // At most a few looks per call (a verdict that never comes, or was closed, must not cost a read every load).
      if (!c || c.result || !refundReason(c.view) || resultAsked.has(c.key) || (resultTries.get(c.key) ?? 0) >= 4) return;
      resultAsked.add(c.key); resultTries.set(c.key, (resultTries.get(c.key) ?? 0) + 1);
      const ix = (await indexer.calls(sAddr, 2))?.find((x) => x.id === c.view.address);
      let side: Side | undefined = ix?.voided && ix.voidReason && (ix.result === "YES" || ix.result === "NO") ? ix.result : undefined;
      if (!side) { const v = await port.verdict(c.view.address).catch(() => undefined); side = v ? sideOf(v.outcome) : undefined; }
      if (side && cur === c) { c.result = side; emit(); } else if (!side) resultAsked.delete(c.key);
    };
    const reloadCall = async (address: string) => {
      const v = await port.call(address);
      if (v && cur && cur.view.address === address) { cur.view = v; emit(); if (v.phase === CALL_PHASE.VOIDED) void quiet(learnResult(v.stream)); }
    };
    let lastLoad = 0; let loading = false; let again = false;
    const load = async (): Promise<void> => {
      // One load at a time; a request that lands mid-load runs once more after it, so a new call is never missed.
      if (loading) { again = true; return; }
      loading = true; lastLoad = now();
      try { await loadOnce(); } finally { loading = false; if (again && alive) { again = false; void quiet(load()); } }
    };
    const loadOnce = async () => {
      await ready;
      const m = mode.get(); const sAddr = streamAddr(streamId, m);
      if (!sAddr || !alive) return;
      const s = await port.stream(sAddr);
      if (!s || s.nextCall === 0 || !alive) return;
      const { address, view } = await port.callAt(sAddr, s.nextCall - 1);
      if (!view || !alive) return;
      const key = callKey(view);
      if (cur?.key === key) {
        cur.view = view;
        if (cur.question === UNVERIFIED) cur.question = await questionFor(streamId, view.questionHash);
        emit();
        if (view.phase === CALL_PHASE.VOIDED) void quiet(learnResult(sAddr));
        return;
      }
      // A new call: it takes the panel over at once (the last call's result must not keep covering it), with the question the
      // cache or the feed already verified; the indexer's text and the result chips follow as soon as they are read.
      const quick = await questionFor(streamId, view.questionHash).catch(() => UNVERIFIED);
      if (!alive) return;
      calls.set(key, { address, stream: sAddr, streamId, mode: m, view });
      drop();
      cur = { key, view, question: quick, history: cur?.history ?? [] };
      subs.push(port.onAccount(address, () => void quiet(reloadCall(address))), port.onAccount(sAddr, () => void quiet(load())));
      emit();
      const [ixCalls, history] = await Promise.all([indexer.calls(sAddr, 1), historyFor(sAddr, address, view.index)]);
      if (!alive || cur?.key !== key) return;
      const ixQuestion = ixCalls?.find((c) => c.id === address)?.question;
      if (cur.question === UNVERIFIED && ixQuestion) cur.question = await questionFor(streamId, view.questionHash, ixQuestion);
      if (!alive || cur?.key !== key) return;
      cur.history = history;
      emit();
      if (view.phase === CALL_PHASE.VOIDED) void quiet(learnResult(sAddr));
    };
    void quiet(load());
    // A house window's question text is published by the relay right after the call opens on chain, so the first lookup can miss: look again every
    // second while the text is unverified (a text is shown only when it hashes to the on-chain hash, so asking more often cannot show a lie).
    let rechecking = false;
    const recheckQuestion = async () => {
      if (rechecking || !cur || cur.question !== UNVERIFIED) return;
      rechecking = true;
      try { const key = cur.key; const q = await questionFor(streamId, cur.view.questionHash); if (cur && cur.key === key && q !== UNVERIFIED) { cur.question = q; emit(); } } finally { rechecking = false; }
    };
    // On a house channel the next call opens within seconds of the last one's window: look for it every 2 s (for two minutes at most)
    // instead of waiting on the slower poll or on an account notification a public RPC may never send, so a finished call never covers a live one.
    const house = streamId in CHANNEL_OF;
    let lastOpenEvent = -Infinity;
    const awaitingNext = () => house && !!cur && (cur.view.phase === CALL_PHASE.SETTLED || cur.view.phase === CALL_PHASE.VOIDED || now() >= cur.view.watchEndsAt * 1000) && now() - cur.view.watchEndsAt * 1000 < 120_000;
    const clock = setInterval(() => {
      void quiet(recheckQuestion()); emit();
      // Only while the feed is not delivering its open events (it is down, or this room's open was missed): with the feed live, the open
      // event loads the next call at once, and a 2 s look per tile would spend the shared RPC budget for nothing.
      const feedCovers = typeof d.feed?.live === "function" && d.feed.live() && now() - lastOpenEvent < 90_000;
      if (awaitingNext() && !feedCovers && now() - lastLoad >= 2000 && !(typeof document !== "undefined" && document.hidden)) void quiet(load());
    }, 1000);
    const poll = setInterval(() => { if (!(typeof document !== "undefined" && document.hidden)) void quiet(load()); }, pollMs * 2);
    // The house feed says a window opened before the chain notification arrives: load now, and once more shortly after in case the RPC lags.
    const channel = CHANNEL_OF[streamId];
    const offOpen = channel && d.feed?.opens ? d.feed.opens.on((e) => { if (e.channel !== channel) return; lastOpenEvent = now(); void quiet(load()); setTimeout(() => { if (alive) void quiet(load()); }, 1500); }) : undefined;
    const offMode = mode.subscribe(() => { cur = undefined; drop(); void quiet(load()); });
    return () => { alive = false; drop(); clearInterval(clock); clearInterval(poll); offMode(); offOpen?.(); };
  }

  // ---------------------------------------------------------------- rides
  const rides = new Map<string, Ride>();
  const rideAddr = new Map<string, { address: string; mode: Mode }>();
  function toRide(rv: RideView, rung: CallView | undefined, streamId: string, question: string, history: Ride["history"]): Ride {
    const m = rung?.mode ?? mode.get();
    const survive = rung ? (rv.surviveSide === 1 ? rung.yesPool : rung.noPool) : 0n;
    const bust = rung ? (rv.surviveSide === 1 ? rung.noPool : rung.yesPool) : 0n;
    const st = rung ? statusOf(rung, now()) : "open";
    const phase: Ride["phase"] = rv.status === RIDE_STATUS.BUSTED ? "bust" : st === "open" ? "boarding" : st === "closed" ? "locked" : st === "watch" ? "watch" : st === "resolving" ? "verdict" : "boarding";
    const s = sol(m, survive), b = sol(m, bust);
    return {
      id: rv.address, streamId, question, rung: rv.rungs + 1, index: Number(rv.index) / 1e9, riders: rv.riders, survivePool: s, bustPool: b, phase, history,
      nextStep: s > 0 ? 1 + (0.98 * b) / s : 1, callId: rung ? callKey(rung) : "",
    };
  }
  function subscribeRide(streamId: string, cb: (r: Ride) => void): Unsub {
    let alive = true; let subs: Unsub[] = [];
    const load = async () => {
      await ready;
      const m = mode.get(); const sAddr = streamAddr(streamId, m);
      if (!sAddr) return;
      const s = await port.stream(sAddr);
      if (!s?.activeRide || !alive) return;
      const rv = await port.ride(s.activeRide);
      if (!rv) return;
      const rung = rv.rungCall ? await port.call(rv.rungCall) : undefined;
      if (rung) calls.set(callKey(rung), { address: rung.address, stream: sAddr, streamId, mode: m, view: rung });
      const ix = await indexer.currentRide(sAddr);
      const question = await questionFor(streamId, rv.questionHash, ix?.question);
      const history = (ix?.history ?? []).map((h) => ({ rung: h.rung, step: Number(h.step), survived: h.survived, callId: keyFor(h.callId, sAddr, streamId, m) }));
      const r = toRide(rv, rung, streamId, question, history);
      rides.set(streamId, r); rideAddr.set(r.id, { address: rv.address, mode: m });
      if (rv.status === RIDE_STATUS.BUSTED) for (const p of wallet.positions) if (p.kind === "ride" && p.rideId === rv.address && p.status === "open") updatePosition(p.id, { status: "lost", payout: 0, rungs: rv.rungs - (p.rung ?? 1) + 1 });
      subs.forEach((u) => u());
      subs = [port.onAccount(rv.address, () => void quiet(load())), ...(rv.rungCall ? [port.onAccount(rv.rungCall, () => void quiet(load()))] : [])];
      if (alive) cb(r);
    };
    void quiet(load());
    const poll = setInterval(() => void quiet(load()), pollMs);
    const offMode = mode.subscribe(() => void quiet(load()));
    return () => { alive = false; subs.forEach((u) => u()); clearInterval(poll); offMode(); };
  }

  // ---------------------------------------------------------------- markets (pm-AMM)
  const marketState = new Map<string, { link: string; mode: Mode; yesR: number; noR: number; yes: number; l0?: number; secsLeft: number }>();
  /** Reserves and L0 are raw I80F48 bit patterns on chain: the value is bits / 2^48 base units. */
  /** Time left to a market's end (the chain's end_ts), as the indexer words it. */
  const closesInLabel = (msLeft: number) => {
    const sec = Math.max(0, Math.round(msLeft / 1000));
    return sec === 0 ? "closed" : sec < 3600 ? `${Math.ceil(sec / 60)}m` : sec < 86400 ? `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m` : `${Math.floor(sec / 86400)}d`;
  };
  const marketRows = async (sid: string | undefined) => {
    await ready; const md = mode.get();
    const rows = await Promise.all(catalog.markets.filter((e) => e[md]).map((e) => marketRow(e.id, md)));
    return rows.filter((m): m is SegmentMarket => !!m && (!sid || m.streamId === sid));
  };
  const fixedToSol = (md: Mode, bits: bigint) => Number(bits) / 2 ** 48 / (md === "play" ? 1e8 : 1e9);
  /** What a listed market says (question, stream), for position labels. */
  const marketInfo = new Map<string, { question: string; streamId: string }>();
  async function marketRow(id: string, md: Mode): Promise<SegmentMarket | undefined> {
    const link = addrOf(catalog.markets, "id", id, md);
    if (!link) return undefined;
    const ix = (await indexer.markets())?.find((x) => x.id === link);
    const mv = await port.market(link);
    if (!mv && !ix) return undefined;
    // The stream it was pinned to (the indexer's, checked on chain at pin time), else the app's own list of where it runs.
    const streamId = (ix?.streamId ? streamIdOf(ix.streamId) : undefined) ?? fxMarkets.find((f) => f.id === id)?.streamId;
    if (!streamId) return undefined;
    // The chain holds no question text for a market: the indexer serves what the operator published for it.
    const question = (ix?.question ?? "").trim() || "Untitled market";
    const closesIn = mv?.endTs ? closesInLabel(mv.endTs * 1000 - now()) : ix?.closesIn ?? "—";
    marketInfo.set(id, { question, streamId });
    const m: SegmentMarket = { id, streamId, question, yes: 50, volume: 0, closesIn, kind: ix?.kind ?? "Segment" };
    const yesR = mv ? fixedToSol(md, mv.reserveYes) : 1, noR = mv ? fixedToSol(md, mv.reserveNo) : 1;
    // Settled: the outcome. Open: the pm-AMM price Phi((y - x) / (L0 sqrt(T - t))) that the program and the perps use, not the raw reserve ratio.
    // Wave 1g: a voided market (MarketLink VOID, or COLLECTED after a void) refunds each share at 0.5.
    const voided = !!mv && (mv.status === MARKET_VOID || (mv.status === MARKET_COLLECTED && mv.outcome === OUTCOME.VOID));
    const secsLeft = mv ? mv.endTs - port.nowSecs() : 0;
    const ppm = mv?.lZero ? pmAmmPricePpm(mv.reserveYes, mv.reserveNo, mv.lZero, secsLeft) : undefined;
    const yes = voided ? 50 : mv?.resolved ? (mv.outcome === OUTCOME.YES ? 100 : 0) : ppm !== undefined ? ppm / 10_000 : mv ? (noR / (yesR + noR)) * 100 : (ix!.yes <= 1 ? ix!.yes * 100 : ix!.yes); // no account read: the indexer's price
    // Quotes need the market's own reserves: with no account read there are none (the 1 / 1 placeholders above only price the row), so nothing
    // is stored and a quote says 0 shares rather than a fill on made-up 1 SOL reserves. A state read earlier in this mode stays.
    if (mv) marketState.set(m.id, { link, mode: md, yesR, noR, yes, l0: mv.lZero ? fixedToSol(md, mv.lZero) : undefined, secsLeft });
    else if (marketState.get(m.id)?.mode !== md) marketState.delete(m.id);
    // Trading stops at end_ts, and for good once the market is resolved, voided or collected (the program refuses a swap then: the dry run fails).
    const outcome = mv && (mv.resolved || mv.status !== MARKET_STATUS.OPEN) ? sideOf(mv.outcome) : undefined;
    const ended = mv ? mv.status !== MARKET_STATUS.OPEN || mv.resolved || (mv.endTs > 0 && secsLeft <= 0) : !!ix?.resolved || ix?.closesIn === "closed";
    const life = { ...(mv && mv.endTs > 0 ? { endsAt: mv.endTs * 1000 } : {}), ...(ended ? { ended: true } : {}), ...(outcome && !voided ? { outcome } : {}) };
    return { ...m, ...life, yes: Math.round(yes), volume: ix ? ix.volume : 0, ...(voided ? { voided: true, refundEndsAt: (Math.max(mv!.endTs, mv!.voidAt) + VOID_REFUND_SECS) * 1000 } : {}) };
  }

  // ---------------------------------------------------------------- perps
  const marks = new Map<string, number>();
  const markHub = new Map<string, Hub<{ time: number; value: number }>>();
  const perpAddr = (sym: string, md: Mode) => addrOf(catalog.perps, "sym", sym, md);
  /** A quote on screen: tell the port the price being shown so the trade's floor is measured from it (debounced; one timer per kind). */
  const quoteTimers = new Map<string, ReturnType<typeof setTimeout>>();
  function noteQuote(i: Parameters<NonNullable<ChainPort["quoteRef"]>>[0]) {
    if (!port.quoteRef || !port.owner()) return;
    const k = i.kind === "perpClose" ? `perpClose|${i.position}` : i.kind;
    clearTimeout(quoteTimers.get(k));
    quoteTimers.set(k, setTimeout(() => { quoteTimers.delete(k); void quiet(port.quoteRef!(i)); }, 700));
  }
  /** Read off each PerpMarket: the hourly borrow rate and whether it is a moment market (gain capped at 2x). */
  const borrow = new Map<string, number>();
  const momentPerp = new Map<string, boolean>();
  const perpTerms = (sym: string) => ({ moment: momentPerp.get(sym) ?? false, borrowPerHour: borrow.get(sym) ?? 0 });
  /** When a perp stops taking opens and settles, as its PerpMarket says (per symbol and mode): cut_ts, cut_ts - close_only_secs (unix ms), settled. */
  const perpWindow = new Map<string, { cutAt?: number; closeOnlyAt?: number; settled: boolean }>();
  async function readMark(sym: string) {
    await ready;
    const md = mode.get();
    const a = perpAddr(sym, md);
    if (!a) return marks.get(sym);
    const pv = await port.perp(a);
    if (!pv) return marks.get(sym);
    const cut = pv.cutTs && pv.cutTs > 0 ? pv.cutTs * 1000 : undefined;
    perpWindow.set(`${sym}:${md}`, { ...(cut ? { cutAt: cut, closeOnlyAt: cut - (pv.closeOnlySecs ?? 0) * 1000 } : {}), settled: pv.settled });
    const v = Number(pv.lastMark) / 10_000;
    marks.set(sym, v); borrow.set(sym, pv.borrowBpsHour / 10_000); if (pv.moment !== undefined) momentPerp.set(sym, pv.moment);
    markHub.get(sym)?.emit({ time: Math.floor(now() / 1000), value: +v.toFixed(2) });
    return v;
  }
  const markOf = (sym: string) => marks.get(sym) ?? 50;

  // ---------------------------------------------------------------- coins
  const held = new Map<string, bigint>();
  const coinMint = (sym: string, md: Mode) => addrOf(catalog.coins, "sym", sym, md);
  /**
   * Every figure read off a coin's pool is kept per symbol AND mode (`${sym}:${mode}`): Play and Real are different pools, so a figure read in one
   * mode is never shown, quoted or traded on in the other after a switch.
   */
  const ck = (sym: string, md: Mode = mode.get()) => `${sym}:${md}`;
  /** Tokens sold on the curve in millions, read from the DBC pool's quote reserve (no sample supply: unknown until read). */
  const supply = new Map<string, number>();
  /** The pool's own curve, fee and price when it was read and its fee is the flat base fee: quotes from it are exact (P6-23), the rest are estimates. */
  const dbcViews = new Map<string, import("@onair/sdk").dbcMath.DbcView>();
  /** The base mint's decimals the pool config states (6 until it was read). */
  const decimals = new Map<string, number>();
  const coinDecimals = (sym: string, md: Mode = mode.get()) => decimals.get(ck(sym, md)) ?? COIN_DECIMALS;
  /** The pool migrated (or filled its curve): its DBC price is no longer live, so no price is shown for it, "Graduated" instead. */
  const graduated = new Set<string>();
  const QUOTE_PER_SOL: Record<Mode, number> = { play: 1e8, real: 1e9 };
  /** A decimal amount in whole units as an exact integer of base units (no float multiplication): 0.29 SOL is 290_000_000, not 289_999_999. */
  const baseUnits = (x: number, perUnit: number): bigint => {
    const dec = Math.round(Math.log10(perUnit));
    const [i, f = ""] = Math.max(0, x).toFixed(dec).split(".");
    return BigInt(i! + f.padEnd(dec, "0").slice(0, dec));
  };
  /** The pool's own curve read off its config (price, supply sold, graduation point), whatever its fee mode; and a swap view for estimates when no exact one. */
  const curves = new Map<string, CoinCurveFigures>();
  const estViews = new Map<string, import("@onair/sdk").dbcMath.DbcView>();
  /** Reads in flight per key: only the newest read of a key is applied (an older one that lands late cannot put older figures back). */
  const supplySeq = new Map<string, number>();
  /** Why a coin has no figures yet, said once per coin and reason on the console when localStorage "onair.debug" is "1" (support and the e2e run). */
  const coinNotes = new Map<string, string>();
  const noteCoin = (key: string, why: string) => {
    if (coinNotes.get(key) === why) return;
    coinNotes.set(key, why);
    try { if (typeof localStorage !== "undefined" && localStorage.getItem("onair.debug") === "1") console.info(`[coins] ${key}: ${why}`); } catch { /* storage blocked */ }
  };
  /** A pool that could not be read yet (a brand-new pool, an RPC hiccup) is read again on its own: no view has to re-render to ask. */
  const SUPPLY_RETRY_MS = 4000, SUPPLY_RETRIES = 30;
  const supplyRetries = new Map<string, number>();
  function retrySupply(sym: string, md: Mode, key: string) {
    const n = (supplyRetries.get(key) ?? 0) + 1;
    if (n > SUPPLY_RETRIES) return;
    supplyRetries.set(key, n);
    setTimeout(() => { void quiet(refreshSupply(sym, md).then(() => { if (supply.has(key) && mode.get() === md) bumpCatalog(); })); }, SUPPLY_RETRY_MS);
  }
  async function refreshSupply(sym: string, md: Mode) {
    const mint = coinMint(sym, md);
    const key = ck(sym, md);
    if (!mint) { supplyWanted.add(sym); noteCoin(key, "no mint in this page's catalog yet"); return; }
    const seq = (supplySeq.get(key) ?? 0) + 1; supplySeq.set(key, seq);
    const pool = await port.coinPool(mint);
    if (supplySeq.get(key) !== seq) return; // a newer read of this coin and mode was started: this one is stale
    // The pool was read but its config was not (an RPC hiccup): its figures are unknown this time, not gone, so the last good ones stay.
    if (pool?.configUnread) { noteCoin(key, "pool config unread"); retrySupply(sym, md, key); return; }
    if (!pool) { noteCoin(key, "pool not found"); retrySupply(sym, md, key); }
    else if (!pool.curve) noteCoin(key, "pool read, no curve");
    else { noteCoin(key, `pool read${pool.dbc ? " (exact)" : ""}`); supplyRetries.delete(key); }
    const fig = pool?.curve ? curveFigures(pool.curve, QUOTE_PER_SOL[md]) : undefined;
    if (fig) { supply.set(key, fig.soldM); curves.set(key, fig); } else { supply.delete(key); curves.delete(key); }
    const est = pool?.curve ? estimateView(pool.curve) : undefined;
    if (est) estViews.set(key, est); else estViews.delete(key);
    if (pool?.dbc) dbcViews.set(key, pool.dbc); else dbcViews.delete(key);
    if (pool?.curve) decimals.set(key, decimalsOf(pool.curve)); else decimals.delete(key);
    if (pool?.curve?.done) graduated.add(key); else graduated.delete(key);
    // Every view of the coin (lists, stream rooms, Studio) reads the shared catalog entry: put the pool's figures there, only for the mode on screen
    // (a read that finishes after a mode switch must not paint the other mode's pool onto it).
    const entry = fxCoins.find((c) => c.sym === sym);
    if (entry && fig && mode.get() === md) {
      const sold = +fig.soldM.toFixed(4), max = +fig.maxM.toFixed(4);
      if (entry.supply !== sold || entry.maxSupply !== max || entry.known?.supply !== true) { entry.supply = sold; entry.maxSupply = max; entry.known = { ...entry.known, supply: true }; bumpCatalog(); }
    }
  }
  /**
   * A coin page or coin bar opened before the coin list read the pool (a link straight to a coin, a stream room): read it now, at most
   * every 15 s per coin, and re-render the coin views once it is in. Without this a fresh coin's price stayed unknown and "cost to the
   * first level" came out as the search's upper bound (about 104 million points).
   */
  const supplyAsked = new Map<string, number>();
  /** Coins asked for before the catalog had their mint: refreshCatalog reads each one as soon as its mint arrives. */
  const supplyWanted = new Set<string>();
  function readWantedCoins() {
    const md = mode.get();
    for (const sym of [...supplyWanted]) {
      if (!coinMint(sym, md)) continue;
      supplyWanted.delete(sym);
      const key = ck(sym, md);
      supplyAsked.set(key, now());
      void quiet(refreshSupply(sym, md).then(() => { if (supply.has(key) && mode.get() === md) bumpCatalog(); }));
    }
  }
  function ensureSupply(sym: string) {
    const md = mode.get(); const key = ck(sym, md);
    if (supply.has(key)) return;
    if (!coinMint(sym, md)) { supplyWanted.add(sym); noteCoin(key, "no mint in this page's catalog yet"); return; }
    const t = supplyAsked.get(key); if (t !== undefined && now() - t < 15_000) return;
    supplyAsked.set(key, now());
    void quiet(refreshSupply(sym, md).then(() => { if (supply.has(key) && mode.get() === md) bumpCatalog(); }));
  }
  // A mode switch: every coin view re-renders and reads the new mode's figures (unknown until that pool is read, never the other mode's).
  mode.subscribe(() => bumpCatalog());
  /**
   * The wallet's tokens of a coin, read off its token account. Kept in base units and divided by the coin's decimals when shown (the pool's
   * config states them, and may be read after the balance). A change re-renders every coin view: the coin page, its sell box and the
   * list's "You" column read it from here (before, a balance read on reload reached no view, so a holder read "Not a holder yet").
   */
  const heldOf = (sym: string, md: Mode) => { const b = held.get(`${sym}:${md}`); return b === undefined ? 0 : Number(b) / 10 ** coinDecimals(sym, md); };
  async function refreshHeld(sym: string, md: Mode) {
    const owner = port.owner(); const mint = coinMint(sym, md);
    if (!owner || !mint) return 0;
    const base = await port.tokenBalance(owner, mint);
    if (port.owner() !== owner) return heldOf(sym, md); // the wallet changed while reading
    const k = `${sym}:${md}`;
    if (held.get(k) !== base) { held.set(k, base); if (mode.get() === md) bumpCatalog(); }
    return heldOf(sym, md);
  }

  // ---- holder votes and creator funds (P6-02 / P6-03): read from onair_coins, text from the question stores
  const texts = new Map<string, string>();
  async function textOf(hash: string): Promise<string | undefined> {
    const hit = texts.get(hash); if (hit) return hit;
    let t = (await indexer.question(hash).catch(() => undefined))?.text;
    if (!t && d.textUrl) {
      try { const r = await fetch(`${d.textUrl.replace(/\/$/, "")}/text/${hash}`); if (r.ok) t = ((await r.json()) as { text?: string }).text; } catch { /* no text store */ }
    }
    // A text is only believed when it hashes to what the chain holds
    if (t && (await sha256HexBytes(t)) === hash) { texts.set(hash, t); return t; }
    return undefined;
  }
  const FUND_STATUS_NAME = (f: { status: number; raised: bigint; goal: bigint }): ChainFundState["status"] =>
    f.status === FUND_STATUS.DONE ? "done" : f.status === FUND_STATUS.FAILED ? "failed" : f.raised >= f.goal ? "funded" : "raising";
  /** onair_coins PAYEE_TIMELOCK_SECS (48 h) and the fund timers refund() reads. */
  const PAYEE_TIMELOCK_MS = 48 * 3_600_000;
  /** onair_coins ANTI_SNIPE_SECS (R4 NF-B): a veto staked in the last 5 minutes of an open vote counts once, not twice */
  const ANTI_SNIPE_MS = 300_000;
  const FUND_STALL_MS = 30 * 86_400_000;
  const FAIL_GRACE_MS = 10 * 86_400_000;
  /** release_milestone: a passed holder vote the backers have not approved (2/3 of the outside money) waits this long after it passed, then counts as failed. */
  const BACKER_WINDOW_MS = 7 * 86_400_000;
  const BACKER_APPROVAL_BPS = 6_667n;
  const govCache = new Map<string, { at: number; votes: Vote[]; funds: NonNullable<Coin["fund"]>[] }>();
  const GOV_TTL = 15_000;
  async function refreshGov(sym: string, md: Mode, force = false) {
    const mint = coinMint(sym, md); if (!mint || !port.coinVotes || !port.coinFunds) return;
    const key = `${sym}:${md}`;
    const hit = govCache.get(key);
    if (!force && hit && Date.now() - hit.at < GOV_TTL) return;
    govCache.set(key, { at: Date.now(), votes: hit?.votes ?? [], funds: hit?.funds ?? [] }); // one read in flight per TTL
    const owner = port.owner();
    const [vs, fs] = await Promise.all([port.coinVotes({ mint, owner }), port.coinFunds({ mint, owner })]);
    const t = now();
    const votes: Vote[] = await Promise.all(vs.map(async (v) => {
      const q = (await textOf(v.questionHash)) ?? `Holder vote #${v.id}`;
      const dec = coinDecimals(sym, md);
      const [yes, no] = [Number(v.tally[0]) / 10 ** dec, Number(v.tally[1]) / 10 ** dec];
      const open = v.status === VOTE_STATUS.OPEN;
      const left = Math.max(0, v.endsAt - t);
      return {
        id: v.address, q, options: ["Yes", "No"] as [string, string], split: yes + no > 0 ? Math.round((yes / (yes + no)) * 100) : 50, endsAt: v.endsAt,
        endsIn: !open ? (v.status === VOTE_STATUS.PASSED ? "passed" : v.status === VOTE_STATUS.VETOED ? "vetoed" : "failed") : left > 3_600_000 ? `${Math.ceil(left / 3_600_000)} h` : `${Math.max(1, Math.ceil(left / 60_000))} min`, spawnsMarket: v.action === VOTE_ACTION.SPAWN_MARKET,
        chain: { open, passed: open ? undefined : v.status === VOTE_STATUS.PASSED, canExecute: open && t >= v.endsAt,
          ...(v.action === VOTE_ACTION.HOLDER_FUND_SPEND || v.action === VOTE_ACTION.HOLDER_BASE_SPEND
            ? { spend: { vetoed: v.status === VOTE_STATUS.VETOED, canPay: v.status === VOTE_STATUS.PASSED && !v.consumed, canVeto: !v.consumed && (v.vetoFloor ?? 0n) > 0n && ((v.status === VOTE_STATUS.PASSED && t < (v.passedAt ?? 0) + PAYEE_TIMELOCK_MS) || (open && t < v.endsAt)), ...(open ? { vetoWhileOpen: true, vetoDoubles: t < v.endsAt - ANTI_SNIPE_MS } : { timelockEndsAt: (v.passedAt ?? 0) + PAYEE_TIMELOCK_MS }), ...(v.vetoStake ? { vetoStaked: true, canReleaseVeto: t >= v.vetoStake.unlocksAt } : {}) } }
            : {}), tally: [yes, no], ...(v.lock ? { mine: { option: v.lock.option, canUnlock: t >= Math.max(v.lock.unlocksAt, v.endsAt) } } : {}) },
      };
    }));
    const funds = await Promise.all(fs.map(async (f) => {
      const title = (await textOf(f.titleHash)) ?? `Challenge #${f.id}`;
      const status = FUND_STATUS_NAME(f);
      const failedByTime = f.status === FUND_STATUS.RAISING && t >= f.deadline && f.raised < f.goal;
      // refund() also fails a funded fund: 10 days after a failed milestone vote with no release (FAIL_GRACE), or 30 days with no release at all (stall)
      const funded = f.status === FUND_STATUS.RAISING && f.raised >= f.goal;
      const failedByGrace = funded && f.failMarkedAt > 0 && t >= f.failMarkedAt + FAIL_GRACE_MS;
      const stalled = funded && t >= f.lastReleaseAt + FUND_STALL_MS;
      const closed = funded && t >= f.deadline;
      const isCreator = !!owner && f.creator === owner;
      const pending = !!f.pendingVote && f.pendingVote !== "11111111111111111111111111111111";
      const next = pending ? vs.find((x) => x.address === f.pendingVote) : undefined;
      const mineVote = f.votedMilestone && f.votedMilestone.milestone === f.nextMilestone ? (f.votedMilestone.yes ? "yes" as const : "no" as const) : undefined;
      const sole = (v: bigint) => toSolEq(md, v);
      // The program refuses a PASSED release vote with BackerApproval until the backers approve (2/3 of the outside money) or BACKER_WINDOW after it passed (then it counts
      // as failed): the button waits, with its reason, instead of sending a transaction that is refused.
      const releaseState = (fund: typeof f, vote: (typeof vs)[number]): { canRelease: boolean; releaseWaitsUntil?: number; releaseNote?: string } => {
        if (vote.status === VOTE_STATUS.OPEN) return { canRelease: false };
        if (vote.status !== VOTE_STATUS.PASSED) return { canRelease: true };
        const outside = fund.raised - (fund.creatorRaised ?? 0n);
        if ((fund.backerYes ?? 0n) * 10_000n >= outside * BACKER_APPROVAL_BPS) return { canRelease: true };
        const until = (vote.passedAt ?? 0) + BACKER_WINDOW_MS;
        return t >= until ? { canRelease: true } : { canRelease: false, releaseWaitsUntil: until, releaseNote: "Backers have not approved yet: it can be settled once they do, or after 7 days from the vote" };
      };
      return {
        title, raised: sole(f.raised), goal: sole(f.goal), backers: f.backers,
        chain: { id: f.address, status: failedByTime ? "failed" as const : status, deadline: f.deadline, released: sole(f.released), ...(f.mine ? { mine: sole(f.mine) } : {}), canBack: f.status === FUND_STATUS.RAISING && t < f.deadline, canRefund: !!f.mine && (f.status === FUND_STATUS.FAILED || failedByTime || failedByGrace || stalled),
          ...(isCreator && closed && f.nextMilestone < f.milestoneCount && !pending ? { canProposeRelease: true } : {}),
          ...(next && pending ? { release: { vote: next.address, open: next.status === VOTE_STATUS.OPEN, ...releaseState(f, next) } } : {}),
          ...(!!f.mine && !isCreator && closed ? { canBackerVote: true, ...(mineVote ? { backerVoted: mineVote } : {}) } : {}) },
      };
    }));
    govCache.set(key, { at: Date.now(), votes, funds });
    resHub.emit();
  }
  const govOf = (sym: string, md: Mode) => govCache.get(`${sym}:${md}`);
  const fundOf = (sym: string, md: Mode, id: string) => { const f = govOf(sym, md)?.funds.find((x) => x.chain?.id === id); if (!f) throw new Error("This challenge is not on chain"); return f; };

  /** The agents' recheck of a coin's screened metadata, kept for a minute here (the agents keep it five). Never throws: no answer is "unknown". */
  const rechecks = new Map<string, { at: number; status: "unchanged" | "changed" | "unavailable" | "unknown" }>();
  async function recheckCoin(sym: string, md: Mode): Promise<"unchanged" | "changed" | "unavailable" | "unknown" | undefined> {
    const mint = coinMint(sym, md);
    if (!mint || !d.textUrl) return undefined;
    const hit = rechecks.get(mint);
    if (hit && Date.now() - hit.at < 60_000) return hit.status;
    try {
      const r = await fetch(`${d.textUrl.replace(/[/]+$/, "")}/studio/screening/${mint}?recheck=1`);
      if (!r.ok) return undefined;
      const body = (await r.json()) as { recheck?: { status?: string; contentHash?: string } };
      const status = body.recheck?.status;
      let v: "unchanged" | "changed" | "unavailable" | "unknown" = status === "changed" || status === "unchanged" || status === "unavailable" ? status : "unknown";
      // P6-09: Coin.content_hash is what register_coin bound on chain; the bytes the host serves now must hash to it, not just to what the screener kept.
      if (v === "unchanged" && body.recheck?.contentHash && port.coinContent) {
        const onChain = await port.coinContent({ mint }).catch(() => undefined);
        if (onChain && onChain.contentHash !== body.recheck.contentHash) v = "changed";
      }
      rechecks.set(mint, { at: Date.now(), status: v });
      return v;
    } catch { return undefined; }
  }
  /**
   * Call activity lines in a room ("YES 100 on ...") are what the chain says: the indexer's CallPlaced events for this stream's calls, polled while the room
   * is open (RT-E-13). The relay's own lines never count as activity. The first poll only notes where the chain is, so a room opens with no replay.
   */
  function watchCallActivity(sid: string, cb: (m: ChatMsg) => void): Unsub {
    if (!indexer.enabled) return () => undefined;
    let stopped = false; let lastSlot: number | undefined; const seen = new Set<string>();
    const tick = async () => {
      if (stopped) return;
      const rows = await indexer.events("CallPlaced", lastSlot, 200).catch(() => undefined);
      if (!rows || stopped) return;
      const fresh = rows.filter((e) => !seen.has(`${e.signature}:${e.seq}`));
      if (lastSlot !== undefined) {
        for (const e of [...fresh].reverse()) {
          const addr = String(e.data.call ?? ""); const reg = [...calls.values()].find((r) => r.address === addr);
          if (!reg || reg.streamId !== sid) continue;
          const side = Number(e.data.side) === OUTCOME.YES ? "YES" : "NO";
          const owner = String(e.data.owner ?? "");
          cb({ id: `chain:${e.signature}:${e.seq}`, who: owner === port.owner() ? "you" : shortAddr(owner), text: "", kind: "call", side, amount: ui(reg.mode, BigInt(String(e.data.amount ?? "0"))), mode: reg.mode });
        }
      }
      for (const e of fresh) seen.add(`${e.signature}:${e.seq}`);
      if (seen.size > 2000) for (const k of [...seen].slice(0, 1000)) seen.delete(k);
      const top = rows.reduce((m, e) => Math.max(m, e.slot), lastSlot ?? 0);
      if (top > 0) lastSlot = top;
    };
    void tick();
    const t = setInterval(() => void tick(), 4000);
    return () => { stopped = true; clearInterval(t); };
  }
  /**
   * Follows are private: the indexer answers a wallet's list only to the wallet's session token, which ONE signature buys (domain onair-follows-session-v1) and which
   * every follow / unfollow (signed anyway) renews. The token lives in memory for the page's session. With no valid token the list is read from this device's own copy
   * (kept up to date by every follow, unfollow and read) and a wallet that would pop up is NOT asked just for a read: only a wallet that signs silently (a quick-call key)
   * starts a session by itself.
   */
  const followSession: { owner?: string; token?: string; exp?: number } = {};
  const followSessionListeners = new Set<() => void>();
  let followSyncTried: string | undefined;
  const setFollowSession = (owner: string, v: unknown) => {
    const x = v as { token?: unknown; expiresAt?: unknown } | undefined;
    if (!x || typeof x.token !== "string" || typeof x.expiresAt !== "number") return;
    Object.assign(followSession, { owner, token: x.token, exp: x.expiresAt * 1000 });
    storeSession();
    for (const l of followSessionListeners) l();
  };
  /** The token survives a reload of the tab (sessionStorage, gone when the tab closes; it only reads this wallet's own follow list and lasts a couple of hours), so a returning extension-wallet user is not asked again. */
  const FOLLOW_SESSION_KEY = "onair.follows.session";
  const loadStoredSession = () => {
    if (followSession.token) return;
    try {
      const v = JSON.parse(globalThis.sessionStorage?.getItem(FOLLOW_SESSION_KEY) ?? "null") as { owner?: string; token?: string; exp?: number } | null;
      if (v && typeof v.owner === "string" && typeof v.token === "string" && /^[A-Za-z0-9]{32,128}$/.test(v.token) && typeof v.exp === "number") Object.assign(followSession, v);
    } catch { /* storage blocked or damaged: the session just starts again */ }
  };
  const storeSession = () => { try { if (followSession.token) globalThis.sessionStorage?.setItem(FOLLOW_SESSION_KEY, JSON.stringify(followSession)); else globalThis.sessionStorage?.removeItem(FOLLOW_SESSION_KEY); } catch { /* ignore */ } };
  /** ZR5 (L6): the bearer for the wallet's follow list is dropped from memory and from this tab's storage when the wallet disconnects or another account takes over. */
  const clearFollowSession = () => { Object.assign(followSession, { owner: undefined, token: undefined, exp: undefined }); storeSession(); };
  port.onOwner(() => { const o = port.owner(); loadStoredSession(); if (!o || (followSession.owner && followSession.owner !== o)) clearFollowSession(); });
  const liveFollowToken = (owner: string): string | undefined => { loadStoredSession(); return followSession.owner === owner && followSession.token && (followSession.exp ?? 0) > now() + 30_000 ? followSession.token : undefined; };
  const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  const nonce = () => hex(crypto.getRandomValues(new Uint8Array(12)));
  async function signFollowMsg(owner: string, body: Record<string, unknown>): Promise<{ message: string; signature: string }> {
    const message = JSON.stringify({ ...body, wallet: owner, ts: Math.floor(now() / 1000), nonce: nonce() });
    return { message, signature: hex(await port.signMessage!(new TextEncoder().encode(message))) };
  }
  /** Starts a session with the wallet's signature. Only when `quiet` is false, or the wallet signs silently, so a page load never opens a wallet popup. */
  async function startFollowSession(owner: string, quiet: boolean): Promise<string | undefined> {
    const have = liveFollowToken(owner);
    if (have) return have;
    if (!port.signMessage || (quiet && !port.canSignSilently())) return undefined;
    try { setFollowSession(owner, await indexer.signed("POST", "/v1/follows/session", await signFollowMsg(owner, { domain: "onair-follows-session-v1" }))); } catch { return undefined; }
    return liveFollowToken(owner);
  }
  const followCacheKey = (owner: string) => `onair.follows.${owner}`;
  const readFollowCache = (owner: string): string[] => { try { const v = JSON.parse(globalThis.localStorage?.getItem(followCacheKey(owner)) ?? "[]") as unknown; return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []; } catch { return []; } };
  const writeFollowCache = (owner: string, streams: string[]) => { try { globalThis.localStorage?.setItem(followCacheKey(owner), JSON.stringify([...new Set(streams)].slice(0, 400))); } catch { /* storage blocked */ } };
  /** Follow / unfollow: a wallet-signed message (docs/build/SIGNED_MESSAGES.md, domain onair-follow-v1) the indexer verifies. The answer carries a fresh follows session. */
  async function followMsg(action: "follow" | "unfollow", sid: string) {
    await ready;
    const owner = await ensureOwner(); const md = mode.get();
    const stream = streamAddr(sid, md);
    if (!stream) throw new Error("This stream is not on chain, so there is nothing to follow");
    if (!port.signMessage) throw new Error("This wallet cannot sign messages, so it cannot follow");
    const signed = await signFollowMsg(owner, { domain: "onair-follow-v1", action, stream });
    const out = await indexer.signed(action === "follow" ? "POST" : "DELETE", "/v1/follows", signed);
    setFollowSession(owner, out?.session);
    const cur = readFollowCache(owner);
    writeFollowCache(owner, action === "follow" ? [...cur, sid] : cur.filter((x) => x !== sid));
  }
  /** The app ids of the streams this wallet follows: from the indexer with its session token, else this device's copy (never a wallet popup for a read). */
  async function followList(): Promise<string[]> {
    await ready;
    const owner = port.owner();
    if (!owner) return [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = liveFollowToken(owner) ?? (await startFollowSession(owner, true));
      if (!token) break;
      const rows = await indexer.followsMe(token);
      if (rows === "unauthorized") { Object.assign(followSession, { owner: undefined, token: undefined, exp: undefined }); storeSession(); continue; }
      if (rows) { const ids = rows.map((f) => streamIdOf(f.stream)).filter((x): x is string => !!x); writeFollowCache(owner, ids); return ids; }
      break;
    }
    return readFollowCache(owner);
  }
  /** A ping for every followed stream that goes live (indexer topic follows:<wallet>, joined with the wallet's session token). Reconnects with backoff; silent without an indexer or a wallet. */
  function watchFollowPings(cb: (streamId: string) => void): Unsub {
    const url = indexer.wsUrl;
    if (!url || typeof WebSocket === "undefined") return () => undefined;
    let ws: WebSocket | undefined; let stopped = false; let backoff = 1000; let timer: ReturnType<typeof setTimeout> | undefined; let sub: string | undefined; let opened = false;
    const join = async () => {
      const owner = port.owner();
      if (!owner || !sub || !opened) return;
      const token = liveFollowToken(owner) ?? (await startFollowSession(owner, true));
      if (token && opened) ws?.send(JSON.stringify({ subscribe: [sub], token }));
    };
    const onSession = () => void join();
    followSessionListeners.add(onSession);
    const open = () => {
      const owner = port.owner();
      if (stopped) return;
      if (!owner) { timer = setTimeout(open, 3000); return; }
      sub = `follows:${owner}`;
      try { ws = new WebSocket(`${url}/v1/ws`); } catch { return; }
      opened = false;
      ws.onopen = () => { backoff = 1000; opened = true; void join(); };
      ws.onmessage = (e) => {
        try {
          const m = JSON.parse(String(e.data)) as { topic?: string; data?: { type?: string; stream?: string } };
          if (m.topic !== sub || m.data?.type !== "live" || typeof m.data.stream !== "string") return;
          const addr = m.data.stream;
          void ready.then(() => { const id = streamIdOf(addr); if (id) cb(id); });
        } catch { /* a bad frame is dropped */ }
      };
      ws.onclose = () => { opened = false; if (!stopped) { timer = setTimeout(open, backoff); backoff = Math.min(30_000, backoff * 2); } };
    };
    open();
    return () => { stopped = true; followSessionListeners.delete(onSession); if (timer) clearTimeout(timer); ws?.close(); };
  }
  /**
   * Quotes run the DBC swap math on the pool's own curve. `exact` only with the exact view (the flat base fee, still on its curve); with a fee
   * schedule the same math runs on the base fee as an estimate. No pool read yet: no number rather than a sample.
   */
  function coinQuote(sym: string, solIn: number): { tokens: number; avg: number; impact: number; after: number; exact?: boolean } {
    const mdq = mode.get(); const key = ck(sym, mdq);
    const exact = dbcViews.get(key);
    const v = exact ?? estViews.get(key);
    const s0 = supply.get(key);
    if (s0 === undefined && !exact) ensureSupply(sym);
    if (v && solIn > 0) {
      const r = dbcMath.dbcBuy(v, baseUnits(solIn, QUOTE_PER_SOL[mdq]));
      if (!r) noteCoin(key, `the curve takes no buy of ${solIn} (sqrt ${v.sqrtPrice}, stop ${v.migrationSqrtPrice ?? "last point"}, ${exact ? "exact" : "estimate"})`);
      if (r) {
        const tokens = Number(r.out) / 10 ** coinDecimals(sym, mdq);
        const p0 = Number(v.sqrtPrice) ** 2; const p1 = Number(r.sqrtAfter) ** 2;
        return { tokens, avg: tokens ? solIn / tokens : 0, impact: p0 ? (p1 / p0 - 1) * 100 : 0, after: (s0 ?? 0) + tokens / 1e6, ...(exact ? { exact: true } : {}) };
      }
    }
    if (!v && solIn > 0) noteCoin(key, "no pool view to quote from");
    return { tokens: 0, avg: 0, impact: 0, after: s0 ?? 0 };
  }
  function coinSellQuote(sym: string, tokens: number): { sol: number; avg: number; impact: number; after: number; exact?: boolean } {
    const mdq = mode.get(); const key = ck(sym, mdq);
    const exact = dbcViews.get(key);
    const v = exact ?? estViews.get(key);
    const s0 = supply.get(key);
    if (v && tokens > 0) {
      const r = dbcMath.dbcSell(v, baseUnits(tokens, 10 ** coinDecimals(sym, mdq)));
      if (r) {
        const sol = Number(r.out) / QUOTE_PER_SOL[mdq];
        const p0 = Number(v.sqrtPrice) ** 2; const p1 = Number(r.sqrtAfter) ** 2;
        return { sol, avg: tokens ? sol / tokens : 0, impact: p0 ? (1 - p1 / p0) * 100 : 0, after: Math.max(0, (s0 ?? 0) - tokens / 1e6), ...(exact ? { exact: true } : {}) };
      }
    }
    return { sol: 0, avg: 0, impact: 0, after: s0 ?? 0 };
  }

  async function feedKeyOf(streamAddr: string) { const st = await port.stream(streamAddr); return st ? port.feedKey(st.creator).catch(() => undefined) : undefined; }

  // ---------------------------------------------------------------- vault log + resolvers
  let vlog: VaultLogEntry[] = [];
  const vlogHub = new Hub<VaultLogEntry>();
  /** vault account address → app vault id (sentinel, oracle, ...) */
  const vaultIds = new Map<string, string>();
  /** app vault id → the name the indexer gives it (position labels) */
  const vaultNames = new Map<string, string>();
  async function pollVaultLog() {
    if (!vaultIds.size) {
      await ready;
      for (const r of (await indexer.vaults()) ?? []) { const id = catalog.vaults.find((c) => c.kind === r.kind)?.id; if (id) vaultIds.set(r.id, id); }
    }
    const xs = (await indexer.vaultLog())?.map((e) => ({ ...e, vault: vaultIds.get(e.vault) ?? e.vault }));
    if (!xs) return;
    const seen = new Set(vlog.map((e) => e.id));
    const fresh = xs.filter((e) => !seen.has(e.id));
    vlog = [...fresh, ...vlog].slice(0, 60);
    fresh.reverse().forEach((e) => vlogHub.emit(e));
  }
  const resHub = new Hub<void>();
  let proofStake = 10_000, realProofStake = 0.5, yourTier: "Bronze" | "Silver" | "Gold" = "Bronze";
  async function refreshProofParams() {
    const c = await port.proofConfig(); if (c) { proofStake = ui("play", c.resolverStake); if (c.realResolverStake !== undefined) realProofStake = ui("real", c.realResolverStake); resHub.emit(); }
    const o = port.owner(); const pr = o ? await port.profile(o) : undefined;
    if (pr) { yourTier = pr.tier >= 3 ? "Gold" : pr.tier === 2 ? "Silver" : "Bronze"; resHub.emit(); }
  }
  void quiet(refreshProofParams());
  port.onOwner(() => { void quiet(refreshProofParams()); });
  const tierOf = (correct: number): Resolver["tier"] => (correct >= 500 ? "Gold" : correct >= 100 ? "Silver" : "Bronze");

  // ---------------------------------------------------------------- studio
  let studioChain: Partial<StudioState> = {};
  const studioHub = new Hub<void>();
  async function refreshStudio() {
    const owner = port.owner(); if (!owner) return;
    const c = await port.creator(owner); if (!c) return;
    const md = mode.get();
    const bond = sol(md, c.bond[md]);
    studioChain = { bond, exposure: sol(md, c.exposure[md]), exposureCap: bond * 0.8 };
    studioHub.emit();
  }

  async function disputesRaw(): Promise<Dispute[]> {
        const ix = await indexer.disputes();
        const stat = (s: number): Dispute["status"] => (s === DISPUTE_STATUS.OPEN ? "open" : s === DISPUTE_STATUS.OVERTURNED ? "upheld" : "rejected");
        const reg = (address: string | undefined) => [...calls.entries()].find(([, c]) => c.address === address);
        if (ix) return ix.map((x) => { const r = reg(x.callId); return { ...x, callId: r?.[0] ?? shortAddr(x.callId), streamId: r?.[1].streamId || undefined }; });
        return (await port.disputes()).map((x) => { const r = reg(x.subject); return { id: x.address, callId: r?.[0] ?? shortAddr(x.subject ?? x.verdict), streamId: r?.[1].streamId || undefined, question: r?.[1].live?.question ?? "", bond: sol(x.mode, x.bond), opener: x.disputer === port.owner() ? "you" : shortAddr(x.disputer), status: stat(x.status), endsAt: (x.openedAt + 600) * 1000, votes: { uphold: 0, reject: 0 }, panel: 11, marketSubject: x.marketSubject }; });
      }
  /** A ruling parks a bond or reward in the escrow when the disputer's token account could not take it: say so on that dispute (claim_dispute_refund pulls it). */
  async function withRefunds(rows: Dispute[]): Promise<Dispute[]> {
    const owner = port.owner();
    const due = owner && port.refundsDue ? await port.refundsDue(owner).catch(() => []) : [];
    return due.length ? rows.map((r) => { const x = due.find((y) => y.dispute === r.id); return x ? { ...r, refundDue: sol(x.mode, x.amount) } : r; }) : rows;
  }

  let resolverCache: { at: number; rows: Awaited<ReturnType<typeof port.resolvers>> } | undefined;
  const resolverRows = async () => {
    if (resolverCache && Date.now() - resolverCache.at < 60_000) return resolverCache.rows;
    const rows = await port.resolvers().catch(() => resolverCache?.rows ?? []);
    resolverCache = { at: Date.now(), rows };
    return rows;
  };

  const houseSvc = solanaHouse({
    feed: d.feed, relayUrl: d.relayUrl, liveUrl: d.liveUrl, port, indexer, cluster: d.cluster ?? "mainnet", trustRelayDrand: d.trustRelayDrand === true, fetch: d.fetch as typeof fetch | undefined,
    resolve: (callId) => { const c = calls.get(callId); return c ? { address: c.address, streamId: c.streamId } : undefined; },
  });

  return {
    streams: {
      list: base.streams.list,
      refreshCatalog,
      get: base.streams.get,
      creator: base.streams.creator,
      segmentMarkets: (sid) => marketRows(sid),
      subscribeCall,
      async recentCall(sid) {
        await ready;
        const sAddr = streamAddr(sid, mode.get());
        const c = sAddr ? await indexer.currentCall(sAddr) : undefined;
        // Open only while it takes calls or its window runs (the indexer's callStatus): a call that locked, or whose window ended and was never
        // settled ("resolving" forever on a stream that stopped), reads as on air only within the recent-call time window after `at`.
        return c ? { open: c.status === "open" || c.status === "watch", at: Math.max(Number(c.opensAt) || 0, Number(c.watchEndsAt) || 0) } : null;
      },
      async follow(sid) { await followMsg("follow", sid); },
      async unfollow(sid) { await followMsg("unfollow", sid); },
      async follows() { return followList(); },
      subscribeLive(cb) { return watchFollowPings(cb); },
      subscribeChat(sid: string, cb: (m: ChatMsg) => void) {
        if (d.chat) { const offChat = d.chat.subscribe(sid, cb); const offAct = watchCallActivity(sid, cb); return () => { offChat(); offAct(); }; }
        // No relay configured: there is no chat to show, and no sample chat either.
        const t = setTimeout(() => cb({ id: "no-relay", who: "Onair", text: "Chat is off: this deployment has no relay (VITE_RELAY_URL)", kind: "system" }), 0);
        return () => clearTimeout(t);
      },
      sendChat: (sid, text) => { void d.chat?.send(sid, text); },
    },

    calls: {
      multiplier: (c, side) => payoutMultiplier(c.yesPool, c.noPool, side, 0),
      async approvalNote({ amount, mode: md }) { return port.owner() ? port.approvalNote?.({ amount: toBase(md, amount), mode: md }).catch(() => undefined) : undefined; },
      async place({ callId, streamId, side, amount, mode: md }) {
        const reg = calls.get(callId);
        if (!reg || reg.mode !== md) throw new Error("This call is not on chain in this mode");
        const live = reg.live;
        if (!live || live.status !== "open" || now() >= live.lockAt) throw new Error("This call is locked");
        // The relay publishes a house window's text just after the call opens: look again for a few seconds before refusing (only a text that hashes to the chain's is accepted).
        if (live.question === UNVERIFIED) {
          for (let i = 0; i < 6 && live.question === UNVERIFIED && now() < live.lockAt - 1000; i++) {
            await new Promise((r) => setTimeout(r, 700));
            const q = await questionFor(streamId, reg.view?.questionHash ?? "");
            if (q !== UNVERIFIED) live.question = q;
          }
        }
        if (live.question === UNVERIFIED) throw new Error("This call's question can't be checked against the chain yet, so it can't be placed. Try again in a moment.");
        // A house channel's window is judged from its live feed: with the feed down there is nothing to judge, so no call is taken (the same predicate the page uses to close the call panel).
        if (streamId in CHANNEL_OF && houseSvc.online && !houseSvc.online(streamId)) throw new Error("This channel's live feed is offline, so calls are closed until it is back");
        await ensureOwner();
        const position: Position = { id: `${reg.address}:${now()}`, kind: "call", label: live.question, side, size: amount, entry: 0, status: "pending", mode: md, at: now(), callId, streamId };
        addPosition(position);
        try {
          const tx = await port.placeCall({ stream: reg.stream, call: reg.address, side, amount: toBase(md, amount), mode: md });
          updatePosition(position.id, { status: "open", tx: tx.signature });
          afterTx();
          return receipt(tx, position);
        } catch (e) {
          // The send went out but its result could not be read (a 429 in the status poll, a slow cluster): the call may have landed, so the position stays
          // pending (the indexer replaces it once it sees the transaction) and the person is told to check, not to try again.
          if ((e as { code?: string }).code === "NotConfirmed" && (e as { signature?: string }).signature) { updatePosition(position.id, { tx: (e as { signature: string }).signature }); throw e; }
          setWallet({ positions: wallet.positions.filter((p) => p.id !== position.id) }); throw e;
        }
      },
    },

    rides: {
      streams: () => fxStreams.filter((s) => s.bust && catalog.streams.some((c) => c.id === s.id)).map((s) => s.id),
      subscribe: subscribeRide,
      current: (sid) => rides.get(sid),
      async join({ streamId, amount, mode: md }) {
        const r = rides.get(streamId); const ra = r && rideAddr.get(r.id);
        if (!r || !ra || r.phase !== "boarding") throw new Error("Boards at the next rung's open phase");
        if (r.question === UNVERIFIED) throw new Error("This ride's question can't be checked against the chain yet, so it can't be joined. Try again in a moment.");
        await ensureOwner();
        const tx = await port.joinRide({ ride: ra.address, amount: toBase(md, amount), mode: md });
        const position: Position = { id: `${ra.address}:ride`, kind: "ride", label: r.question, side: "NO", size: amount, entry: r.index, rung: r.rung, rideId: ra.address, status: "open", mode: md, at: now(), streamId, tx: tx.signature };
        addPosition(position); afterTx();
        return receipt(tx, position);
      },
      async cashOut(id) {
        const p = positionById(id);
        if (!p || p.status !== "open" || !p.rideId) throw new Error("Nothing to cash out");
        const r = p.streamId ? rides.get(p.streamId) : undefined;
        if (!r || r.id !== p.rideId || r.phase !== "boarding") throw new Error("Cash out between rungs, while calls are open");
        const tx = await port.cashOut({ ride: p.rideId });
        const ev = tx.events.find((e) => e.name === "RideCashedOut")?.data as { payout?: bigint } | undefined;
        const payout = ev?.payout != null ? round(ui(p.mode, ev.payout), p.mode) : round(p.size * (r.index / p.entry), p.mode);
        const rungs = r.rung - (p.rung ?? 1);
        updatePosition(id, { status: "won", payout, rungs, callId: r.history[r.history.length - 1]?.callId });
        afterTx();
        return { payout, rungs, index: p.size ? payout / p.size : 1 };
      },
    },

    markets: {
      list: (sid) => marketRows(sid),
      quote({ id, side, amount }) {
        // An estimate on the last read reserves (complete-set mint + swap on x*y = k), priced after the fill with the same
        // pm-AMM formula the program uses; the program's own curve sets the real fill and the receipt shows the real shares.
        const m = marketState.get(id);
        if (!m || m.mode !== mode.get()) return { shares: 0, avg: 0, after: 50 };
        if (amount > 0) noteQuote({ kind: "marketBuy", link: m.link, side, amount: toBase(m.mode, amount), mode: m.mode });
        const amt = fromUnit(amount, m.mode); // reserves are SOL-equivalent
        const k = m.yesR * m.noR;
        const [a, b] = side === "YES" ? [m.yesR + amt, m.noR + amt] : [m.noR + amt, m.yesR + amt];
        const keep = k / b; const shares = a - keep;
        const [ny, nn] = side === "YES" ? [keep, b] : [b, keep];
        const big = (x: number) => BigInt(Math.round(x * 1e12));
        const ppm = m.l0 ? pmAmmPricePpm(big(ny), big(nn), big(m.l0), m.secsLeft) : undefined;
        const yesAfter = ppm !== undefined ? ppm / 10_000 : (nn / (ny + nn)) * 100;
        return { shares, avg: amt / Math.max(1e-9, shares), after: side === "YES" ? yesAfter : 100 - yesAfter };
      },
      async buy({ id, side, amount, mode: md }) {
        await ready;
        const link = addrOf(catalog.markets, "id", id, md);
        if (!link) throw new Error("This market is not on chain in this mode");
        await ensureOwner();
        const tx = await port.marketBuy({ link, side, amount: toBase(md, amount), mode: md });
        const shares = sol(md, tx.shares);
        const label = marketInfo.get(id)?.question ?? id;
        const position: Position = { id: `${link}:${side}`, kind: "market", label, side, size: amount, entry: shares ? (fromUnit(amount, md) / shares) * 100 : 0, shares, marketId: id, streamId: marketInfo.get(id)?.streamId, status: "open", mode: md, at: now(), tx: tx.signature };
        const prev = positionById(position.id);
        const open = prev && prev.status === "open";
        marketTouched.set(position.id, now());
        const knownBase = marketSharesBase.get(position.id);
        if (open && knownBase !== undefined) marketSharesBase.set(position.id, knownBase + tx.shares); else if (!open) marketSharesBase.set(position.id, tx.shares); else marketSharesBase.delete(position.id);
        addPosition(open ? { ...position, size: prev.size + amount, shares: (prev.shares ?? 0) + shares } : position);
        afterTx();
        return receipt(tx, position);
      },
      async refund({ id, mode: md }) {
        await ready;
        const link = addrOf(catalog.markets, "id", id, md);
        if (!link) throw new Error("This market is not on chain in this mode");
        await ensureOwner();
        const tx = await port.marketRefund({ link, mode: md });
        const refunded = round(ui(md, tx.payout), md);
        const held = wallet.positions.filter((x) => x.kind === "market" && x.marketId === id && x.mode === md && x.status === "open");
        held.forEach((p, i) => { marketTouched.set(p.id, now()); marketSharesBase.delete(p.id); updatePosition(p.id, { status: "closed", payout: i === 0 ? refunded : 0 }); });
        afterTx();
        return { refunded, tx: tx.signature };
      },
      async sell(id) {
        const p = positionById(id);
        if (!p || !p.marketId) throw new Error("Nothing to sell");
        const link = addrOf(catalog.markets, "id", p.marketId, p.mode)!;
        const tx = await port.marketSell({ link, side: p.side as Side, shares: marketSharesBase.get(id) ?? toBase(p.mode, toUnit(p.shares ?? 0, p.mode)), mode: p.mode });
        const proceeds = round(ui(p.mode, tx.proceeds), p.mode);
        marketTouched.set(id, now()); marketSharesBase.delete(id);
        updatePosition(id, { status: "closed", payout: proceeds }); afterTx();
        return { proceeds, ...(tx.unwrapped === false ? { note: UNWRAP_NOTE } : {}) };
      },
    },

    perps: {
      async list() {
        await ready; const md = mode.get();
        const ix = await indexer.perps();
        // Every perp the (pinned) catalog names: mark, borrow rate and kind from the PerpMarket account, title, stream, open interest and the
        // mark history from the indexer. A perp neither answers for is left out.
        const rows = await Promise.all(catalog.perps.filter((e) => e[md]).map(async (e): Promise<Perp | undefined> => {
          const a = e[md]!; const row = ix?.find((x) => x.id === a);
          const mark = (await readMark(e.sym)) ?? row?.mark;
          if (mark === undefined) return undefined;
          const streamId = (row?.streamId ? streamIdOf(row.streamId) : undefined) ?? fxPerps.find((f) => f.sym === e.sym)?.streamId;
          if (!streamId) return undefined;
          const series = row?.series.length ? row.series : [{ time: Math.floor(now() / 1000), value: mark }];
          // Wave 1h: the indexer serves the open interest cap and room in SOL-equivalent units; Play shows points.
          const u = (x: number) => (md === "play" ? x * 100 : x);
          const cap = row?.room ? { oiCap: u(row.oiCap ?? 0), room: { long: u(row.room.long), short: u(row.room.short) } } : {};
          if (!momentPerp.has(e.sym) && row) momentPerp.set(e.sym, row.moment);
          if (!borrow.has(e.sym) && row) borrow.set(e.sym, row.borrowPerHour);
          // When opens stop and whether it settled: the PerpMarket read with the mark, else the indexer's row (null = no source says).
          const win = perpWindow.get(`${e.sym}:${md}`);
          const cutAt = win?.cutAt ?? row?.cutAt ?? null;
          const closeOnlyAt = win?.closeOnlyAt ?? row?.closeOnlyAt ?? null;
          const settled = !!(win?.settled || row?.settled);
          return {
            // No title of its own (the title is the bare symbol): say what it tracks, the question its market settles on.
            sym: e.sym, title: ((row?.title ?? "").trim() && row!.title.trim() !== e.sym ? row!.title.trim() : row?.question?.trim()) || e.sym, streamId, mark, change24h: row ? +(row.change24h * 100).toFixed(1) : 0, oi: row ? row.oi : 0,
            ...perpTerms(e.sym), series, ...cap,
            // What the mark is and how often it lands, as the indexer read them off the PerpMarket and its MarkPoked samples (null = unknown).
            twapSecs: row?.twapSecs ?? null, markEverySecs: row?.markEverySecs ?? null, lastMarkAt: row?.lastMarkAt ?? null,
            cutAt, closeOnlyAt, settled,
          };
        }));
        return rows.filter((p): p is Perp => !!p);
      },
      mark: markOf,
      subscribeMark(sym, cb) {
        if (!markHub.has(sym)) markHub.set(sym, new Hub());
        const off = markHub.get(sym)!.on(cb);
        let sub: Unsub | undefined;
        void ready.then(() => { const a = perpAddr(sym, mode.get()); if (a) sub = port.onAccount(a, () => void quiet(readMark(sym))); void quiet(readMark(sym)); });
        const poll = setInterval(() => void quiet(readMark(sym)), pollMs);
        return () => { off(); sub?.(); clearInterval(poll); };
      },
      quote: ({ sym, side, collateral, lev }) => { const md = mode.get(); const a = perpAddr(sym, md); if (a) noteQuote({ kind: "perpOpen", perp: a, mode: md }); return perpQuote({ yesMark: markOf(sym), side, collateral, lev, ...perpTerms(sym) }); },
      async open({ sym, side, collateral, lev, mode: md }) {
        await ready;
        const a = perpAddr(sym, md);
        if (!a) throw new Error("This perp is not on chain in this mode");
        await ensureOwner();
        const entry = (await readMark(sym)) ?? markOf(sym);
        const q = perpQuote({ yesMark: entry, side, collateral, lev, ...perpTerms(sym) });
        const tx = await port.perpOpen({ perp: a, side, collateral: toBase(md, collateral), leverage: q.lev, mode: md });
        const pv = await port.perpPosition(tx.position);
        const position: Position = {
          id: tx.position, kind: "perp", label: sym, sym, side, size: collateral, lev: q.lev, entry: pv ? Number(pv.entry) / 10_000 : entry,
          knockOut: pv ? Number(pv.koYes) / 10_000 : q.knockOut, maxGain: pv ? ui(md, pv.reserve) : q.maxGain, status: "open", mode: md, at: now(), tx: tx.signature,
        };
        addPosition(position); afterTx();
        return receipt(tx, position);
      },
      pnl(pos, mark) { if (pos.status === "open" && positionById(pos.id)) noteQuote({ kind: "perpClose", position: pos.id, mode: pos.mode }); return perpPnl({ side: pos.side as "LONG" | "SHORT", entryYes: pos.entry, markYes: mark ?? markOf(pos.sym!), collateral: pos.size, lev: pos.lev ?? 1, moment: perpTerms(pos.sym!).moment }); },
      async close(id) {
        const pos = positionById(id);
        if (!pos) throw new Error("No such position");
        const tx = await port.perpClose({ position: id, mode: pos.mode });
        const out = round(ui(pos.mode, tx.out), pos.mode);
        const pnl = round(out - pos.size, pos.mode);
        updatePosition(id, { status: "closed", payout: out }); afterTx();
        return { pnl, ...(tx.unwrapped === false ? { note: UNWRAP_NOTE } : {}) };
      },
    },

    coins: {
      async list() {
        await ready; const md = mode.get();
        const ix = await indexer.coins();
        // Every coin the (pinned) catalog names: the app's entry for its name, creator, hue, pitch and perk levels when it has one (the indexer's
        // meta, merged in dynamic.ts), else the catalog's own meta. Every figure is read here: none is taken from the entry.
        return catalog.coins.filter((e) => e[md]).map((e): Coin => {
          const mint = e[md]!;
          const c = fxCoins.find((x) => x.sym === e.sym);
          const row = ix?.find((x) => x.mint === mint);
          // Supply sold and the graduation point come from the DBC pool's own curve (refreshSupply); holders, top holders and the change come from
          // the indexer, which reads them off the chain (token accounts, pool price samples). A figure it does not know shows "—", never a sample;
          // 0 holders is a real count. The change is the last 24 h, or since launch for a coin younger than a day (changeBasis).
          void quiet(refreshHeld(e.sym, md)); void quiet(refreshSupply(e.sym, md));
          // Votes and the fund come from onair_coins, never from the sample fixtures (nothing sample on chain)
          void quiet(refreshGov(e.sym, md));
          const gov = govOf(e.sym, md);
          const live = gov?.funds.find((f) => f.chain?.status === "raising" || f.chain?.status === "funded") ?? gov?.funds[0];
          const name = c?.name || row?.name || e.meta?.name || e.sym;
          const hk = holdersKnown(row), chk = changeKnown(row);
          const holders = hk ? row.holders : 0, change24h = chk ? +row.change24h.toFixed(1) : 0;
          const changeBasis = chk && row.changeBasis === "since_launch" ? ("since_launch" as const) : ("24h" as const);
          const fig = curves.get(ck(e.sym, md));
          const known = { supply: !!fig, holders: hk, change24h: chk };
          if (c) { c.holders = holders; c.change24h = change24h; c.changeBasis = changeBasis; c.known = known; if (fig) { c.supply = +fig.soldM.toFixed(4); c.maxSupply = +fig.maxM.toFixed(4); } }
          // Only the perk levels the creator published (the app's merged entry, else the indexer's row): a coin whose creator set none shows
          // no perk ladder, never the sample tiers (nothing app-made is promised to holders).
          const perks = c?.perks?.length ? c.perks : publishedPerks(row?.perks);
          // Perk levels the creator saved in this browser replace the published ones (metadata only: nothing on chain).
          return withSavedPerks({
            sym: e.sym, name, creatorId: c?.creatorId ?? row?.creatorId ?? "", hue: c?.hue ?? hueColor(row?.hue ?? e.meta?.hue, e.sym), pitch: c?.pitch || row?.pitch || e.meta?.pitch || "",
            ...(c?.pitchAt !== undefined ? { pitchAt: c.pitchAt } : {}), perks, votes: gov?.votes ?? [], ...(live ? { fund: live } : {}),
            supply: fig ? +fig.soldM.toFixed(4) : 0, maxSupply: fig ? +fig.maxM.toFixed(4) : 0, holders, change24h, changeBasis, known,
            topHolders: row?.topHolders?.length ? row.topHolders.map((h) => ({ name: String(h.name), amount: Number(h.amount) || 0 })) : [],
          }, browserStorage());
        });
      },
      /** Edits one perk level (index undefined = add) of the connected creator's own Show Coin. Metadata only: no transaction. */
      async savePerk(i) {
        const owner = await ensureOwner();
        if (!coinMint(i.sym, i.mode)) throw new Error(`$${i.sym} is not on chain in this mode`);
        const mine = d.coinSymbolOf ? await d.coinSymbolOf(owner).catch(() => undefined) : undefined;
        if (mine !== i.sym) throw new Error("Only the creator of this Show Coin can edit its perks");
        const base = fxCoins.find((c) => c.sym === i.sym)?.perks ?? [];
        const saved = withSavedPerks({ sym: i.sym, perks: base }, browserStorage()).perks;
        savePerkEdit(i.sym, saved, { index: i.index, perk: i.perk }, browserStorage());
        return {};
      },
      // The pool's own price, (sqrtPrice / 2^64)^2 in base units scaled by the decimals; 0 (shown as "—") until the pool was read.
      // A graduated pool (migrated, or its curve full) no longer prices on the DBC curve: 0, and `graduated` lets the label say so.
      price: (sym) => { ensureSupply(sym); return graduated.has(ck(sym)) ? 0 : curves.get(ck(sym))?.price ?? 0; },
      graduated: (sym) => graduated.has(ck(sym)),
      curvePrice: (s) => base.coins.curvePrice(s),
      curve: (sym) => { ensureSupply(sym); const f = curves.get(ck(sym)); return f ? { priceAt: f.priceAt, maxM: f.maxM, gradSol: f.gradSol } : undefined; },
      // Estimates on the pool's supply (the pool follows this curve); the swap itself carries a slippage floor from a program-side simulation.
      quote: (sym, s) => { const md = mode.get(); const mint = coinMint(sym, md); if (mint && s > 0) noteQuote({ kind: "coinBuy", mint, amount: toBase(md, toUnit(s, md)), mode: md }); return coinQuote(sym, s); },
      sellQuote: (sym, t) => { const md = mode.get(); const mint = coinMint(sym, md); if (mint && t > 0) noteQuote({ kind: "coinSell", mint, amount: BigInt(Math.floor(t * 10 ** coinDecimals(sym, md))), mode: md }); return coinSellQuote(sym, t); },
      held: (sym, md) => heldOf(sym, md),
      async castVote({ sym, voteId, option, mode: md }) {
        await ready;
        const mint = coinMint(sym, md);
        if (!mint || !port.castCoinVote) throw new Error(`$${sym} is not on chain in this mode`);
        await ensureOwner();
        // The whole holding goes on the side: weight is what a holder carries, and the tokens come back when the vote ends
        const have = await refreshHeld(sym, md);
        const base = BigInt(Math.floor(have * 10 ** coinDecimals(sym, md)));
        if (base <= 0n) throw new Error(`Hold some $${sym} to vote`);
        const tx = await port.castCoinVote({ mint, vote: voteId, option, amount: base });
        await refreshGov(sym, md, true); await refreshHeld(sym, md); afterTx();
        return { tx: tx.signature, locked: have };
      },
      async settleVote({ sym, voteId, mode: md }) {
        await ready;
        const mint = coinMint(sym, md);
        if (!mint || !port.executeCoinVote || !port.unlockCoinVote) throw new Error(`$${sym} is not on chain in this mode`);
        await ensureOwner();
        const v = govOf(sym, md)?.votes.find((x) => x.id === voteId);
        if (!v?.chain) throw new Error("This vote is not on chain");
        // an ended vote is settled first (anyone may), then the wallet's own lock is released
        const tx = v.chain.open ? await port.executeCoinVote({ mint, vote: voteId }) : v.chain.mine?.canUnlock ? await port.unlockCoinVote({ mint, vote: voteId }) : undefined;
        if (!tx) throw new Error("Nothing to settle on this vote yet");
        await refreshGov(sym, md, true); await refreshHeld(sym, md); afterTx();
        return { tx: tx.signature };
      },
      async backFund({ sym, fundId, amount, mode: md }) {
        await ready;
        const mint = coinMint(sym, md);
        if (!mint || !port.contributeToFund) throw new Error(`$${sym} is not on chain in this mode`);
        await ensureOwner();
        const f = fundOf(sym, md, fundId);
        if (!f.chain?.canBack) throw new Error("This challenge is closed");
        const tx = await port.contributeToFund({ mint, fund: fundId, amount: toBase(md, toUnit(amount, md)), mode: md });
        await refreshGov(sym, md, true); afterTx();
        return { tx: tx.signature };
      },
      async refundFund({ sym, fundId, mode: md }) {
        await ready;
        const mint = coinMint(sym, md);
        if (!mint || !port.refundFund) throw new Error(`$${sym} is not on chain in this mode`);
        await ensureOwner();
        const f = fundOf(sym, md, fundId);
        if (!f.chain?.canRefund) throw new Error("Nothing to refund on this challenge");
        const tx = await port.refundFund({ mint, fund: fundId });
        await refreshGov(sym, md, true); afterTx();
        return { tx: tx.signature, refunded: f.chain.mine ?? 0 };
      },
      async proposeRelease({ sym, fundId, mode: md }) {
        await ready;
        const mint = coinMint(sym, md);
        if (!mint || !port.proposeCoinVote) throw new Error(`$${sym} is not on chain in this mode`);
        await ensureOwner();
        const f = (await port.coinFunds!({ mint, owner: port.owner() })).find((x) => x.address === fundId);
        if (!f) throw new Error("This challenge is not on chain");
        const lim = await port.coinVoteLimits?.();
        const want = 24 * 3600;
        const secs = lim ? Math.min(Math.max(want, lim.min), lim.max) : want;
        // the vote names its fund as the target and the milestone index as the param; its question is the fund's own title
        const hash = f.titleHash.match(/../g)!.map((h) => parseInt(h, 16));
        const r = await port.proposeCoinVote({ mint, action: VOTE_ACTION.RELEASE_MILESTONE, questionHash: Uint8Array.from(hash), durationSecs: secs, target: fundId, param: f.nextMilestone });
        await refreshGov(sym, md, true); afterTx();
        return { tx: r.signature, vote: r.vote };
      },
      async releaseMilestone({ sym, fundId, mode: md }) {
        await ready;
        const mint = coinMint(sym, md);
        if (!mint || !port.releaseFundMilestone) throw new Error(`$${sym} is not on chain in this mode`);
        await ensureOwner();
        const f = fundOf(sym, md, fundId);
        const rel = f.chain?.release;
        if (!rel?.canRelease) throw new Error(rel?.open ? "The release vote is still open" : "No release vote to settle yet");
        // an ended vote is executed first (anyone may), then the milestone settles with it
        const v = govOf(sym, md)?.votes.find((x) => x.id === rel.vote);
        if (v?.chain?.open && port.executeCoinVote) await port.executeCoinVote({ mint, vote: rel.vote });
        const tx = await port.releaseFundMilestone({ mint, fund: fundId, vote: rel.vote });
        await refreshGov(sym, md, true); afterTx();
        return { tx: tx.signature };
      },
      async backerVote({ sym, fundId, approve, mode: md }) {
        await ready;
        if (!coinMint(sym, md) || !port.voteFundMilestone) throw new Error(`$${sym} is not on chain in this mode`);
        await ensureOwner();
        const f = fundOf(sym, md, fundId);
        if (!f.chain?.canBackerVote) throw new Error("You can weigh in once the challenge is funded and closed, as a backer");
        const tx = await port.voteFundMilestone({ fund: fundId, approve });
        await refreshGov(sym, md, true); afterTx();
        return { tx: tx.signature };
      },
      async vetoVote({ sym, voteId, mode: md }) {
        await ready;
        const mint = coinMint(sym, md);
        if (!mint || !port.vetoCoinVote) throw new Error(`$${sym} is not on chain in this mode`);
        await ensureOwner();
        const v = govOf(sym, md)?.votes.find((x) => x.id === voteId);
        if (!v?.chain?.spend?.canVeto) throw new Error("This vote cannot be vetoed now");
        // The stake: enough to cancel the spend (twice the staked weight above the yes tally) and never below the 1% floor, within what the wallet holds.
        const me = port.owner() ?? "";
        const raw = (await port.coinVotes!({ mint, owner: me })).find((x) => x.address === voteId);
        if (!raw) throw new Error("This vote is not on chain");
        const have = (await port.coinBaseBalance?.({ mint, owner: me })) ?? 0n;
        const floor = raw.vetoFloor ?? 0n;
        const needed = raw.vetoNeeded ?? 0n;
        const want = needed > floor ? needed : floor;
        const amount = want > have ? have : want;
        if (amount < floor || amount === 0n) throw new Error("A veto needs at least 1% of the coin's circulating supply in your wallet");
        const tx = await port.vetoCoinVote({ mint, vote: voteId, amount });
        await refreshGov(sym, md, true); await refreshHeld(sym, md); afterTx();
        return { tx: tx.signature };
      },
      async releaseVeto({ sym, voteId, mode: md }) {
        await ready;
        const mint = coinMint(sym, md);
        if (!mint || !port.releaseCoinVeto) throw new Error(`$${sym} is not on chain in this mode`);
        await ensureOwner();
        const v = govOf(sym, md)?.votes.find((x) => x.id === voteId);
        if (!v?.chain?.spend?.canReleaseVeto) throw new Error("Your veto stake is still locked");
        const tx = await port.releaseCoinVeto({ mint, vote: voteId });
        await refreshGov(sym, md, true); await refreshHeld(sym, md); afterTx();
        return { tx: tx.signature };
      },
      async payoutSpend({ sym, voteId, mode: md }) {
        await ready;
        const mint = coinMint(sym, md);
        if (!mint || !port.payCoinSpend || !port.coinVotes) throw new Error(`$${sym} is not on chain in this mode`);
        await ensureOwner();
        const raw = (await port.coinVotes({ mint, owner: port.owner() })).find((x) => x.address === voteId);
        if (!raw) throw new Error("This vote is not on chain");
        if (raw.status !== VOTE_STATUS.PASSED || raw.consumed) throw new Error("This vote has nothing to pay out");
        const tx = await port.payCoinSpend({ mint, vote: voteId, kind: raw.action === VOTE_ACTION.HOLDER_BASE_SPEND ? "base" : "fund" });
        await refreshGov(sym, md, true); afterTx();
        return { tx: tx.signature };
      },
      async claimFees({ sym, kind, mode: md }) {
        await ready;
        const mint = coinMint(sym, md);
        if (!mint) throw new Error(`$${sym} is not on chain in this mode`);
        await ensureOwner();
        const tx = kind === "creation" ? await port.claimCoinFees?.({ mint, kind }) : await port.claimCoinPartner?.({ mint, kind });
        if (!tx) throw new Error(`$${sym} is not on chain in this mode`);
        afterTx();
        return { tx: tx.signature };
      },
      async funds(sym, md) { await ready; await refreshGov(sym, md, true).catch(() => undefined); return (govOf(sym, md)?.funds ?? []) as never; },
      async screening(sym, md) { await ready; const status = await recheckCoin(sym, md); return status ? { status } : undefined; },
      async buy({ sym, sol: amt, mode: md }) {
        await ready;
        const mint = coinMint(sym, md);
        if (!mint) throw new Error(`$${sym} is not on chain in this mode`);
        // The screening judged one set of bytes; if the host now serves others the coin is not what was screened (RT-C-11)
        if ((await recheckCoin(sym, md)) === "changed") throw new Error(`$${sym}'s page changed after it was screened, so buying is paused until it is screened again`);
        await ensureOwner();
        const tx = await port.coinBuy({ mint, amount: toBase(md, toUnit(amt, md)), mode: md });
        const tokens = Number(tx.tokens) / 10 ** coinDecimals(sym, md);
        await refreshHeld(sym, md);
        const position: Position = { id: `${mint}:${tx.signature.slice(0, 8)}`, kind: "coin", label: `$${sym}`, sym, size: Math.round(tokens), entry: tokens ? amt / tokens : 0, status: "open", mode: md, at: now(), tx: tx.signature };
        addPosition(position); afterTx();
        return receipt(tx, position);
      },
      async sell({ sym, tokens, mode: md }) {
        await ready;
        const mint = coinMint(sym, md);
        if (!mint) throw new Error(`$${sym} is not on chain in this mode`);
        const have = await refreshHeld(sym, md);
        const amt = Math.min(tokens, have);
        if (amt <= 0) throw new Error(`No $${sym} to sell`);
        const tx = await port.coinSell({ mint, tokens: BigInt(Math.floor(amt * 10 ** coinDecimals(sym, md))), mode: md });
        await refreshHeld(sym, md);
        let left = amt;
        for (const p of wallet.positions.filter((x) => x.kind === "coin" && x.sym === sym && x.mode === md && x.status === "open").reverse()) {
          if (left <= 0) break; const take = Math.min(p.size, left); left -= take;
          updatePosition(p.id, take >= p.size ? { size: 0, status: "closed" } : { size: p.size - take });
        }
        afterTx();
        return { sol: fromUnit(ui(md, tx.out), md), tx: tx.signature, ...(tx.unwrapped === false ? { note: UNWRAP_NOTE } : {}) };
      },
    },

    vaults: {
      async list() {
        await ready; const md = mode.get();
        const ix = await indexer.vaults();
        // The vaults on chain (the catalog lists each kind once), every field from the indexer's view of the Vault account: name, tagline and
        // risk by kind, signers and threshold, NAV and its history. A vault the indexer has no row for is left out rather than shown with sample text.
        const out: Vault[] = [];
        for (const v of catalog.vaults) {
          const row = ix?.find((x) => x.kind === v.kind && x.mode === md);
          if (!row) continue;
          vaultIds.set(row.id, v.id); vaultNames.set(v.id, row.name);
          // The indexer serves where the NAV sits in SOL-equivalent; the page shows each part as a share of the whole.
          const parts = (row.alloc ?? []).filter(([, x]) => Number(x) > 0);
          const total = parts.reduce((a, [, x]) => a + Number(x), 0);
          out.push({
            id: v.id, name: row.name, tagline: row.tagline ?? "", risk: row.risk, tvl: row.tvl, navChange30d: +(row.navChange30d * 100).toFixed(2), drawdown: +(row.drawdown * 100).toFixed(2),
            agents: row.agents, quorum: row.quorum, alloc: total > 0 ? parts.map(([k, x]) => [k, Math.round((Number(x) / total) * 100)] as [string, number]) : [],
            series: row.series.length > 1 ? row.series : [row.tvl, row.tvl], log: row.log ?? [],
          });
        }
        return out;
      },
      async deposit({ id, amount, mode: md }) {
        await ready;
        const kind = catalog.vaults.find((c) => c.id === id)?.kind;
        if (kind == null) throw new Error("This vault is not on chain");
        await ensureOwner();
        const tx = await port.vaultDeposit({ kind, amount: toBase(md, amount), mode: md });
        const position: Position = { id: `vault:${id}:${md}`, kind: "vault", label: vaultNames.get(id) ?? id, size: amount, entry: 1, status: "open", mode: md, at: now(), tx: tx.signature };
        const prev = positionById(position.id);
        addPosition(prev ? { ...position, size: prev.size + amount } : position); afterTx();
        return receipt(tx, position);
      },
      subscribeLog(cb) { const off = vlogHub.on(cb); void quiet(pollVaultLog()); const t = setInterval(() => void quiet(pollVaultLog()), pollMs + 2000); return () => { off(); clearInterval(t); }; },
      log: () => vlog,
      async mine(id, md) {
        await ready;
        const kind = catalog.vaults.find((c) => c.id === id)?.kind; const owner = port.owner();
        if (kind == null || !owner) return { shares: 0, requests: [] };
        const [shares, reqs, nav] = await Promise.all([port.vaultShares({ kind, mode: md, owner }), port.vaultRequests(owner), port.vaultNav?.({ kind, mode: md }).catch(() => undefined)]);
        // What a share is worth is the vault's NAV over its share supply (the program's own rounding), so the number matches what a withdraw pays
        const worth = (s: bigint) => (nav ? ui(md, math.assetsForShares(s, nav.shares, nav.assets)) : undefined);
        return { shares: ui(md, shares), ...(nav ? { value: worth(shares) } : {}), requests: reqs.filter((r) => r.kind === kind && r.mode === md).map((r) => ({ id: r.address, shares: ui(md, r.shares), ...(nav ? { value: worth(r.shares) } : {}), readyAt: r.readyAt * 1000 })) };
      },
      async requestWithdraw({ id, mode: md, fraction }) {
        await ready;
        const kind = catalog.vaults.find((c) => c.id === id)?.kind; const owner = await ensureOwner();
        if (kind == null) throw new Error("This vault is not on chain");
        const have = await port.vaultShares({ kind, mode: md, owner });
        const shares = fraction >= 1 ? have : (have * BigInt(Math.round(fraction * 10_000))) / 10_000n;
        if (shares <= 0n) throw new Error("You hold no shares of this vault");
        const tx = await port.vaultRequestWithdraw({ kind, mode: md, shares });
        afterTx();
        return { tx: tx.signature };
      },
      async cancelWithdraw({ id, mode: md, request }) {
        await ready;
        const kind = catalog.vaults.find((c) => c.id === id)?.kind; await ensureOwner();
        if (kind == null) throw new Error("This vault is not on chain");
        const tx = await port.vaultCancelWithdraw({ kind, mode: md, request });
        afterTx();
        return { tx: tx.signature };
      },
    },

    proof: {
      async get(callId) {
        const reg = calls.get(callId);
        if (!reg) return undefined;
        const [v, fr, ix, call] = await Promise.all([port.verdict(reg.address), port.frameRoot(reg.address), indexer.proof(reg.address), port.call(reg.address)]);
        const s = fxStreams.find((x) => x.id === reg.streamId);
        const live = reg.live;
        const grade = v ? GRADE_LETTER[v.grade] ?? "M" : s?.grade ?? "M";
        const st = call ? statusOf(call, now()) : live?.status ?? "open";
        const verdictIn = !!v && v.status >= VERDICT_STATUS.PROVISIONAL;
        const final = !!v && v.status === VERDICT_STATUS.FINAL;
        const inDispute = !!v && (v.status === VERDICT_STATUS.DISPUTED || (v.status === VERDICT_STATUS.PROVISIONAL && now() < v.disputeEndsAt * 1000));
        // Wave 1g: a review panel without a majority of all its seats ends VOID PROVISIONAL (still disputable).
        const voided = verdictIn && v!.outcome === OUTCOME.VOID;
        const voidProvisional = voided && v!.status === VERDICT_STATUS.PROVISIONAL;
        const step = (key: string, label: string, detail: string, state: ProofStep["state"]): ProofStep => ({ key, label, detail, state });
        const steps: ProofStep[] = [
          step("hash", grade === "F" ? "Feed signed" : grade === "R" ? "Checkpoints signed" : grade === "C" ? "Pack committed" : "Frames committed", fr ? `${fr.frameCount} frames · root on chain` : grade === "F" ? "Bridge signs with the bonded feed key" : "Waiting for the commit", fr || (grade === "F" && verdictIn) ? "done" : st === "watch" ? "active" : "todo"),
          step("lock", "Call locked", "Before the window starts", st === "open" ? "active" : "done"),
          step("ai", grade === "F" ? "Feed verdict" : "AI verdict", v ? `${voided ? "Void" : sideOf(v.outcome) ?? "pending"}${grade === "M" && !voided ? ` · ${(v.confidenceBps / 100).toFixed(1)}%` : ""}` : "Not posted yet", verdictIn ? "done" : st === "resolving" ? "active" : "todo"),
          step("panel", "Resolver panel", voidProvisional ? "No seat majority: void for now, still open to dispute" : v && !v.modelsAgree && grade === "M" ? "Drawn: the models disagreed" : "Only if a check disagrees", verdictIn ? "done" : "todo"),
          step("dispute", "Dispute window", v?.disputeEndsAt ? "10 min, bond-backed" : "Opens with the verdict", final ? "done" : inDispute ? "active" : "todo"),
          step("paid", "Paid out", "Claimed to winners' wallets", call && call.phase === CALL_PHASE.SETTLED ? "done" : "todo"),
        ];
        const side = verdictIn && !voided ? sideOf(v!.outcome) : undefined;
        const out: Proof = {
          // No verdict yet: no outcome and no confidence (the sheet says Pending), never a default YES.
          callId, question: live?.question ?? "", outcome: side ?? (call && call.phase === CALL_PHASE.SETTLED ? sideOf(call.outcome) : undefined), confidence: verdictIn ? (grade === "M" ? v!.confidenceBps / 100 : 100) : 0, grade, verdictIn,
          steps, frames: [], resolvers: ix?.resolvers ?? [],
          feedSig: ix?.feedSig ?? undefined,
          root: { kind: s?.kind === "house" ? "checkpoint" : "frame", hash: fr?.root ?? v?.evidenceRoot ?? "" },
          drandRound: v?.drandRound || live?.drandRound, disputeEndsAt: (v?.disputeEndsAt ?? 0) * 1000, slot: ix?.slot ?? 0, sig: ix?.sig ?? "",
          ...(voided ? { voided: true } : {}), ...(voidProvisional ? { provisional: true } : {}),
        };
        return out;
      },
      async recent(limit) {
        await ready; const md = mode.get();
        const rows = await Promise.all(catalog.streams.map(async (s) => { const a = s[md]; return a ? ((await indexer.calls(a, limit)) ?? []) : []; }));
        return rows.flat().filter((c) => c.status === "resolved").sort((a, b) => b.watchEndsAt - a.watchEndsAt).slice(0, limit).map((c) => ({
          id: c.id, question: c.question, outcome: c.voided ? undefined : c.outcome, voided: c.voided,
          // Voided only because nobody called it: the verdict's side, labelled as refunded.
          ...(c.voided && c.voidReason && (c.result === "YES" || c.result === "NO") ? { result: c.result, voidReason: c.voidReason } : {}),
        }));
      },
      async verifyClip(callId) {
        const reg = calls.get(callId);
        if (!reg) return { ok: false, checked: 0, total: 0, detail: "This call is not on chain" };
        const grade = fxStreams.find((x) => x.id === reg.streamId)?.grade ?? "M";
        return runVerifyClip({ subject: reg.address, grade, port, proofUrl: d.proofUrl, fetch: d.fetch, feedKey: await feedKeyOf(reg.stream) });
      },
    },

    resolvers: {
      async list() {
        const owner = port.owner();
        const ix = await indexer.resolvers();
        // The indexer serves one row per Resolver account with that account's own pool (mode) and its stake already at that pool's scale
        // (SOL-equivalent), so a wallet staked in both pools shows both stakes right. Only with no indexer are the accounts scanned over RPC.
        if (ix) return ix.map(({ wallet: w, address: _a, ...r }): Resolver => ({ ...r, mode: r.mode === "real" ? "real" : "play", name: w === owner ? "you" : r.name, accuracy: +(r.accuracy * 100).toFixed(1), you: w === owner }));
        const rows = await resolverRows();
        return rows.map((r): Resolver => {
          const votes = r.votesCorrect + r.votesWrong;
          const md = r.mode ?? "play";
          return { name: r.wallet === owner ? "you" : shortAddr(r.wallet), tier: tierOf(r.votesCorrect), stake: sol(md, r.stake), mode: md, accuracy: votes ? +((100 * r.votesCorrect) / votes).toFixed(1) : 100, votes, you: r.wallet === owner, status: "active" };
        });
      },
      disputes: async () => withRefunds(await disputesRaw()),
      subscribe: (cb) => resHub.on(cb),
      // onair_proof: the stake is ProofConfig.resolver_stake in PTS in both modes, and the tier comes from the profile's rep.
      requirements: (md) => ({ stake: md === "real" ? realProofStake : proofStake, tier: "Silver", yourTier: yourTier }),
      async join({ mode: md }) { await ensureOwner(); const tx = await port.stakeResolver(md); resHub.emit(); afterTx(); return { tx: tx.signature }; },
      async self() {
        const owner = port.owner(); if (!owner || !port.resolverSelf) return undefined;
        const md = mode.get(); const r = await port.resolverSelf(owner, md); if (!r) return undefined;
        return { stake: ui(md, r.stake), ...(r.exitRequestedAt ? { exitRequestedAt: r.exitRequestedAt * 1000, exitReadyAt: (r.exitRequestedAt + RESOLVER_EXIT_DELAY_SECS) * 1000 } : {}) };
      },
      async requestExit() { await ensureOwner(); if (!port.requestUnstakeResolver) throw new Error("Resolver exit is not available here"); const tx = await port.requestUnstakeResolver(mode.get()); resHub.emit(); afterTx(); return { tx: tx.signature }; },
      async unstake() { await ensureOwner(); if (!port.unstakeResolver) throw new Error("Resolver exit is not available here"); const tx = await port.unstakeResolver(mode.get()); resHub.emit(); afterTx(); return { tx: tx.signature }; },
      async cancelExit() { await ensureOwner(); if (!port.cancelUnstakeResolver) throw new Error("Resolver exit is not available here"); const tx = await port.cancelUnstakeResolver(mode.get()); resHub.emit(); afterTx(); return { tx: tx.signature }; },
      async claimRefund({ disputeId }) {
        await ensureOwner();
        if (!port.claimDisputeRefund) throw new Error("Dispute refunds are not available here");
        const owed = (await port.refundsDue?.(port.owner()!))?.find((x) => x.dispute === disputeId);
        if (!owed) throw new Error("Nothing is waiting for you on this dispute");
        const tx = await port.claimDisputeRefund({ verdict: owed.verdict });
        resHub.emit(); afterTx();
        return { tx: tx.signature };
      },
      disputeBond(callId) { const c = calls.get(callId)?.live; return disputeBond(c ? c.yesPool + c.noPool : 0); },
      async openDispute({ callId }) {
        const reg = calls.get(callId);
        if (!reg) throw new Error("This call is not on chain");
        await ensureOwner();
        const v = await port.verdict(reg.address);
        if (!v || !sideOf(v.outcome)) throw new Error("No verdict to dispute yet");
        const claimed = v.outcome === OUTCOME.YES ? OUTCOME.NO : OUTCOME.YES;
        const tx = await port.openDispute({ subject: reg.address, claimedOutcome: claimed });
        afterTx(); resHub.emit();
        return { id: tx.signature, callId, question: reg.live?.question ?? "", bond: this.disputeBond(callId), opener: "you", status: "open", endsAt: now() + 10 * 6e4, votes: { uphold: 0, reject: 0 }, panel: 11 };
      },
      async vote({ disputeId, uphold }) {
        const all = await port.disputes();
        const dsp = all.find((x) => x.address === disputeId);
        if (!dsp || dsp.status !== DISPUTE_STATUS.OPEN || !dsp.subject) throw new Error("Dispute closed");
        const tx = await port.vote({ subject: dsp.subject, uphold });
        resHub.emit();
        return { tx: tx.signature };
      },
    },

    // Studio and Show run on chain through src/data/solana/studio.ts when the entry wires a StudioPort.
    studio: d.studio?.studio ?? {
      state: () => ({ ...base.studio.state(), ...studioChain }),
      profile: () => base.studio.profile(),
      saveProfile: (i) => base.studio.saveProfile(i),
      own: () => base.studio.own(),
      subscribe: (cb) => { const a = base.studio.subscribe(cb); const b = studioHub.on(cb); void quiet(refreshStudio()); return () => { a(); b(); }; },
      goLive: () => base.studio.goLive(),
      endLive: () => base.studio.endLive(),
      connectGame: (i) => base.studio.connectGame(i),
      async postBond({ amount, mode: md }) { await ensureOwner(); const tx = await port.postBond({ amount: toBase(md, amount), mode: md }); await refreshStudio(); afterTx(); return { tx: tx.signature }; },
      async *launchCoin() {
        const owner = await ensureOwner();
        const c = await port.creator(owner);
        if (!c) throw new Error("Register as a creator first");
        yield { step: "Creator bond checked", ok: true };
        throw new Error("Coin launch from the app is not wired yet: it needs the screening service");
      },
    },

    shows: d.studio?.shows ?? base.shows,
    house: houseSvc,

    wallet: {
      get: () => wallet,
      subscribe: (cb) => walletHub.on(cb),
      async *checkEligibility() {
        const owner = await ensureOwner();
        await refreshWallet();
        if (!(await port.eligible(owner))) return false;
        // The pass is issued only after the region, age and wallet screening checks, so holding it backs all four rows.
        for (const step of ["Region: outside restricted jurisdictions", "Age 18+ confirmed", "Wallet screening passed", "Eligibility pass issued (non-transferable)"]) yield { step, ok: true };
        setWallet({ eligible: true });
        return true;
      },
      connect: async () => {
        let was = port.owner();
        // An unused Play burner (nothing placed, nothing in the app wallet) gives way to a browser wallet that registered after it was made.
        if (was && port.walletKind?.() === "burner" && wallet.positions.length === 0 && !(wallet.appWallet?.play) && !(wallet.appWallet?.real) && await port.swapBurnerForWallet?.().catch(() => false)) { was = undefined; setWallet({ address: "", positions: [], balance: { play: 0, real: 0 } }); }
        const a = await ensureOwner();
        // Already connected (the free points button on a Play burner with no balance): freePoints() tops up fee SOL and daily points again.
        // A first connect did that inside ensureOwner. The refresh is best effort: points already minted must not turn into a failed connect.
        await quiet(refreshWallet());
        // The user just clicked Connect: the one moment a wallet that would pop up may be asked to start the follows session (live pings and a follow list from another
        // device need it; a page load never asks). Once per page and wallet; a refusal is final for this page, a returning tab reuses its stored token instead.
        if (!was && !port.canSignSilently() && followSyncTried !== a) { followSyncTried = a; void startFollowSession(a, false).catch(() => undefined); }
        return a;
      },
      async freePoints() {
        const was = port.owner();
        await ensureOwner();
        // A burner that was just made got its fee SOL and today's points inside connect: asking again would only answer "already claimed" right after the gift.
        if (!was) { await quiet(refreshWallet()); return (port.walletKind?.() === "burner" ? { sol: "ok", points: "claimed" } : { sol: "skipped", points: "skipped" }) as FundStatus; }
        const r = (await port.refillPlay?.().catch((e: unknown) => ({ sol: "failed", points: "failed", error: plainError(e) }) as FundStatus)) ?? { sol: "skipped", points: "skipped" } as FundStatus;
        await quiet(refreshWallet());
        return r;
      },
      async forgetTestWallet() {
        if (!(await port.forgetBurner?.())) return;
        setWallet({ address: "", testWallet: false, balance: { play: 0, real: 0 }, appWallet: undefined, feeSol: undefined, positions: [], eligible: false, pnl30: { play: 0, real: 0 }, claimable: undefined, rank: undefined, freePoints: undefined });
      },
      async withdraw({ mode: md }) {
        await ensureOwner();
        const tx = await port.withdraw({ mode: md });
        await refreshWallet();
        return { tx: tx.signature, amount: round(ui(md, tx.amount), md) };
      },
      async claimDue() {
        const owner = await ensureOwner();
        let claimed = 0;
        for (const call of [...dueWins]) { await port.claim({ call, owner }); dueWins.delete(call); claimTries.set(call, 3); claimed++; }
        for (const [k, x] of [...dueDisputes]) { await (x.ride ? port.claimRideDisputePayout({ ride: x.ride, call: x.call, owner }) : port.claimDisputePayout({ call: x.call, owner })); dueDisputes.delete(k); claimed++; }
        setWallet({ claimable: { wins: dueWins.size, disputes: dueDisputes.size } });
        await refreshWallet();
        return { claimed };
      },
    },
  };

  /** An indexed position (SOL-equivalent amounts, addresses for ids) in the UI's units and keys. */
  function fromIndexerPosition(x: IxPosition): Position {
    const md = x.mode; const u = (v?: number) => (v == null ? undefined : round(toUnit(v, md), md));
    const { pnl: _pnl, ...rest } = x;
    const streamId = x.streamId ? streamIdOf(x.streamId) : undefined;
    // The indexer only has positions that landed; its "pending" is a call that has locked and awaits its result, which
    // the app shows as open ("pending" here means a transaction still confirming).
    const status = x.kind === "call" && x.status === "pending" ? "open" : x.status;
    const p: Position = { ...rest, status, size: u(x.size) ?? 0, payout: u(x.payout), maxGain: u(x.maxGain), streamId };
    if (x.kind === "call" && x.callId) {
      p.callId = keyFor(x.callId, x.streamId ?? "", streamId, md);
      const q = calls.get(p.callId)?.live?.question;
      if (q && defaultQuestion(p.label)) p.label = q;
    }
    if (x.kind === "ride") p.label = (streamId && rides.get(streamId)?.question) || p.label;
    return p;
  }
}

export { sideCode };
