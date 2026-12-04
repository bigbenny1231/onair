import { useState } from "react";
import { Link } from "react-router-dom";
import { Icon } from "@/components/icons";
import { api, coins, copy, onChain, pxPer1K, useApiList, useOwn, useStudio } from "@/data";
import { GRADUATION_M } from "@/data/math";
import type { Coin } from "@/data/types";
import { CurveChart } from "@/components/charts/CurveChart";
import { HoldButton } from "@/components/ui/HoldButton";
import { Button, Micro } from "@/components/ui";
import { Coin as CoinMark } from "@/components/marks/bound";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { launchFacts, suggestTicker, validateCoin } from "@/lib/coinLaunch";
import { screeningProblem } from "@/lib/screeningCopy";
import { inputCls, StepRows } from "./shared";

export type LaunchPhase = "idle" | "launching" | "launched";

const STEPS = ["Fair-play bond", "Name and ticker", "Screening swarm", "Register and open the curve"];
const PITCH_DEFAULT = "Holders unlock perks in my streams.";
// Multi-line twin of inputCls: wraps long pitches instead of cutting them off.
const textareaCls = "min-h-[48px] w-full min-w-0 resize-none whitespace-pre-wrap break-words rounded-[14px] bg-white/[.04] px-4 py-3 text-[15px] font-medium leading-snug outline-none ring-1 ring-line-1 focus:ring-white/25 disabled:opacity-60";
const linkCls ="inline-flex h-10 items-center justify-center rounded-[12px] px-4 text-[14px] font-semibold transition hover:brightness-110";

/** Shown once the coin is live: the coin, then where to go next. */
export function LaunchedCard({ coin, onManage }: { coin: Coin; onManage: () => void }) {
  return (
    <div className="surface rounded-[24px] p-5 md:p-6">
      <div className="flex items-center gap-4">
        <CoinMark sym={coin.sym} size={56} ring />
        <div className="min-w-0">
          <Micro>Live now</Micro>
          <h2 className="text-h3 break-words">${coin.sym} is live</h2>
          <p className="mt-1 text-[13px] text-fg-3">First buyers pay the lowest price on the curve.</p>
        </div>
      </div>
      <div className="mt-5 grid gap-2 sm:grid-cols-3">
        <Link to={`/coins/${coin.sym}`} className={cn(linkCls, "bg-white/[.07] text-fg-1 hover:bg-white/[.12]")}>View ${coin.sym}</Link>
        <Button variant="secondary" onClick={onManage}>Add a perk</Button>
        <Link to="/studio/launch" className={cn(linkCls, "bg-fg-1 text-ink-0")}>Next: put a call on air</Link>
      </div>
    </div>
  );
}

/** The four-step Show Coin wizard: bond gate, name, screening, then register and open the curve. */
export function LaunchWizard({ onPhase }: { onPhase: (p: LaunchPhase) => void }) {
  const mode = useUI((s) => s.mode);
  const toast = useUI((s) => s.toast);
  const st = useStudio();
  const own = useOwn();
  const creator = own?.creator;
  const { items } = useApiList(`launch-coins:${mode}`, () => api.coins.list(), coins);
  const taken = items.map((c) => c.sym);

  const [sym, setSym] = useState(() => suggestTicker(creator?.name ?? ""));
  const [name, setName] = useState(() => creator?.name ?? "");
  const [pitch, setPitch] = useState(PITCH_DEFAULT);
  const [done, setDone] = useState<string[]>([]);
  const [run, setRun] = useState<"idle" | "pending" | "done">("idle");

  const launched = st.coinLaunched;
  const bondOk = st.bond > 0;
  const errors = validateCoin({ sym, name, pitch }, taken);
  const nameOk = Object.keys(errors).length === 0;
  const screening = st.screening;
  const screenPassed = screening?.status === "passed";
  const screenFailed = screening?.status === "failed";
  const failed = screening?.checks.filter((c) => !c.pass) ?? [];
  const editable = bondOk && !launched && run === "idle";
  const canLaunch = editable && nameOk;
  const facts = launchFacts(mode);

  const doneCount = launched || run === "done" ? 4
    : run === "pending" || screenPassed ? 3
    : !bondOk ? 0
    : !nameOk ? 1
    : 2;

  const go = async () => {
    setRun("pending"); setDone([]); onPhase("launching");
    const it = api.studio.launchCoin({ sym, name: name.trim(), pitch: pitch.trim(), mode });
    try { for (;;) { const r = await it.next(); if (r.done) break; setDone((d) => [...d, r.value.step]); } }
    catch (e) { setRun("idle"); onPhase("idle"); toast({ title: (e as Error).message, tone: "no" }); return; }
    setRun("done"); onPhase("launched");
    toast({ title: `$${sym} is live`, body: "First buyers pay the lowest price on the curve", tone: "tally" });
  };

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_420px]">
      <div className="surface rounded-[24px] p-5 md:p-6">
        <h2 className="text-h3">Launch your Show Coin</h2>
        <p className="mt-1 text-[13px] text-fg-3">One coin per creator. Holders unlock perks in your streams; you take a share of its trading fees.</p>

        {!bondOk && (
          <div className="mt-5 rounded-[16px] border border-warn/30 bg-warn/10 p-4">
            <div className="flex items-center gap-2 text-[14px] font-semibold"><Icon name="proof" size={16} className="text-warn" />Post your fair-play bond first</div>
            <p className="mt-1 text-[13px] text-fg-3">A Show Coin can only launch from a creator with a bond on chain.</p>
            <Link to="/studio/bond" className={cn(linkCls, "mt-3 bg-white/[.07] text-fg-1 hover:bg-white/[.12]")}>Go to bond</Link>
          </div>
        )}

        <div className="mt-5 grid gap-3 sm:grid-cols-[160px_1fr]">
          <label className="block">
            <span className="text-[12.5px] text-fg-3">Ticker</span>
            <input value={sym} maxLength={8} onChange={(e) => setSym(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""))} className={cn(inputCls, "num mt-1.5")} disabled={!editable} />
            {errors.sym && <span className="mt-1 block text-[12px] text-no">{errors.sym}</span>}
          </label>
          <label className="block">
            <span className="text-[12.5px] text-fg-3">Name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} className={cn(inputCls, "mt-1.5")} disabled={!editable} />
            {errors.name && <span className="mt-1 block text-[12px] text-no">{errors.name}</span>}
          </label>
        </div>
        <label className="mt-3 block">
          <span className="text-[12.5px] text-fg-3">Why hold it</span>
          <textarea value={pitch} rows={2} onChange={(e) => setPitch(e.target.value)} className={cn(textareaCls, "mt-1.5")} disabled={!editable} />
          {errors.pitch && <span className="mt-1 block text-[12px] text-no">{errors.pitch}</span>}
        </label>

        {/* One checklist at a time: the wizard steps before a launch, then the launch steps once it runs. */}
        {run === "idle" && !launched && <div className="mt-5"><StepRows steps={STEPS} done={doneCount} /></div>}

        {screening && (
          <div className={cn("mt-4 rounded-[14px] p-3.5 text-[13px]", screenFailed ? "border border-no/30 bg-no/10" : "bg-white/[.025]")}>
            {screenFailed && (
              <p className="mb-2 font-semibold text-no">{failed.map(screeningProblem).join(" · ") || "A check did not pass"}. Change it and try again.</p>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold">Screening {screening.status}{screening.sample ? " (sample)" : ""}</span>
              {screening.signer && <span className="num min-w-0 break-words text-[11.5px] text-fg-3">signed by {/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(screening.signer) ? `${screening.signer.slice(0, 4)}…${screening.signer.slice(-4)}` : screening.signer}</span>}
            </div>
            {screening.status === "held" && screening.heldReason && <p className="mt-1 break-words text-[12.5px] text-fg-3">Reason: {screening.heldReason}</p>}
            {!screenFailed && <p className="mt-1 text-[12.5px] text-fg-3">{screening.checks.filter((c) => c.pass).length} of {screening.checks.length} checks passed</p>}
            {screenFailed && <div className="mt-2 space-y-1">
              {screening.checks.map((c) => (
                <div key={c.id} className="flex min-w-0 items-start gap-2 text-[12.5px] leading-snug">
                  <Icon name={c.pass ? "check" : "close"} size={13} className={cn("mt-[3px] shrink-0", c.pass ? "text-yes" : "text-no")} />
                  <span className="min-w-0 flex-1 break-words text-fg-3">{c.pass ? c.detail ?? c.id : screeningProblem(c)}</span>
                </div>
              ))}
            </div>}
          </div>
        )}
        {!screening && <p className="mt-4 text-[12.5px] text-fg-3">The screening swarm checks the name and ticker when you launch.</p>}

        <div className="mt-5"><HoldButton tone="tally" state={launched ? "done" : run} disabled={!canLaunch && !launched} onConfirm={go}>{launched ? `$${launched} launched` : `Hold to launch $${sym || "…"}`}</HoldButton></div>
        {run !== "idle" && <div className="mt-4"><StepRows steps={copy.launchSteps} done={done.length} /></div>}
        <p className="mt-3 text-[12px] text-fg-3">The screening swarm blocks names that copy another creator, brand or coin.</p>
      </div>

      <div className="surface rounded-[24px] p-5 md:p-6">
        <Micro>The curve</Micro>
        {/* On chain the coin gets a Meteora DBC pool on the platform's curve config: its price and graduation point are read from that pool once it exists (the coin page), never drawn from the demo curve. */}
        {!onChain && <div className="mt-3"><CurveChart supply={1} max={GRADUATION_M} hue={creator?.hue ?? "#888"} fmtPrice={(p) => pxPer1K(p, mode)} /></div>}
        <div className="mt-4 space-y-2 text-[13px] leading-relaxed text-fg-3">
          {onChain ? <p><b className="font-semibold text-fg-1">A Meteora bonding curve.</b> The price rises as people buy and falls as they sell; the coin page shows the live price and the graduation point read from its pool.</p> : <p><b className="num font-semibold text-fg-1">{facts.curve}</b></p>}
          <p><b className="font-semibold text-fg-1">{onChain ? "Graduates when the curve fills." : `Graduates at ${facts.graduation}.`}</b> At graduation the pool moves to an open market and its liquidity is locked forever.</p>
          <p><b className="font-semibold text-fg-1">No presale.</b> You buy on the same curve as everyone else.</p>
        </div>
      </div>
    </div>
  );
}
