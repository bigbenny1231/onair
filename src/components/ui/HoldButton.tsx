import { useEffect, useRef, useState, type ReactNode } from "react";
import { motion, useAnimationControls, useReducedMotion } from "framer-motion";
import { Icon } from "@/components/icons";
import { cn } from "@/lib/cn";
import { haptic } from "@/hooks";
import { copy } from "@/data/source";

/**
 * Hold-to-confirm. Press and hold ~650ms; the fill sweeps across, haptics tick, then it commits.
 * Keyboard and assistive tech: Enter/Space confirms immediately (no hold required).
 */
export function HoldButton({ onConfirm, children, tone = "yes", disabled, className, ms = 650, state = "idle" }: { onConfirm: () => void; children: ReactNode; tone?: "yes" | "no" | "tally" | "primary"; disabled?: boolean; className?: string; ms?: number; state?: "idle" | "pending" | "done" }) {
  const ctl = useAnimationControls();
  const [holding, setHolding] = useState(false);
  const timer = useRef<number>();
  const reduce = useReducedMotion();
  const stateRef = useRef(state);
  stateRef.current = state;
  const bg = { yes: "bg-yes text-ink-0", no: "bg-no text-white", tally: "bg-tally text-white", primary: "bg-fg-1 text-ink-0" }[tone];
  const base = { yes: "bg-yes/25 text-yes", no: "bg-no/25 text-no", tally: "bg-tally/25 text-tally", primary: "bg-white/15 text-fg-1" }[tone];

  const start = () => {
    if (disabled || state !== "idle") return;
    setHolding(true); haptic(10);
    ctl.start({ scaleX: 1, transition: { duration: (reduce ? 0.2 : ms / 1000), ease: [0.4, 0, 0.6, 1] } });
    timer.current = window.setTimeout(() => { haptic([12, 40, 24]); setHolding(false); onConfirm();
      // If the parent never moves to pending/done, sweep the fill back so the label stays readable.
      window.setTimeout(() => { if (stateRef.current === "idle") ctl.start({ scaleX: 0, transition: { duration: 0.3 } }); }, 450);
    }, reduce ? 200 : ms);
  };
  const cancel = () => { if (!holding) return; setHolding(false); window.clearTimeout(timer.current); ctl.start({ scaleX: 0, transition: { duration: 0.25 } }); };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => { if (state === "idle") ctl.set({ scaleX: 0 }); else ctl.set({ scaleX: 1 }); }, [state, ctl]);

  return (
    <motion.button type="button" disabled={disabled}
      onPointerDown={start} onPointerUp={cancel} onPointerLeave={cancel} onPointerCancel={cancel}
      onKeyDown={(e) => { if ((e.key === "Enter" || e.key === " ") && state === "idle") { e.preventDefault(); e.stopPropagation(); onConfirm(); } }}
      animate={{ scale: holding ? 0.975 : 1 }} transition={{ type: "spring", stiffness: 500, damping: 30 }}
      className={cn("relative h-14 w-full select-none overflow-hidden rounded-[16px] text-[16px] font-semibold tracking-[-0.01em] disabled:opacity-40", base, className)}
      aria-label={typeof children === "string" ? `${children} (hold to confirm)` : undefined}>
      <motion.span aria-hidden className={cn("absolute inset-0 origin-left", bg)} initial={{ scaleX: 0 }} animate={ctl} />
      <span className={cn("relative z-10 flex items-center justify-center gap-2 transition-colors", (holding || state !== "idle") && (tone === "yes" || tone === "primary" ? "text-ink-0" : "text-white"))}>
        {state === "pending" ? <><Icon name="loader" size={18} className="animate-spin" /> {copy.confirming}</> : state === "done" ? <><Icon name="check" size={18} /> Confirmed</> : children}
      </span>
      {state === "idle" && !holding && <span className="pointer-events-none absolute inset-y-0 right-4 z-10 hidden items-center text-[11px] font-medium opacity-60 sm:flex">hold</span>}
    </motion.button>
  );
}
