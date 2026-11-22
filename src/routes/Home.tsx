import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { AnimatePresence, motion, useScroll, useTransform } from "framer-motion";
import { Icon } from "@/components/icons";
import { api, coins, compact, perps, streams, useLiveCall, useMark } from "@/data";
import type { Category, Perp, Stream } from "@/data/types";
import { StreamVideo } from "@/components/media/StreamVideo";
import { StreamTile } from "@/components/stream/StreamTile";
import { CallCard } from "@/components/stream/CallCard";
import { Button, Glow, LiveBadge, Sparkline, Bar } from "@/components/ui";
import { CountdownRing, OnAirBug, SplitBar } from "@/components/broadcast";
import { Page } from "@/components/layout/Shell";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { ease, spring } from "@/design/tokens";
import { CreatorMark } from "@/components/marks";
import { Coin } from "@/components/marks/bound";

const FEATURED = ["final-table", "pulse-main", "night-run"];

export default function Home() {
  return (
    <>
      <Hero />
      <Page className="relative z-10 -mt-6 space-y-20 md:-mt-10">
        <Rail title="Closing soon" sub="Live calls about to lock. Tap Yes or No." icon={<Icon name="call" size={16} className="text-tally" />} to="/live">
          {streams.slice(0, 8).map((s) => <CallCard key={s.id} s={s} />)}
        </Rail>
        <LiveGrid />
        <PerpRow />
        <CoinRow />
        <HowItWorks />
      </Page>
    </>
  );
}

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
        <AnimatePresence mode="sync">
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
              <motion.div variants={{ a: { opacity: 0, y: 14 }, b: { opacity: 1, y: 0 }, c: { opacity: 0 } }} className="mt-7 flex flex-wrap items-center gap-3">
                <Button variant="primary" size="xl" onClick={() => nav(`/live/${s.id}`)}><Icon name="play" size={18} fill="currentColor" />Watch &amp; call</Button>
                <div className="flex items-center gap-2.5 pl-1"><CreatorMark name={c.name} hue={c.hue} size={40} live verified={c.verified} /><div className="text-[13px] leading-tight"><div className="font-semibold">{c.name}</div><div className="text-fg-3">{s.category} · {s.markets} markets</div></div></div>
              </motion.div>
            </motion.div>
          </AnimatePresence>
          <HeroCall s={s} />
        </div>
        <div className="mt-10 flex gap-2 md:gap-3">
          {FEATURED.map((id, j) => { const f = streams.find((x) => x.id === id)!; return (
            <button key={id} onClick={() => setI(j)} className={cn("group relative flex-1 overflow-hidden rounded-[12px] text-left transition md:max-w-[240px]", j === i ? "opacity-100" : "opacity-55 hover:opacity-90")} aria-label={`Feature ${f.title}`}>
              <div className="h-1 overflow-hidden rounded-full bg-white/15">{j === i && <motion.div key={i} className="h-full bg-white" initial={{ width: 0 }} animate={{ width: "100%" }} transition={{ duration: 14, ease: "linear" }} />}</div>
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
  if (!call) return null;
  const yes = (call.yesPool / (call.yesPool + call.noPool)) * 100;
  return (
    <motion.div key={s.id} initial={{ opacity: 0, x: 30 }} animate={{ opacity: 1, x: 0 }} transition={{ ...spring.smooth, delay: 0.4 }} className="glass hidden rounded-[24px] p-5 shadow-float lg:block">
      <div className="flex items-center justify-between"><LiveBadge label="LIVE CALL" /><span className="num text-[12px] text-fg-3">{call.id}</span></div>
      <div className="mt-4 flex items-center gap-4"><CountdownRing closesAt={call.closesAt} size={62} status={call.status} /><div className="text-[18px] font-semibold leading-snug tracking-[-0.02em]">{call.question}</div></div>
      <SplitBar yes={yes} className="mt-5" />
      <div className="mt-4 grid grid-cols-2 gap-2">
        <Button variant="yes" size="lg" disabled={call.status !== "open"} onClick={() => open({ k: "call", streamId: s.id, callId: call.id, side: "YES" })}>Yes {yes.toFixed(0)}¢</Button>
        <Button variant="no" size="lg" disabled={call.status !== "open"} onClick={() => open({ k: "call", streamId: s.id, callId: call.id, side: "NO" })}>No {(100 - yes).toFixed(0)}¢</Button>
      </div>
      <div className="mt-3 flex items-center gap-1.5 text-[11.5px] text-fg-3"><Icon name="proof" size={13} />Settled by Proof of Moment on Solana</div>
    </motion.div>
  );
}

function Rail({ title, sub, icon, to, children }: { title: string; sub?: string; icon?: ReactNode; to?: string; children: ReactNode }) {
  return (
    <section>
      <SectionHead title={title} sub={sub} icon={icon} to={to} />
      <div className="scrollbar-none -mx-4 mt-5 flex snap-x snap-mandatory gap-3 overflow-x-auto px-4 pb-2 md:-mx-8 md:px-8">{children}</div>
    </section>
  );
}
export function SectionHead({ title, sub, icon, to, right }: { title: string; sub?: string; icon?: ReactNode; to?: string; right?: ReactNode }) {
  return (
    <div className="flex items-end justify-between gap-4">
      <div><h2 className="flex items-center gap-2 text-h2">{icon}{title}</h2>{sub && <p className="mt-1 text-[14px] text-fg-3">{sub}</p>}</div>
      {right ?? (to && <Link to={to} className="group flex shrink-0 items-center gap-1 text-[13.5px] font-semibold text-fg-2 hover:text-fg-1">See all<Icon name="chevronRight" size={15} className="transition group-hover:translate-x-0.5" /></Link>)}
    </div>
  );
}

const CATS: ("All" | Category)[] = ["All", "Music", "IRL", "Gaming", "Game Shows", "Live TV", "Chance", "Sports"];
function LiveGrid() {
  const [cat, setCat] = useState<(typeof CATS)[number]>("All");
  const list = streams.filter((s) => !s.vertical && (cat === "All" || s.category === cat)).slice(0, 9);
  return (
    <section>
      <SectionHead title="Live now" sub={`${streams.length} streams · ${streams.reduce((a, s) => a + s.markets, 0)} open markets`} to="/live" />
      <div className="scrollbar-none -mx-4 mt-5 flex gap-2 overflow-x-auto px-4 md:mx-0 md:px-0">
        {CATS.map((c) => (
          <button key={c} onClick={() => setCat(c)} className={cn("relative h-9 shrink-0 rounded-full px-4 text-[13.5px] font-semibold transition-colors", cat === c ? "text-ink-0" : "text-fg-2 hover:text-fg-1 bg-white/[.04]")}>
            {cat === c && <motion.span layoutId="cat-pill" transition={spring.snappy} className="absolute inset-0 rounded-full bg-fg-1" />}<span className="relative">{c}</span>
          </button>
        ))}
      </div>
      <motion.div layout className="mt-6 grid gap-x-5 gap-y-8 sm:grid-cols-2 lg:grid-cols-3">
        <AnimatePresence mode="popLayout">
          {list.map((s) => <motion.div key={s.id} layout initial={{ opacity: 0, scale: 0.96 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.96 }} transition={spring.smooth}><StreamTile s={s} /></motion.div>)}
        </AnimatePresence>
      </motion.div>
    </section>
  );
}

function PerpRow() {
  return (
    <section>
      <SectionHead title="Odds Perps" sub="Trade a show's odds as they move — long or short, up to 20×." icon={<Icon name="spark" size={16} className="text-play" />} to="/markets" />
      <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">{perps.slice(0, 4).map((p) => <PerpCard key={p.sym} p={p} />)}</div>
    </section>
  );
}
export function PerpCard({ p }: { p: Perp }) {
  const mark = useMark(p.sym, p.mark);
  const up = p.change24h >= 0;
  return (
    <Link to={`/markets/${p.sym}`}>
      <Glow className="rounded-[20px] p-4 transition-transform duration-300 hover:-translate-y-0.5">
        <div className="relative z-[2]">
          <div className="flex items-center justify-between"><motion.span layoutId={`perp-sym-${p.sym}`} className="num text-[12px] font-semibold text-fg-3">{p.sym}</motion.span><span className={cn("num text-[12px] font-semibold", up ? "text-yes" : "text-no")}>{up ? "+" : ""}{p.change24h.toFixed(1)}</span></div>
          <div className="mt-2 flex items-end justify-between gap-3">
            <motion.span layoutId={`perp-mark-${p.sym}`} className="num text-[28px] font-semibold tracking-[-0.04em]">{mark.toFixed(1)}¢</motion.span>
            <div className="w-24"><Sparkline data={p.series.slice(-120).map((x) => x.value)} color={up ? "#23e5a1" : "#ff3f6b"} height={34} /></div>
          </div>
          <div className="mt-2 truncate text-[13px] text-fg-2">{p.title}</div>
        </div>
      </Glow>
    </Link>
  );
}

function CoinRow() {
  return (
    <section>
      <SectionHead title="Show Coins" sub="Back a creator. Unlock perks, rooms and votes that spawn new markets." to="/coins" />
      <div className="scrollbar-none -mx-4 mt-5 flex snap-x gap-3 overflow-x-auto px-4 pb-2 md:mx-0 md:grid md:grid-cols-3 md:px-0 lg:grid-cols-6">
        {coins.map((c) => { const cr = api.streams.creator(c.creatorId)!; return (
          <Link key={c.sym} to={`/coins/${c.sym}`} className="w-[200px] shrink-0 snap-start md:w-auto">
            <Glow className="rounded-[20px] p-4 transition-transform duration-300 hover:-translate-y-0.5">
              <div className="relative z-[2]">
                <div className="flex items-center justify-between"><Coin sym={c.sym} size={44} /><span className={cn("num text-[12.5px] font-semibold", c.change24h >= 0 ? "text-yes" : "text-no")}>{c.change24h >= 0 ? "+" : ""}{c.change24h}%</span></div>
                <div className="num mt-3 text-[17px] font-semibold">${c.sym}</div>
                <div className="truncate text-[12.5px] text-fg-3">{cr.name} · {compact(c.holders)} holders</div>
                <Bar value={(c.supply / c.maxSupply) * 100} color={c.hue} className="mt-3" />
                <div className="mt-1.5 text-[11px] text-fg-3">{Math.round((c.supply / c.maxSupply) * 100)}% to graduation</div>
              </div>
            </Glow>
          </Link>); })}
      </div>
    </section>
  );
}

function HowItWorks() {
  const steps = [["Watch", "Pick any live stream, show or game."], ["Call it", "Yes or No on the next 30 seconds."], ["Proven", "Frames hashed on Solana. AI + staked panel agree."], ["Paid", "Winnings land instantly. Share the moment."]];
  return (
    <section className="surface relative overflow-hidden rounded-[28px] p-6 md:p-10">
      <div className="pointer-events-none absolute -left-20 -top-28 h-80 w-80 rounded-full bg-tally/15 blur-[90px]" />
      <div className="relative grid gap-8 lg:grid-cols-[1fr_2fr] lg:items-center">
        <div><h2 className="display text-d2">The live loop.</h2><p className="mt-3 max-w-[360px] text-[15px] leading-relaxed text-fg-2">One tap to call it, cryptographic proof to settle it. Free in Play mode, everywhere.</p></div>
        <ol className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {steps.map(([t, b], i) => (
            <motion.li key={t} initial={{ opacity: 0, y: 20 }} whileInView={{ opacity: 1, y: 0 }} viewport={{ once: true, margin: "-60px" }} transition={{ ...spring.smooth, delay: i * 0.08 }} className="rounded-[18px] border border-line-1 bg-white/[.02] p-4">
              <div className="num text-[12px] text-tally">0{i + 1}</div><div className="mt-2 text-[16px] font-semibold">{t}</div><div className="mt-1 text-[13px] leading-relaxed text-fg-3">{b}</div>
            </motion.li>
          ))}
        </ol>
      </div>
      <Link to="/live/fruit-machine" className="relative mt-8 inline-flex items-center gap-1.5 text-[14px] font-semibold text-fg-1 hover:text-tally">Make your first call <Icon name="arrowRight" size={15} /></Link>
    </section>
  );
}
