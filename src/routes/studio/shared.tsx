/* Pieces every Studio screen uses: form input, step rows, read-only fields, bond summary, setup checklist. */
import { useEffect, useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import { motion } from "framer-motion";
import { Icon } from "@/components/icons";
import { Bar, Button, Chip } from "@/components/ui";
import { api, fmt, toUnit, useOwn, useStudio } from "@/data";
import type { Mode, SegmentMarket } from "@/data/types";
import type { StudioState } from "@/data/services/contracts";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { spring } from "@/design/tokens";
import { nextSetupStep, setupSteps } from "@/lib/setupSteps";

export const inputCls = "h-12 w-full min-w-0 rounded-[14px] bg-white/[.04] px-4 text-[15px] font-medium outline-none ring-1 ring-line-1 focus:ring-white/25";

export const useShowPack = () => useSyncExternalStore(api.shows.subscribe, api.shows.pack);

/** Segment markets on a stream, read from the data layer in every mode and refreshed every 8 s. */
export function useStreamMarkets(streamId: string | undefined): SegmentMarket[] {
  const [list, set] = useState<SegmentMarket[]>([]);
  useEffect(() => {
    if (!streamId) { set([]); return; }
    let live = true;
    const run = () => api.streams.segmentMarkets(streamId).then((m) => { if (live) set(m); }).catch(() => { if (live) set([]); });
    void run();
    const t = setInterval(run, 8000);
    return () => { live = false; clearInterval(t); };
  }, [streamId]);
  return list;
}

/** Bond numbers in the unit the bond is shown in (points in Play on chain, SOL otherwise). */
export function bondView(st: StudioState, mode: Mode) {
  const u = (v: number) => toUnit(v, mode);
  const unit = mode === "play" ? "pts" : "SOL";
  const d = unit === "pts" ? 0 : 1;
  const ratio = st.exposureCap > 0 ? st.exposure / st.exposureCap : 0;
  return { u, unit, d, ratio };
}

export function BondSummary({ cta }: { cta?: boolean }) {
  const st = useStudio();
  const mode = useUI((s) => s.mode);
  const { u, unit, d, ratio } = bondView(st, mode);
  return (
    <div className="surface rounded-[24px] p-5 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex min-w-0 items-center gap-2 text-h3"><Icon name="proof" size={17} className="shrink-0 text-yes" />Fair-play bond</h2>
        {st.source === "chain" && !st.registered ? <Chip>Not posted yet</Chip> : <Chip tone={ratio < 0.85 ? "yes" : "warn"}>{ratio < 0.85 ? "Healthy" : "Near cap"}</Chip>}
      </div>
      <div className="num mt-3 break-words text-[34px] font-semibold tracking-[-0.04em]">{fmt(u(st.bond), d)} <span className="text-[14px] text-fg-3">{unit}</span></div>
      <Bar value={ratio * 100} className="mt-3 h-2" />
      <div className="num mt-1.5 flex flex-wrap justify-between gap-x-4 text-[12px] text-fg-3"><span>exposure {fmt(u(st.exposure), d)}</span><span>cap {fmt(u(st.exposureCap), d)}</span></div>
      <p className="mt-3 text-[13px] leading-relaxed text-fg-3">Exposure is capped at 80% of your bond. Rig a moment and the bond is slashed to the pool.</p>
      {(st.slashed ?? 0) > 0 && <p className="num mt-2 text-[13px] text-no">Slashed {fmt(u(st.slashed ?? 0), d)} {unit}</p>}
      {cta && <Link to="/studio/bond" className="mt-4 block"><Button variant="secondary" size="md" className="w-full"><Icon name="plus" size={15} />Top up bond</Button></Link>}
    </div>
  );
}

export function StepRows({ steps, done }: { steps: string[]; done: number }) {
  return (
    <div className="space-y-2">
      {steps.map((l, i) => {
        const ok = done > i; const active = done === i;
        return (
          <div key={l} className={cn("flex items-center gap-3 rounded-[14px] border px-4 py-3 transition-colors", ok ? "border-yes/25 bg-yes-soft" : "border-line-1 bg-white/[.02]")}>
            <span className={cn("grid h-6 w-6 shrink-0 place-items-center rounded-full", ok ? "bg-yes text-ink-0" : "bg-white/[.06]")}>
              {ok ? <motion.span initial={{ scale: 0 }} animate={{ scale: 1 }} transition={spring.bouncy}><Icon name="check" size={14} strokeWidth={3} /></motion.span> : active ? <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/30 border-t-white" /> : <span className="num text-[11px] text-fg-3">{i + 1}</span>}
            </span>
            <span className={cn("min-w-0 break-words text-[14px]", ok ? "text-fg-1" : "text-fg-3")}>{l}</span>
          </div>
        );
      })}
    </div>
  );
}

export function Field({ label, value, mono, secret }: { label: string; value: string; mono?: boolean; secret?: boolean }) {
  const toast = useUI((s) => s.toast);
  const [show, setShow] = useState(!secret);
  return (
    <div>
      <div className="flex items-center justify-between text-[12.5px]"><span className="text-fg-3">{label}</span>{secret && <button onClick={() => setShow(!show)} className="grid min-h-10 place-items-center px-2 font-semibold text-fg-2 hover:text-fg-1">{show ? "Hide" : "Reveal"}</button>}</div>
      <div className="mt-1.5 flex gap-2">
        <div className={cn("flex h-12 min-w-0 flex-1 items-center rounded-[14px] bg-white/[.04] px-4 ring-1 ring-line-1", mono && "num text-[13.5px]")}><span className="min-w-0 truncate">{show ? value : "•".repeat(Math.min(28, value.length))}</span></div>
        <Button variant="secondary" size="icon" aria-label={`Copy ${label}`} onClick={() => { navigator.clipboard?.writeText(value).catch(() => {}); toast({ title: `${label} copied`, tone: "neutral" }); }}><Icon name="link" size={16} /></Button>
      </div>
    </div>
  );
}

/** The creator setup checklist: done steps ticked, the next one highlighted with a button to it. */
export function SetupChecklist() {
  const st = useStudio();
  const own = useOwn();
  const mode = useUI((s) => s.mode);
  // A demo call opens a call, not a segment market, so an exposed call also counts as a market on air.
  const markets = useStreamMarkets(own?.stream.id).length + (st.exposure > 0 ? 1 : 0);
  // Calls aired is a counter kept by the data layer (mock: creator.ts); it never goes back down.
  const callsAired = st.callsAired ?? 0;
  const steps = setupSteps({ hasProfile: !!own, bond: st.bond, live: st.live, markets, callsAired, coin: own?.coin?.sym }, mode);
  const next = nextSetupStep(steps);
  const done = steps.filter((s) => s.done).length;
  return (
    <div className="surface rounded-[24px] p-5 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-h3">Creator setup</h2>
        <Chip tone={next ? "neutral" : "yes"}>{done} of {steps.length} done</Chip>
      </div>
      <div className="mt-4 space-y-2">
        {steps.map((s, i) => {
          const current = next?.id === s.id;
          return (
            <div key={s.id} className={cn("flex flex-wrap items-center gap-3 rounded-[14px] border px-4 py-3", s.done ? "border-yes/25 bg-yes-soft" : current ? "border-tally/40 bg-tally-soft" : "border-line-1 bg-white/[.02]")}>
              <span className={cn("grid h-6 w-6 shrink-0 place-items-center rounded-full", s.done ? "bg-yes text-ink-0" : "bg-white/[.06]")}>{s.done ? <Icon name="check" size={14} strokeWidth={3} /> : <span className="num text-[11px] text-fg-3">{i + 1}</span>}</span>
              <span className={cn("min-w-0 flex-1 break-words text-[14px]", s.done ? "text-fg-1" : current ? "font-semibold text-fg-1" : "text-fg-3")}>{s.label}</span>
              {current && <Link to={s.to} className="block w-full"><Button variant="primary" size="md" className="w-full min-w-0 truncate"><Icon name="plus" size={15} />Next: {s.label}</Button></Link>}
            </div>
          );
        })}
      </div>
    </div>
  );
}
