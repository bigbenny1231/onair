import { motion, AnimatePresence, useReducedMotion } from "framer-motion";
import { Icon } from "@/components/icons";
import type { LiveCall, Side } from "@/data/types";
import { useHouseWatch, useCatalogVersion, compact, copy, money, multiplier, onChain, realFunds, streams, toUnit, useHouseOnline, useWallet, yesShare } from "@/data";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { CountdownRing, SplitBar } from "../broadcast";
import { Button, Chip, Kbd } from "../ui";
import { Ticker } from "../ui/Ticker";
import { spring } from "@/design/tokens";
import { useHotkeys } from "@/hooks";
import { pausedNote } from "@/lib/channel";
import { refundNote, refundedResult, shownResult } from "@/lib/callResult";

/** The heart of the product: one live call, two buttons. */
export function CallPanel({ call, streamId, hotkeys = true, dense }: { call?: LiveCall; streamId: string; hotkeys?: boolean; dense?: boolean }) {
  useCatalogVersion();
  const open = useUI((s) => s.open);
  const mode = useUI((s) => s.mode);
  const w = useWallet();
  const mine = call ? w.positions.find((p) => p.callId === call.id && p.kind === "call") : undefined;
  // A house channel is decided by its live feed: with the feed offline there is nothing real to call on.
  const feedUp = useHouseOnline(streams.find((x) => x.id === streamId)?.kind === "house" ? streamId : undefined);
  const pick = (side: Side) => { if (call && call.status === "open" && !mine && feedUp) open({ k: "call", streamId, callId: call.id, side }); };
  useHotkeys(hotkeys ? { y: () => pick("YES"), n: () => pick("NO") } : {}, [call?.id, call?.status, mine?.id, hotkeys, feedUp]);
  const stream = streams.find((x) => x.id === streamId);
  const houseNote = useHouseWatch(stream?.kind === "house" ? streamId : undefined);
  const paused = pausedNote(stream?.voidGateUntil);
  if (!call) {
    if (!onChain) return <div className="skeleton h-[260px] rounded-xl" />;
    return (
      <div className="surface rounded-xl p-5 md:p-6" data-testid="no-call">
        <div className="flex items-center gap-2 text-[14px] font-semibold"><Icon name={paused ? "lock" : "info"} size={15} className="text-fg-2" />{paused ?? houseNote ?? (stream?.kind === "house" ? "Waiting for viewers, starting soon" : "No call is open yet")}</div>
        <p className="mt-1 text-[12.5px] text-fg-3">{paused ? "Too many calls ended without a result, so this channel rests. It opens again on its own." : stream?.kind === "house" ? "This channel runs its calls while someone is watching. The next one opens in a moment." : "The next call opens when the creator starts one."}</p>
      </div>
    );
  }
  const yes = yesShare(call);
  const ptsOnly = !onChain || mode === "play"; // the demo always showed points
  const pool = (v: number) => (ptsOnly ? `${compact(toUnit(v, "play"))} pts` : `${v.toFixed(2)} SOL`);
  const isOpen = call.status === "open";
  // Voided only because nobody called it: the round still had a result, shown as such, with the refund said plainly.
  const refunded = refundedResult(call);
  const landed = call.status === "resolved" ? shownResult(call) : undefined;
  return (
    <div className={cn("surface relative overflow-hidden rounded-xl", dense ? "p-4" : "p-5 md:p-6")}>
      <div className="pointer-events-none absolute -right-24 -top-24 h-64 w-64 rounded-full bg-tally/10 blur-3xl" />
      <div className="mb-4 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">{isOpen ? <Chip tone="tally"><span className="live-dot h-1.5 w-1.5 rounded-full bg-tally" />Live call</Chip> : <Chip>{call.status === "resolved" ? (refunded ? (call.voidReason === "no_winners" ? "Refunded" : "No calls") : call.voided ? "Void" : "Settled") : call.status === "closed" ? "Locked" : call.status === "watch" ? "Watching" : "Verifying"}</Chip>}<span className="num text-xs text-fg-3">{call.id}</span></div>
        <button onClick={() => open({ k: "proof", callId: call.id, streamId })} className="flex items-center gap-1.5 text-xs font-medium text-fg-3 transition hover:text-fg-1"><Icon name="proof" size={14} /><span className="hidden sm:inline">{onChain ? "Proof of Moment" : "Verified by Proof of Moment"}</span><span className="sm:hidden">Proof</span></button>
      </div>
      <div className="flex items-center gap-4 md:gap-5">
        <CountdownRing call={call} size={dense ? 60 : 76} />
        <h3 className={cn("min-w-0 flex-1 font-semibold tracking-[-0.02em] text-balance", dense ? "text-[18px] leading-tight" : "text-[21px] leading-[1.15] md:text-[24px]")}>{call.question}</h3>
      </div>
      <SplitBar yes={yes} thick className="mt-5" outcome={landed} />
      <div className="mt-1.5 flex justify-between text-[11.5px] text-fg-3"><span className="num">{pool(call.yesPool)}</span><span>pool <Ticker value={+toUnit(call.yesPool + call.noPool, ptsOnly ? "play" : mode).toFixed(ptsOnly ? 0 : 3)} format={(v) => (ptsOnly ? `${compact(v)} pts` : `${v.toFixed(2)} SOL`)} /></span><span className="num">{pool(call.noPool)}</span></div>

      <AnimatePresence mode="wait" initial={false}>
        {mine ? (
          <motion.div key="mine" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={spring.smooth}
            className={cn("mt-5 flex items-center justify-between rounded-[16px] border px-4 py-3.5", mine.side === "YES" ? "border-yes/30 bg-yes-soft" : "border-no/30 bg-no-soft")}>
            <div>
              <div className="text-[13px] text-fg-2">Your call</div>
              <div className={cn("flex items-center gap-1.5 text-[17px] font-semibold", mine.side === "YES" ? "text-yes" : "text-no")}><Icon name={mine.side === "YES" ? "yes" : "no"} size={17} />{mine.side} · {money(mine.size, mine.mode)}</div>
            </div>
            <div className="text-right">
              <div className="text-[13px] text-fg-2">{mine.status === "pending" ? "Confirming…" : isOpen ? "Pays if right" : call.status === "resolved" ? (call.voided ? "Refunded" : call.outcome === mine.side ? "You called it" : "Settled") : call.status === "watch" ? "Watching · 30 s" : "Locked · verifying"}</div>
              <div className="num text-[17px] font-semibold">{money(mine.size * multiplier(call, mine.side as Side), mine.mode)}</div>
            </div>
          </motion.div>
        ) : isOpen && !feedUp ? (
          <motion.div key="offline" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="mt-5 rounded-[16px] border border-line-1 bg-white/[.025] px-4 py-3.5">
            <div className="flex items-center gap-2 text-[13px] font-semibold"><Icon name="lock" size={15} className="text-fg-2" />House feed offline</div>
            <p className="mt-1 text-[12.5px] text-fg-3">Calls on this channel are closed until the live feed is back.</p>
          </motion.div>
        ) : isOpen ? (
          <motion.div key="btns" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="mt-5 grid grid-cols-2 gap-2.5">
            <Button variant="yes" size="xl" onClick={() => pick("YES")} className="shadow-yes">
              <Icon name="yes" size={19} />Yes <span className="num opacity-70">{yes.toFixed(0)}¢</span>{!dense && <Kbd className="ml-1 hidden border-ink-0/20 bg-ink-0/10 text-ink-0/70 md:inline-grid">Y</Kbd>}
            </Button>
            <Button variant="no" size="xl" onClick={() => pick("NO")} className="shadow-no">
              <Icon name="no" size={19} />No <span className="num opacity-70">{(100 - yes).toFixed(0)}¢</span>{!dense && <Kbd className="ml-1 hidden border-white/25 bg-white/10 text-white/75 md:inline-grid">N</Kbd>}
            </Button>
          </motion.div>
        ) : (
          <motion.div key="verify" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="mt-5"><Verifier status={call.status} /></motion.div>
        )}
      </AnimatePresence>
      <ResolveStamp call={call} mine={mine?.side as Side | undefined} />
      {!dense && <div className="mt-4 flex items-center justify-between">
        <div className="flex items-center gap-1" aria-label="Last 10 results"><AnimatePresence initial={false} mode="popLayout">{call.history.map((h, i) => <motion.span layout key={`${call.id}-${call.history.length - i}`} initial={{ scale: 0, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0, opacity: 0 }} transition={spring.snappy} className={cn("grid h-5 w-5 place-items-center rounded-[5px] text-[9.5px] font-bold", h === "YES" ? "bg-yes-soft text-yes" : "bg-no-soft text-no")}>{h[0]}</motion.span>)}</AnimatePresence></div>
        <span className="flex items-center gap-1 text-[11.5px] text-fg-3"><Icon name="info" size={12} />{isOpen ? `Payout set at lock · ${mode === "play" ? "free points" : realFunds}` : call.status === "watch" ? "Calls locked · the window decides" : paused ?? "Next call in a few seconds"}</span>
      </div>}
    </div>
  );
}

/** Locked → 30-second watch → verifying: the steps light up in sequence. */
function Verifier({ status }: { status: LiveCall["status"] }) {
  const steps = [["lock", "Calls locked"], ["eye", "30 s window"], ["proof", "Proof"]] as const;
  const active = status === "closed" ? 0 : status === "watch" ? 1 : 2;
  return (
    <div className="relative overflow-hidden rounded-[16px] border border-line-1 bg-white/[.025] px-4 py-3.5">
      <div className="flex items-center justify-between text-[13px]"><span className="flex items-center gap-2 font-semibold"><Icon name="lock" size={15} className="text-fg-2" />{status === "closed" ? "Locked" : status === "watch" ? "Watching the next 30 seconds" : "Verifying the moment"}</span><span className="num text-[11.5px] text-fg-3">Proof of Moment</span></div>
      <div className="mt-3 grid grid-cols-3 gap-2">
        {steps.map(([ic, l], i) => (
          <div key={l} className="flex items-center gap-1.5 text-[12px]">
            <motion.span className="grid h-6 w-6 place-items-center rounded-full" initial={false}
              animate={{ backgroundColor: i < active ? "rgba(35,229,161,.16)" : i === active ? "rgba(255,255,255,.12)" : "rgba(255,255,255,.05)", color: i < active ? "#23e5a1" : i === active ? "#f5f5f7" : "#6c6c78" }}
              transition={{ duration: 0.3 }}><Icon name={ic} size={13} /></motion.span>
            <span className="truncate text-fg-2">{l}</span>
          </div>
        ))}
      </div>
      {(status === "resolving" || status === "watch") && <motion.div aria-hidden className="absolute inset-y-0 w-1/3 bg-gradient-to-r from-transparent via-white/[.06] to-transparent" animate={{ x: ["-100%", "320%"] }} transition={{ duration: 1.2, repeat: Infinity, ease: "linear" }} />}
    </div>
  );
}

/** Resolution choreography: outcome stamps in over the panel, light sweeps, then it hands off to the next call. */
function ResolveStamp({ call, mine }: { call: LiveCall; mine?: Side }) {
  const reduce = useReducedMotion();
  const side = shownResult(call);
  // A true void (operator, stale, no reveal, a VOID verdict) has no side to show: it says so and that every stake went back.
  const show = call.status === "resolved" && (!!side || !!call.voided);
  const refunded = refundedResult(call);
  const yes = side === "YES";
  if (call.voided && !refunded) return <AnimatePresence>{show && <motion.div key={call.id} className="pointer-events-none absolute inset-0 z-10 grid place-items-center rounded-[inherit] bg-ink-1/85 backdrop-blur-[6px]" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}><div className="text-center"><div className="text-micro uppercase tracking-[.3em] text-fg-2">Void · {call.id}</div><div className="mt-2 text-[15px] font-semibold text-fg-1">Every stake refunded in full</div></div></motion.div>}</AnimatePresence>;
  return (
    <AnimatePresence>
      {show && (
        <motion.div key={call.id} data-testid="resolve-stamp" className="pointer-events-none absolute inset-0 z-10 grid place-items-center overflow-hidden rounded-[inherit]" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, transition: { duration: 0.35 } }}>
          <motion.div className="absolute inset-0 backdrop-blur-[6px]" style={{ background: `radial-gradient(80% 90% at 50% 50%, ${yes ? `rgba(35,229,161,${refunded ? ".12" : ".22"})` : `rgba(255,63,107,${refunded ? ".12" : ".22"})`}, rgba(11,11,15,.82) 70%)` }} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.25 }} />
          {!reduce && !refunded && <motion.div aria-hidden className="absolute inset-y-0 w-1/2 bg-gradient-to-r from-transparent via-white/25 to-transparent" initial={{ x: "-120%" }} animate={{ x: "260%" }} transition={{ duration: 0.9, ease: [0.7, 0, 0.2, 1], delay: 0.1 }} />}
          <div className="relative text-center">
            <motion.div className="text-micro uppercase tracking-[.3em] text-fg-2" initial={reduce ? false : { opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.25 }}>Result · {call.id}</motion.div>
            <motion.div className={cn("display mt-1 text-[clamp(64px,10vw,112px)] font-[750] leading-[.9] tracking-[-0.06em]", yes ? "text-yes" : "text-no", refunded && "opacity-80")} style={{ textShadow: refunded ? "none" : yes ? "0 0 60px rgba(35,229,161,.55)" : "0 0 60px rgba(255,63,107,.55)" }}
              initial={reduce ? false : { scale: refunded ? 1.3 : 1.9, opacity: 0, filter: "blur(14px)" }} animate={{ scale: 1, opacity: 1, filter: "blur(0px)" }} transition={{ type: "spring", stiffness: 380, damping: 20, delay: 0.05 }}>{side}</motion.div>
            {refunded ? (
              <motion.div data-testid="refund-note" className="mt-2 flex items-center justify-center gap-1.5 text-[13px] font-semibold text-fg-2" initial={reduce ? false : { opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.45 }}>
                <Icon name="replay" size={14} className="text-fg-3" />{refundNote(call)}
              </motion.div>
            ) : (
              <motion.div className="mt-2 flex items-center justify-center gap-1.5 text-[13px] font-semibold text-fg-1" initial={reduce ? false : { opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.45 }}>
                <Icon name="proof" size={14} className="text-yes" />{mine ? (mine === side ? "You called it" : "Not this time · next call in a moment") : copy.resultLine}
              </motion.div>
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
