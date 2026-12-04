import { useState } from "react";
import { Link } from "react-router-dom";
import { motion } from "framer-motion";
import { Icon } from "@/components/icons";
import type { Stream } from "@/data/types";
import { api, compact, useLiveCall, useOnAir, yesShare } from "@/data";
import { StreamVideo } from "../media/StreamVideo";
import { LiveBadge } from "../ui";
import { CountdownRing, phaseLine } from "../broadcast";
import { useOnScreen, useIsMobile } from "@/hooks";
import { cn } from "@/lib/cn";
import { spring } from "@/design/tokens";
import { CreatorMark } from "@/components/marks";

/** Stream tile: hover to preview (desktop), shared-element morph into the stream room. */
export function StreamTile({ s, size = "md", className }: { s: Stream; size?: "md" | "lg"; className?: string }) {
  const [hover, setHover] = useState(false);
  const mobile = useIsMobile();
  const [box, seen] = useOnScreen<HTMLAnchorElement>();
  const call = useLiveCall(s.id, seen);
  const c = api.streams.creator(s.creatorId)!;
  const onAir = useOnAir(s);
  const yes = call ? yesShare(call) : 50;
  return (
    <Link ref={box} to={`/live/${s.id}`} className={cn("group block focus-visible:outline-none", className)} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)} onFocus={() => setHover(true)} onBlur={() => setHover(false)}>
      <motion.div layoutId={`media-${s.id}`} transition={spring.layout} className="vid-shade relative aspect-video overflow-hidden rounded-[18px] bg-ink-2 ring-1 ring-white/[.06] transition-shadow duration-300 group-hover:ring-white/20 group-focus-visible:ring-2 group-focus-visible:ring-tally">
        <motion.div className="h-full w-full" animate={{ scale: hover ? 1.04 : 1 }} transition={{ duration: 0.8, ease: [0.16, 1, 0.3, 1] }}>
          <StreamVideo src={s.video} poster={s.poster} play={mobile ? true : hover} />
        </motion.div>
        <div className="absolute left-3 top-3 z-10 flex items-center gap-1.5"><LiveBadge off={!onAir} /><span className="num flex h-[22px] items-center gap-1 rounded-[6px] bg-black/55 px-1.5 text-[11.5px] font-semibold text-white/90 backdrop-blur-md"><Icon name="eye" size={12} />{compact(s.viewers)}</span></div>
        {call && call.status === "open" && <CallStrip call={call} yes={yes} ring={size === "lg" ? 38 : 32} className="absolute inset-x-3 bottom-3 z-10 hidden bg-black/55 backdrop-blur-xl ring-white/10 md:flex" />}
        {call && call.status !== "open" && <div className="absolute bottom-3 left-3 z-10 rounded-[8px] bg-black/55 px-2 py-1 text-[11.5px] font-semibold text-white/80 backdrop-blur-md">{phaseLine(call)}</div>}
      </motion.div>
      {/* phones: the call sits under the picture so it never covers the stream */}
      {call && call.status === "open" && <CallStrip call={call} yes={yes} ring={32} clamp className="mt-2 flex bg-white/[.04] ring-line-1 md:hidden" />}
      <div className="mt-3 flex gap-3">
        <CreatorMark name={c.name} hue={c.hue} size={36} live={onAir} verified={c.verified} />
        <div className="min-w-0">
          <div className="line-clamp-2 text-[15px] font-semibold leading-tight tracking-[-0.01em] text-fg-1">{s.title}</div>
          <div className="mt-0.5 truncate text-[13px] text-fg-3">{c.name} · {s.category}{s.coin ? <> · <span className="num text-fg-2">${s.coin}</span></> : null} · {s.markets} markets</div>
        </div>
      </div>
    </Link>
  );
}

function CallStrip({ call, yes, ring, clamp, className }: { call: NonNullable<ReturnType<typeof useLiveCall>>; yes: number; ring: number; clamp?: boolean; className?: string }) {
  return (
    <div className={cn("items-center gap-2.5 rounded-[12px] p-2 pr-3 ring-1", className)}>
      <CountdownRing call={call} size={ring} stroke={3} label={false} />
      <div className="min-w-0 flex-1"><div className={cn("text-[12.5px] font-semibold text-white", clamp ? "line-clamp-2 leading-snug" : "truncate")}>{call.question}</div>
        <div className="mt-1 flex h-1 gap-0.5"><motion.span className="rounded-full bg-yes" animate={{ flexGrow: yes }} style={{ flexBasis: 0 }} transition={spring.smooth} /><motion.span className="rounded-full bg-no" animate={{ flexGrow: 100 - yes }} style={{ flexBasis: 0 }} transition={spring.smooth} /></div></div>
      <span className="num text-[12px] font-bold text-yes">{yes.toFixed(0)}%</span>
    </div>
  );
}
