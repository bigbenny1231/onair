import { useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { AnimatePresence, motion } from "framer-motion";
import { Icon } from "@/components/icons";
import { api, coins, fmt, pxPer1K, streams } from "@/data";
import { StreamVideo } from "@/components/media/StreamVideo";
import { CurveChart } from "@/components/charts/CurveChart";
import { HoldButton } from "@/components/ui/HoldButton";
import { Bar, Button, Chip, LiveBadge, Micro, Segmented, Stat } from "@/components/ui";
import { Lamp } from "@/components/brand/Logo";
import { Page } from "@/components/layout/Shell";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { ease, spring } from "@/design/tokens";
import { CreatorMark } from "@/components/marks";
import { Coin } from "@/components/marks/bound";

const S = streams.find((s) => s.id === "night-run")!;
const C = api.streams.creator(S.creatorId)!;

export default function Studio() {
  const { pathname } = useLocation();
  const tab = pathname.endsWith("/launch") ? "launch" : pathname.endsWith("/coin") ? "coin" : "overview";
  return (
    <Page className="pt-8">
      <section className="relative overflow-hidden rounded-[28px] border border-tally/20">
        <div className="absolute inset-0 opacity-40"><StreamVideo src={S.video} poster={S.poster} /></div>
        <div className="absolute inset-0 bg-gradient-to-r from-ink-0 via-ink-0/85 to-ink-0/40" />
        <div className="relative flex flex-wrap items-center gap-5 p-6 md:p-8">
          <CreatorMark name={C.name} hue={C.hue} size={64} live verified={C.verified} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2"><span className="text-micro uppercase text-fg-3">Creator Studio</span><LiveBadge label="ON AIR" /></div>
            <h1 className="mt-1 text-[30px] font-semibold tracking-[-0.03em]">{C.name}</h1>
            <div className="text-[13.5px] text-fg-2">{S.title} · {fmt(S.viewers)} watching · 3 live markets</div>
          </div>
          <div className="flex gap-2"><Link to={`/live/${S.id}`}><Button variant="glass" size="lg"><Icon name="eye" size={16} />View as viewer</Button></Link><Link to="/studio/launch"><Button variant="tally" size="lg"><Icon name="plus" size={16} />New market</Button></Link></div>
        </div>
      </section>
      <AnimatePresence mode="wait">
        <motion.div key={tab} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.3, ease: ease.out }} className="mt-8">
          {tab === "overview" ? <Overview /> : tab === "launch" ? <Launch /> : <CoinStudio />}
        </motion.div>
      </AnimatePresence>
    </Page>
  );
}

function Overview() {
  const weeks = [12, 19, 17, 28, 33, 31, 44, 52];
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[["Earnings · 30d", "238 SOL", "+38% vs last month", "yes"], ["Market volume", "18,420 SOL", "1% creator fee"], ["$NOVA holders", "6,412", "+211 today"], ["Resolution accuracy", "99.1%", "0 overturned disputes"]].map(([l, v, s, t]) => (
          <div key={l} className="surface rounded-[20px] p-5"><Stat label={l} value={v} sub={s} tone={t as "yes" | undefined} /></div>
        ))}
      </div>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        <div className="surface rounded-[24px] p-5 md:p-6">
          <div className="flex items-center justify-between gap-3"><h2 className="min-w-0 text-h3">Live markets on your stream</h2><Link to="/studio/launch"><Button size="sm"><Icon name="plus" size={14} />New</Button></Link></div>
          <div className="mt-3 divide-y divide-line-1">
            {[["Finishes the volcano noodles in 60s", "30s call", "2,380 SOL", 380], ["Tries all 8 stalls tonight", "Stream", "1,450 SOL", 240], ["Spice level 5 gets ordered", "Segment", "512 SOL", 120]].map(([q, k, v, e]) => (
              <div key={q as string} className="flex items-center gap-3 py-3.5">
                <LiveBadge className="shrink-0" />
                <div className="min-w-0 flex-1"><div className="truncate text-[14px] font-semibold">{q}</div><div className="text-[12px] text-fg-3">{k} · {v} traded · {e} USDC exposure</div></div>
                <Button size="sm" variant="ghost">End</Button>
              </div>
            ))}
          </div>
        </div>
        <div className="surface rounded-[24px] p-5 md:p-6">
          <div className="flex items-center justify-between"><h2 className="flex items-center gap-2 text-h3"><Icon name="proof" size={17} className="text-yes" />Fair-play bond</h2><Chip tone="yes">Healthy</Chip></div>
          <div className="num mt-3 text-[34px] font-semibold tracking-[-0.04em]">{fmt(C.bondUsdc)} <span className="text-[14px] text-fg-3">USDC</span></div>
          <Bar value={(C.exposureUsdc / C.exposureCap) * 100} className="mt-3 h-2" />
          <div className="num mt-1.5 flex justify-between text-[12px] text-fg-3"><span>exposure {C.exposureUsdc}</span><span>cap {C.exposureCap}</span></div>
          <p className="mt-3 text-[13px] leading-relaxed text-fg-3">Rig a moment and the bond is slashed to the pool. Bigger bond, bigger markets.</p>
          <Button variant="secondary" className="mt-4 w-full"><Icon name="plus" size={15} />Top up bond</Button>
        </div>
      </div>
      <div className="surface rounded-[24px] p-5 md:p-6">
        <div className="flex items-end justify-between"><div><h2 className="text-h3">Earnings</h2><p className="text-[13px] text-fg-3">Weekly, all sources</p></div><span className="num text-[13px] text-fg-2">238 SOL · 30d</span></div>
        <div className="mt-6 grid gap-8 md:grid-cols-[1.4fr_1fr]">
          <div className="flex h-44 items-end gap-2.5">
            {weeks.map((v, i) => (
              <div key={i} className="flex h-full flex-1 flex-col items-center justify-end gap-2">
                <motion.div initial={{ height: 0 }} animate={{ height: `${(v / 52) * 100}%` }} transition={{ ...spring.soft, delay: i * 0.05 }} className={cn("w-full rounded-[8px]", i === weeks.length - 1 ? "bg-tally shadow-[0_0_30px_-6px_rgba(255,79,26,.8)]" : "bg-white/[.09]")} />
                <span className="num text-[11px] text-fg-3">W{i + 1}</span>
              </div>
            ))}
          </div>
          <div className="space-y-2.5 text-[13.5px]">
            {[["Market creator fees", 92], ["$NOVA trading fees", 71], ["Perk sales", 48], ["Tips & challenges", 27]].map(([k, v]) => <div key={k as string} className="flex items-center gap-3"><span className="flex-1 text-fg-2">{k}</span><Bar value={((v as number) / 92) * 100} color="#ff4f1a" className="w-24" /><span className="num w-14 text-right">{v} SOL</span></div>)}
          </div>
        </div>
      </div>
    </div>
  );
}

const TEMPLATES = [
  { k: "call", l: "30-second call", icon: "call" as const }, { k: "seg", l: "Segment", icon: "clock" as const }, { k: "ou", l: "Over / under", icon: "sliders" as const }, { k: "h2h", l: "Head to head", icon: "versus" as const },
  { k: "chance", l: "Chance game", icon: "dice" as const }, { k: "perp", l: "Season perp", icon: "perps" as const }, { k: "chal", l: "Viewer challenge", icon: "streak" as const }, { k: "vote", l: "Holder vote", icon: "vote" as const },
];
function Launch() {
  const [t, setT] = useState("call");
  const [q, setQ] = useState("Does Nova finish the volcano noodles in 60s?");
  const [dur, setDur] = useState<"30s" | "5m" | "Segment" | "Stream">("30s");
  const [exp, setExp] = useState(150);
  const [live, setLive] = useState(false);
  const toast = useUI((s) => s.toast);
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_420px]">
      <div className="surface rounded-[24px] p-5 md:p-6">
        <Micro>1 · Pick a template</Micro>
        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
          {TEMPLATES.map((x) => (
            <button key={x.k} onClick={() => setT(x.k)} className={cn("relative flex flex-col items-start gap-3 rounded-[16px] border p-3.5 text-left text-[13.5px] font-semibold transition", t === x.k ? "border-tally/50 bg-tally-soft text-fg-1" : "border-line-1 text-fg-2 hover:border-line-2 hover:text-fg-1")}>
              <Icon name={x.icon} size={18} className={t === x.k ? "text-tally" : "text-fg-3"} />{x.l}
            </button>
          ))}
        </div>
        <Micro className="mt-7">2 · Write the question</Micro>
        <input value={q} onChange={(e) => setQ(e.target.value)} aria-label="Question" className="mt-3 h-14 w-full rounded-[14px] bg-white/[.04] px-4 text-[16px] font-medium outline-none ring-1 ring-line-1 focus:ring-white/25" />
        <p className="mt-2 text-[12px] text-fg-3">Make it a clear yes or no that a camera can see. The AI checks this before it goes live.</p>
        <Micro className="mt-7">3 · Settings</Micro>
        <Segmented className="mt-3" value={dur} onChange={setDur} options={[{ v: "30s", l: "30s" }, { v: "5m", l: "5 min" }, { v: "Segment", l: "Segment" }, { v: "Stream", l: "Stream" }]} />
        <div className="mt-4 flex flex-wrap gap-2"><Chip><Icon name="proof" size={12} />Resolved by AI + panel</Chip><Chip tone="warn">You can influence this — counts against your bond</Chip></div>
        <div className="mt-5 flex items-center justify-between text-[13px]"><span className="text-fg-3">Max exposure</span><span className="num font-semibold">{exp} USDC</span></div>
        <input aria-label="Max exposure" type="range" min={20} max={480} step={10} value={exp} onChange={(e) => setExp(+e.target.value)} className="rng mt-1" style={{ ["--p" as string]: `${((exp - 20) / 460) * 100}%`, ["--fill" as string]: "#ff4f1a" }} />
        <div className="mt-6"><HoldButton tone="tally" state={live ? "done" : "idle"} onConfirm={() => { setLive(true); toast({ title: "Market is on air", body: "Opened with liquidity from Quorum Sentinel", tone: "tally" }); setTimeout(() => setLive(false), 3500); }}><Icon name="live" size={18} />Hold to put it on air</HoldButton></div>
      </div>
      <div>
        <Micro>What viewers will see</Micro>
        <div className="surface mt-3 overflow-hidden rounded-[24px]">
          <div className="vid-shade relative aspect-video"><StreamVideo src={S.video} poster={S.poster} />
            <div className="absolute left-3 top-3 flex items-center gap-1.5 rounded-[8px] bg-black/55 px-2 py-1 backdrop-blur-md"><Lamp size={8} /><span className="text-[10px] font-bold tracking-[.16em]">ON AIR</span></div>
            <AnimatePresence mode="wait"><motion.div key={q + dur} initial={{ clipPath: "inset(0 100% 0 0 round 10px)" }} animate={{ clipPath: "inset(0 0% 0 0 round 10px)" }} transition={{ duration: 0.6, ease: ease.broadcast }} className="absolute bottom-3 left-3 right-3 flex overflow-hidden rounded-[10px]">
              <div className="flex flex-col justify-center bg-tally px-2.5 text-white"><span className="text-[8.5px] font-bold tracking-[.18em]">LIVE CALL</span><span className="num text-[17px] font-bold">{dur === "30s" ? "0:30" : dur === "5m" ? "5:00" : "LIVE"}</span></div>
              <div className="flex-1 bg-black/70 px-3 py-2 text-[13px] font-semibold leading-snug text-white backdrop-blur-xl">{q || "Your question"}</div>
            </motion.div></AnimatePresence>
          </div>
          <div className="p-4"><div className="text-[16px] font-semibold">{q || "Your question"}</div><div className="mt-3 flex h-1.5 gap-1"><span className="flex-1 rounded-full bg-yes" /><span className="flex-1 rounded-full bg-no" /></div><div className="mt-3 grid grid-cols-2 gap-2"><span className="num grid h-10 place-items-center rounded-[11px] bg-yes text-[14px] font-semibold text-ink-0">Yes 50¢</span><span className="num grid h-10 place-items-center rounded-[11px] bg-no text-[14px] font-semibold text-white">No 50¢</span></div></div>
        </div>
        <p className="mt-3 flex items-center gap-1.5 text-[12px] text-fg-3"><Icon name="spark" size={13} />Opens with liquidity from Quorum Sentinel, so viewers can call right away.</p>
      </div>
    </div>
  );
}

function CoinStudio() {
  const c = coins[0];
  const mode = useUI((s) => s.mode);
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
      <div className="surface rounded-[24px] p-5 md:p-6">
        <div className="flex items-center gap-3"><Coin sym={c.sym} size={52} ring /><div><div className="num text-[20px] font-semibold">${c.sym}</div><div className="text-[13px] text-fg-3">{Math.round((c.supply / c.maxSupply) * 100)}% to graduation · {fmt(c.holders)} holders</div></div></div>
        <div className="mt-5"><CurveChart supply={c.supply} max={c.maxSupply} hue={c.hue} fmtPrice={(p) => pxPer1K(p, mode)} /></div>
        <div className="mt-4 grid grid-cols-3 gap-4 border-t border-line-1 pt-4"><Stat label="Your fees · 30d" value="71 SOL" tone="yes" /><Stat label="Holder fund" value="41.2 SOL" /><Stat label="Graduation" value="254M left" /></div>
      </div>
      <div className="surface rounded-[24px] p-5 md:p-6">
        <h2 className="text-h3">Holder levels</h2><p className="mt-1 text-[13px] text-fg-3">Holders unlock these automatically. Drag to reorder in the full build.</p>
        <div className="mt-4 space-y-2">{c.perks.map((p) => <div key={p.name} className="flex items-center gap-3 rounded-[14px] border border-line-1 p-3"><span className="num w-14 text-[12px] text-fg-3">{p.hold >= 1000 ? `${p.hold / 1000}K` : p.hold}</span><span className="flex-1 text-[13.5px] font-semibold"><span className="mr-2 text-[10.5px] font-bold uppercase tracking-[.1em]" style={{ color: c.hue }}>{p.tier}</span>{p.name}</span><Button size="sm" variant="ghost">Edit</Button></div>)}</div>
        <Button variant="secondary" className="mt-3 w-full"><Icon name="plus" size={15} />Add a perk</Button>
      </div>
    </div>
  );
}
