import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link, useParams } from "react-router-dom";
import { AnimatePresence, motion } from "framer-motion";
import gsap from "gsap";
import { Icon } from "@/components/icons";
import { api, coins, compact, DATA_SOURCE, fmt, listedStreams, money, onChain, perps, segmentMarkets, streams, toUnit, useApiList, useCatalogVersion, useChat, useLiveCall, useOnAir, useRide, useWallet } from "@/data";
import { RefundButton, refundNote } from "@/components/markets/RefundButton";
import { closesLabel, liquidityLabel, MARKET_TAP, marketEnded, tradeNote } from "@/components/markets/marketLabels";
import type { Dispute, SegmentMarket, Stream, Vote } from "@/data/types";
import { RidePanel } from "@/components/flows/RidePanel";
import { CoachStrip, HouseBadge } from "@/components/house";
import { StreamVideo } from "@/components/media/StreamVideo";
import { LiveCallGraphic, LowerThird, OddsTicker, OnAirBug } from "@/components/broadcast";
import { CallPanel } from "@/components/flows/CallPanel";
import { Bar, Button, Chip, Segmented, Tabs } from "@/components/ui";
import { Ticker } from "@/components/ui/Ticker";
import { Page } from "@/components/layout/Shell";
import { NotFound } from "@/components/layout/NotFound";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { spring } from "@/design/tokens";
import { hueFor } from "@/data/fixtures";
import { CreatorMark, Identicon } from "@/components/marks";
import { Coin } from "@/components/marks/bound";
import { CoinEntry, CoinPanel, HolderFlair, HolderMoments, UnlockButton, useShowCoin } from "@/components/coins";
import { canAct, mmss, useSecondsLeft, voteLevel } from "@/components/coins/model";

/**
 * Broadcast build-in: when you enter a room the frame "acquires signal" — veil lifts behind a scan line,
 * safe-area brackets lock on, the ON AIR bug, call graphic, ticker and side rail build in on a single GSAP timeline.
 * The tile → room media morph is a framer shared layout (layoutId), so the two run together.
 */
function useBroadcastBuild(root: React.RefObject<HTMLDivElement | null>, key: string) {
  useLayoutEffect(() => {
    if (!root.current || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const ctx = gsap.context((self) => {
      const q = self.selector!;
      const tl = gsap.timeline({ defaults: { ease: "expo.out" } });
      tl.fromTo(q("[data-b=veil]"), { opacity: 1 }, { opacity: 0, duration: 0.7, ease: "power2.out" }, 0.18)
        .fromTo(q("[data-b=scan]"), { yPercent: -120, opacity: 1 }, { yPercent: 900, opacity: 0.2, duration: 0.8, ease: "power2.inOut" }, 0.05)
        .fromTo(q("[data-b=corner]"), { opacity: 0, scale: 1.25 }, { opacity: 1, scale: 1, duration: 0.55, stagger: 0.04 }, 0.3)
        .to(q("[data-b=corner]"), { opacity: 0, duration: 0.6, ease: "power2.in" }, 1.5)
        .fromTo(q("[data-b=bug]"), { x: -28, opacity: 0 }, { x: 0, opacity: 1, duration: 0.7 }, 0.42)
        .fromTo(q("[data-b=verified]"), { x: 24, opacity: 0 }, { x: 0, opacity: 1, duration: 0.7 }, 0.5)
        .fromTo(q("[data-b=lower]"), { y: 18, opacity: 0 }, { y: 0, opacity: 1, duration: 0.8 }, 0.58)
        .fromTo(q("[data-b=ticker]"), { y: 14, opacity: 0, clipPath: "inset(0 100% 0 0)" }, { y: 0, opacity: 1, clipPath: "inset(0 0% 0 0)", duration: 0.9, ease: "expo.inOut" }, 0.5)
        .fromTo(q("[data-b=info] > *"), { y: 14, opacity: 0 }, { y: 0, opacity: 1, duration: 0.7, stagger: 0.05 }, 0.66)
        .fromTo(q("[data-b=panel]"), { y: 26, opacity: 0 }, { y: 0, opacity: 1, duration: 0.8 }, 0.78)
        .fromTo(q("[data-b=side] > *"), { x: 30, opacity: 0 }, { x: 0, opacity: 1, duration: 0.8, stagger: 0.09 }, 0.6);
    }, root);
    return () => ctx.revert();
  }, [root, key]);
}

const Corner = ({ pos }: { pos: string }) => (
  <span data-b="corner" aria-hidden className={cn("pointer-events-none absolute z-20 h-6 w-6 border-white/80 opacity-0", pos)} />
);

export default function StreamRoom() {
  const { id = "" } = useParams();
  useCatalogVersion(); // a stream the indexer lists a moment later opens without a reload
  // Only a stream that is listed (on chain in solana mode) or your own opens a room: a sample-only id is not a stream here.
  const s = listedStreams.find((x) => x.id === id) ?? (api.studio.own()?.stream.id === id ? streams.find((x) => x.id === id) : undefined);
  return s && api.streams.creator(s.creatorId) ? <Room s={s} /> : <NotFound what="stream" back="/live" label="Live" />;
}

function Room({ s }: { s: Stream }) {
  const c = api.streams.creator(s.creatorId)!;
  const call = useLiveCall(s.id);
  const ride = useRide(s.bust ? s.id : undefined);
  const onAir = useOnAir(s);
  const { open, toast, mode } = useUI();
  const perpL = useApiList(`perps:${mode}`, () => api.perps.list(), perps).items;
  const [following, setFollowing] = useState(false);
  useEffect(() => { let live = true; void api.streams.follows?.().then((f) => live && setFollowing(f.includes(s.id)), () => undefined); return () => { live = false; }; }, [s.id]);
  const [tab, setTab] = useState<"call" | "markets" | "chat" | "coin">("call");
  // This room's own perps only (each perp is listed on its market's stream); a room with none shows no strip.
  const ticker = perpL.filter((p) => p.streamId === s.id).map((p) => ({ label: p.sym, v: p.mark, d: p.change24h }));
  const root = useRef<HTMLDivElement>(null);
  useBroadcastBuild(root, s.id);
  return (
    <Page className="pt-0 md:pt-6">
      <div ref={root} className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="min-w-0">
          <div className="sticky top-[calc(4rem+var(--safe-t))] z-30 -mx-4 md:static md:mx-0">
            <motion.div layoutId={`media-${s.id}`} transition={spring.layout} className="vid-shade relative aspect-video overflow-hidden bg-black md:rounded-[24px] md:ring-1 md:ring-white/[.08]">
              <StreamVideo src={s.video} poster={s.poster} priority fit={s.vertical ? "contain" : "cover"} />
              {s.vertical && <div className="absolute inset-0 -z-10 scale-125 opacity-50 blur-2xl"><StreamVideo src={s.video} poster={s.poster} /></div>}
              <div data-b="veil" aria-hidden className="pointer-events-none absolute inset-0 z-20 bg-ink-0 opacity-0" />
              <div data-b="scan" aria-hidden className="scan-line pointer-events-none absolute inset-x-0 top-0 z-20 h-[12%] opacity-0" />
              <Corner pos="left-4 top-4 border-l-2 border-t-2 rounded-tl-[6px] md:left-6 md:top-6" /><Corner pos="right-4 top-4 border-r-2 border-t-2 rounded-tr-[6px] md:right-6 md:top-6" />
              <Corner pos="left-4 bottom-4 border-l-2 border-b-2 rounded-bl-[6px] md:left-6 md:bottom-6" /><Corner pos="right-4 bottom-4 border-r-2 border-b-2 rounded-br-[6px] md:right-6 md:bottom-6" />
              <div data-b="bug" className="absolute left-3 top-3 z-10 md:left-5 md:top-5"><OnAirBug viewers={s.viewers} segment={s.segment} steady={s.kind === "creator"} onAir={onAir} /></div>
              <button data-b="verified" onClick={() => call && open({ k: "proof", callId: call.id, streamId: s.id })} className="press absolute right-3 top-3 z-10 hidden items-center gap-1.5 rounded-[8px] bg-black/45 px-2.5 py-1.5 text-[12px] font-semibold text-white/85 ring-1 ring-white/10 backdrop-blur-md hover:bg-black/60 hover:text-white sm:flex md:right-5 md:top-5"><Icon name="proof" size={14} className="text-yes" />{!onChain ? (s.kind === "house" ? "Replayable stream" : s.grade === "F" ? "Signed game feed" : "Verified stream") : s.kind === "house" ? "Replayable stream" : s.grade === "F" ? "Signed game feed" : "Proof of Moment"}</button>
              {/* Tablet and up: lower third and call card sit on the frame. On phones the frame is too short, so the card goes under it (below) and the stream stays clear. */}
              <div data-b="lower" className="absolute bottom-5 left-5 z-10 hidden w-[min(560px,80%)] space-y-2 md:block">
                <LowerThird name={c.name} title={s.title} verified={c.verified} coin={s.coin} avatar={<CreatorMark name={c.name} hue={c.hue} size={34} />} />
                <LiveCallGraphic call={call} compactMode={false} ride={ride} />
              </div>
            </motion.div>
          </div>
          {call && <div data-b="lower" className="-mx-4 bg-black px-3 pb-2.5 pt-2 md:hidden"><LiveCallGraphic call={call} compactMode={false} ride={ride} /></div>}
          {ticker.length > 0 && <div data-b="ticker" className="-mx-4 md:mx-0 md:mt-3 md:overflow-hidden md:rounded-[12px]"><OddsTicker items={ticker} /></div>}

          <div data-b="info" className="mt-5 flex flex-wrap items-center gap-3">
            <Link to="/live" className="press grid h-9 w-9 place-items-center rounded-full bg-white/[.05] text-fg-2 hover:text-fg-1 md:hidden" aria-label="Back to Live"><Icon name="chevronLeft" size={18} /></Link>
            <CreatorMark name={c.name} hue={c.hue} size={48} live={onAir} verified={c.verified} />
            <div className="min-w-0 flex-1">
              <h1 className="line-clamp-2 text-[19px] font-semibold leading-tight tracking-[-0.02em] md:text-[22px]">{s.title}</h1>
              <div className="mt-0.5 text-[13px] leading-snug text-fg-3">{c.name} · {s.category} · {onAir ? <Ticker value={s.viewers} format={(v) => `${compact(v)} watching`} /> : "Off air"}</div>
              {s.kind === "house" && <HouseBadge className="mt-1.5" />}
            </div>
            <div className="flex w-full items-center gap-2 md:w-auto">
              <Button size="md" variant={following ? "secondary" : "primary"} className="flex-1 md:flex-none" onClick={async () => {
                if (api.streams.follow && api.streams.unfollow) {
                  try { await (following ? api.streams.unfollow(s.id) : api.streams.follow(s.id)); setFollowing(!following); if (!following) toast({ title: `Following ${c.name}`, body: "You'll get a ping when they go live", tone: "neutral" }); }
                  catch (e) { toast({ title: "Couldn't update your follow", body: (e as Error).message, tone: "no" }); }
                  return;
                }
                setFollowing(!following); if (!following) toast({ title: `Following ${c.name}`, body: "Live alerts aren't available yet", tone: "neutral" });
              }}>
                {following ? <><Icon name="check" size={15} />Following</> : <><Icon name="bell" size={15} />Follow</>}
              </Button>
              <Button variant="secondary" size="icon" aria-label="Copy stream link" onClick={() => { navigator.clipboard?.writeText(location.href).catch(() => {}); toast({ title: "Link copied", ...(onChain ? {} : { body: "Demo · nothing was posted" }), tone: "neutral" }); }}><Icon name="share" size={16} /></Button>
            </div>
          </div>

          {s.coin && <CoinEntry sym={s.coin} streamId={s.id} className="mt-4" />}
          <Segmented className="mt-4 w-full md:hidden [&>button]:px-2 sm:[&>button]:px-4" value={tab} onChange={setTab} options={[{ v: "call", l: <><Icon name="call" size={15} />Call</> }, { v: "markets", l: "Markets" }, { v: "chat", l: <><Icon name="chat" size={15} />Chat</> }, ...(s.coin ? [{ v: "coin" as const, l: <><Coin sym={s.coin} size={16} />${s.coin}</> }] : [])]} />
          <div data-b="panel" className={cn("mt-5", tab !== "call" && "hidden md:block")}><CallPanel call={call} streamId={s.id} />
            {s.renderer === "botball" && <CoachStrip streamId={s.id} className="mt-3" />}
            {s.bust && <div className="mt-4"><RidePanel streamId={s.id} /></div>}</div>
          {s.coin && <div className={cn(tab !== "call" && "hidden md:block")}><HolderMoments sym={s.coin} streamId={s.id} className="mt-8" /></div>}
          {s.coin && tab === "coin" && <div className="surface mt-5 rounded-[22px] p-4 md:hidden"><CoinPanel sym={s.coin} streamId={s.id} /></div>}
          <div className={cn(tab !== "markets" && "hidden md:block")}><MoreMarkets streamId={s.id} /></div>
        </div>

        <aside data-b="side" className="space-y-4 lg:sticky lg:top-[88px] lg:self-start">
          <div className={cn(tab !== "chat" && "hidden lg:block")}><ChatPanel streamId={s.id} coin={s.coin} /></div>
          <div className={cn(tab !== "call" && "hidden lg:block")}><BondCard creatorId={s.creatorId} /></div>
        </aside>
      </div>
    </Page>
  );
}

function MoreMarkets({ streamId }: { streamId: string }) {
  const mode = useUI((s) => s.mode);
  // On chain: this stream's cataloged markets with live odds (none means none on chain). Mock: the samples.
  const { items: all } = useApiList(`markets:${mode}`, () => api.markets.list(), segmentMarkets);
  const list = all.filter((m) => m.streamId === streamId);
  const items = list.length || DATA_SOURCE === "solana" ? list : segmentMarkets.slice(0, 3);
  if (!items.length) return null;
  return (
    <section className="mt-10">
      <div className="flex items-end justify-between"><div><h2 className="text-h2">More on this stream</h2><p className="mt-1 text-[14px] text-fg-3">Longer markets settle at the end of the segment, stream or season.</p></div><Link to="/markets" className="text-[13.5px] font-semibold text-fg-2 hover:text-fg-1">Odds perps →</Link></div>
      <div className="surface mt-4 divide-y divide-line-1 rounded-[20px]">{items.map((m) => <MarketRow key={m.id} m={m} />)}</div>
    </section>
  );
}
/** One line on how this stream's calls are proven (by grade). */
const proofNote = (s: Stream) => s.kind === "house" ? "House stream. The runner signs a state checkpoint every 2 seconds, and anyone can replay a window." : s.grade === "F" ? "Game feed signed by the creator's Bridge key, cross-checked against the scoreboard." : s.grade === "C" ? "Answers were salted, hashed and posted before air." : onChain ? "Proof of Moment: the stream's frames are hashed every 2 seconds and their root is committed to Solana. A call is proven once that root is on chain." : "Proof of Moment commits a frame hash every 2 seconds.";

function MarketRow({ m }: { m: SegmentMarket }) {
  const { toast, mode } = useUI();
  const w = useWallet();
  const held = w.positions.find((p) => p.kind === "market" && p.marketId === m.id && p.mode === mode && (p.status === "open" || p.status === "pending"));
  const mine = held ? (held.side as "YES" | "NO") : null;
  const [busy, setBusy] = useState(false);
  const amount = MARKET_TAP[mode];
  // Past its end (or resolved): the program refuses trades, so the buttons are off rather than failing with "dry run failed".
  const ended = marketEnded(m);
  const buy = async (side: "YES" | "NO") => {
    if (busy || ended) return;
    setBusy(true);
    try {
      if (held) { const r = await api.markets.sell(held.id); toast({ title: `Sold for ${money(r.proceeds, mode)}`, body: m.question, tone: "neutral" }); }
      else { await api.markets.buy({ id: m.id, side, amount, mode }); toast({ title: `${side} · ${money(amount, mode)} on "${m.question}"`, body: "Sell any time before it settles", tone: side === "YES" ? "yes" : "no" }); }
    } catch (e) { toast({ title: (e as Error).message, tone: "no" }); }
    setBusy(false);
  };
  return (
    <div data-market={m.id} className="grid gap-3 p-4 md:grid-cols-[1fr_auto] md:items-center md:px-5">
      <div className="min-w-0">
        <div className="flex items-center gap-2"><Chip className="h-5 text-[10.5px]">{m.kind}</Chip><span className="text-[12px] text-fg-3">{liquidityLabel(m.volume, mode)} · {closesLabel(m)}</span></div>
        <div className="mt-1.5 text-[15px] font-semibold">{m.question}</div>
        <div className="mt-2 flex items-center gap-2"><Bar value={m.yes} color="#23e5a1" className="w-32" /><span className="num text-[12px] text-fg-2">{m.yes}% chance</span></div>
      </div>
      {m.voided ? <div className="md:w-[220px]"><div className="mb-1.5 text-[12px] text-fg-3">{refundNote(m)}</div><RefundButton m={m} /></div> : <div className="md:w-[220px]"><div className="grid grid-cols-2 gap-2">
        <button disabled={ended || mine === "NO"} onClick={() => buy("YES")} className={cn("num h-10 rounded-[11px] text-[13.5px] font-semibold ring-1 transition active:scale-[.97] disabled:opacity-40", mine === "YES" ? "bg-yes text-ink-0 ring-yes" : "bg-yes-soft text-yes ring-yes/20 hover:bg-yes/25")}>{mine === "YES" ? "✓ Sell YES" : `Yes ${m.yes}¢`}</button>
        <button disabled={ended || mine === "YES"} onClick={() => buy("NO")} className={cn("num h-10 rounded-[11px] text-[13.5px] font-semibold ring-1 transition active:scale-[.97] disabled:opacity-40", mine === "NO" ? "bg-no text-white ring-no" : "bg-no-soft text-no ring-no/20 hover:bg-no/25")}>{mine === "NO" ? "✓ Sell NO" : `No ${100 - m.yes}¢`}</button>
      </div><div data-trade-note className="mt-1.5 text-center text-[11.5px] text-fg-3">{tradeNote(m, mode)}</div></div>}
    </div>
  );
}

function ChatPanel({ streamId, coin }: { streamId: string; coin?: string }) {
  const toast = useUI((s) => s.toast);
  const [tab, setTab] = useState<"chat" | "coin" | "challenges">("chat");
  const msgs = useChat(streamId);
  const ref = useRef<HTMLDivElement>(null);
  const [text, setText] = useState("");
  useEffect(() => { const el = ref.current; if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" }); }, [msgs.length]);
  const v = useShowCoin(coin);
  /** Demo: a toast. On chain: back the newest open challenge of this stream's coin (the creator opens them in Studio). */
  const fundChallenge = async () => {
    const md = useUI.getState().mode;
    if (!onChain || !api.coins.funds || !api.coins.backFund || !coin) { toast({ title: "Challenges aren't open yet", body: onChain ? "Nothing was funded" : "Demo · nothing was funded", tone: "neutral" }); return; }
    try {
      const open = (await api.coins.funds(coin, md)).find((f) => f.chain.canBack);
      if (!open) { toast({ title: "No open challenge to back", body: "The creator opens challenges in Studio", tone: "neutral" }); return; }
      const amt = md === "play" ? 100 : 0.1;
      await api.coins.backFund({ sym: coin, fundId: open.chain.id, amount: amt, mode: md });
      toast({ title: `Backed "${open.title}"`, body: money(amt, md), tone: "yes" });
    } catch (e) { toast({ title: (e as Error).message, tone: "no" }); }
  };
  /** On chain: the relay's holder badge (indexer). Mock: about a third of chatters are holders, with a level from their name. */
  const flairOf = (who: string, holder?: boolean) => { if (holder !== undefined) return who === "you" ? v?.lvl.idx ?? (holder ? 0 : -1) : holder ? 0 : -1; if (!coin) return -1; if (who === "you") return v?.lvl.idx ?? -1; let h = 0; for (const ch of who) h = (h * 31 + ch.charCodeAt(0)) % 101; return h % 3 === 0 ? h % 4 : -1; };
  return (
    <div className="surface flex h-[520px] flex-col overflow-hidden rounded-[22px] lg:h-[calc(100vh-260px)] lg:min-h-[480px]">
      <Tabs className="px-4" value={tab} onChange={setTab} options={[{ v: "chat", l: "Chat" }, ...(coin ? [{ v: "coin" as const, l: <><Coin sym={coin} size={16} />${coin}</> }] : []), { v: "challenges" as const, l: "Challenges" }]} />
      {tab === "chat" && <>
        {v && <PinnedVote sym={v.c.sym} unlocked={canAct({ level: voteLevel(v.c) }, v.held, v.lvl.idx)} streamId={streamId} onOpen={() => setTab("coin")} />}
        <div ref={ref} className="thin-scroll flex-1 space-y-2 overflow-y-auto px-4 py-3">
          <div className="flex items-start gap-2 rounded-[12px] bg-white/[.03] p-2.5 text-[12.5px] text-fg-3"><Icon name="proof" size={14} className="mt-0.5 shrink-0 text-yes" /><span>{proofNote(streams.find((x) => x.id === streamId)!)} <Link to="/how-it-works" className="underline underline-offset-4 hover:text-fg-1">How the rooms work</Link></span></div>
          <AnimatePresence initial={false}>
            {msgs.map((m) => (
              <motion.div key={m.id} layout initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={spring.smooth} className="flex items-start gap-2 text-[13.5px] leading-snug">
                <Identicon seed={m.who} kind={m.who === "you" ? "you" : "holder"} tone={m.who === "you" ? "#ff4f1a" : undefined} size={18} className="mt-px" />
                <div className="min-w-0">
                {m.kind === "call" ? (
                  <span className="-mt-0.5 inline-flex items-center gap-2 rounded-[10px] bg-white/[.03] px-2 py-1"><span className={cn("rounded-[5px] px-1.5 text-[10.5px] font-bold", m.side === "YES" ? "bg-yes text-ink-0" : "bg-no text-white")}>{m.side}</span><span className={cn("font-semibold", m.who === "you" ? "text-tally" : "text-fg-2")}>{m.who}</span><span className="num text-fg-3">{m.mode === "real" ? money(m.amount ?? 0, "real") : `${fmt(m.amount ?? 0)} pts`}</span></span>
                ) : <>{coin && <HolderFlair sym={coin} idx={flairOf(m.who, m.holder)} />}<span className="font-semibold" style={{ color: m.who === "you" ? "#ff4f1a" : hueFor(m.who) }}>{m.who}</span> <span className="text-fg-1/90">{m.text}</span></>}
                </div>
              </motion.div>
            ))}
          </AnimatePresence>
        </div>
        <div className="border-t border-line-1 p-3">
          {v && v.lvl.idx < 0 && <button onClick={() => setTab("coin")} className="mb-2 flex w-full items-center gap-2 rounded-[10px] px-2 py-1.5 text-left text-[12px] text-fg-3 transition-colors hover:bg-white/[.04]"><span className="opacity-60 grayscale"><HolderFlair sym={v.c.sym} idx={0} /></span><span className="min-w-0 flex-1 truncate">Hold ${v.c.sym} to wear this badge in chat</span><Icon name="chevronRight" size={14} /></button>}
          <div className="flex gap-2">
            <input value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && text.trim()) { api.streams.sendChat(streamId, text.trim()); setText(""); } }} placeholder="Say something…" aria-label="Chat message" className="h-10 flex-1 rounded-[12px] bg-white/[.05] px-3.5 text-[14px] outline-none ring-1 ring-transparent placeholder:text-fg-3 focus:ring-white/15" />
            <Button variant="primary" size="icon" aria-label="Send" onClick={() => { if (text.trim()) { api.streams.sendChat(streamId, text.trim()); setText(""); } }}><Icon name="send" size={16} /></Button>
          </div>
        </div>
      </>}
      {tab === "coin" && coin && <div className="thin-scroll flex-1 overflow-y-auto p-4"><CoinPanel sym={coin} streamId={streamId} /></div>}
      {tab === "challenges" && <div className="thin-scroll flex-1 space-y-2 overflow-y-auto p-4">
        {onChain ? <ChainChallenges streamId={streamId} coin={coin} /> : [["Eat the next dish in one bite", 1820, 2500], ["Switch to the fan-picked loadout", 940, 1000], ["Ten-second silent stare", 310, 800]].map(([t, a, b]) => (
          <div key={t as string} className="rounded-[14px] border border-line-1 p-3.5"><div className="flex items-start gap-2"><Icon name="versus" size={15} className="mt-0.5 text-tally" /><div className="flex-1 text-[13.5px] font-semibold">{t}</div></div><Bar value={((a as number) / (b as number)) * 100} color="#ff4f1a" className="mt-3" /><div className="num mt-1.5 flex justify-between text-[11.5px] text-fg-3"><span>{fmt(a as number)} pts pledged</span><span>goal {fmt(b as number)}</span></div></div>
        ))}
        <Button variant="secondary" className="w-full" onClick={() => void fundChallenge()}><Icon name="gift" size={15} />Fund a challenge</Button>
      </div>}
    </div>
  );
}

/**
 * Solana mode, Challenges tab: the real challenges to this stream's calls (the disputes on their verdicts: indexer, else the chain) and the
 * viewer challenges the creator opened on the stream's coin (creator funds with one milestone), drawn in the same cards as the demo list.
 */
function ChainChallenges({ streamId, coin }: { streamId: string; coin?: string }) {
  const mode = useUI((s) => s.mode);
  const toast = useUI((s) => s.toast);
  const [list, setList] = useState<Dispute[] | undefined>();
  const [funds, setFunds] = useState<Awaited<ReturnType<NonNullable<typeof api.coins.funds>>> | undefined>();
  const [busy, setBusy] = useState<string | null>(null);
  const loadFunds = () => { if (coin && api.coins.funds) return api.coins.funds(coin, mode).then(setFunds, () => setFunds((x) => x ?? [])); setFunds([]); };
  useEffect(() => {
    let live = true;
    const load = () => api.resolvers.disputes().then((d) => live && setList(d), () => live && setList((x) => x ?? []));
    load(); void loadFunds(); const t = setInterval(() => { load(); void loadFunds(); }, 15_000);
    return () => { live = false; clearInterval(t); };
  }, [coin, mode]); // eslint-disable-line react-hooks/exhaustive-deps
  const mine = (list ?? []).filter((d) => d.streamId === streamId);
  const act = async (id: string, f: () => Promise<unknown>, done: string) => { setBusy(id); try { await f(); toast({ title: done, tone: "neutral" }); await loadFunds(); } catch (e) { toast({ title: (e as Error).message, tone: "no" }); } setBusy(null); };
  if (!mine.length && !funds?.length) return <div className="p-8 text-center text-[14px] text-fg-3">{list && funds ? "No challenges on this stream yet." : "Loading challenges…"}</div>;
  const amt = mode === "play" ? 100 : 0.1;
  return <>{(funds ?? []).map((f) => (
    <div key={f.chain.id} className="rounded-[14px] border border-line-1 p-3.5"><div className="flex items-start gap-2"><Icon name="versus" size={15} className="mt-0.5 text-tally" /><div className="flex-1 text-[13.5px] font-semibold">{f.title}</div><Chip className="h-5 text-[10.5px]" tone={f.chain.status === "failed" ? "no" : f.chain.status === "raising" ? "tally" : "neutral"}>{f.chain.status === "raising" ? "Open" : f.chain.status === "funded" ? "Funded" : f.chain.status === "done" ? "Paid out" : "Failed"}</Chip></div>
      <Bar value={f.goal ? Math.min(100, (f.raised / f.goal) * 100) : 0} color="#ff4f1a" className="mt-3" />
      <div className="num mt-1.5 flex justify-between text-[11.5px] text-fg-3"><span>{money(mode === "play" ? f.raised * 100 : f.raised, mode)} pledged</span><span>goal {money(mode === "play" ? f.goal * 100 : f.goal, mode)}</span></div>
      {(f.chain.canBack || f.chain.canRefund) && <div className="mt-2.5 flex flex-wrap gap-2">
        {f.chain.canBack && coin && <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => void act(f.chain.id, () => api.coins.backFund!({ sym: coin, fundId: f.chain.id, amount: amt, mode }), `Backed with ${money(amt, mode)}`)}>Back it · {money(amt, mode)}</Button>}
        {f.chain.canRefund && coin && <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => void act(f.chain.id, () => api.coins.refundFund!({ sym: coin, fundId: f.chain.id, mode }), "Refunded")}>Take my share back</Button>}
      </div>}
    </div>
  ))}{mine.map((d) => {
    const total = d.votes.uphold + d.votes.reject;
    return (
      <div key={d.id} className="rounded-[14px] border border-line-1 p-3.5"><div className="flex items-start gap-2"><Icon name="versus" size={15} className="mt-0.5 text-tally" /><div className="flex-1 text-[13.5px] font-semibold">{d.question || `Call ${d.callId}`}</div><Chip className="h-5 text-[10.5px]" tone={d.status === "open" ? "tally" : d.status === "upheld" ? "warn" : "neutral"}>{d.status === "open" ? "Open" : d.status === "upheld" ? "Overturned" : "Result kept"}</Chip></div><Bar value={total ? (d.votes.uphold / total) * 100 : 0} color="#ff4f1a" className="mt-3" /><div className="num mt-1.5 flex justify-between text-[11.5px] text-fg-3"><span>{money(toUnit(d.bond, mode), mode)} bond</span><span>{d.votes.uphold} overturn · {d.votes.reject} keep</span></div></div>
    );
  })}</>;
}

/** Pinned at the top of chat: the coin's open holder vote (on chain in solana mode), with its real end time. Locked viewers see it, with one tap to unlock. */
function PinnedVote({ sym, unlocked, streamId, onOpen }: { sym: string; unlocked: boolean; streamId: string; onOpen: () => void }) {
  const mode = useUI((s) => s.mode);
  const list = useApiList(`coins:${mode}`, () => api.coins.list(), coins).items;
  const vote: Vote | undefined = list.find((c) => c.sym === sym)?.votes.find((x) => x.chain?.open !== false);
  const left = useSecondsLeft(vote?.endsAt);
  if (!vote || left === 0) return null;
  return (
    <div className="flex items-center gap-2.5 border-b border-line-1 bg-white/[.02] px-4 py-2.5">
      <Icon name="vote" size={16} className="shrink-0 text-fg-2" />
      <button onClick={onOpen} className="min-w-0 flex-1 text-left">
        <div className="flex items-center gap-1.5 text-[10.5px] font-bold uppercase tracking-[.1em] text-fg-3">Holder vote<span className="num normal-case tracking-normal text-fg-2">· {left !== undefined ? mmss(left) : vote.endsIn}</span></div>
        <div className="line-clamp-2 text-[13px] font-semibold leading-snug">{vote.q}</div>
      </button>
      {unlocked ? <Button size="sm" variant="secondary" onClick={onOpen}>Vote</Button> : <UnlockButton sym={sym} streamId={streamId} size="sm" short />}
    </div>
  );
}

/** The creator's fair-play bond, exposure and cap as the chain holds them (GET /v1/creators in solana mode); a creator with none says so. */
function BondCard({ creatorId }: { creatorId: string }) {
  useCatalogVersion(); // the bond arrives with the next indexer read
  const uiMode = useUI((s) => s.mode);
  const c = api.streams.creator(creatorId);
  const mode = c?.house ? "play" : uiMode; // the house bond is posted in Play points only, so it reads in points in either mode
  if (!c) return null;
  const bonded = c.bond > 0 && c.exposureCap > 0;
  const full = bonded && c.exposure >= c.exposureCap;
  const capPct = bonded ? Math.round((c.exposureCap / c.bond) * 100) : 0;
  return (
    <div className="surface rounded-[22px] p-5">
      <div className="flex items-center justify-between"><span className="flex items-center gap-2 text-[13px] font-semibold"><Icon name="bond" size={16} className={bonded ? "text-yes" : "text-fg-3"} />Fair-play bond</span><Chip tone={!bonded ? "neutral" : full ? "warn" : "yes"}>{!bonded ? "No bond posted" : full ? "At cap" : "Healthy"}</Chip></div>
      {bonded ? <>
        {/* The indexer gives the bond in SOL-equivalent (100 pts = 1 SOL), like every amount here: shown in the mode's unit (Play: points). */}
        <div className="mt-3 text-[26px] font-semibold tracking-[-0.03em]"><Ticker value={toUnit(c.bond, mode)} format={(v) => (mode === "play" ? fmt(Math.round(v)) : fmt(v, v < 10 ? 2 : 1))} /> <span className="num text-[13px] text-fg-3">{mode === "play" ? "pts" : "SOL"}</span></div>
        <p className="mt-1.5 text-[12.5px] leading-relaxed text-fg-3">{c.name} can only influence markets up to {capPct}% of this bond. Rigging a moment costs more than it pays.</p>
        <Bar value={Math.min(100, (c.exposure / c.exposureCap) * 100)} className="mt-4" />
        <div className="num mt-1.5 flex justify-between text-[11.5px] text-fg-3"><span>exposure {money(toUnit(c.exposure, mode), mode)}</span><span>cap {money(toUnit(c.exposureCap, mode), mode)}</span></div>
      </> : <p className="mt-3 text-[12.5px] leading-relaxed text-fg-3">{c.name} has no fair-play bond on chain, so nothing is staked against a rigged call on this stream.</p>}
    </div>
  );
}
export type { ReactNode };
