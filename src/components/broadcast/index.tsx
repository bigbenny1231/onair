import { useEffect, useState, type ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { Icon } from "@/components/icons";
import type { LiveCall } from "@/data/types";
import { compact, fmt } from "@/data";
import { useRemaining, useTween } from "@/hooks";
import { cn } from "@/lib/cn";
import { ease, spring } from "@/design/tokens";
import { Lamp } from "../brand/Logo";
import { Ticker } from "../ui/Ticker";
import { CALL_MS } from "@/data";

/* ---------------- ON AIR bug ---------------- */
export function OnAirBug({ viewers, segment, className }: { viewers: number; segment?: string; className?: string }) {
  const [v, setV] = useState(viewers);
  useEffect(() => { const i = setInterval(() => setV((x) => Math.max(100, x + Math.round((Math.random() - 0.45) * x * 0.004))), 2200); return () => clearInterval(i); }, []);
  return (
    <motion.div initial={{ opacity: 0, x: -12 }} animate={{ opacity: 1, x: 0 }} transition={{ ...spring.smooth, delay: 0.15 }} className={cn("flex items-center gap-1.5", className)}>
      <span className="flex h-7 items-center gap-2 rounded-[8px] bg-black/55 pl-2 pr-2.5 backdrop-blur-md ring-1 ring-white/10">
        <Lamp size={9} /><span className="text-[11px] font-bold tracking-[.16em] text-white">ON AIR</span>
      </span>
      <span className="num flex h-7 items-center gap-1.5 rounded-[8px] bg-black/45 px-2.5 text-[12px] font-semibold text-white/90 backdrop-blur-md ring-1 ring-white/10"><Icon name="eye" size={13} className="opacity-70" /><Ticker value={Math.round(v)} format={(n) => compact(n)} /></span>
      {segment && <span className="hidden h-7 items-center rounded-[8px] bg-black/45 px-2.5 text-[12px] font-medium text-white/80 backdrop-blur-md ring-1 ring-white/10 sm:flex">{segment}</span>}
    </motion.div>
  );
}

/* ---------------- Countdown ring (rAF-smooth) ---------------- */
export function CountdownRing({ closesAt, total = CALL_MS, size = 72, stroke = 5, label = true, status }: { closesAt: number; total?: number; size?: number; stroke?: number; label?: boolean; status?: LiveCall["status"] }) {
  const ms = useRemaining(closesAt);
  const r = (size - stroke) / 2, c = 2 * Math.PI * r;
  const p = Math.min(1, ms / total);
  const urgent = ms < 10_000 && ms > 0;
  const secs = Math.ceil(ms / 1000);
  const color = status && status !== "open" ? "rgba(255,255,255,.35)" : urgent ? "#ff4f1a" : "#f5f5f7";
  return (
    <div className="relative grid shrink-0 place-items-center" style={{ width: size, height: size }} role="timer" aria-label={`${secs} seconds left`}>
      <svg width={size} height={size} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="rgba(255,255,255,.1)" strokeWidth={stroke} />
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke={color} strokeWidth={stroke} strokeLinecap="round" strokeDasharray={c} strokeDashoffset={c * (1 - p)} style={{ filter: urgent ? "drop-shadow(0 0 6px rgba(255,79,26,.8))" : undefined, transition: "stroke .3s, stroke-dashoffset .25s linear" }} />
      </svg>
      {status === "resolving" && <svg width={size} height={size} className="absolute inset-0 animate-spin [animation-duration:1.1s]" aria-hidden><circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="#f5f5f7" strokeWidth={stroke} strokeLinecap="round" strokeDasharray={`${c * 0.18} ${c}`} /></svg>}
      {label && <span className={cn("num absolute text-center font-semibold leading-none", urgent && "text-tally")} style={{ fontSize: size * 0.27 }}>
        {status && status !== "open" ? <Icon name={status === "resolved" ? "check" : "lock"} size={Math.round(size * 0.34)} /> : `0:${String(secs).padStart(2, "0")}`}
      </span>}
    </div>
  );
}

/* ---------------- Split bar ---------------- */
export function SplitBar({ yes, className, thick, showLabels = true, outcome }: { yes: number; className?: string; thick?: boolean; showLabels?: boolean; outcome?: "YES" | "NO" }) {
  const y = useTween(yes, 0.5);
  const gy = outcome ? (outcome === "YES" ? 100 : 0) : yes;
  return (
    <div className={className}>
      {showLabels && <div className="mb-2 flex items-end justify-between">
        <span className="num text-[15px] font-semibold text-yes">YES {y.toFixed(1)}%</span>
        <span className="num text-[15px] font-semibold text-no">{(100 - y).toFixed(1)}% NO</span>
      </div>}
      <div className={cn("flex gap-1", thick ? "h-2.5" : "h-1.5")}>
        <motion.div className="rounded-full bg-yes shadow-[0_0_14px_-2px_rgba(35,229,161,.7)]" animate={{ flexGrow: gy, opacity: outcome === "NO" ? 0 : 1 }} transition={outcome ? { type: "spring", stiffness: 160, damping: 20 } : spring.smooth} style={{ flexBasis: 0 }} />
        <motion.div className="rounded-full bg-no shadow-[0_0_14px_-2px_rgba(255,63,107,.6)]" animate={{ flexGrow: 100 - gy, opacity: outcome === "YES" ? 0 : 1 }} transition={outcome ? { type: "spring", stiffness: 160, damping: 20 } : spring.smooth} style={{ flexBasis: 0 }} />
      </div>
    </div>
  );
}

/* ---------------- Live call graphic (TV-style, animates in/out per call) ---------------- */
export function LiveCallGraphic({ call, compactMode }: { call?: LiveCall; compactMode?: boolean }) {
  const reduce = useReducedMotion();
  if (!call) return null;
  const yes = (call.yesPool / (call.yesPool + call.noPool)) * 100;
  return (
    <AnimatePresence mode="wait">
      <motion.div key={call.id} className="pointer-events-none flex items-stretch overflow-hidden rounded-[12px] shadow-float"
        initial={reduce ? { opacity: 0 } : { clipPath: "inset(0 100% 0 0 round 12px)" }} animate={reduce ? { opacity: 1 } : { clipPath: "inset(0 0% 0 0 round 12px)" }}
        exit={reduce ? { opacity: 0 } : { clipPath: "inset(0 0 0 100% round 12px)", transition: { duration: 0.45, ease: ease.broadcast } }} transition={{ duration: 0.7, ease: ease.broadcast, delay: 0.1 }}>
        <div className={cn("flex shrink-0 flex-col justify-center px-3 transition-colors duration-500", call.status === "resolved" ? (call.outcome === "YES" ? "bg-yes text-ink-0" : "bg-no text-white") : call.status === "open" ? "bg-tally text-white" : "bg-ink-4 text-white")}>
          <span className="text-[9.5px] font-bold tracking-[.18em] opacity-90">{call.status === "open" ? "LIVE CALL" : call.status === "resolved" ? "RESULT" : call.status === "closed" ? "LOCKED" : "VERIFYING"}</span>
          <CallClock call={call} />
        </div>
        <div className="relative min-w-0 flex-1 bg-black/70 px-3.5 py-2.5 backdrop-blur-xl">
          <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.45, ...spring.smooth }} className={cn("font-semibold leading-snug text-white", compactMode ? "text-[13px]" : "text-[15px]")}>{call.question}</motion.div>
          {!compactMode && <div className="mt-1.5 flex items-center gap-3 text-[11.5px]"><span className="num font-semibold text-yes">YES {yes.toFixed(0)}%</span><span className="num font-semibold text-no">NO {(100 - yes).toFixed(0)}%</span><span className="num text-white/55">pool {compact((call.yesPool + call.noPool) * 100)} pts</span></div>}
          {call.status === "resolving" && <motion.div className="absolute inset-y-0 w-24 bg-gradient-to-r from-transparent via-white/15 to-transparent" animate={{ x: ["-30%", "520%"] }} transition={{ duration: 1.1, repeat: Infinity, ease: "linear" }} />}
          {call.status === "open" && <TimeRail call={call} />}
        </div>
      </motion.div>
    </AnimatePresence>
  );
}
function CallClock({ call }: { call: LiveCall }) {
  const ms = useRemaining(call.closesAt);
  if (call.status === "resolved") return <motion.span initial={{ scale: 1.8, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={spring.bouncy} className="flex items-center gap-1 text-[20px] font-extrabold tracking-tight"><Icon name="check" size={18} strokeWidth={3} />{call.outcome}</motion.span>;
  if (call.status !== "open") return <span className="flex items-center gap-1 text-[13px] font-bold"><Icon name="scan" size={15} className="animate-pulse" />{call.status === "closed" ? "0:00" : "AI + panel"}</span>;
  return <span className="num text-[22px] font-bold leading-none">0:{String(Math.ceil(ms / 1000)).padStart(2, "0")}</span>;
}
function TimeRail({ call }: { call: LiveCall }) {
  const ms = useRemaining(call.closesAt);
  return <span className="absolute bottom-0 left-0 h-[2px] bg-tally" style={{ width: `${(ms / CALL_MS) * 100}%`, transition: "width .25s linear" }} />;
}

/* ---------------- Lower third ---------------- */
export function LowerThird({ name, title, avatar, coin, verified }: { name: string; title: string; avatar: ReactNode; coin?: string; verified?: boolean }) {
  const [show, setShow] = useState(true);
  useEffect(() => { const t = setTimeout(() => setShow(false), 7000); const i = setInterval(() => { setShow(true); setTimeout(() => setShow(false), 6000); }, 30000); return () => { clearTimeout(t); clearInterval(i); }; }, []);
  return (
    <AnimatePresence>
      {show && (
        <motion.div className="pointer-events-none flex items-center" initial="hide" animate="show" exit="hide">
          <motion.div variants={{ hide: { scaleY: 0 }, show: { scaleY: 1 } }} transition={{ duration: 0.35, ease: ease.broadcast }} className="h-[52px] w-1.5 origin-bottom rounded-l-[4px] bg-tally" />
          <motion.div variants={{ hide: { clipPath: "inset(0 100% 0 0)" }, show: { clipPath: "inset(0 0% 0 0)" } }} transition={{ duration: 0.6, ease: ease.broadcast, delay: 0.15 }} className="flex h-[52px] items-center gap-3 rounded-r-[10px] bg-black/70 pl-3 pr-4 backdrop-blur-xl">
            {avatar}
            <div>
              <div className="flex items-center gap-1.5 text-[14px] font-semibold text-white">{name}{verified && <Icon name="proof" size={13} className="text-play" />}{coin && <span className="num rounded-[5px] bg-white/10 px-1.5 text-[10.5px] text-white/80">${coin}</span>}</div>
              <div className="text-[12px] text-white/60">{title}</div>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/* ---------------- Odds ticker (ESPN bottom-line) ---------------- */
export function OddsTicker({ items }: { items: { label: string; v: number; d: number }[] }) {
  const row = items.map((it, i) => (
    <span key={i} className="flex shrink-0 items-center gap-2 px-5 text-[12.5px]">
      <span className="text-fg-2">{it.label}</span><span className="num font-semibold text-fg-1">{it.v.toFixed(1)}¢</span>
      <span className={cn("num flex items-center gap-0.5 font-semibold", it.d >= 0 ? "text-yes" : "text-no")}>{it.d >= 0 ? <Icon name="trendUp" size={12} /> : <Icon name="trendDown" size={12} />}{Math.abs(it.d).toFixed(1)}</span>
      <span className="ml-4 h-1 w-1 rounded-full bg-white/20" />
    </span>
  ));
  return (
    <div className="relative flex h-10 items-stretch overflow-hidden border-y border-line-1 bg-ink-1/80 md:rounded-[12px] md:border">
      <div className="z-10 flex shrink-0 items-center gap-2 bg-tally px-3 text-[10.5px] font-bold tracking-[.16em] text-white">ODDS</div>
      <div className="mask-fade-x min-w-0 flex-1 overflow-hidden"><div className="flex h-full w-max animate-marquee items-center whitespace-nowrap">{row}{row}</div></div>
    </div>
  );
}

export const viewersLabel = (n: number) => `${fmt(n)} watching`;
