import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { Stream } from "@/data/types";
import { api, compact, useLiveCall, useOnAir, yesShare } from "@/data";
import { useOnScreen } from "@/hooks";
import { useUI } from "@/state/ui";
import { CountdownRing } from "../broadcast";
import { Glow, LiveBadge } from "../ui";
import { Icon } from "../icons";
import { CreatorMark } from "../marks";
import { cn } from "@/lib/cn";
import { motion } from "framer-motion";
import { spring } from "@/design/tokens";

/** Rail card: poster, live countdown, the question and one-tap Yes / No. */
export function CallCard({ s }: { s: Stream }) {
  const [box, seen] = useOnScreen<HTMLElement>();
  const call = useLiveCall(s.id, seen);
  const open = useUI((x) => x.open);
  const c = api.streams.creator(s.creatorId)!;
  const onAir = useOnAir(s);
  // A house room runs its calls only while someone is in the room, so the rail may have no call to show: after a short wait the card
  // says so and opens the room (which starts the next call) instead of staying a loading skeleton.
  const [idle, setIdle] = useState(false);
  useEffect(() => { if (call) { setIdle(false); return; } const t = setTimeout(() => setIdle(true), 4000); return () => clearTimeout(t); }, [call]);
  if (!call && !idle) return <div ref={box as never} className="skeleton h-[296px] w-[300px] shrink-0 rounded-[22px] md:w-[320px]" />;
  if (!call) return (
    <Glow className="flex min-h-[296px] w-[300px] shrink-0 flex-col overflow-hidden rounded-[22px] md:w-[320px]">
      <Link ref={box as never} to={`/live/${s.id}`} className="group relative z-[2] block h-[118px] shrink-0 overflow-hidden focus-visible:outline-none" aria-label={`Open ${s.title}`}>
        <img src={s.poster} alt="" loading="lazy" decoding="async" className="h-full w-full object-cover transition-transform duration-700 ease-out group-hover:scale-[1.05]" />
        <div className="absolute inset-0 bg-gradient-to-t from-ink-1 via-ink-1/30 to-transparent" />
        <div className="absolute left-3 top-3 flex items-center gap-1.5"><LiveBadge off={!onAir} /></div>
        <div className="absolute bottom-2.5 left-3 right-3 flex items-center gap-2"><CreatorMark name={c.name} hue={c.hue} size={22} /><span className="truncate text-[12.5px] font-semibold text-white/90">{s.title}</span></div>
      </Link>
      <div className="relative z-[2] flex flex-1 flex-col justify-between p-4 pt-3">
        <div className="text-[15px] font-semibold leading-snug text-fg-2">{s.kind === "house" ? "The next call opens when you join the room." : "No call open right now."}</div>
        <Link to={`/live/${s.id}`} className="press flex h-11 items-center justify-center gap-1.5 rounded-[12px] bg-white/[.06] text-[14px] font-semibold text-fg-1 ring-1 ring-line-2 hover:bg-white/[.1]"><Icon name="play" size={15} />Join the room</Link>
      </div>
    </Glow>
  );
  const yes = yesShare(call);
  const isOpen = call.status === "open";
  return (
    <Glow className="flex min-h-[296px] w-[300px] shrink-0 flex-col overflow-hidden rounded-[22px] md:w-[320px]">
      <Link ref={box as never} to={`/live/${s.id}`} className="group relative z-[2] block h-[118px] shrink-0 overflow-hidden focus-visible:outline-none" aria-label={`Open ${s.title}`}>
        <img src={s.poster} alt="" loading="lazy" decoding="async" className="h-full w-full object-cover transition-transform duration-700 ease-out group-hover:scale-[1.05]" />
        <div className="absolute inset-0 bg-gradient-to-t from-ink-1 via-ink-1/30 to-transparent" />
        <div className="absolute left-3 top-3 flex items-center gap-1.5"><LiveBadge off={!onAir} /><span className="num rounded-[6px] bg-black/55 px-1.5 py-[3px] text-[11px] font-semibold text-white/85 backdrop-blur-md">{compact(s.viewers)}</span></div>
        <div className="absolute bottom-2.5 left-3 right-3 flex items-center gap-2"><CreatorMark name={c.name} hue={c.hue} size={22} /><span className="truncate text-[12.5px] font-semibold text-white/90">{s.title}</span></div>
      </Link>
      <div className="relative z-[2] flex flex-1 flex-col p-4 pt-3">
        <div className="flex flex-1 items-start gap-3">
          <div className="min-w-0 flex-1 break-words text-[16.5px] font-semibold leading-[1.25] tracking-[-0.02em] text-balance">{call.question}</div>
          <CountdownRing call={call} size={46} stroke={3.5} />
        </div>
        <div className="mb-3 flex h-1 gap-0.5"><motion.span className="rounded-full bg-yes" animate={{ flexGrow: yes }} style={{ flexBasis: 0 }} transition={spring.smooth} /><motion.span className="rounded-full bg-no" animate={{ flexGrow: 100 - yes }} style={{ flexBasis: 0 }} transition={spring.smooth} /></div>
        <div className="grid grid-cols-2 gap-2">
          <button disabled={!isOpen} onClick={() => open({ k: "call", streamId: s.id, callId: call.id, side: "YES" })} className={cn("press num flex h-11 items-center justify-center gap-1.5 rounded-[12px] bg-yes-soft text-[14px] font-semibold text-yes ring-1 ring-yes/20 hover:bg-yes hover:text-ink-0 focus-visible:ring-2 focus-visible:ring-yes disabled:opacity-40")}><Icon name="yes" size={15} />Yes {yes.toFixed(0)}¢</button>
          <button disabled={!isOpen} onClick={() => open({ k: "call", streamId: s.id, callId: call.id, side: "NO" })} className="press num flex h-11 items-center justify-center gap-1.5 rounded-[12px] bg-no-soft text-[14px] font-semibold text-no ring-1 ring-no/20 hover:bg-no hover:text-white focus-visible:ring-2 focus-visible:ring-no disabled:opacity-40"><Icon name="no" size={15} />No {(100 - yes).toFixed(0)}¢</button>
        </div>
      </div>
    </Glow>
  );
}
