import { useId, useRef, useState } from "react";
import { motion } from "framer-motion";
import { compact, curvePrice as demoCurve } from "@/data";

/**
 * Bonding-curve chart: full curve, filled sold region, the buyer's projected move, and a scrub tooltip
 * (mouse or touch) that reads price at any supply. Labels are HTML so they stay legible at phone widths.
 * `priceAt` is the coin's own curve (Solana mode: its DBC config, api.coins.curve); without it the shared demo curve is drawn.
 */
export function CurveChart({ supply, max, after, hue, fmtPrice, priceAt }: { supply: number; max: number; after?: number; hue: string; fmtPrice: (pricePerToken: number) => string; priceAt?: (s: number) => number }) {
  const curvePrice = priceAt ?? demoCurve;
  const id = useId().replace(/:/g, "");
  const W = 640, H = 240, P = 8, B = 20;
  const pm = curvePrice(max);
  const X = (s: number) => P + (s / max) * (W - P * 2);
  const Y = (p: number) => H - B - (p / pm) * (H - B - 28);
  const pts = (to: number) => Array.from({ length: 80 }, (_, i) => { const s = (i / 79) * to; return `${i ? "L" : "M"}${X(s).toFixed(1)} ${Y(curvePrice(s)).toFixed(1)}`; }).join("");
  const sold = pts(supply);
  const box = useRef<HTMLDivElement>(null);
  const [scrub, setScrub] = useState<number | null>(null);
  const onMove = (e: React.PointerEvent) => { const b = box.current!.getBoundingClientRect(); const f = Math.min(1, Math.max(0, (e.clientX - b.left) / b.width)); setScrub(f * max); };
  const pct = (s: number) => `${(X(s) / W) * 100}%`;
  const top = (s: number) => `${(Y(curvePrice(s)) / H) * 100}%`;
  return (
    <div ref={box} className="relative touch-pan-y select-none" onPointerMove={onMove} onPointerDown={onMove} onPointerLeave={() => setScrub(null)} onPointerUp={(e) => e.pointerType === "touch" && setScrub(null)}>
      <svg viewBox={`0 0 ${W} ${H}`} className="block h-auto w-full" role="img" aria-label={`Bonding curve: ${millions(supply)}M of ${millions(max)}M sold`}>
        <defs><linearGradient id={id} x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor={hue} stopOpacity=".42" /><stop offset="1" stopColor={hue} stopOpacity="0" /></linearGradient></defs>
        {[0.25, 0.5, 0.75].map((f) => <line key={f} x1={P} x2={W - P} y1={Y(pm * f)} y2={Y(pm * f)} stroke="rgba(255,255,255,.05)" />)}
        <path d={pts(max)} fill="none" stroke="rgba(255,255,255,.16)" strokeWidth="1.5" strokeDasharray="4 6" vectorEffect="non-scaling-stroke" />
        <motion.path d={`${sold} L${X(supply)} ${H - B} L${X(0)} ${H - B} Z`} fill={`url(#${id})`} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.8 }} />
        <motion.path d={sold} fill="none" stroke={hue} strokeWidth="3" strokeLinecap="round" vectorEffect="non-scaling-stroke" initial={{ pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ duration: 1.2, ease: [0.16, 1, 0.3, 1] }} />
        {after && after > supply && <motion.path d={`M${X(supply)} ${Y(curvePrice(supply))}L${X(after)} ${Y(curvePrice(after))}`} stroke="#fff" strokeWidth="2.5" strokeLinecap="round" vectorEffect="non-scaling-stroke" initial={{ pathLength: 0 }} animate={{ pathLength: 1 }} />}
        <line x1={X(max)} x2={X(max)} y1={18} y2={H - B} stroke="rgba(255,255,255,.18)" strokeDasharray="3 4" vectorEffect="non-scaling-stroke" />
        {scrub != null && <line x1={X(scrub)} x2={X(scrub)} y1={10} y2={H - B} stroke="rgba(255,255,255,.35)" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />}
      </svg>
      {/* HTML markers & labels (legible at any width) */}
      <span className="absolute h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-[3px] border-ink-0" style={{ left: pct(supply), top: top(supply), background: hue, boxShadow: `0 0 0 4px color-mix(in oklab, ${hue} 25%, transparent)` }} />
      {after && after > supply && <span className="absolute h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-[2.5px] border-white bg-ink-0" style={{ left: pct(after), top: top(after) }} />}
      {/* Sits up and to the right of the dot, so it never covers the marker or the "0" axis label (which lives below the SVG). Clamped to stay inside the plot. */}
      <span className="num pointer-events-none absolute whitespace-nowrap rounded-[6px] bg-ink-0/70 px-1.5 py-0.5 text-[12px] font-semibold text-fg-1" style={{ left: `min(calc(${pct(supply)} + 10px), calc(100% - 84px))`, top: supply / max > 0.6 ? `max(0px, calc(${top(supply)} + 10px))` : `max(0px, calc(${top(supply)} - 30px))` }}>{millions(supply)}M sold</span>
      <span className="absolute right-1 top-0 text-[11.5px] text-fg-3">Graduation · {millions(max)}M</span>
      <div className="mt-1 flex justify-between text-[11.5px] text-fg-3"><span>0</span><span>Supply →</span></div>
      {scrub != null && (
        <div className="pointer-events-none absolute z-10 -translate-x-1/2 rounded-[10px] border border-line-2 bg-ink-2/90 px-2.5 py-1.5 shadow-float backdrop-blur-md" style={{ left: `clamp(70px, ${pct(scrub)}, calc(100% - 70px))`, top: 4 }}>
          <div className="num whitespace-nowrap text-[13.5px] font-semibold">{fmtPrice(curvePrice(scrub))} <span className="text-fg-3">/ 1K</span></div>
          <div className="num text-[11px] text-fg-3">at {millions(scrub)}M supply</div>
        </div>
      )}
    </div>
  );
}

/** Millions of tokens as a label: whole millions, or two decimals under ten (a curve can graduate well below 1M). */
const millions = (m: number) => (m >= 10 ? compact(Math.round(m)) : m.toFixed(2).replace(/\.?0+$/, "") || "0");

/** Solana mode, when the coin's curve cannot be drawn from its config (pool not read): only what is known, the current price and supply. */
export function CurvePriceOnly({ price, supply, fmtPrice }: { price: number; supply?: number; fmtPrice: (pricePerToken: number) => string }) {
  return (
    <div className="grid place-items-center rounded-[16px] border border-dashed border-line-2 px-4 py-10 text-center">
      <div className="num text-[22px] font-semibold">{price > 0 ? <>{fmtPrice(price)} <span className="text-[13px] text-fg-3">/ 1K</span></> : "—"}</div>
      <div className="mt-1 text-[12.5px] text-fg-3">{supply !== undefined ? `${millions(supply)}M sold · ` : ""}the full curve shows once the pool's config is read</div>
    </div>
  );
}
