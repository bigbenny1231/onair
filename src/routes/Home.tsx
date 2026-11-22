import type React from "react";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { AnimatePresence, motion, useScroll, useTransform } from "framer-motion";
import { api, coinPx, coins, compact, creators, fmt, perps, segmentMarkets, streams, useLiveCall, useMark } from "@/data";
import type { Category, Stream } from "@/data/types";
import { StreamVideo } from "@/components/media/StreamVideo";
import { StreamTile } from "@/components/stream/StreamTile";
import { CallCard } from "@/components/stream/CallCard";
import { PerpCard } from "@/components/markets/PerpCard";
import { Button, Glow, LiveBadge, Sparkline } from "@/components/ui";
import { Ticker } from "@/components/ui/Ticker";
import { CountdownRing, OnAirBug, SplitBar } from "@/components/broadcast";
import { Icon, type IconName } from "@/components/icons";
import { CreatorMark, IconTile, Identicon, TIER, tierForHolders } from "@/components/marks";
import { Coin } from "@/components/marks/bound";
import { Page } from "@/components/layout/Shell";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { ease, spring } from "@/design/tokens";

const FEATURED = ["final-table", "pulse-main", "night-run"];

export default function Home() {
  return (
    <>
      <Hero />
      <Page className="relative z-10 -mt-4 space-y-24 md:-mt-8 md:space-y-32">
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

/* ================= HERO ================= */
function Hero() {
  const [i, setI] = useState(0);
  const s = streams.find((x) => x.id === FEATURED[i])!;
  const c = api.streams.creator(s.creatorId)!;
  const ref = useRef<HTMLDivElement>(null);
  const { scrollYProgress } = useScroll({ target: ref, offset: ["start start", "end start"] });
  const y = useTransform(scrollYProgress, [0, 1], [0, 140]);
  const scale = useTransform(scrollYProgress, [0, 1], [1.02, 1.14]);
  const fade = useTransform(scrollYProgress, [0, 0.7], [1, 0]);
  const ly = useTransform(scrollYProgress, [0, 1], [0, -60]);
  useEffect(() => { const t = setTimeout(() => setI((x) => (x + 1) % FEATURED.length), 14000); return () => clearTimeout(t); }, [i]);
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
              <motion.div variants={{ a: { opacity: 0, y: 14 }, b: { opacity: 1, y: 0 }, c: { opacity: 0 } }}><OnAirBug viewers={s.viewers} segment={s.segment} /></motion.div>
              <motion.h1 variants={{ a: { opacity: 0, y: 40, filter: "blur(8px)" }, b: { opacity: 1, y: 0, filter: "blur(0px)", transition: { duration: 0.9, ease: ease.out } }, c: { opacity: 0, y: -10 } }} className="display mt-5 max-w-[900px] text-d1 text-balance">{s.title.split(" · ")[0]}</motion.h1>
              <motion.p variants={{ a: { opacity: 0, y: 14 }, b: { opacity: 1, y: 0 }, c: { opacity: 0 } }} className="mt-4 max-w-[520px] text-[17px] leading-relaxed text-fg-2 md:text-[19px]">{s.tagline}</motion.p>
              <motion.div variants={{ a: { opacity: 0, y: 14 }, b: { opacity: 1, y: 0 }, c: { opacity: 0 } }} className="mt-7 flex flex-wrap items-center gap-x-5 gap-y-4">
                <Button variant="primary" size="xl" onClick={() => nav(`/live/${s.id}`)}><Icon name="play" size={18} />Watch &amp; call</Button>
                <div className="flex items-center gap-3"><CreatorMark name={c.name} hue={c.hue} size={42} live verified={c.verified} /><div className="text-[13px] leading-tight"><div className="font-semibold">{c.name}</div><div className="text-fg-3">{s.category} · {s.markets} markets</div></div></div>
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
  const yes = (call.yesPool / (call.yesPool + call.noPool)) * 100;
  return (
    <motion.div key={s.id} initial={{ opacity: 0, x: 30 }} animate={{ opacity: 1, x: 0 }} transition={{ ...spring.smooth, delay: 0.4 }} className="glass hidden rounded-[24px] p-5 shadow-float lg:block">
      <div className="flex items-center justify-between"><LiveBadge label="LIVE CALL" /><span className="num text-[12px] text-fg-3">{call.id}</span></div>
      <div className="mt-4 flex items-center gap-4"><CountdownRing closesAt={call.closesAt} size={62} status={call.status} /><div className="text-[18px] font-semibold leading-snug tracking-[-0.02em]">{call.question}</div></div>
      <SplitBar yes={yes} className="mt-5" />
      <div className="mt-4 grid grid-cols-2 gap-2">
        <Button variant="yes" size="lg" disabled={call.status !== "open"} onClick={() => open({ k: "call", streamId: s.id, callId: call.id, side: "YES" })}>Yes <span className="num opacity-70">{yes.toFixed(0)}¢</span></Button>
        <Button variant="no" size="lg" disabled={call.status !== "open"} onClick={() => open({ k: "call", streamId: s.id, callId: call.id, side: "NO" })}>No <span className="num opacity-70">{(100 - yes).toFixed(0)}¢</span></Button>
      </div>
      <div className="mt-3 flex items-center gap-1.5 text-[11.5px] text-fg-3"><Icon name="proof" size={13} className="text-yes" />Settled on Solana by Proof of Moment</div>
    </motion.div>
  );
}

/* ================= SECTION SCAFFOLD ================= */
export function SectionHead({ n, kicker, title, sub, to, cta = "See all", right }: { n?: string; kicker?: string; title: ReactNode; sub?: string; to?: string; cta?: string; right?: ReactNode }) {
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
  return (
    <section aria-labelledby="closing">
      <SectionHead n="01" kicker="Closing soon" title={<span id="closing">Calls about to lock.</span>} sub="Thirty seconds. Yes or no. Paid the moment it's proven." right={<div className="flex items-center gap-3"><RailControls target={ref} /><Link to="/live" className="press group flex h-10 items-center gap-1.5 rounded-full border border-line-2 px-4 text-[13.5px] font-semibold text-fg-2 hover:bg-white/[.04] hover:text-fg-1">All live<Icon name="arrowRight" size={15} className="transition-transform group-hover:translate-x-0.5" /></Link></div>} />
      <div ref={ref} className="scrollbar-none -mx-4 mt-8 flex snap-x snap-mandatory scroll-px-4 gap-4 overflow-x-auto px-4 pb-3 md:-mx-8 md:scroll-px-8 md:px-8">
        {streams.slice(0, 9).map((s, i) => <motion.div key={s.id} className="snap-start" initial={{ opacity: 0, x: 40 }} whileInView={{ opacity: 1, x: 0 }} viewport={{ once: true }} transition={{ ...spring.smooth, delay: Math.min(i, 4) * 0.06 }}><CallCard s={s} /></motion.div>)}
      </div>
    </section>
  );
}

/* ================= 02 TRENDING ================= */
function Trending() {
  const lead = perps[0];
  const rows = [...segmentMarkets].sort((a, b) => b.volume - a.volume).slice(0, 5);
  return (
    <section>
      <SectionHead n="02" kicker="Trending" title="Where the money's moving." sub="Segment, stream and season markets. Odds Perps trade the swing." to="/markets" cta="All markets" />
      <div className="mt-8 grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)]">
        <LeadMarket sym={lead.sym} />
        <div className="surface overflow-hidden rounded-[24px]">
          <div className="flex items-center justify-between border-b border-line-1 px-5 py-3.5 text-micro uppercase text-fg-3"><span>Market</span><span className="hidden sm:block">Chance · 24h volume</span></div>
          <ol>{rows.map((m, i) => { const s = streams.find((x) => x.id === m.streamId); return (
            <li key={m.id}>
              <Link to={s ? `/live/${s.id}` : "/markets"} className="group grid grid-cols-[22px_44px_minmax(0,1fr)_auto] items-center gap-3 border-b border-line-1 px-5 py-3.5 transition-colors last:border-0 hover:bg-white/[.03] focus-visible:bg-white/[.04] focus-visible:outline-none">
                <span className="num text-[13px] text-fg-4">{i + 1}</span>
                <span className="relative h-11 w-11 overflow-hidden rounded-[10px] ring-1 ring-white/10">{s && <img src={s.poster} alt="" loading="lazy" className="h-full w-full object-cover" />}</span>
                <span className="min-w-0"><span className="block truncate text-[14.5px] font-semibold tracking-[-0.01em] group-hover:text-white">{m.question}</span><span className="mt-0.5 flex items-center gap-1.5 text-[12px] text-fg-3"><span className="rounded-[5px] bg-white/[.06] px-1.5 py-px text-[10.5px] font-semibold text-fg-2">{m.kind}</span>closes {m.closesIn}</span></span>
                <span className="text-right"><span className="num block text-[19px] font-semibold tracking-[-0.03em]"><Ticker value={m.yes} format={(v) => `${v}%`} /></span><span className="num block text-[11.5px] text-fg-3">{compact(m.volume)} pts</span></span>
              </Link>
            </li>); })}</ol>
        </div>
      </div>
      <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">{perps.slice(1, 5).map((p) => <PerpCard key={p.sym} p={p} />)}</div>
    </section>
  );
}
function LeadMarket({ sym }: { sym: string }) {
  const p = perps.find((x) => x.sym === sym)!;
  const s = streams.find((x) => x.id === p.streamId)!;
  const mark = useMark(p.sym, p.mark);
  const up = p.change24h >= 0;
  return (
    <Link to={`/markets/${p.sym}`} className="group block rounded-[24px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tally">
      <Glow className="relative h-full min-h-[340px] overflow-hidden rounded-[24px] p-6">
        <img src={s.poster} alt="" loading="lazy" className="absolute inset-0 h-full w-full object-cover opacity-25 transition-transform duration-[1.2s] ease-out group-hover:scale-105" />
        <div className="absolute inset-0 bg-gradient-to-t from-ink-1 via-ink-1/80 to-ink-1/30" />
        <div className="relative z-[2] flex h-full flex-col">
          <div className="flex items-center gap-2"><LiveBadge /><span className="text-[12.5px] font-semibold text-fg-2">{s.title}</span></div>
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
  { k: "Game Shows", icon: "gameshow", tone: "#e7b75f" }, { k: "Live TV", icon: "tv", tone: "#ff5d8f" }, { k: "Chance", icon: "dice", tone: "#ffc43d" }, { k: "Sports", icon: "sports", tone: "#3ddc97" },
];
function LiveGrid() {
  const [cat, setCat] = useState<(typeof CATS)[number]["k"]>("All");
  const list = streams.filter((s) => !s.vertical && (cat === "All" || s.category === cat)).slice(0, 9);
  const count = (k: string) => streams.filter((s) => k === "All" || s.category === k).length;
  return (
    <section>
      <SectionHead n="03" kicker="Live now" title="Pick a stream. Call the moment." sub={`${streams.length} streams on air · ${streams.reduce((a, s) => a + s.markets, 0)} open markets`} to="/live" cta="Browse live" />
      <div role="tablist" aria-label="Categories" className="scrollbar-none -mx-4 mt-8 flex gap-2.5 overflow-x-auto px-4 pb-1 md:mx-0 md:grid md:grid-cols-8 md:px-0">
        {CATS.map((c) => { const on = cat === c.k; return (
          <button key={c.k} role="tab" aria-selected={on} onClick={() => setCat(c.k)} className={cn("press relative flex min-w-[104px] shrink-0 flex-col items-start gap-3 rounded-[18px] border p-3 text-left transition-colors md:min-w-0", on ? "border-white/25 bg-white/[.07]" : "border-line-1 bg-white/[.02] hover:border-line-2 hover:bg-white/[.04]")}>
            <IconTile name={c.icon} size={36} tone={c.tone} />
            <span><span className="block text-[13.5px] font-semibold">{c.k}</span><span className="num block text-[11.5px] text-fg-3">{count(c.k)} live</span></span>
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
  const mode = useUI((s) => s.mode);
  const ranked = [...coins].sort((a, b) => b.holders - a.holders);
  return (
    <section>
      <SectionHead n="04" kicker="Show Coins" title="Own a piece of the show." sub="Hold a creator's coin for perks, gated rooms and votes that spawn new markets." to="/coins" cta="All coins" />
      <div className="mt-8 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {ranked.map((c, i) => { const cr = api.streams.creator(c.creatorId)!; const tier = tierForHolders(c.holders); const prog = (c.supply / c.maxSupply) * 100; return (
          <motion.div key={c.sym} initial={{ opacity: 0, y: 24 }} whileInView={{ opacity: 1, y: 0 }} viewport={{ once: true, margin: "-40px" }} transition={{ ...spring.smooth, delay: (i % 3) * 0.06 }}>
            <Link to={`/coins/${c.sym}`} className="group block rounded-[22px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tally">
              <Glow className="lift rounded-[22px] p-5">
                <div className="relative z-[2]">
                  <div className="flex items-start gap-4">
                    <Coin sym={c.sym} size={60} ring />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2"><span className="num text-[18px] font-semibold tracking-[-0.02em]">${c.sym}</span><span className="rounded-full px-2 py-0.5 text-[10.5px] font-bold uppercase tracking-[.08em]" style={{ color: TIER[tier].ring, background: `color-mix(in oklab, ${TIER[tier].ring} 14%, transparent)` }}>{TIER[tier].label}</span></div>
                      <div className="mt-0.5 truncate text-[13px] text-fg-3">{cr.name}</div>
                    </div>
                    <span className={cn("num shrink-0 rounded-full px-2 py-0.5 text-[12px] font-semibold", c.change24h >= 0 ? "bg-yes-soft text-yes" : "bg-no-soft text-no")}>{c.change24h >= 0 ? "+" : ""}{c.change24h}%</span>
                  </div>
                  <div className="mt-5 flex items-end justify-between gap-4">
                    <div><div className="text-micro uppercase text-fg-4">Price / 1M</div><div className="mt-1 text-[24px] font-semibold tracking-[-0.03em]"><Ticker value={coinPx(c.sym, mode)} format={(v) => (mode === "play" ? `${fmt(Math.round(v))} pts` : `${v.toFixed(3)} SOL`)} /></div></div>
                    <div className="text-right"><div className="text-micro uppercase text-fg-4">Holders</div><div className="num mt-1 text-[15px] font-semibold text-fg-2">{compact(c.holders)}</div></div>
                  </div>
                  <div className="mt-4 h-1.5 overflow-hidden rounded-full bg-white/[.06]"><motion.div className="h-full rounded-full" style={{ background: `linear-gradient(90deg, color-mix(in oklab, ${c.hue} 50%, transparent), ${c.hue})` }} initial={{ width: 0 }} whileInView={{ width: `${prog}%` }} viewport={{ once: true }} transition={{ duration: 1.1, ease: ease.out }} /></div>
                  <div className="num mt-1.5 flex justify-between text-[11.5px] text-fg-3"><span>{Math.round(prog)}% to graduation</span><span>{c.perks.length} perks</span></div>
                </div>
              </Glow>
            </Link>
          </motion.div>); })}
      </div>
    </section>
  );
}

/* ================= 05 CREATORS ================= */
function CreatorsSection() {
  const toast = useUI((s) => s.toast);
  const [following, setFollowing] = useState<Record<string, boolean>>({});
  const ref = useRef<HTMLDivElement>(null);
  return (
    <section>
      <SectionHead n="05" kicker="Creators" title="Bonded. Verified. On air." sub="Every creator posts a fair-play bond, so rigging a moment always costs more than it pays." right={<RailControls target={ref} />} />
      <div ref={ref} className="scrollbar-none -mx-4 mt-8 flex snap-x gap-4 overflow-x-auto px-4 pb-2 md:-mx-8 md:px-8">
        {creators.map((c) => { const s = streams.find((x) => x.creatorId === c.id); const on = following[c.id]; return (
          <div key={c.id} className="surface relative flex w-[236px] shrink-0 snap-start flex-col items-center rounded-[22px] px-5 pb-5 pt-6 text-center">
            <Link to={s ? `/live/${s.id}` : "/live"} aria-label={`Watch ${c.name}`} className="rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tally"><CreatorMark name={c.name} hue={c.hue} size={76} live={!!s} verified={c.verified} /></Link>
            <div className="mt-3 flex items-center gap-1.5 text-[15px] font-semibold">{c.name}</div>
            <div className="text-[12.5px] text-fg-3">@{c.handle}</div>
            <div className="mt-4 grid w-full grid-cols-2 divide-x divide-line-1 rounded-[14px] bg-white/[.025] py-2.5 ring-1 ring-line-1">
              <div><div className="num text-[14px] font-semibold">{compact(c.bondUsdc)}</div><div className="flex items-center justify-center gap-1 text-[11px] text-fg-3"><Icon name="bond" size={11} />bond</div></div>
              <div><div className="num flex items-center justify-center gap-1 text-[14px] font-semibold">{c.coin ? <><Coin sym={c.coin} size={15} />${c.coin}</> : "—"}</div><div className="text-[11px] text-fg-3">coin</div></div>
            </div>
            <Button size="sm" variant={on ? "ghost" : "secondary"} className="mt-4 w-full" onClick={() => { setFollowing((f) => ({ ...f, [c.id]: !on })); if (!on) toast({ title: `Following ${c.name}`, tone: "neutral" }); }}>{on ? <><Icon name="check" size={14} />Following</> : <><Icon name="bell" size={14} />Follow</>}</Button>
          </div>); })}
      </div>
    </section>
  );
}

/* ================= 06 PROOF BAND ================= */
function useCounter(start: number, perSec: number) {
  const [v, setV] = useState(start);
  useEffect(() => { const i = setInterval(() => setV((x) => x + perSec * (0.6 + Math.random() * 0.8)), 1000); return () => clearInterval(i); }, [perSec]);
  return v;
}
const FEED = [["#48211", "Three cherries on the next spin?", "NO", "1.8s"], ["#48209", "Big stack goes all in this hand?", "YES", "2.2s"], ["#48206", "Crowd chant overtakes the bass line?", "YES", "1.9s"], ["#48202", "Judge tastes before the buzzer?", "NO", "2.4s"], ["#48199", "Zone closes before he rotates?", "YES", "2.0s"]] as const;
function ProofBand() {
  const called = useCounter(48_210_440, 2300);
  const settled = useCounter(1_284_902, 3);
  return (
    <section className="relative overflow-hidden rounded-[32px] border border-line-1 bg-[radial-gradient(120%_120%_at_0%_0%,rgba(35,229,161,.09),transparent_45%),radial-gradient(90%_90%_at_100%_100%,rgba(255,79,26,.10),transparent_50%),#09090c] p-6 md:p-12">
      <div className="pointer-events-none absolute inset-0 opacity-[.35] [background-image:linear-gradient(rgba(255,255,255,.04)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,.04)_1px,transparent_1px)] [background-size:48px_48px] [mask-image:radial-gradient(70%_70%_at_50%_40%,#000,transparent)]" />
      <div className="relative">
        <SectionHead n="06" kicker="Proof of Moment" title={<>Every call, proven <span className="text-yes">on chain.</span></>} sub="Frames hashed every two seconds. An AI verdict and a staked panel agree. Then you're paid." />
        <div className="mt-10 grid grid-cols-2 gap-x-6 gap-y-8 lg:grid-cols-4">
          {[
            { l: "Called today", v: <Ticker value={Math.round(called)} format={(n) => compact(n)} />, s: "points + SOL" },
            { l: "Calls settled", v: <Ticker value={Math.round(settled)} format={(n) => fmt(n)} />, s: "all time" },
            { l: "Median proof", v: "2.1s", s: "frame → payout" },
            { l: "Disputes upheld", v: "0.02%", s: "last 30 days" },
          ].map((x) => <div key={x.l}><div className="text-micro uppercase text-fg-3">{x.l}</div><div className="mt-2 text-[clamp(30px,3.6vw,52px)] font-semibold leading-none tracking-[-0.05em]">{x.v}</div><div className="mt-2 text-[12.5px] text-fg-3">{x.s}</div></div>)}
        </div>
        <div className="mt-10 grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
          <div className="overflow-hidden rounded-[20px] border border-line-1 bg-black/30">
            <div className="flex items-center justify-between border-b border-line-1 px-4 py-3 text-micro uppercase text-fg-3"><span className="flex items-center gap-2"><span className="live-dot h-1.5 w-1.5 rounded-full bg-yes" />Settling now</span><span>outcome · time to proof</span></div>
            {FEED.map(([id, q, o, t], i) => (
              <motion.div key={id} initial={{ opacity: 0, x: -16 }} whileInView={{ opacity: 1, x: 0 }} viewport={{ once: true }} transition={{ delay: i * 0.07, ...spring.smooth }} className="grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-3 border-b border-line-1 px-4 py-3 text-[13.5px] last:border-0">
                <Icon name="proof" size={16} className="text-yes" />
                <span className="min-w-0 truncate"><span className="num mr-2 text-fg-4">{id}</span>{q}</span>
                <span className={cn("rounded-[6px] px-1.5 py-0.5 text-[11px] font-bold", o === "YES" ? "bg-yes-soft text-yes" : "bg-no-soft text-no")}>{o}</span>
                <span className="num w-10 text-right text-fg-3">{t}</span>
              </motion.div>
            ))}
          </div>
          <div className="flex flex-col justify-between gap-4 rounded-[20px] border border-line-1 bg-black/30 p-5">
            <div>
              <div className="text-micro uppercase text-fg-3">Resolver panel</div>
              <div className="mt-3 flex -space-x-2">{["panel-7", "panel-2", "panel-9", "panel-4", "panel-11"].map((s) => <Identicon key={s} seed={s} kind="resolver" size={36} className="rounded-[11px] ring-2 ring-ink-0" />)}</div>
              <p className="mt-3 text-[13px] leading-relaxed text-fg-3">Five staked resolvers and three AI agents. Wrong votes are slashed.</p>
            </div>
            <Link to="/live/fruit-machine" className="press group flex h-11 items-center justify-center gap-2 rounded-[14px] bg-fg-1 text-[14px] font-semibold text-ink-0 hover:bg-white">Watch a call settle<Icon name="arrowRight" size={15} className="transition-transform group-hover:translate-x-0.5" /></Link>
          </div>
        </div>
      </div>
    </section>
  );
}

/* ================= 07 HOW IT WORKS ================= */
function HowItWorks() {
  const nav = useNavigate();
  const steps: [IconName, string, string, string][] = [["live", "Watch", "Any live stream, show or game.", "#ff4f1a"], ["call", "Call it", "Yes or no on the next 30 seconds.", "#7d9dff"], ["proof", "Proven", "Hashed on Solana. AI and panel agree.", "#23e5a1"], ["trophy", "Paid", "Winnings land instantly. Share it.", "#f2c14e"]];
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
      <div className="mt-8 flex justify-center"><Button variant="primary" size="lg" onClick={() => nav("/live/fruit-machine")}>Make your first call<Icon name="arrowRight" size={16} /></Button></div>
    </section>
  );
}
