import { motion, AnimatePresence } from "framer-motion";
import { Icon } from "@/components/icons";
import type { LiveCall, Side } from "@/data/types";
import { compact, money, multiplier, useWallet } from "@/data";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { CountdownRing, SplitBar } from "../broadcast";
import { Button, Chip, Kbd } from "../ui";
import { spring } from "@/design/tokens";
import { useHotkeys } from "@/hooks";

/** The heart of the product: one live call, two buttons. */
export function CallPanel({ call, streamId, hotkeys = true, dense }: { call?: LiveCall; streamId: string; hotkeys?: boolean; dense?: boolean }) {
  const open = useUI((s) => s.open);
  const mode = useUI((s) => s.mode);
  const w = useWallet();
  const mine = call ? w.positions.find((p) => p.callId === call.id && p.kind === "call") : undefined;
  const pick = (side: Side) => { if (call && call.status === "open" && !mine) open({ k: "call", streamId, callId: call.id, side }); };
  useHotkeys(hotkeys ? { y: () => pick("YES"), n: () => pick("NO") } : {}, [call?.id, call?.status, mine?.id, hotkeys]);
  if (!call) return <div className="skeleton h-[260px] rounded-xl" />;
  const yes = (call.yesPool / (call.yesPool + call.noPool)) * 100;
  const isOpen = call.status === "open";
  return (
    <div className={cn("surface relative overflow-hidden rounded-xl", dense ? "p-4" : "p-5 md:p-6")}>
      <div className="pointer-events-none absolute -right-24 -top-24 h-64 w-64 rounded-full bg-tally/10 blur-3xl" />
      <div className="mb-4 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2"><Chip tone="tally"><span className="live-dot h-1.5 w-1.5 rounded-full bg-tally" />Live call</Chip><span className="num text-xs text-fg-3">{call.id}</span></div>
        <button onClick={() => open({ k: "proof", callId: call.id, streamId })} className="flex items-center gap-1.5 text-xs font-medium text-fg-3 transition hover:text-fg-1"><Icon name="proof" size={14} />Verified by Proof of Moment</button>
      </div>
      <div className="flex items-center gap-4 md:gap-5">
        <CountdownRing closesAt={call.closesAt} size={dense ? 60 : 76} status={call.status} />
        <h3 className={cn("min-w-0 flex-1 font-semibold tracking-[-0.02em] text-balance", dense ? "text-[18px] leading-tight" : "text-[21px] leading-[1.15] md:text-[24px]")}>{call.question}</h3>
      </div>
      <SplitBar yes={yes} thick className="mt-5" />
      <div className="mt-1.5 flex justify-between text-[11.5px] text-fg-3"><span className="num">{compact(call.yesPool * 100)} pts</span><span className="num">pool {compact((call.yesPool + call.noPool) * 100)} pts</span><span className="num">{compact(call.noPool * 100)} pts</span></div>

      <AnimatePresence mode="wait" initial={false}>
        {mine ? (
          <motion.div key="mine" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={spring.smooth}
            className={cn("mt-5 flex items-center justify-between rounded-[16px] border px-4 py-3.5", mine.side === "YES" ? "border-yes/30 bg-yes-soft" : "border-no/30 bg-no-soft")}>
            <div>
              <div className="text-[13px] text-fg-2">Your call</div>
              <div className={cn("text-[17px] font-semibold", mine.side === "YES" ? "text-yes" : "text-no")}>{mine.side} · {money(mine.size, mine.mode)}</div>
            </div>
            <div className="text-right">
              <div className="text-[13px] text-fg-2">{mine.status === "pending" ? "Confirming…" : isOpen ? "Pays if right" : call.status === "resolved" ? "Settled" : "Locked · verifying"}</div>
              <div className="num text-[17px] font-semibold">{money(mine.size * multiplier(call, mine.side as Side), mine.mode)}</div>
            </div>
          </motion.div>
        ) : (
          <motion.div key="btns" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="mt-5 grid grid-cols-2 gap-2.5">
            <Button variant="yes" size="xl" disabled={!isOpen} onClick={() => pick("YES")} className="shadow-yes">
              Yes <span className="num opacity-70">{yes.toFixed(0)}¢</span>{!dense && <Kbd className="ml-1 hidden border-ink-0/20 bg-ink-0/10 text-ink-0/70 md:inline-grid">Y</Kbd>}
            </Button>
            <Button variant="no" size="xl" disabled={!isOpen} onClick={() => pick("NO")} className="shadow-no">
              No <span className="num opacity-70">{(100 - yes).toFixed(0)}¢</span>{!dense && <Kbd className="ml-1 hidden border-white/25 bg-white/10 text-white/75 md:inline-grid">N</Kbd>}
            </Button>
          </motion.div>
        )}
      </AnimatePresence>
      {!dense && <div className="mt-4 flex items-center justify-between">
        <div className="flex items-center gap-1" aria-label="Last 10 results">{call.history.map((h, i) => <span key={i} className={cn("grid h-5 w-5 place-items-center rounded-[5px] text-[9.5px] font-bold", h === "YES" ? "bg-yes-soft text-yes" : "bg-no-soft text-no")}>{h[0]}</span>)}</div>
        <span className="flex items-center gap-1 text-[11.5px] text-fg-3"><Icon name="info" size={12} />{isOpen ? `Payout fixed at close · ${mode === "play" ? "free points" : "SOL"}` : "Next call in a few seconds"}</span>
      </div>}
    </div>
  );
}
