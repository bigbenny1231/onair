import { useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Icon } from "@/components/icons";
import { api, money, useRide, useWallet } from "@/data";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { spring } from "@/design/tokens";
import { Button, Chip, Stat } from "../ui";

/**
 * Ride (decisions 2 and 3): riders sit on the survive side of the stream's bust question. Every rung survived
 * multiplies the index by 1 + 0.98 × bust pool / survive pool; a bust takes riders to zero. Cash out between rungs.
 */
export function RidePanel({ streamId, dense }: { streamId: string; dense?: boolean }) {
  const r = useRide(streamId);
  const w = useWallet();
  const { mode, toast } = useUI();
  const presets = mode === "play" ? [50, 100, 250, 500] : [0.1, 0.25, 0.5, 1];
  const [amt, setAmt] = useState(presets[1]);
  const [busy, setBusy] = useState(false);
  if (!r) return null;
  const mine = w.positions.find((p) => p.kind === "ride" && p.rideId === r.id && p.status !== "won" && p.status !== "lost" && p.mode === mode);
  const boarding = r.phase === "boarding";
  const myIndex = mine ? r.index / mine.entry : 1;
  const bust = r.phase === "bust";
  const board = async () => {
    setBusy(true);
    try { await api.rides.join({ streamId, amount: amt, mode }); toast({ title: `Riding ${money(amt, mode)}`, body: "Survive the rung and the index steps up", tone: "yes" }); }
    catch (e) { toast({ title: (e as Error).message, tone: "no" }); }
    setBusy(false);
  };
  const cashOut = async () => {
    if (!mine) return; setBusy(true);
    try { const res = await api.rides.cashOut(mine.id); toast({ title: `Cashed out ${money(res.payout, mode)}`, body: `Rode ${res.rungs} rungs, ${res.index.toFixed(1)}x`, tone: "yes" }); }
    catch (e) { toast({ title: (e as Error).message, tone: "no" }); }
    setBusy(false);
  };
  return (
    <div className={cn("surface relative overflow-hidden rounded-xl", dense ? "p-4" : "p-5 md:p-6")}>
      <div className="pointer-events-none absolute -left-24 -top-24 h-64 w-64 rounded-full bg-yes/10 blur-3xl" />
      <div className="mb-4 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2"><Chip tone={bust ? "no" : "yes"}><Icon name="trendUp" size={13} />{bust ? "Bust" : "Ride"}</Chip><span className="num text-xs text-fg-3">rung {r.rung} · {r.riders} riding</span></div>
        <span className="text-xs font-medium text-fg-3">{boarding ? "Boarding" : bust ? "New Ride boards next call" : "Rung in play"}</span>
      </div>
      <h3 className={cn("font-semibold tracking-[-0.02em] text-balance", dense ? "text-[17px] leading-tight" : "text-[20px] leading-[1.15]")}>Ride the streak on “{r.question}”</h3>
      <p className="mt-1.5 text-[13px] leading-relaxed text-fg-3">You sit on the survive side. Each rung survived multiplies the index; a bust takes riders to zero.</p>
      <div className="mt-4 grid grid-cols-3 gap-4">
        <Stat label="Index" value={<motion.span key={r.index.toFixed(2)} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={spring.smooth} className={bust ? "text-no" : undefined}>{bust ? "0x" : `${r.index.toFixed(2)}x`}</motion.span>} />
        <Stat label="Next step" value={`${r.nextStep.toFixed(2)}x`} sub="at today's pools" />
        <Stat label={mine ? "Your ride" : "Rungs"} value={mine ? money(mine.size * myIndex, mode) : r.history.filter((h) => h.survived).length} tone={mine ? "yes" : undefined} />
      </div>
      <div className="mt-4 flex items-center gap-1" aria-label="Rungs">
        <AnimatePresence initial={false} mode="popLayout">{r.history.slice(-10).map((h) => <motion.span layout key={h.callId} initial={{ scale: 0 }} animate={{ scale: 1 }} transition={spring.snappy} className={cn("num grid h-5 min-w-7 place-items-center rounded-[5px] px-1 text-[9.5px] font-bold", h.survived ? "bg-yes-soft text-yes" : "bg-no-soft text-no")}>{h.survived ? `${h.step.toFixed(2)}` : "✕"}</motion.span>)}</AnimatePresence>
        {!r.history.length && <span className="text-[11.5px] text-fg-3">First rung</span>}
      </div>
      {mine ? (
        <Button variant="yes" size="lg" className="mt-4 w-full" disabled={!boarding || busy || mine.status !== "open"} onClick={cashOut}><Icon name="check" size={17} />{boarding ? `Cash out ${money(mine.size * myIndex, mode)}` : "Cash out opens between rungs"}</Button>
      ) : (
        <>
          <div className="mt-4 grid grid-cols-4 gap-2">{presets.map((p) => <button key={p} onClick={() => setAmt(p)} className={cn("num h-10 rounded-[12px] text-[14px] font-semibold", amt === p ? "bg-fg-1 text-ink-0" : "bg-white/[.06] text-fg-2")}>{p}</button>)}</div>
          <Button variant="primary" size="lg" className="mt-2 w-full" disabled={!boarding || busy || bust} onClick={board}><Icon name="trendUp" size={17} />{boarding ? `Ride ${money(amt, mode)}` : "Boards when calls open"}</Button>
        </>
      )}
    </div>
  );
}
