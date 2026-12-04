import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { AnimatePresence, motion } from "framer-motion";
import { Icon } from "@/components/icons";
import { api, useHouseWatch, useCatalogVersion, money, multiplier, onChain, realModeLine, listedStreams as streams, useLiveCall, useOnAir, useOnAirCount, useWallet, yesShare } from "@/data";
import type { Category, Stream } from "@/data/types";
import { StreamTile } from "@/components/stream/StreamTile";
import { StreamVideo } from "@/components/media/StreamVideo";
import { CountdownRing, OnAirBug, phaseLine } from "@/components/broadcast";
import { Page, PageHead } from "@/components/layout/Shell";
import { Coin } from "@/components/marks/bound";
import { useUI } from "@/state/ui";
import { useIsMobile } from "@/hooks";
import { cn } from "@/lib/cn";
import { pausedNote } from "@/lib/channel";
import { spring } from "@/design/tokens";
import { CreatorMark } from "@/components/marks";

export default function Live() {
  useCatalogVersion();
  const mobile = useIsMobile();
  return mobile ? <Feed /> : <Browse />;
}

const CATS: ("All" | Category)[] = ["All", "Music", "IRL", "Gaming", "Game Shows", "Live TV", "Sports"];
function Browse() {
  const [cat, setCat] = useState<(typeof CATS)[number]>("All");
  const list = streams.filter((s) => cat === "All" || s.category === cat);
  const live = useOnAirCount(streams);
  return (
    <Page className="pt-10">
      <PageHead kicker={<span className="flex items-center gap-1.5"><span className={cn("h-1.5 w-1.5 rounded-full", live ? "live-dot bg-tally" : "bg-fg-4")} />{live} on air · {streams.length} {streams.length === 1 ? "stream" : "streams"}</span>} title={live ? "Live now." : "Streams."} sub={`${streams.reduce((a, s) => a + s.markets, 0)} open markets. 30-second calls on every stream.`} right={
        <div className="flex flex-wrap gap-2">{CATS.map((c) => (
          <button key={c} onClick={() => setCat(c)} aria-pressed={cat === c} className={cn("press relative h-9 rounded-full px-4 text-[13.5px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tally", cat === c ? "text-ink-0" : "bg-white/[.04] text-fg-2 hover:bg-white/[.08] hover:text-fg-1")}>
            {cat === c && <motion.span layoutId="live-cat" transition={spring.snappy} className="absolute inset-0 rounded-full bg-fg-1" />}<span className="relative">{c}</span>
          </button>))}</div>} />
      <motion.div layout className="mt-8 grid gap-x-5 gap-y-9 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        <AnimatePresence mode="popLayout">{list.map((s) => <motion.div key={s.id} layout initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, scale: 0.96 }} transition={spring.smooth}><StreamTile s={s} /></motion.div>)}</AnimatePresence>
      </motion.div>
    </Page>
  );
}

/** TikTok-style vertical feed (mobile). Snap-scrolls; only the active item plays. */
function Feed() {
  const ref = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);
  const [hint, setHint] = useState(true);
  useEffect(() => {
    const el = ref.current; if (!el) return;
    const f = () => { const i = Math.round(el.scrollTop / el.clientHeight); setActive(i); if (i > 0) setHint(false); };
    el.addEventListener("scroll", f, { passive: true }); return () => el.removeEventListener("scroll", f);
  }, []);
  useEffect(() => {
    const h = (e: KeyboardEvent) => { const el = ref.current; if (!el) return; if (e.key === "ArrowDown") el.scrollBy({ top: el.clientHeight, behavior: "smooth" }); if (e.key === "ArrowUp") el.scrollBy({ top: -el.clientHeight, behavior: "smooth" }); };
    window.addEventListener("keydown", h); return () => window.removeEventListener("keydown", h);
  }, []);
  return (
    <div ref={ref} className="scrollbar-none fixed inset-0 z-40 snap-y snap-mandatory overflow-y-scroll overscroll-contain bg-black" aria-label="Live feed">
      {streams.map((s, i) => <FeedItem key={s.id} s={s} active={i === active} near={Math.abs(i - active) <= 1} />)}
      <AnimatePresence>{hint && <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1, y: [0, -8, 0] }} exit={{ opacity: 0 }} transition={{ y: { repeat: Infinity, duration: 1.6 } }} className="pointer-events-none fixed inset-x-0 top-[38%] z-50 flex flex-col items-center gap-1 text-[12px] font-semibold text-white/80 drop-shadow"><span className="rounded-full bg-black/40 px-3 py-1.5 backdrop-blur-md">Swipe up for the next stream</span><Icon name="chevronDown" size={18} className="rotate-180" /></motion.div>}</AnimatePresence>
    </div>
  );
}

function FeedItem({ s, active, near }: { s: Stream; active: boolean; near: boolean }) {
  const c = api.streams.creator(s.creatorId)!;
  const call = useLiveCall(s.id, near);
  const onAir = useOnAir(s);
  const houseNote = useHouseWatch(s.kind === "house" ? s.id : undefined, active);
  const { open, mode, toast } = useUI();
  const w = useWallet();
  const mine = call ? w.positions.find((p) => p.callId === call.id) : undefined;
  const yes = call ? yesShare(call) : 50;
  return (
    <section className="relative h-[100svh] w-full snap-start snap-always overflow-hidden">
      {near && <StreamVideo src={s.video} poster={s.poster} play={active} priority={active} />}
      {!near && <img src={s.poster} alt="" className="h-full w-full object-cover" />}
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-b from-black/50 via-transparent to-black/90" />
      <div className="absolute left-4 right-4 top-[calc(14px+var(--safe-t))] flex items-center justify-between">
        <OnAirBug viewers={s.viewers} steady={s.kind === "creator"} onAir={onAir} />
        <Link to="/" className="rounded-full bg-black/40 px-3 py-1.5 text-[12px] font-semibold text-white/80 backdrop-blur-md">onair</Link>
      </div>
      {/* bottom: title with the action rail beside it, then the call. One column, so they can't overlap. */}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 top-[calc(64px+var(--safe-t))] flex flex-col justify-end px-4 pb-[calc(96px+var(--safe-b))]">
        <div className="flex items-end gap-3">
          <Link to={`/live/${s.id}`} className="pointer-events-auto block min-w-0 flex-1">
            <div className="text-[13px] font-semibold text-white/75">@{c.handle} · {s.category}</div>
            <div className="mt-1 text-[22px] font-semibold leading-tight tracking-[-0.02em] text-white">{s.title}</div>
          </Link>
          {/* right action rail */}
          <div className="pointer-events-auto -mr-1 flex shrink-0 flex-col items-center gap-[clamp(6px,1.5vh,20px)]">
            <Link to={`/live/${s.id}`} className="relative" aria-label={`Open ${c.name}`}><CreatorMark name={c.name} hue={c.hue} size={48} live={onAir} verified={c.verified} /></Link>
            <RailBtn icon={<Icon name="proof" size={22} />} label="Proof" onClick={() => call && open({ k: "proof", callId: call.id, streamId: s.id })} />
            <RailBtn icon={<Icon name="chat" size={22} />} label="Chat" to={`/live/${s.id}`} />
            {s.coin && <RailBtn icon={<Coin sym={s.coin} size={30} />} label={`$${s.coin}`} onClick={() => open({ k: "coin", sym: s.coin!, streamId: s.id })} />}
            <RailBtn icon={<Icon name="share" size={22} />} label="Share" onClick={() => { navigator.clipboard?.writeText(`${location.origin}${location.pathname.replace(/\/live.*$/, "")}/live/${s.id}`).catch(() => {}); toast({ title: "Link copied", ...(onChain ? {} : { body: "Demo · nothing was posted" }), tone: "neutral" }); }} />
          </div>
        </div>
        {!call && onChain && <div className="pointer-events-auto mt-3 rounded-[16px] bg-black/50 px-4 py-3 text-[13.5px] font-semibold text-white/80 ring-1 ring-white/10 backdrop-blur-2xl">{pausedNote(s.voidGateUntil) ?? houseNote ?? (s.kind === "house" ? "Waiting for viewers, starting soon" : "No call is open yet")}</div>}
        {call && (
          <motion.div initial={{ y: 20, opacity: 0 }} animate={active ? { y: 0, opacity: 1 } : {}} transition={{ ...spring.smooth, delay: 0.15 }} className="pointer-events-auto mt-3 rounded-[22px] bg-black/50 p-3.5 ring-1 ring-white/10 backdrop-blur-2xl">
            <div className="flex items-center gap-3">
              <CountdownRing call={call} size={46} stroke={3.5} />
              <div className="min-w-0 flex-1 text-[15.5px] font-semibold leading-snug text-white">{call.question}</div>
            </div>
            <div className="mt-3 flex h-1.5 gap-1"><motion.span className="rounded-full bg-yes" animate={{ flexGrow: yes }} style={{ flexBasis: 0 }} transition={spring.smooth} /><motion.span className="rounded-full bg-no" animate={{ flexGrow: 100 - yes }} style={{ flexBasis: 0 }} transition={spring.smooth} /></div>
            {mine ? (
              <div className={cn("mt-3 flex h-12 items-center justify-between rounded-[14px] px-4 text-[14px] font-semibold", mine.side === "YES" ? "bg-yes-soft text-yes" : "bg-no-soft text-no")}><span>Your call: {mine.side} · {money(mine.size, mine.mode)}</span><span className="num text-white/80">→ {money(mine.size * multiplier(call, mine.side as "YES" | "NO"), mine.mode)}</span></div>
            ) : call.status === "open" ? (
              <div className="mt-3 grid grid-cols-2 gap-2">
                <motion.button whileTap={{ scale: 0.96 }} onClick={() => open({ k: "call", streamId: s.id, callId: call.id, side: "YES" })} className="num h-12 rounded-[14px] bg-yes text-[15px] font-semibold text-ink-0">Yes {yes.toFixed(0)}¢</motion.button>
                <motion.button whileTap={{ scale: 0.96 }} onClick={() => open({ k: "call", streamId: s.id, callId: call.id, side: "NO" })} className="num h-12 rounded-[14px] bg-no text-[15px] font-semibold text-white">No {(100 - yes).toFixed(0)}¢</motion.button>
              </div>
            ) : <div className="mt-3 flex h-12 items-center justify-center rounded-[14px] bg-white/[.06] text-[14px] font-semibold text-white/70">{phaseLine(call)}</div>}
            <div className="mt-2 text-center text-[11px] text-white/45">{mode === "play" ? "Play mode · free points" : realModeLine}</div>
          </motion.div>
        )}
      </div>
    </section>
  );
}
function RailBtn({ icon, label, onClick, to }: { icon: ReactNode; label: string; onClick?: () => void; to?: string }) {
  const inner = <motion.span whileTap={{ scale: 0.85 }} className="flex flex-col items-center gap-0.5 text-white drop-shadow-[0_2px_8px_rgba(0,0,0,.6)]"><span className="grid h-[clamp(34px,5.4vh,44px)] w-[clamp(34px,5.4vh,44px)] place-items-center rounded-full bg-black/35 backdrop-blur-md">{icon}</span><span className="text-[clamp(10px,1.45vh,11px)] font-semibold">{label}</span></motion.span>;
  return to ? <Link to={to} aria-label={label}>{inner}</Link> : <button onClick={onClick} aria-label={label}>{inner}</button>;
}
