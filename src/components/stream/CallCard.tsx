import { Link } from "react-router-dom";
import type { Stream } from "@/data/types";
import { useLiveCall } from "@/data";
import { useUI } from "@/state/ui";
import { CountdownRing } from "../broadcast";
import { Glow } from "../ui";
import { StreamVideo } from "../media/StreamVideo";
import { cn } from "@/lib/cn";

/** Compact call card for rails: question + ring + one-tap YES/NO. */
export function CallCard({ s }: { s: Stream }) {
  const call = useLiveCall(s.id);
  const open = useUI((x) => x.open);
  if (!call) return <div className="skeleton h-[188px] w-[300px] shrink-0" />;
  const yes = (call.yesPool / (call.yesPool + call.noPool)) * 100;
  const isOpen = call.status === "open";
  return (
    <Glow className="flex w-[300px] shrink-0 snap-start flex-col rounded-[20px] p-4">
      <Link to={`/live/${s.id}`} className="relative z-[2] flex items-center gap-2.5">
        <span className="relative h-9 w-14 shrink-0 overflow-hidden rounded-[8px]"><StreamVideo src={s.video} poster={s.poster} play={false} /></span>
        <span className="min-w-0 truncate text-[12.5px] font-medium text-fg-3">{s.title}</span>
      </Link>
      <div className="relative z-[2] mt-3 flex flex-1 items-start gap-3">
        <div className="min-w-0 flex-1 text-[16px] font-semibold leading-snug tracking-[-0.015em]">{call.question}</div>
        <CountdownRing closesAt={call.closesAt} size={44} stroke={3.5} status={call.status} />
      </div>
      <div className="relative z-[2] mt-4 grid grid-cols-2 gap-2">
        <button disabled={!isOpen} onClick={() => open({ k: "call", streamId: s.id, callId: call.id, side: "YES" })} className={cn("num h-10 rounded-[11px] bg-yes-soft text-[13.5px] font-semibold text-yes ring-1 ring-yes/20 transition hover:bg-yes hover:text-ink-0 active:scale-[.97] disabled:opacity-40")}>Yes {yes.toFixed(0)}¢</button>
        <button disabled={!isOpen} onClick={() => open({ k: "call", streamId: s.id, callId: call.id, side: "NO" })} className="num h-10 rounded-[11px] bg-no-soft text-[13.5px] font-semibold text-no ring-1 ring-no/20 transition hover:bg-no hover:text-white active:scale-[.97] disabled:opacity-40">No {(100 - yes).toFixed(0)}¢</button>
      </div>
    </Glow>
  );
}
