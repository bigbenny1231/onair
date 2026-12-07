import { isHiddenId } from "@/data/curation";
import type React from "react";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { AnimatePresence, motion, useScroll, useTransform } from "framer-motion";
import { api, useCatalogVersion, coins, compact, copy, listedCreators as creators, listedStreams, money, onAirNow, onChain, perps, segmentMarkets, streams, useApiList, useLiveCall, useMark, useOnAir, useOnAirCount, toUnit, yesShare } from "@/data";
import type { Category, Creator, Perp, Resolver, Stream } from "@/data/types";
import { StreamVideo } from "@/components/media/StreamVideo";
import { StreamTile } from "@/components/stream/StreamTile";
import { CallCard } from "@/components/stream/CallCard";
import { PerpCard } from "@/components/markets/PerpCard";
import { closesLabel, liquidityLabel } from "@/components/markets/marketLabels";
import { Button, Glow, LiveBadge, Segmented, Sparkline } from "@/components/ui";
import { Ticker } from "@/components/ui/Ticker";
import { CountdownRing, OnAirBug, SplitBar } from "@/components/broadcast";
import { Icon, type IconName } from "@/components/icons";
import { CreatorMark, IconTile, Identicon } from "@/components/marks";
import { ShowCoinCard, ShowCoinSteps } from "@/components/coins";
import { Coin } from "@/components/marks/bound";
import { Page } from "@/components/layout/Shell";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { ease, spring } from "@/design/tokens";

const FEATURED_DEMO = ["botball", "pulse-main", "night-run"];
/** The hero's streams: the demo picks where they are listed, else the first listed streams (solana mode lists only what is on chain). */
// Worked out on every render, not once at load: in solana mode the catalog (and so listedStreams) arrives after this module loads.
const featuredIds = () => { const f = FEATURED_DEMO.filter((id) => listedStreams.some((s) => s.id === id)); return (f.length >= Math.min(3, listedStreams.length) ? f : listedStreams.slice(0, 3).map((s) => s.id)); };

export default function Home() {
  useCatalogVersion(); // a creator's stream appears here for everyone
  return (
    <>
      {featuredIds().length > 0 && <Hero />}
      <Page className="relative z-10 -mt-4 space-y-24 md:-mt-8 md:space-y-32">
        <StartShow />
        <ClosingSoon />
        <Deferred h={900}><Trending /></Deferred>
        <Deferred h={800}><LiveGrid /></Deferred>
        <Deferred h={700}><CoinsSection /></Deferred>
        <Deferred h={520}><CreatorsSection /></Deferred>
        <Deferred h={560}><ProofBand /></Deferred>
        <Deferred h={420}><HowItWorks /></Deferred>
      </Page>
    </>
  );
}

/** Mounts a section only as it nears the viewport, so first paint pays for the hero alone. */
function Deferred({ children, h }: { children: React.ReactNode; h: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [on, set] = useState(false);
  useEffect(() => {
    const el = ref.current; if (!el) return;
    const io = new IntersectionObserver(([e]) => { if (e.isIntersecting) { set(true); io.disconnect(); } }, { rootMargin: "600px 0px" });
    io.observe(el); return () => io.disconnect();
  }, []);
  return <div ref={ref} style={on ? undefined : { minHeight: h }}>{on ? children : null}</div>;
}

/* ================= START YOUR SHOW ================= */
function StartShow() {
  return (
    <section className="surface flex flex-col gap-4 rounded-[24px] p-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6 md:p-7">
      <p className="min-w-0 text-[17px] font-semibold leading-snug tracking-[-0.01em] text-fg-1 md:text-[20px]">Go live, put calls on air and launch your own Show Coin.</p>
      <Link to="/studio" className="w-full shrink-0 sm:w-auto"><Button variant="tally" size="lg" className="w-full sm:w-auto"><Icon name="studio" size={16} />Start your show</Button></Link>
    </section>
  );
}

/* ================= HERO ================= */
function Hero() {
  useCatalogVersion();
  const FEATURED = featuredIds();
  const [i0, setI] = useState(0);
  const i = FEATURED.length ? i0 % FEATURED.length : 0;
  const s = streams.find((x) => x.id === FEATURED[i])!;
  const c = api.streams.creator(s.creatorId)!;
  const onAir = useOnAir(s);
  const ref = useRef<HTMLDivElement>(null);
  const { scrollYProgress } = useScroll({ target: ref, offset: ["start start", "end start"] });
  const y = useTransform(scrollYProgress, [0, 1], [0, 140]);
  const scale = useTransform(scrollYProgress, [0, 1], [1.02, 1.14]);
  const fade = useTransform(scrollYProgress, [0, 0.7], [1, 0]);
  const ly = useTransform(scrollYProgress, [0, 1], [0, -60]);
  useEffect(() => { const t = setTimeout(() => setI((x) => (x + 1) % Math.max(1, FEATURED.length)), 14000); return () => clearTimeout(t); }, [i, FEATURED.length]);
  const nav = useNavigate();
  return (
    <section ref={ref} className="relative h-[82svh] min-h-[600px] overflow-hidden md:h-[88vh] md:min-h-[680px]">
      <motion.div className="absolute inset-0" style={{ y, scale }}>
        <AnimatePresence mode="sync" initial={false}>
          <motion.div key={s.id} className="absolute inset-0 [filter:brightness(1.15)_saturate(1.15)_contrast(1.05)]" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 1.1, ease: ease.out }}>
            <StreamVideo src={s.video} poster={s.poster} priority />
          </motion.div>
        </AnimatePresence>
      </motion.div>
      <div className="absolute inset-0 bg-[radial-gradient(120%_80%_at_70%_30%,transparent_40%,rgba(6,6,8,.55)_85%)]" />
      <div className="absolute inset-0 bg-gradient-to-t from-ink-0 via-ink-0/10 to-ink-0/30" />
      <div className="absolute inset-y-0 left-0 w-1/2 bg-gradient-to-r from-ink-0/70 to-transparent" />
      <div className="absolute inset-x-0 bottom-0 h-3/5 bg-gradient-to-t from-ink-0 via-ink-0/75 to-transparent md:hidden" />

      <motion.div style={{ opacity: fade, y: ly }} className="relative mx-auto flex h-full max-w-[1440px] flex-col justify-end px-4 pb-16 md:px-8 md:pb-24">
        <div className="grid items-end gap-8 lg:grid-cols-[1fr_400px]">
          <AnimatePresence mode="wait">
            <motion.div key={s.id} initial="a" animate="b" exit="c" variants={{ a: {}, b: { transition: { staggerChildren: 0.08 } }, c: {} }}>
              <motion.div variants={{ a: { opacity: 0, y: 14 }, b: { opacity: 1, y: 0 }, c: { opacity: 0 } }}><OnAirBug viewers={s.viewers} segment={s.segment} steady={s.kind === "creator"} onAir={onAir} /></motion.div>
              <motion.h1 variants={{ a: { opacity: 0, y: 40, filter: "blur(8px)" }, b: { opacity: 1, y: 0, filter: "blur(0px)", transition: { duration: 0.9, ease: ease.out } }, c: { opacity: 0, y: -10 } }} className="display mt-5 max-w-[900px] text-d1 text-balance">{s.title.split(" · ")[0]}</motion.h1>
              <motion.p variants={{ a: { opacity: 0, y: 14 }, b: { opacity: 1, y: 0 }, c: { opacity: 0 } }} className="mt-4 max-w-[520px] text-[17px] leading-relaxed text-fg-2 md:text-[19px]">{s.tagline}</motion.p>
              <motion.div variants={{ a: { opacity: 0, y: 14 }, b: { opacity: 1, y: 0 }, c: { opacity: 0 } }} className="mt-7 flex flex-wrap items-center gap-x-5 gap-y-4">
                <Button variant="primary" size="xl" onClick={() => nav(`/live/${s.id}`)}><Icon name="play" size={18} />Watch &amp; call</Button>
                <div className="flex items-center gap-3"><CreatorMark name={c.name} hue={c.hue} size={42} live={onAir} verified={c.verified} /><div className="text-[13px] leading-tight"><div className="font-semibold">{c.name}</div><div className="text-fg-3">{s.category} · {s.markets} markets</div></div></div>
              </motion.div>
            </motion.div>
          </AnimatePresence>
          <HeroCall s={s} />
        </div>
        <div className="mt-10 flex gap-2 md:gap-3">
          {FEATURED.map((id, j) => { const f = streams.find((x) => x.id === id)!; return (
            <button key={id} onClick={() => setI(j)} className={cn("press group relative flex-1 overflow-hidden rounded-[12px] py-1 text-left transition-opacity md:max-w-[240px]", j === i ? "opacity-100" : "opacity-55 hover:opacity-90")} aria-label={`Feature ${f.title}`} aria-pressed={j === i}>
              <div className="h-[3px] overflow-hidden rounded-full bg-white/15">{j === i && <motion.div key={i} className="h-full bg-white" initial={{ width: 0 }} animate={{ width: "100%" }} transition={{ duration: 14, ease: "linear" }} />}</div>
              <div className="mt-2.5 hidden truncate text-[13px] font-semibold md:block">{f.title}</div>
              <div className="hidden text-[12px] text-fg-3 md:block">{f.category} · {compact(f.viewers)} watching</div>
            </button>); })}
        </div>
      </motion.div>
    </section>
  );
}

function HeroCall({ s }: { s: Stream }) {
  const call = useLiveCall(s.id);
  const open = useUI((x) => x.open);
  if (!call) return <div className="glass hidden h-[250px] rounded-[24px] lg:block" />;
  const yes = yesShare(call);
  return (
    <motion.div key={s.id} initial={{ opacity: 0, x: 30 }} animate={{ opacity: 1, x: 0 }} transition={{ ...spring.smooth, delay: 0.4 }} className="glass hidden rounded-[24px] p-5 shadow-float lg:block">
      <div className="flex items-center justify-between">{call.status === "resolved" ? <span className="text-[11px] font-bold tracking-[.08em] text-fg-3">LAST CALL</span> : <LiveBadge label="LIVE CALL" />}<span className="num text-[12px] text-fg-3">{call.id}</span></div>
      <div className="mt-4 flex items-center gap-4"><CountdownRing call={call} size={62} /><div className="text-[18px] font-semibold leading-snug tracking-[-0.02em]">{call.question}</div></div>
      <SplitBar yes={yes} className="mt-5" />
      <div className="mt-4 grid grid-cols-2 gap-2">
        <Button variant="yes" size="lg" disabled={call.status !== "open"} onClick={() => open({ k: "call", streamId: s.id, callId: call.id, side: "YES" })}>Yes <span className="num opacity-70">{yes.toFixed(0)}¢</span></Button>
        <Button variant="no" size="lg" disabled={call.status !== "open"} onClick={() => open({ k: "call", streamId: s.id, callId: call.id, side: "NO" })}>No <span className="num opacity-70">{(100 - yes).toFixed(0)}¢</span></Button>
      </div>
      <div className="mt-3 flex items-center gap-1.5 text-[11.5px] text-fg-3"><Icon name="proof" size={13} className="text-yes" />{copy.settledBy}</div>
    </motion.div>
  );
}

/* ================= SECTION SCAFFOLD ================= */
export function SectionHead({ n, kicker, title, sub, to, cta = "See all", right }: { n?: string; kicker?: string; title: ReactNode; sub?: ReactNode; to?: string; cta?: string; right?: ReactNode }) {
  return (
    <motion.header initial={{ opacity: 0, y: 18 }} whileInView={{ opacity: 1, y: 0 }} viewport={{ once: true, margin: "-80px" }} transition={{ duration: 0.7, ease: ease.out }} className="flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
      <div className="min-w-0">
        {(n || kicker) && <div className="flex items-center gap-3 text-micro uppercase text-fg-3">{n && <span className="num text-tally">{n}</span>}{n && kicker && <span className="h-px w-8 bg-line-3" />}{kicker}</div>}
        <h2 className="display mt-3 text-[clamp(30px,3.4vw,46px)] font-[650] leading-[1] tracking-[-0.045em] text-balance">{title}</h2>
        {sub && <p className="mt-3 max-w-[520px] text-[15px] leading-relaxed text-fg-3">{sub}</p>}
      </div>
      {right ?? (to && <Link to={to} className="press group flex h-10 shrink-0 items-center gap-1.5 rounded-full border border-line-2 px-4 text-[13.5px] font-semibold text-fg-2 transition-colors hover:border-line-3 hover:bg-white/[.04] hover:text-fg-1">{cta}<Icon name="arrowRight" size={15} className="transition-transform group-hover:translate-x-0.5" /></Link>)}
    </motion.header>
  );
}

function RailControls({ target }: { target: React.RefObject<HTMLDivElement | null> }) {
  const go = (d: number) => target.current?.scrollBy({ left: d * Math.min(720, target.current.clientWidth * 0.8), behavior: "smooth" });
  return (
    <div className="hidden gap-2 md:flex">
      {(["chevronLeft", "chevronRight"] as const).map((k, i) => <button key={k} onClick={() => go(i ? 1 : -1)} aria-label={i ? "Next" : "Previous"} className="press grid h-10 w-10 place-items-center rounded-full border border-line-2 text-fg-2 transition-colors hover:border-line-3 hover:bg-white/[.05] hover:text-fg-1"><Icon name={k} size={17} /></button>)}
    </div>
  );
}

/* ================= 01 CLOSING SOON ================= */
function ClosingSoon() {
  const ref = useRef<HTMLDivElement>(null);
  useOnAirCount(listedStreams); // re-render when a creator stream goes on or off air, so the rail below follows it
  return (
    <section aria-labelledby="closing">
      <SectionHead n="01" kicker="Closing soon" title={<span id="closing">Calls about to lock.</span>} sub="20 seconds to call. The next 30 decide it. Paid the moment it's proven." right={<div className="flex items-center gap-3"><RailControls target={ref} /><Link to="/live" className="press group flex h-10 items-center gap-1.5 rounded-full border border-line-2 px-4 text-[13.5px] font-semibold text-fg-2 hover:bg-white/[.04] hover:text-fg-1">All live<Icon name="arrowRight" size={15} className="transition-transform group-hover:translate-x-0.5" /></Link></div>} />
      <div ref={ref} className="scrollbar-none -mx-4 mt-8 flex snap-x snap-mandatory scroll-px-4 gap-4 overflow-x-auto px-4 pb-3 md:-mx-8 md:scroll-px-8 md:px-8">
        {/* House rooms, plus creator streams on air right now: an off-air stream has no call about to lock. */}
        {listedStreams.filter((s) => s.kind === "house" || onAirNow(s)).slice(0, 9).map((s, i) => <motion.div key={s.id} className="flex snap-start" initial={{ opacity: 0, x: 40 }} whileInView={{ opacity: 1, x: 0 }} viewport={{ once: true }} transition={{ ...spring.smooth, delay: Math.min(i, 4) * 0.06 }}><CallCard s={s} /></motion.div>)}
      </div>
    </section>
  );
}

/* ================= 02 TRENDING ================= */
function Trending() {
  // Demo: the fixtures. On chain: what the indexer catalogs, with live marks and liquidity (an empty state when there is none).
  const mode = useUI((s) => s.mode);
  const perpL = useApiList(`perps:${mode}`, () => api.perps.list(), perps).items;
  const marketL = useApiList(`markets:${mode}`, () => api.markets.list(), segmentMarkets).items;
  const lead = perpL[0];
  const rows = [...marketL].sort((a, b) => b.volume - a.volume).slice(0, 5);
  return (
    <section>
      <SectionHead n="02" kicker="Trending" title="Where the money's moving." sub="Segment, stream and season markets. Odds Perps trade the swing." to="/markets" cta="All markets" />
      <div className="mt-8 grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
        {lead ? <LeadMarket p={lead} /> : <div className="surface grid min-h-[340px] place-items-center rounded-[24px] px-6 text-center text-[13.5px] text-fg-3">No odds perps on chain in this mode yet.</div>}
        <div className="surface overflow-hidden rounded-[24px]">
          <div className="flex items-center justify-between border-b border-line-1 px-5 py-3.5 text-micro uppercase text-fg-3"><span>Market</span><span className="hidden sm:block">Chance · liquidity</span></div>
          {!rows.length && <div className="px-5 py-10 text-center text-[13.5px] text-fg-3">No markets on chain in this mode yet.</div>}
          <ol>{rows.map((m, i) => { const s = streams.find((x) => x.id === m.streamId); return (
            <li key={m.id}>
              <Link to={s ? `/live/${s.id}` : "/markets"} className="group grid grid-cols-[22px_44px_minmax(0,1fr)_auto] items-center gap-3 border-b border-line-1 px-5 py-3.5 transition-colors last:border-0 hover:bg-white/[.03] focus-visible:bg-white/[.04] focus-visible:outline-none">
                <span className="num text-[13px] text-fg-4">{i + 1}</span>
                <span className="relative h-11 w-11 overflow-hidden rounded-[10px] ring-1 ring-white/10">{s && <img src={s.poster} alt="" loading="lazy" className="h-full w-full object-cover" />}</span>
                <span className="min-w-0"><span className="line-clamp-2 block text-[14.5px] font-semibold leading-snug tracking-[-0.01em] group-hover:text-white">{m.question}</span><span className="mt-0.5 flex items-center gap-1.5 text-[12px] text-fg-3"><span className="rounded-[5px] bg-white/[.06] px-1.5 py-px text-[10.5px] font-semibold text-fg-2">{m.kind}</span>{closesLabel(m)}</span></span>
                <span className="text-right"><span className="num block text-[19px] font-semibold tracking-[-0.03em]"><Ticker value={m.yes} format={(v) => `${v}%`} /></span><span className="num block text-[11.5px] text-fg-3">{liquidityLabel(m.volume, mode)}</span></span>
              </Link>
            </li>); })}</ol>
        </div>
      </div>
      <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">{perpL.slice(1, 5).map((p) => <PerpCard key={p.sym} p={p} />)}</div>
    </section>
  );
}
function LeadMarket({ p }: { p: Perp }) {
  const s = streams.find((x) => x.id === p.streamId)!;
  const mark = useMark(p.sym, p.mark);
  const onAir = useOnAir(s);
  const up = p.change24h >= 0;
  return (
    <Link to={`/markets/${p.sym}`} className="group block rounded-[24px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tally">
      <Glow className="relative h-full min-h-[340px] overflow-hidden rounded-[24px] p-6">
        <img src={s.poster} alt="" loading="lazy" className="absolute inset-0 h-full w-full object-cover opacity-25 transition-transform duration-[1.2s] ease-out group-hover:scale-105" />
        <div className="absolute inset-0 bg-gradient-to-t from-ink-1 via-ink-1/80 to-ink-1/30" />
        <div className="relative z-[2] flex h-full flex-col">
          <div className="flex items-center gap-2"><LiveBadge off={!onAir} /><span className="text-[12.5px] font-semibold text-fg-2">{s.title}</span></div>
          <div className="mt-auto pt-16">
            <div className="num flex items-center gap-1.5 text-[12px] font-semibold text-fg-3"><Icon name="perps" size={13} className="text-play" />{p.sym} · Odds Perp</div>
            <h3 className="mt-2 max-w-[460px] text-[26px] font-semibold leading-[1.1] tracking-[-0.03em] md:text-[30px]">{p.title}</h3>
            <div className="mt-5 flex items-end justify-between gap-6">
              <div>
                <div className="text-[52px] font-semibold leading-none tracking-[-0.05em] md:text-[64px]"><Ticker value={mark} format={(v) => `${v.toFixed(1)}¢`} flash /></div>
                <div className={cn("num mt-2 flex items-center gap-1 text-[13px] font-semibold", up ? "text-yes" : "text-no")}><Icon name={up ? "trendUp" : "trendDown"} size={14} />{up ? "+" : ""}{p.change24h.toFixed(1)} today · {compact(p.oi)} pts open</div>
              </div>
              <div className="hidden w-[46%] sm:block"><Sparkline data={p.series.slice(-180).map((x) => x.value)} color={up ? "#23e5a1" : "#ff3f6b"} height={96} /></div>
            </div>
          </div>
        </div>
      </Glow>
    </Link>
  );
}

/* ================= 03 LIVE NOW ================= */
const CATS: { k: "All" | Category; icon: IconName; tone: string }[] = [
  { k: "All", icon: "grid", tone: "#f5f5f7" }, { k: "Music", icon: "music", tone: "#c06bff" }, { k: "IRL", icon: "irl", tone: "#ff7a59" }, { k: "Gaming", icon: "gaming", tone: "#56c2ff" },
  { k: "Game Shows", icon: "gameshow", tone: "#e7b75f" }, { k: "Live TV", icon: "tv", tone: "#ff5d8f" }, { k: "Sports", icon: "sports", tone: "#3ddc97" },
];
function LiveGrid() {
  const [cat, setCat] = useState<(typeof CATS)[number]["k"]>("All");
  const list = listedStreams.filter((s) => !s.vertical && (cat === "All" || s.category === cat)).slice(0, 9);
  const count = (k: string) => listedStreams.filter((s) => k === "All" || s.category === k).length;
  const live = useOnAirCount(listedStreams);
  return (
    <section>
      <SectionHead n="03" kicker="Live now" title="Pick a stream. Call the moment." sub={`${live} of ${listedStreams.length} streams on air · ${listedStreams.reduce((a, s) => a + s.markets, 0)} open markets`} to="/live" cta="Browse live" />
      <div role="tablist" aria-label="Categories" className="scrollbar-none -mx-4 mt-8 flex gap-2.5 overflow-x-auto px-4 pb-1 md:mx-0 md:grid md:grid-cols-7 md:px-0">
        {CATS.map((c) => { const on = cat === c.k; return (
          <button key={c.k} role="tab" aria-selected={on} onClick={() => setCat(c.k)} className={cn("press relative flex min-w-[104px] shrink-0 flex-col items-start gap-3 rounded-[18px] border p-3 text-left transition-colors md:min-w-0", on ? "border-white/25 bg-white/[.07]" : "border-line-1 bg-white/[.02] hover:border-line-2 hover:bg-white/[.04]")}>
            <IconTile name={c.icon} size={36} tone={c.tone} />
            <span><span className="block text-[13.5px] font-semibold">{c.k}</span><span className="num block text-[11.5px] text-fg-3">{count(c.k)} {count(c.k) === 1 ? "stream" : "streams"}</span></span>
            {on && <motion.span layoutId="cat-on" transition={spring.snappy} className="absolute inset-x-4 -bottom-px h-[2px] rounded-full bg-tally" />}
          </button>); })}
      </div>
      <motion.div layout className="mt-8 grid gap-x-5 gap-y-9 sm:grid-cols-2 lg:grid-cols-3">
        <AnimatePresence mode="popLayout">
          {list.map((s) => <motion.div key={s.id} layout initial={{ opacity: 0, scale: 0.96 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.96 }} transition={spring.smooth}><StreamTile s={s} /></motion.div>)}
        </AnimatePresence>
        {!list.length && <div className="col-span-full grid place-items-center rounded-[20px] border border-dashed border-line-2 py-16 text-center"><Icon name="live" size={28} className="text-fg-4" /><p className="mt-3 text-[15px] font-semibold">Nothing live in {cat}</p><p className="mt-1 text-[13px] text-fg-3">Follow a creator to get pinged.</p></div>}
      </motion.div>
    </section>
  );
}

/* ================= 04 SHOW COINS ================= */
function CoinsSection() {
  const [by, setBy] = useState<"rising" | "held">("rising");
  const coinMode = useUI((s) => s.mode);
  const coinL = useApiList(`coins:${coinMode}`, () => api.coins.list(), coins).items;
  const ranked = coinL.filter((c) => !isHiddenId(c.creatorId)).sort((a, b) => (by === "rising" ? b.change24h - a.change24h : b.holders - a.holders));
  return (
    <section>
      <SectionHead n="04" kicker="Show Coins" title="Back the creators you watch." sub="A Show Coin is a creator's own coin on a bonding curve that graduates at 47M tokens (85 SOL, 8,500 points in Play). Hold it to unlock perks in their streams: votes on what happens next, holder-only calls, badges."
        right={<div className="flex flex-wrap items-center gap-3"><Link to="/studio/start" className="press group flex h-10 shrink-0 items-center gap-1.5 rounded-full border border-line-2 px-4 text-[13.5px] font-semibold text-fg-2 transition-colors hover:border-line-3 hover:bg-white/[.04] hover:text-fg-1">Launch yours<Icon name="arrowRight" size={15} className="transition-transform group-hover:translate-x-0.5" /></Link><Link to="/coins" className="press group flex h-10 shrink-0 items-center gap-1.5 rounded-full border border-line-2 px-4 text-[13.5px] font-semibold text-fg-2 transition-colors hover:border-line-3 hover:bg-white/[.04] hover:text-fg-1">All Show Coins<Icon name="arrowRight" size={15} className="transition-transform group-hover:translate-x-0.5" /></Link></div>} />
      <ShowCoinSteps className="mt-8" />
      <div className="mt-8 flex items-center justify-between gap-3">
        <Segmented size="sm" value={by} onChange={setBy} options={[{ v: "rising", l: <><Icon name="trendUp" size={13} />Rising</> }, { v: "held", l: <><Icon name="users" size={13} />Most holders</> }]} />
        <span className="hidden text-[12.5px] text-fg-3 sm:block">Prices follow your {"Play / Real"} mode</span>
      </div>
      <motion.div layout className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {ranked.map((c, i) => (
          <motion.div key={c.sym} layout initial={{ opacity: 0, y: 24 }} whileInView={{ opacity: 1, y: 0 }} viewport={{ once: true, margin: "-40px" }} transition={{ ...spring.smooth, delay: (i % 3) * 0.06 }}>
            <ShowCoinCard sym={c.sym} rank={by === "rising" ? `#${i + 1} today` : `#${i + 1} by holders`} />
          </motion.div>))}
      </motion.div>
    </section>
  );
}

/* ================= 05 CREATORS ================= */
function CreatorsSection() {
  const toast = useUI((s) => s.toast);
  // Follows are per stream, signed to the indexer (the room's Follow does the same); mock mode keeps them on this page.
  const [following, setFollowing] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => { let live = true; void api.streams.follows?.().then((f) => live && setFollowing(new Set(f)), () => undefined); return () => { live = false; }; }, []);
  const toggle = async (c: Creator, sid: string) => {
    const on = following.has(sid);
    const set = (v: boolean) => setFollowing((f) => { const n = new Set(f); if (v) n.add(sid); else n.delete(sid); return n; });
    if (!api.streams.follow || !api.streams.unfollow) { set(!on); if (!on) toast({ title: `Following ${c.name}`, body: "Live alerts aren't available yet", tone: "neutral" }); return; }
    if (busy) return;
    setBusy(sid);
    try { await (on ? api.streams.unfollow(sid) : api.streams.follow(sid)); set(!on); if (!on) toast({ title: `Following ${c.name}`, body: "You'll get a ping when they go live", tone: "neutral" }); }
    catch (e) { toast({ title: "Couldn't update your follow", body: (e as Error).message, tone: "no" }); }
    setBusy(null);
  };
  const ref = useRef<HTMLDivElement>(null);
  return (
    <section>
      <SectionHead n="05" kicker="Creators" title="Bonded. Verified. On air." sub={<>Every creator can post a fair-play bond (exposure capped at a share of it) and launch a Show Coin. <Link to="/studio/start" className="font-semibold text-fg-1 underline-offset-4 hover:underline">Become a creator</Link></>} right={<RailControls target={ref} />} />
      <div ref={ref} className="scrollbar-none -mx-4 mt-8 flex snap-x gap-4 overflow-x-auto px-4 pb-2 md:-mx-8 md:px-8">
        {[...creators].sort((a, b) => Number(!!b.house) - Number(!!a.house) || b.bond - a.bond).map((c) => <CreatorCard key={c.id} c={c} following={following} busy={busy} onToggle={toggle} />)}
      </div>
    </section>
  );
}
function CreatorCard({ c, following, busy, onToggle }: { c: Creator; following: Set<string>; busy: string | null; onToggle: (c: Creator, sid: string) => void }) {
  const s = listedStreams.find((x) => x.creatorId === c.id);
  const onAir = useOnAir(s);
  const on = !!s && following.has(s.id);
  const uiMode = useUI((x) => x.mode);
  const bm = c.house ? "play" : uiMode; // the house bond is posted in Play points only (as on the room page's bond card)
  return (
    <div className="surface relative flex w-[236px] shrink-0 snap-start flex-col items-center rounded-[22px] px-5 pb-5 pt-6 text-center">
      <Link to={s ? `/live/${s.id}` : "/live"} aria-label={`Watch ${c.name}`} className="rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tally"><CreatorMark name={c.name} hue={c.hue} size={76} live={onAir} verified={c.verified} /></Link>
      <div className="mt-3 flex items-center gap-1.5 text-[15px] font-semibold">{c.name}</div>
      <div className="text-[12.5px] text-fg-3">@{c.handle}{s && !onAir ? " · off air" : ""}</div>
      <div className="mt-4 grid w-full grid-cols-2 divide-x divide-line-1 rounded-[14px] bg-white/[.025] py-2.5 ring-1 ring-line-1">
        <div><div className="num text-[14px] font-semibold">{c.bond > 0 ? money(toUnit(c.bond, bm), bm) : "None"}</div><div className="flex items-center justify-center gap-1 text-[11px] text-fg-3"><Icon name="bond" size={11} />{c.bond > 0 ? "bond" : "no bond posted"}</div></div>
        <div><div className="num flex items-center justify-center gap-1 text-[14px] font-semibold">{c.coin ? <><Coin sym={c.coin} size={15} />${c.coin}</> : "—"}</div><div className="text-[11px] text-fg-3">coin</div></div>
      </div>
      <Button size="sm" variant={on ? "ghost" : "secondary"} className="mt-4 w-full" disabled={!s || busy === s.id} onClick={() => s && onToggle(c, s.id)}>{on ? <><Icon name="check" size={14} />Following</> : <><Icon name="bell" size={14} />Follow</>}</Button>
    </div>
  );
}

/* ================= 06 PROOF BAND ================= */
const SAMPLE_FEED = [["#48211", "Does the chain break on the next card?", "NO", "4.0s"], ["#48209", "Blue concedes in the next 30 s?", "YES", "4.6s"], ["#48206", "Crowd chant overtakes the bass line?", "YES", "4.2s"], ["#48202", "Judge tastes before the buzzer?", "NO", "4.4s"], ["#48199", "PixelMarrow flags in the next 30 s?", "YES", "3.9s"]] as const;
function ProofBand() {
  // Demo: the sample rows below. On chain: the latest calls the indexer has settled, or an empty state.
  const [recent, setRecent] = useState<{ id: string; question: string; outcome?: "YES" | "NO"; voided?: boolean; result?: "YES" | "NO"; voidReason?: "no_callers" | "no_winners" }[] | undefined>();
  useEffect(() => { if (onChain) void api.proof.recent?.(5).then(setRecent).catch(() => setRecent([])); }, []);
  const [resolvers, setResolvers] = useState<Resolver[] | undefined>();
  useEffect(() => { let live = true; void api.resolvers.list().then((r) => live && setResolvers(r), () => live && setResolvers([])); return () => { live = false; }; }, []);
  const panel = (resolvers ?? []).filter((r) => r.status !== "cooldown");
  // On chain the id is the call's address: shown short. A call voided only because nobody called it shows its verdict's side, marked refunded.
  const shortId = (id: string) => (id.length > 14 ? `${id.slice(0, 4)}…${id.slice(-4)}` : id);
  const feed: readonly { id: string; label: string; q: string; o: string; t: string; note?: string }[] = onChain
    ? (recent ?? []).map((c) => {
        const refunded = !!c.voided && !!c.voidReason && !!c.result;
        return { id: c.id, label: shortId(c.id), q: c.question, o: refunded ? c.result! : c.voided ? "VOID" : c.outcome ?? "", t: "", ...(refunded ? { note: c.voidReason === "no_winners" ? "Nobody called it · stakes refunded" : "No calls this round · nothing at stake" } : {}) };
      })
    : SAMPLE_FEED.map(([id, q, o, t]) => ({ id, label: id, q, o, t }));
  return (
    <section className="relative overflow-hidden rounded-[32px] border border-line-1 bg-[radial-gradient(120%_120%_at_0%_0%,rgba(35,229,161,.09),transparent_45%),radial-gradient(90%_90%_at_100%_100%,rgba(255,79,26,.10),transparent_50%),#09090c] p-6 md:p-12">
      <div className="pointer-events-none absolute inset-0 opacity-[.35] [background-image:linear-gradient(rgba(255,255,255,.04)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,.04)_1px,transparent_1px)] [background-size:48px_48px] [mask-image:radial-gradient(70%_70%_at_50%_40%,#000,transparent)]" />
      <div className="relative">
        <SectionHead n="06" kicker="Proof of Moment" title={<>Every call, proven <span className="text-yes">on chain.</span></>} sub="Frames or game state hashed every two seconds, then checked by a signed feed, a sealed answer, a replay or two vision models. Then you're paid." />
        <div className="mt-10 grid grid-cols-2 gap-x-6 gap-y-8 lg:grid-cols-4">
          {[
            { l: "To call", v: "20s", s: "then 30 s of play decide it" },
            { l: "Proof grades", v: "4", s: "feed · commit · replay · model" },
            { l: "Hash cadence", v: "2s", s: "frames or game state" },
            { l: "Dispute window", v: "10 min", s: "bond-backed" },
          ].map((x) => <div key={x.l}><div className="text-micro uppercase text-fg-3">{x.l}</div><div className="mt-2 text-[clamp(30px,3.6vw,52px)] font-semibold leading-none tracking-[-0.05em]">{x.v}</div><div className="mt-2 text-[12.5px] text-fg-3">{x.s}</div></div>)}
        </div>
        <div className="mt-10 grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
          <div className="overflow-hidden rounded-[20px] border border-line-1 bg-black/30">
            <div className="flex items-center justify-between border-b border-line-1 px-4 py-3 text-micro uppercase text-fg-3"><span className="flex items-center gap-2"><span className="live-dot h-1.5 w-1.5 rounded-full bg-yes" />{onChain ? "Recently settled" : "Settling now"}</span><span>{onChain ? "outcome" : "outcome · time to proof"}</span></div>
            {!feed.length && <div className="px-4 py-6 text-center text-[13px] text-fg-3">{recent ? "Settled calls show up here as streams resolve them." : "Loading…"}</div>}
            {feed.map(({ id, label, q, o, t, note }, i) => (
              <motion.div key={id} data-testid="settled-row" initial={{ opacity: 0, x: -16 }} whileInView={{ opacity: 1, x: 0 }} viewport={{ once: true }} transition={{ delay: i * 0.07, ...spring.smooth }} className={cn("grid items-center gap-3 border-b border-line-1 px-4 py-3 text-[13.5px] last:border-0", t ? "grid-cols-[auto_minmax(0,1fr)_auto_auto]" : "grid-cols-[auto_minmax(0,1fr)_auto]")}>
                <Icon name={note ? "replay" : "proof"} size={16} className={note ? "text-fg-3" : "text-yes"} />
                <span className="min-w-0 leading-snug">
                  <span className="block"><span className="num whitespace-nowrap text-fg-4" title={id}>{label}</span><span aria-hidden className="mx-1.5 text-fg-4">·</span>{q}</span>
                  {note && <span className="mt-0.5 block text-[12px] text-fg-3">{note}</span>}
                </span>
                <span className={cn("rounded-[6px] px-1.5 py-0.5 text-[11px] font-bold", o === "YES" ? "bg-yes-soft text-yes" : o === "NO" ? "bg-no-soft text-no" : "bg-white/[.06] text-fg-2", note && "opacity-80")}>{o}</span>
                {t && <span className="num w-10 text-right text-fg-3">{t}</span>}
              </motion.div>
            ))}
          </div>
          <div className="flex flex-col justify-between gap-4 rounded-[20px] border border-line-1 bg-black/30 p-5">
            <div>
              <div className="text-micro uppercase text-fg-3">Resolver panel</div>
              {panel.length > 0 && <div className="mt-3 flex -space-x-2">{panel.slice(0, 5).map((r) => <Identicon key={r.name} seed={r.name} kind="resolver" size={36} className="rounded-[11px] ring-2 ring-ink-0" />)}</div>}
              <p className="mt-3 text-[13px] leading-relaxed text-fg-3">{!resolvers ? "Loading resolvers…" : panel.length ? `${panel.length} staked ${panel.length === 1 ? "resolver" : "resolvers"} can be drawn onto a dispute panel. Wrong votes are slashed.` : "No resolvers have staked yet. Disputes wait for a staked panel."}</p>
            </div>
            <Link to={`/live/${(listedStreams.find((x) => x.id === "hilo") ?? listedStreams[0])?.id ?? ""}`} className="press group flex h-11 items-center justify-center gap-2 rounded-[14px] bg-fg-1 text-[14px] font-semibold text-ink-0 hover:bg-white">Watch a call settle<Icon name="arrowRight" size={15} className="transition-transform group-hover:translate-x-0.5" /></Link>
          </div>
        </div>
      </div>
    </section>
  );
}

/* ================= 07 HOW IT WORKS ================= */
function HowItWorks() {
  const nav = useNavigate();
  const steps: [IconName, string, string, string][] = [["live", "Watch", "Any live stream, show or game.", "#ff4f1a"], ["call", "Call it", "Yes or no on the next 30 seconds.", "#7d9dff"], ["proof", "Proven", "Hashed on Solana, then checked.", "#23e5a1"], ["trophy", "Paid", "Payout lands when the call settles. Share it.", "#f2c14e"]];
  return (
    <section>
      <SectionHead n="07" kicker="The loop" title="Four beats. Zero friction." sub="Free in Play mode. Real mode when you're ready." />
      <ol className="relative mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {steps.map(([ic, t, b, tone], i) => (
          <motion.li key={t} initial={{ opacity: 0, y: 24 }} whileInView={{ opacity: 1, y: 0 }} viewport={{ once: true, margin: "-60px" }} transition={{ ...spring.smooth, delay: i * 0.08 }} className="surface relative rounded-[22px] p-5">
            <div className="flex items-center justify-between"><IconTile name={ic} size={48} tone={tone} /><span className="num text-[12px] text-fg-4">0{i + 1}</span></div>
            <div className="mt-5 text-[19px] font-semibold tracking-[-0.02em]">{t}</div><div className="mt-1 text-[14px] leading-relaxed text-fg-3">{b}</div>
          </motion.li>
        ))}
      </ol>
      <div className="mt-8 flex justify-center"><Button variant="primary" size="lg" onClick={() => nav(listedStreams.some((x) => x.id === "botball") ? "/live/botball" : listedStreams[0] ? `/live/${listedStreams[0].id}` : "/live")}>Make your first call<Icon name="arrowRight" size={16} /></Button></div>
    </section>
  );
}
