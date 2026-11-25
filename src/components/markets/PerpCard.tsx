import { Link } from "react-router-dom";
import { motion } from "framer-motion";
import type { Perp } from "@/data/types";
import { useMark } from "@/data";
import { Glow, Sparkline } from "@/components/ui";
import { Ticker } from "@/components/ui/Ticker";
import { Icon } from "@/components/icons";
import { cn } from "@/lib/cn";

/** Odds-perp card. Shares layoutIds with the perp detail header for the morph. */
export function PerpCard({ p }: { p: Perp }) {
  const mark = useMark(p.sym, p.mark);
  const up = p.change24h >= 0;
  return (
    <Link to={`/markets/${p.sym}`} data-perp={p.sym} className="group block rounded-[20px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tally">
      <Glow className="lift rounded-[20px] p-4">
        <div className="relative z-[2]">
          <div className="flex items-center justify-between">
            <motion.span layoutId={`perp-sym-${p.sym}`} className="num flex items-center gap-1.5 text-[12px] font-semibold text-fg-3"><Icon name="perps" size={13} className="text-play" />{p.sym}</motion.span>
            <span className={cn("num flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[11.5px] font-semibold", up ? "bg-yes-soft text-yes" : "bg-no-soft text-no")}><Icon name={up ? "arrowUp" : "arrowDown"} size={11} />{Math.abs(p.change24h).toFixed(1)}</span>
          </div>
          <div className="mt-3 flex items-end justify-between gap-3">
            <motion.span layoutId={`perp-mark-${p.sym}`} className="text-[30px] font-semibold leading-none tracking-[-0.04em]"><Ticker value={mark} format={(v) => `${v.toFixed(1)}¢`} flash /></motion.span>
            <div className="w-24"><Sparkline data={p.series.slice(-120).map((x) => x.value)} color={up ? "#23e5a1" : "#ff3f6b"} height={34} /></div>
          </div>
          <div className="mt-2.5 line-clamp-2 text-[13px] leading-snug text-fg-2">{p.title}</div>
        </div>
      </Glow>
    </Link>
  );
}
