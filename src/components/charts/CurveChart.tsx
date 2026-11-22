import { useId } from "react";
import { motion } from "framer-motion";
import { curvePrice } from "@/data";

/** Bonding-curve chart: full curve, filled sold region, and the buyer's projected move. */
export function CurveChart({ supply, max, after, hue }: { supply: number; max: number; after?: number; hue: string }) {
  const id = useId();
  const W = 640, H = 240, P = 8;
  const pm = curvePrice(max);
  const X = (s: number) => P + (s / max) * (W - P * 2);
  const Y = (p: number) => H - 24 - (p / pm) * (H - 48);
  const pts = (to: number) => Array.from({ length: 80 }, (_, i) => { const s = (i / 79) * to; return `${i ? "L" : "M"}${X(s).toFixed(1)} ${Y(curvePrice(s)).toFixed(1)}`; }).join("");
  const sold = pts(supply);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" role="img" aria-label="Bonding curve">
      <defs><linearGradient id={id} x1="0" x2="0" y1="0" y2="1"><stop offset="0" stopColor={hue} stopOpacity=".4" /><stop offset="1" stopColor={hue} stopOpacity="0" /></linearGradient></defs>
      {[0.25, 0.5, 0.75].map((f) => <line key={f} x1={P} x2={W - P} y1={Y(pm * f)} y2={Y(pm * f)} stroke="rgba(255,255,255,.05)" />)}
      <path d={pts(max)} fill="none" stroke="rgba(255,255,255,.16)" strokeWidth="1.5" strokeDasharray="4 6" />
      <motion.path d={`${sold} L${X(supply)} ${H - 24} L${X(0)} ${H - 24} Z`} fill={`url(#${id})`} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.8 }} />
      <motion.path d={sold} fill="none" stroke={hue} strokeWidth="3" strokeLinecap="round" initial={{ pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ duration: 1.2, ease: [0.16, 1, 0.3, 1] }} />
      {after && after > supply && <motion.line x1={X(supply)} y1={Y(curvePrice(supply))} x2={X(after)} y2={Y(curvePrice(after))} stroke="#fff" strokeWidth="2.5" strokeLinecap="round" initial={{ pathLength: 0 }} animate={{ pathLength: 1 }} />}
      <circle cx={X(supply)} cy={Y(curvePrice(supply))} r="6" fill={hue} stroke="#060608" strokeWidth="3" />
      {after && after > supply && <circle cx={X(after)} cy={Y(curvePrice(after))} r="5" fill="#060608" stroke="#fff" strokeWidth="2.5" />}
      <line x1={X(max)} x2={X(max)} y1={18} y2={H - 24} stroke="rgba(255,255,255,.18)" strokeDasharray="3 4" />
      <text x={X(max) - 6} y={14} textAnchor="end" fill="rgba(255,255,255,.5)" fontSize="11" fontFamily="Geist Variable">Graduation · {max}M</text>
      <text x={X(supply)} y={Y(curvePrice(supply)) - 14} textAnchor="middle" fill="#fff" fontSize="12" fontWeight="600" fontFamily="Geist Mono Variable">{Math.round(supply)}M sold</text>
      <text x={P} y={H - 6} fill="rgba(255,255,255,.4)" fontSize="11" fontFamily="Geist Variable">0</text>
      <text x={W - P} y={H - 6} textAnchor="end" fill="rgba(255,255,255,.4)" fontSize="11" fontFamily="Geist Variable">Supply →</text>
    </svg>
  );
}
