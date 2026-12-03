import { useEffect, useRef, useState, type ReactNode } from "react";
import { useHotkeys } from "@/hooks";
import { motion } from "framer-motion";
import { api, callPayoutPreview, copy, onChain, realModeLine, money, streams, useLiveCall, useWallet, yesShare } from "@/data";
import type { LiveCall, Mode, Side } from "@/data/types";
import { useUI } from "@/state/ui";
import { Sheet } from "../ui/Sheet";
import { HoldButton } from "../ui/HoldButton";
import { Button, Chip } from "../ui";
import { CountdownRing } from "../broadcast";
import { cn } from "@/lib/cn";
import { getFreePoints } from "@/lib/freePoints";
import { spring } from "@/design/tokens";

const PRESETS = { play: [25, 50, 100, 200], real: [0.1, 0.25, 0.5, 1] } as const;
/** The most one call takes in the sheet (the house wallet cap is below this; the program has the last word). */
const CAP = { play: 1000, real: 5 } as const;
const floorTo = (v: number, mode: Mode) => (mode === "play" ? Math.floor(v) : Math.floor(v * 100) / 100);

export function CallSheet() {
  const sheet = useUI((s) => s.sheet);
  const close = useUI((s) => s.close);
  const open = sheet?.k === "call";
  // handleOnly: a finger held on the Hold button must never be taken for a drag of the drawer (that cancelled the hold).
  return <Sheet open={open} onClose={close} title="Confirm your call" handleOnly>{open && <Body streamId={sheet.streamId} callId={sheet.callId} initialSide={sheet.side} />}</Sheet>;
}

function Body({ streamId, callId, initialSide }: { streamId: string; callId: string; initialSide: Side }) {
  const mode = useUI((s) => s.mode);
  const { close, toast, quickAmount, setQuickAmount } = useUI();
  const live = useLiveCall(streamId);
  const w = useWallet();
  // The call this sheet was opened on stays the one it places: when the house window rolls under the finger, the sheet says so instead of staking on a different question.
  const [pinned, setPinned] = useState(callId);
  const seen = useRef<LiveCall>();
  if (live && live.id === pinned) seen.current = live;
  const rolled = !!live && live.id !== pinned;
  const call = rolled ? seen.current ?? live : live;
  const [side, setSide] = useState<Side>(initialSide);
  const presets = PRESETS[mode];
  const [amt, setAmt] = useState<number>(mode === "play" ? quickAmount : 0.25);
  const [state, setState] = useState<"idle" | "pending" | "done">("idle");
  const [getting, setGetting] = useState(false);
  const s = streams.find((x) => x.id === streamId)!;
  const confirmRef = useRef<() => void>();
  // Never more than the balance or the cap; a stored quick amount from an older session is clamped the same way.
  const maxAmt = Math.max(0, floorTo(Math.min(w.balance[mode], CAP[mode]), mode));
  const amount = maxAmt > 0 ? Math.min(amt, maxAmt) : amt;
  // Solana mode: the first quick call's approval also funds a session budget and a key fee; say so before the hold (nothing in mock mode).
  const [note, setNote] = useState<string | undefined>();
  useEffect(() => { let alive = true; const t = setTimeout(() => { void api.calls.approvalNote?.({ amount, mode })?.then((n) => { if (alive) setNote(n); }); }, 250); return () => { alive = false; clearTimeout(t); }; }, [amount, mode, state]);
  useHotkeys({ enter: () => confirmRef.current?.() }, []);
  if (!call || !live) return null;
  // Your stake joins the winning pool, so the payout is worked out with it inside; later calls before the lock dilute it further.
  const payNow = callPayoutPreview(amount, call.yesPool, call.noPool, side, mode);
  const mult = amount > 0 ? payNow / amount : 1;
  const yes = yesShare(call);
  const price = side === "YES" ? yes : 100 - yes;
  const insufficient = w.balance[mode] < amount || amount <= 0;
  const canRefill = onChain && mode === "play" && w.freePoints !== false;
  const feeLow = canRefill && w.feeSol !== undefined && w.feeSol < 0.01;
  const placeable = !rolled && call.status === "open";

  const confirm = async () => {
    setState("pending");
    try {
      const r = await api.calls.place({ callId: pinned, streamId, side, amount, mode });
      if (mode === "play") setQuickAmount(amount);
      setState("done");
      toast({ title: `${side} locked in · ${money(amount, mode)}`, body: `tx ${r.tx.slice(0, 6)}…${r.tx.slice(-6)} · result when the call closes`, tone: side === "YES" ? "yes" : "no" });
      setTimeout(close, 520);
    } catch (e) {
      setState("idle");
      const m = (e as Error).message;
      // A send whose result could not be read may have landed: the position is kept pending, so say check, not retry.
      if ((e as { code?: string }).code === "NotConfirmed") { toast({ title: "Not confirmed yet", body: m, tone: "tally" }); setTimeout(close, 300); }
      else toast({ title: "Couldn't place call", body: m, tone: "no" });
    }
  };
  const getPoints = async () => { setGetting(true); try { await getFreePoints(toast); } finally { setGetting(false); } };

  confirmRef.current = state === "idle" && !insufficient && placeable && !feeLow ? confirm : undefined;
  return (
    <div className="pt-1">
      <div className="flex items-start gap-3 pr-10">
        <CountdownRing call={call} size={48} stroke={4} />
        <div className="min-w-0">
          <div className="text-[12px] text-fg-3">{s.title} · {call.id}</div>
          <div className="mt-0.5 text-[18px] font-semibold leading-tight tracking-[-0.02em]">{call.question}</div>
        </div>
      </div>
      {rolled && (
        <div role="status" className="mt-3 rounded-[14px] border border-line-1 bg-white/[.05] p-3 text-[13px]">
          <div className="font-semibold">That call closed.</div>
          <div className="mt-0.5 text-fg-2">Next call: {live.question}</div>
          {live.status === "open" && <Button variant="primary" size="md" className="mt-2 w-full" onClick={() => { setPinned(live.id); setState("idle"); }}>Call the next one</Button>}
        </div>
      )}
      <div className="mt-4 grid grid-cols-2 gap-2 rounded-[18px] bg-white/[.04] p-1.5">
        {(["YES", "NO"] as Side[]).map((sd) => (
          <button key={sd} onClick={(e) => { setSide(sd); e.currentTarget.blur(); }} className={cn("relative h-11 rounded-[13px] text-[15px] font-semibold transition-colors", side === sd ? (sd === "YES" ? "text-ink-0" : "text-white") : "text-fg-3 hover:text-fg-2")}>
            {side === sd && <motion.span layoutId="side-pill" transition={spring.snappy} className={cn("absolute inset-0 rounded-[13px]", sd === "YES" ? "bg-yes" : "bg-no")} />}
            <span className="relative">{sd === "YES" ? "Yes" : "No"} <span className="num opacity-70">{(sd === "YES" ? yes : 100 - yes).toFixed(0)}¢</span></span>
          </button>
        ))}
      </div>
      <div className="mt-4 flex items-baseline justify-between"><span className="text-[13px] text-fg-3">Amount</span><span className="num text-[12px] text-fg-3">Balance {money(w.balance[mode], mode)}</span></div>
      <div className="num mt-1 text-[38px] font-semibold leading-none tracking-[-0.04em]">{mode === "play" ? amount : amount.toFixed(2)}<span className="ml-2 text-[18px] text-fg-3">{mode === "play" ? "pts" : "SOL"}</span></div>
      <div className="mt-3 grid grid-cols-5 gap-2">
        {presets.map((p) => <button key={p} disabled={maxAmt > 0 && p > maxAmt} onClick={(e) => { setAmt(p); e.currentTarget.blur(); }} className={cn("num h-10 rounded-[12px] text-[14px] font-semibold transition disabled:opacity-30", amount === p ? "bg-fg-1 text-ink-0" : "bg-white/[.06] text-fg-2 hover:bg-white/[.1]")}>{p}</button>)}
        <button disabled={maxAmt <= 0} onClick={(e) => { setAmt(maxAmt); e.currentTarget.blur(); }} className={cn("h-10 rounded-[12px] text-[13px] font-semibold transition disabled:opacity-30", maxAmt > 0 && amount === maxAmt && !presets.some((p) => p === maxAmt) ? "bg-fg-1 text-ink-0" : "bg-white/[.06] text-fg-2 hover:bg-white/[.1]")}>Max</button>
      </div>
      <div className="mt-4 space-y-2 rounded-[16px] border border-line-1 bg-white/[.02] p-3.5 text-[14px]">
        <Row k="Price now" v={`${price.toFixed(0)}¢`} />
        <Row k="Pays if right" v={<span className="text-yes">{money(payNow, mode)}</span>} />
        <Row k="Multiplier" v={`${mult.toFixed(2)}×`} />
        <div className="text-[11.5px] leading-snug text-fg-3">Includes your own stake in the pool. Calls placed before the lock can lower it.</div>
        {note && <div className="text-[11.5px] leading-snug text-fg-3">{note}</div>}
        <Row k="Settles" v={copy.settles} />
      </div>
      {/* The footer sticks to the bottom of the sheet, so Hold is on screen on a 667 px phone; data-vaul-no-drag keeps the drawer from taking the press. */}
      <div data-vaul-no-drag className="sticky bottom-[calc(-20px-var(--safe-b))] z-10 -mx-5 mt-4 border-t border-line-1 bg-ink-1/95 px-5 pb-[calc(14px+var(--safe-b))] pt-3 backdrop-blur-xl">
        {!placeable ? (
          <HoldButton tone={side === "YES" ? "yes" : "no"} onConfirm={confirm} state={state} disabled>{rolled ? "That call closed" : "Call is locked"}</HoldButton>
        ) : feeLow ? (
          <>
            <Button variant="primary" size="xl" className="w-full" disabled={getting} onClick={getPoints}>{getting ? "Getting fee SOL…" : "Get fee SOL"}</Button>
            <div className="mt-2 text-center text-[12px] text-fg-3">Calls need a little devnet SOL for the network fee. This tops it up.</div>
          </>
        ) : insufficient && canRefill ? (
          <>
            <Button variant="primary" size="xl" className="w-full" disabled={getting} onClick={getPoints}>{getting ? "Getting points…" : "Get 1,000 free points"}</Button>
            <div className="mt-2 text-center text-[12px] text-fg-3">If you already took today's, the next 1,000 come tomorrow. Winning calls add to your balance.</div>
          </>
        ) : (
          <>
            <HoldButton tone={side === "YES" ? "yes" : "no"} onConfirm={confirm} state={state} disabled={insufficient}>
              {insufficient ? "Not enough balance" : `Hold to call ${side} · ${money(amount, mode)}`}
            </HoldButton>
            {insufficient && onChain && <div className="mt-2 text-center text-[12px] text-fg-3">{mode === "play" ? "This wallet can't claim free points. Switch to a Play wallet, or to Real with funds." : "Add SOL to this wallet, or switch to Play mode for free points."}</div>}
          </>
        )}
        <div className="mt-2 flex items-center justify-center gap-2 text-[12px] text-fg-3">{mode === "play" ? <Chip tone="play">Play mode · free points</Chip> : <Chip tone="real">{realModeLine}</Chip>}{!insufficient && <span className="hidden sm:inline">Press Enter to confirm</span>}</div>
      </div>
    </div>
  );
}
const Row = ({ k, v }: { k: string; v: ReactNode }) => <div className="flex items-center justify-between"><span className="text-fg-3">{k}</span><span className="num font-semibold">{v}</span></div>;
