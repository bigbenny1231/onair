/**
 * House channel renderers. House streams have no video: the browser draws them from the house tick feed
 * (in production the house runner's WebSocket). They fill their box the way StreamVideo does.
 */
import { useEffect, useRef } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { useCoaches, useHouseTicks } from "@/data";
import { readableTactics } from "@/data/coachText";
import type { BotballTick, ChessTick, ShowTick, StreamRenderer } from "@/data/types";
import { tokens, spring } from "@/design/tokens";
import { useInView } from "@/hooks";
import { cn } from "@/lib/cn";
import { Icon } from "@/components/icons";
import { Chip } from "@/components/ui";

const C = tokens.color;
const RED = C.tally.DEFAULT, BLUE = C.play.DEFAULT;

/** `bare`: drawn as a faint background (no scoreboard, names or card text), e.g. behind a page title. */
export function HouseScreen({ streamId, renderer, className, bare }: { streamId: string; renderer: StreamRenderer; className?: string; bare?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref, 0.05);
  const tick = useHouseTicks(inView ? streamId : undefined);
  return (
    <div ref={ref} className={cn("relative h-full w-full overflow-hidden bg-ink-1 [container-type:size]", className)}>
      {renderer === "botball" ? <Arena tick={tick?.kind === "botball" ? tick : undefined} bare={bare} /> : renderer === "chess" ? <Board tick={tick?.kind === "chess" ? tick : undefined} bare={bare} /> : <ShowCard tick={tick?.kind === "show" ? tick : undefined} bare={bare} />}
    </div>
  );
}

/* ---------------- Botball arena ---------------- */
function Arena({ tick, bare }: { tick?: BotballTick; bare?: boolean }) {
  const cv = useRef<HTMLCanvasElement>(null);
  const last = useRef<BotballTick>();
  if (tick) last.current = tick;
  useEffect(() => {
    const c = cv.current; if (!c) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const b = c.getBoundingClientRect(); const w = Math.max(1, b.width), h = Math.max(1, b.height);
    if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const g = c.getContext("2d"); if (!g) return;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    // pitch, inset so it reads as an arena inside the frame
    const pad = Math.min(w, h) * 0.07, px = pad, py = pad * 1.1, pw = w - pad * 2, ph = h - pad * 2.2;
    const grad = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, Math.max(w, h) * 0.7);
    grad.addColorStop(0, C.ink[3]); grad.addColorStop(1, C.ink[0]);
    g.fillStyle = grad; g.fillRect(0, 0, w, h);
    g.strokeStyle = C.line[3]; g.lineWidth = 1.5;
    rr(g, px, py, pw, ph, 14); g.stroke();
    g.beginPath(); g.moveTo(px + pw / 2, py); g.lineTo(px + pw / 2, py + ph); g.stroke();
    g.beginPath(); g.arc(px + pw / 2, py + ph / 2, ph * 0.16, 0, Math.PI * 2); g.stroke();
    // goals
    const gy = py + ph * 0.36, gh = ph * 0.28;
    g.fillStyle = `${RED}33`; g.fillRect(px + pw - 3, gy, 6, gh);
    g.fillStyle = `${BLUE}33`; g.fillRect(px - 3, gy, 6, gh);
    g.strokeStyle = BLUE; g.lineWidth = 3; g.beginPath(); g.moveTo(px, gy); g.lineTo(px, gy + gh); g.stroke();
    g.strokeStyle = RED; g.beginPath(); g.moveTo(px + pw, gy); g.lineTo(px + pw, gy + gh); g.stroke();
    const t = last.current; if (!t) return;
    const X = (x: number) => px + x * pw, Y = (y: number) => py + y * ph;
    const cs = Math.max(10, Math.min(pw, ph) * 0.055);
    for (const car of t.cars) {
      g.save(); g.translate(X(car.x), Y(car.y)); g.rotate(car.a);
      g.shadowColor = car.team === "red" ? RED : BLUE; g.shadowBlur = 14;
      g.fillStyle = car.team === "red" ? RED : BLUE; rr(g, -cs * 0.75, -cs * 0.45, cs * 1.5, cs * 0.9, cs * 0.22); g.fill();
      g.shadowBlur = 0; g.fillStyle = "rgba(255,255,255,.8)"; g.fillRect(cs * 0.35, -cs * 0.3, cs * 0.18, cs * 0.6);
      g.restore();
    }
    g.save(); g.shadowColor = "#fff"; g.shadowBlur = 18; g.fillStyle = C.fg[1];
    g.beginPath(); g.arc(X(t.ball[0]), Y(t.ball[1]), Math.max(4, cs * 0.32), 0, Math.PI * 2); g.fill(); g.restore();
  });
  const t = last.current;
  return (
    <>
      <canvas ref={cv} className="absolute inset-0 h-full w-full" aria-label="Botball arena" />
      {!bare && <div className="absolute left-1/2 top-[max(3%,44px)] flex -translate-x-1/2 items-center overflow-hidden rounded-[10px] bg-black/60 text-[13px] font-bold backdrop-blur-md ring-1 ring-white/10">
        <span className="px-2.5 py-1" style={{ color: RED }}>EMBER</span>
        <span className="num bg-white/[.06] px-2.5 py-1 text-white">{t ? `${t.score.red} – ${t.score.blue}` : "0 – 0"}</span>
        <span className="px-2.5 py-1" style={{ color: BLUE }}>TIDE</span>
      </div>}
    </>
  );
}
function rr(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
}

/* ---------------- Engine Room board ---------------- */
const GLYPH: Record<string, string> = { k: "♚", q: "♛", r: "♜", b: "♝", n: "♞", p: "♟" };
function Board({ tick, bare }: { tick?: ChessTick; bare?: boolean }) {
  const board = tick?.board ?? [];
  const ev = Math.max(-900, Math.min(900, tick?.evalCp ?? 20));
  const whiteShare = 50 + (ev / 900) * 45;
  return (
    <div className="absolute inset-0 flex items-center justify-center gap-[3%] bg-[radial-gradient(70%_80%_at_50%_45%,#17171e,#060608)] p-[5%] pt-[max(5%,40px)]">
      <div className="relative h-full max-h-full w-[2.2%] min-w-[6px] overflow-hidden rounded-full bg-ink-5" aria-label="Engine evaluation">
        <motion.div className="absolute inset-x-0 bottom-0 bg-fg-1" animate={{ height: `${whiteShare}%` }} transition={spring.smooth} />
      </div>
      <div className="flex h-full flex-col justify-center gap-[2%]">
        {!bare && <Player name={tick?.black ?? "Stockfish, depth 12"} dark illegal={tick?.illegal.black ?? 0} />}
        <div className="grid aspect-square h-[78%] grid-cols-8 overflow-hidden rounded-[10px] ring-1 ring-white/10">
          {Array.from({ length: 64 }, (_, i) => {
            const p = board[i] ?? ""; const light = (Math.floor(i / 8) + i) % 2 === 0;
            const hit = tick?.lastMove?.includes(i);
            return (
              <div key={i} className={cn("relative grid place-items-center", light ? "bg-ink-5" : "bg-ink-3")}>
                {hit && <span className="absolute inset-0 bg-tally/25" />}
                {p && <span className={cn("relative select-none leading-none", p === p.toUpperCase() ? "text-fg-1 drop-shadow-[0_1px_0_rgba(0,0,0,.6)]" : "text-ink-0 [text-shadow:0_0_1px_#a6a6b2,0_0_1px_#a6a6b2]")} style={{ fontSize: "min(4.2vw, 4.2vh, 30px)" }}>{GLYPH[p.toLowerCase()]}</span>}
              </div>
            );
          })}
        </div>
        {!bare && <Player name={tick?.white ?? "Claude Haiku 5.5"} illegal={tick?.illegal.white ?? 0} move={tick?.moveNo} />}
      </div>
    </div>
  );
}
function Player({ name, dark, illegal, move }: { name: string; dark?: boolean; illegal: number; move?: number }) {
  return (
    <div className="flex items-center gap-2 text-[12px] font-semibold text-white/85">
      <span className={cn("h-2.5 w-2.5 rounded-full ring-1 ring-white/30", dark ? "bg-ink-0" : "bg-fg-1")} />
      <span className="truncate">{name}</span>
      {illegal > 0 && <span className="num rounded-full bg-warn/15 px-1.5 text-[10.5px] text-warn">{illegal} illegal</span>}
      {move != null && <span className="num ml-auto text-white/50">move {Math.floor(move / 2) + 1}</span>}
    </div>
  );
}

/* ---------------- Higher or Lower card ---------------- */
function ShowCard({ tick, bare }: { tick?: ShowTick; bare?: boolean }) {
  const prompt = tick?.prompt || "Next card coming up";
  return (
    <div className="absolute inset-0 grid place-items-center bg-[radial-gradient(70%_80%_at_50%_40%,#ffc43d22,transparent_70%),#060608] p-[6%] pt-[max(6%,40px)]">
      {!bare && <AnimatePresence mode="wait">
        <motion.div key={prompt} initial={{ rotateY: -90, opacity: 0 }} animate={{ rotateY: 0, opacity: 1 }} exit={{ rotateY: 90, opacity: 0 }} transition={spring.smooth} style={{ perspective: 800 }}
          className="glass-strong relative w-full max-w-[460px] rounded-[clamp(12px,8cqh,22px)] p-[min(5%,6cqh)] text-center shadow-float">
          <div className="flex items-center justify-between text-[clamp(9px,4.4cqh,11px)] font-bold uppercase tracking-[.16em] text-real"><span>Higher or Lower</span><span className="num flex items-center gap-1 text-white/70"><Icon name="streak" size={12} />chain {tick?.chain ?? 0}</span></div>
          <div className="mt-[min(12px,3cqh)] text-[clamp(11px,min(2.2vw,7cqh),20px)] font-semibold leading-snug text-white">{prompt}</div>
          {tick?.value && <div className="num mt-[min(8px,2cqh)] text-[clamp(18px,min(5vw,13cqh),48px)] font-bold leading-none tracking-[-0.03em] text-real">{tick.value}</div>}
          <div className="mt-[min(12px,3cqh)] h-[clamp(18px,10cqh,32px)]">
            {tick?.revealed ? <motion.span initial={{ scale: 1.6, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={spring.bouncy} className={cn("inline-flex rounded-[10px] px-3 py-1 text-[15px] font-extrabold", tick.revealed === "YES" ? "bg-yes-soft text-yes" : "bg-no-soft text-no")}>{tick.revealed}</motion.span>
              : <span className="text-[clamp(10px,4.6cqh,12px)] text-white/50">Answer sealed before air</span>}
          </div>
        </motion.div>
      </AnimatePresence>}
    </div>
  );
}

/* ---------------- coach cards strip ---------------- */
export function CoachStrip({ streamId, className }: { streamId: string; className?: string }) {
  const cards = useCoaches(streamId);
  if (!cards.length) return null;
  return (
    <div className={cn("grid grid-cols-2 gap-2", className)}>
      {cards.map((c) => (
        <AnimatePresence key={c.team} mode="wait">
          <motion.div key={c.card} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={spring.smooth} className="flex items-center gap-2.5 rounded-[14px] border border-line-1 bg-white/[.02] p-2.5">
            <span className="grid h-8 w-8 shrink-0 place-items-center rounded-[10px] text-ink-0" style={{ background: c.team === "red" ? RED : BLUE }}><Icon name="agent" size={15} /></span>
            <div className="min-w-0"><div className="truncate text-[11px] font-semibold text-fg-3">{c.coach}</div><div className="line-clamp-2 text-[13px] font-semibold leading-snug">{readableTactics(c.card)}</div><div className="line-clamp-2 text-[11px] leading-snug text-fg-3">{readableTactics(c.reason)}</div></div>
          </motion.div>
        </AnimatePresence>
      ))}
    </div>
  );
}

/** "House stream, run by Onair" */
export function HouseBadge({ className }: { className?: string }) {
  return <Chip tone="real" className={className}><Icon name="tv" size={12} />House stream, run by Onair</Chip>;
}
