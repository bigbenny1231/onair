import { useEffect, useRef, useState, type ReactNode } from "react";
import { useHotkeys } from "@/hooks";
import { motion } from "framer-motion";
import { api, callPayoutPreview, copy, onChain, realModeLine, money, streams, useLiveCall, useWallet, yesShare } from "@/data";
import type { Side } from "@/data/types";
import { useUI } from "@/state/ui";
import { Sheet } from "../ui/Sheet";
import { HoldButton } from "../ui/HoldButton";
import { Button, Chip } from "../ui";
import { CountdownRing } from "../broadcast";
import { cn } from "@/lib/cn";
import { getFreePoints } from "@/lib/freePoints";
import { spring } from "@/design/tokens";

const PRESETS = { play: [50, 100, 250, 500], real: [0.1, 0.25, 0.5, 1] } as const;

export function CallSheet() {
  const sheet = useUI((s) => s.sheet);
  const close = useUI((s) => s.close);
  const open = sheet?.k === "call";
  return <Sheet open={open} onClose={close} title="Confirm your call">{open && <Body streamId={sheet.streamId} initialSide={sheet.side} />}</Sheet>;
}

function Body({ streamId, initialSide }: { streamId: string; initialSide: Side }) {
  const mode = useUI((s) => s.mode);
  const { close, toast, quickAmount, setQuickAmount } = useUI();
  const call = useLiveCall(streamId);
  const w = useWallet();
  const [side, setSide] = useState<Side>(initialSide);
  const presets = PRESETS[mode];
  const [amt, setAmt] = useState<number>(mode === "play" ? quickAmount : 0.25);
  const [state, setState] = useState<"idle" | "pending" | "done">("idle");
  const [getting, setGetting] = useState(false);
  const s = streams.find((x) => x.id === streamId)!;
  const confirmRef = useRef<() => void>();
  // Solana mode: the first quick call's approval also funds a session budget and a key fee; say so before the hold (nothing in mock mode).
  const [note, setNote] = useState<string | undefined>();
  useEffect(() => { let live = true; const t = setTimeout(() => { void api.calls.approvalNote?.({ amount: amt, mode })?.then((n) => { if (live) setNote(n); }); }, 250); return () => { live = false; clearTimeout(t); }; }, [amt, mode, state]);
  useHotkeys({ enter: () => confirmRef.current?.() }, []);
  if (!call) return null;
  // Your stake joins the winning pool, so the payout is worked out with it inside; later calls before the lock dilute it further.
  const payNow = callPayoutPreview(amt, call.yesPool, call.noPool, side, mode);
  const mult = amt > 0 ? payNow / amt : 1;
  const yes = yesShare(call);
  const price = side === "YES" ? yes : 100 - yes;
  const insufficient = w.balance[mode] < amt;

  const confirm = async () => {
    setState("pending");
    try {
      const r = await api.calls.place({ callId: call.id, streamId, side, amount: amt, mode });
      if (mode === "play") setQuickAmount(amt);
      setState("done");
      toast({ title: `${side} locked in · ${money(amt, mode)}`, body: `tx ${r.tx.slice(0, 6)}…${r.tx.slice(-6)} · result when the call closes`, tone: side === "YES" ? "yes" : "no" });
      setTimeout(close, 520);
    } catch (e) { setState("idle"); toast({ title: "Couldn't place call", body: (e as Error).message, tone: "no" }); }
  };

  confirmRef.current = state === "idle" && !insufficient && call.status === "open" ? confirm : undefined;
  return (
    <div className="pt-1">
      <div className="flex items-start gap-4 pr-10">
        <CountdownRing call={call} size={56} stroke={4} />
        <div className="min-w-0">
          <div className="text-[12px] text-fg-3">{s.title} · {call.id}</div>
          <div className="mt-1 text-[19px] font-semibold leading-tight tracking-[-0.02em]">{call.question}</div>
        </div>
      </div>
      <div className="mt-6 grid grid-cols-2 gap-2 rounded-[18px] bg-white/[.04] p-1.5">
        {(["YES", "NO"] as Side[]).map((sd) => (
          <button key={sd} onClick={(e) => { setSide(sd); e.currentTarget.blur(); }} className={cn("relative h-12 rounded-[13px] text-[15px] font-semibold transition-colors", side === sd ? (sd === "YES" ? "text-ink-0" : "text-white") : "text-fg-3 hover:text-fg-2")}>
            {side === sd && <motion.span layoutId="side-pill" transition={spring.snappy} className={cn("absolute inset-0 rounded-[13px]", sd === "YES" ? "bg-yes" : "bg-no")} />}
            <span className="relative">{sd === "YES" ? "Yes" : "No"} <span className="num opacity-70">{(sd === "YES" ? yes : 100 - yes).toFixed(0)}¢</span></span>
          </button>
        ))}
      </div>
      <div className="mt-6 flex items-baseline justify-between"><span className="text-[13px] text-fg-3">Amount</span><span className="num text-[12px] text-fg-3">Balance {money(w.balance[mode], mode)}</span></div>
      <div className="num mt-1 text-[44px] font-semibold leading-none tracking-[-0.04em]">{mode === "play" ? amt : amt.toFixed(2)}<span className="ml-2 text-[20px] text-fg-3">{mode === "play" ? "pts" : "SOL"}</span></div>
      <div className="mt-4 grid grid-cols-4 gap-2">
        {presets.map((p) => <button key={p} onClick={(e) => { setAmt(p); e.currentTarget.blur(); }} className={cn("num h-10 rounded-[12px] text-[14px] font-semibold transition", amt === p ? "bg-fg-1 text-ink-0" : "bg-white/[.06] text-fg-2 hover:bg-white/[.1]")}>{p}</button>)}
      </div>
      <div className="mt-5 space-y-2.5 rounded-[16px] border border-line-1 bg-white/[.02] p-4 text-[14px]">
        <Row k="Price now" v={`${price.toFixed(0)}¢`} />
        <Row k="Pays if right" v={<span className="text-yes">{money(payNow, mode)}</span>} />
        <Row k="Multiplier" v={`${mult.toFixed(2)}×`} />
        <div className="text-[11.5px] leading-snug text-fg-3">Includes your own stake in the pool. Calls placed before the lock can lower it.</div>
        {note && <div className="text-[11.5px] leading-snug text-fg-3">{note}</div>}
        <Row k="Settles" v={copy.settles} />
      </div>
      <div className="mt-5">
        {/* On chain in Play, a short balance gets the free refill here: the header balance is hidden on phones. Real mode keeps the disabled hold. */}
        {insufficient && onChain && mode === "play" && w.freePoints !== false && call.status === "open" ? (
          <Button variant="primary" size="xl" className="w-full" disabled={getting} onClick={async () => { setGetting(true); try { await getFreePoints(toast); } finally { setGetting(false); } }}>
            {getting ? "Getting points…" : "Get 1,000 free points"}
          </Button>
        ) : (
          <HoldButton tone={side === "YES" ? "yes" : "no"} onConfirm={confirm} state={state} disabled={insufficient || call.status !== "open"}>
            {call.status !== "open" ? "Call is locked" : insufficient ? "Not enough balance" : `Hold to call ${side} · ${money(amt, mode)}`}
          </HoldButton>
        )}
        <div className="mt-3 flex items-center justify-center gap-2 text-[12px] text-fg-3">{mode === "play" ? <Chip tone="play">Play mode · free points</Chip> : <Chip tone="real">{realModeLine}</Chip>}{!insufficient && <span>Press Enter to confirm</span>}</div>
      </div>
    </div>
  );
}
const Row = ({ k, v }: { k: string; v: ReactNode }) => <div className="flex items-center justify-between"><span className="text-fg-3">{k}</span><span className="num font-semibold">{v}</span></div>;
