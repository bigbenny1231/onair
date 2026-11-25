import { useState } from "react";
import { Link } from "react-router-dom";
import { Icon } from "@/components/icons";
import { api, money, useStudio } from "@/data";
import { bondCap, fromUnit, MIN_BOND_PLAY_PTS, toUnit } from "@/data/math";
import { Micro, Segmented } from "@/components/ui";
import { HoldButton } from "@/components/ui/HoldButton";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { BondSummary } from "./shared";

const PLAY_PRESETS = [1000, 2500, 5000, 10000];
const REAL_PRESETS = [0.1, 0.5, 1, 2];

/** Post or top up the fair-play bond. Play amounts are points, Real amounts SOL; the state keeps SOL-equivalent. */
export function PostBond() {
  const mode = useUI((s) => s.mode);
  const toast = useUI((s) => s.toast);
  const s = useStudio();
  const presets = mode === "play" ? PLAY_PRESETS : REAL_PRESETS;
  const min = mode === "play" ? MIN_BOND_PLAY_PTS : REAL_PRESETS[0]!;
  const [pick, setPick] = useState<number | null>(null);
  const amt = pick !== null && presets.includes(pick) ? pick : presets[0]!;
  const [dir, setDir] = useState<"post" | "withdraw">("post");
  const [st, setSt] = useState<"idle" | "pending" | "done">("idle");
  const [posted, setPosted] = useState(false);
  const canWithdraw = !!api.studio.withdrawBond;
  const bondUnit = toUnit(s.bond, mode);
  const withdrawable = toUnit(s.withdrawable ?? 0, mode);
  const cooldown = s.cooldownEndsAt && s.cooldownEndsAt > Date.now() ? Math.ceil((s.cooldownEndsAt - Date.now()) / 60_000) : 0;
  const sign = dir === "post" ? 1 : -1;
  const bondAfter = Math.max(0, s.bond + sign * fromUnit(amt, mode));
  const capAfter = bondCap(bondAfter);
  const hasBond = s.bond > 0;
  const belowMin = dir === "post" && !hasBond && amt < min;
  const label = dir === "withdraw" ? "Withdraw bond" : hasBond ? "Top up bond" : "Post bond";
  const run = async () => {
    setSt("pending");
    try {
      if (dir === "post") await api.studio.postBond({ amount: amt, mode });
      else await api.studio.withdrawBond!({ amount: amt, mode });
      setPosted(dir === "post");
      setSt("done");
      toast({ title: dir === "post" ? `Bond posted · ${money(amt, mode)}` : `Bond withdrawn · ${money(amt, mode)}`, tone: "yes" });
    } catch (e) {
      setSt("idle");
      toast({ title: (e as Error).message, tone: "no" });
      return;
    }
    setTimeout(() => setSt("idle"), 1200);
  };
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_420px]">
      <div className="surface rounded-[24px] p-5 md:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-h3">{dir === "post" ? "Post bond" : "Withdraw bond"}</h2>
          {canWithdraw && <Segmented size="sm" value={dir} onChange={(v) => { setDir(v); setPosted(false); }} options={[{ v: "post", l: "Post" }, { v: "withdraw", l: "Withdraw" }]} />}
        </div>
        <p className="mt-1 text-[13px] text-fg-3">{dir === "post" ? "Your bond backs every market you can influence. Markets on your stream count against 80% of it, so market liquidity needs a bond of 125% of it." : "Bond can leave once nothing on your stream is open, no dispute is pending and the cooldown after your last market is over."}</p>
        <Micro className="mt-6">Amount</Micro>
        <div className="mt-3 grid grid-cols-4 gap-2">
          {presets.map((p) => (
            <button key={p} onClick={() => { setPick(p); setPosted(false); }} aria-pressed={amt === p} className={cn("num h-11 min-w-0 rounded-[12px] text-[14px] font-semibold", amt === p ? "bg-fg-1 text-ink-0" : "bg-white/[.06] text-fg-2")}>{p}</button>
          ))}
        </div>
        <div className="mt-5 space-y-2 rounded-[14px] bg-white/[.025] p-3.5 text-[13px]">
          <div className="flex justify-between gap-3"><span className="text-fg-3">{dir === "post" ? "Adds" : "Takes out"}</span><span className="num font-semibold">{money(amt, mode)}</span></div>
          <div className="flex justify-between gap-3"><span className="text-fg-3">Bond after</span><span className="num font-semibold">{money(toUnit(bondAfter, mode), mode)}</span></div>
          {dir === "withdraw" && <>
            <div className="flex justify-between gap-3"><span className="text-fg-3">Can leave now</span><span className="num font-semibold">{money(withdrawable, mode)}</span></div>
            {cooldown > 0 && <div className="flex justify-between gap-3"><span className="text-fg-3">Cooldown</span><span className="num font-semibold">{cooldown} min left</span></div>}
            {(s.disputesOpen ?? 0) > 0 && <div className="flex justify-between gap-3"><span className="text-fg-3">Open disputes</span><span className="num font-semibold">{s.disputesOpen}</span></div>}
          </>}
        </div>
        <div className="mt-5">
          <HoldButton tone={dir === "post" ? "primary" : "no"} state={st} disabled={belowMin || st === "pending" || (dir === "withdraw" && (amt > withdrawable || amt > bondUnit))} onConfirm={run}>
            <Icon name={dir === "post" ? "plus" : "close"} size={18} />{label}
          </HoldButton>
          {belowMin && <p className="mt-2 text-[12.5px] text-warn">The first bond is at least {money(min, mode)}.</p>}
        </div>
        {posted && st === "idle" && (
          <div className="mt-4 flex flex-wrap items-center gap-3 rounded-[14px] bg-yes-soft p-3.5 text-[13.5px] text-fg-1 ring-1 ring-yes/25">
            <Icon name="check" size={15} className="text-yes" />
            <span>Bond posted.</span>
            <Link to="/studio/live" className="font-semibold underline-offset-4 hover:underline">Next: Go live</Link>
          </div>
        )}
        <p className="mt-3 text-[12px] text-fg-3">If a dispute shows you rigged a moment, the bond is slashed to that market's pool.</p>
      </div>
      <div className="space-y-4">
        <div className="surface rounded-[24px] p-5 md:p-6">
          <Micro>Rules</Micro>
          <ul className="mt-3 list-disc space-y-2 pl-5 text-[13px] leading-relaxed text-fg-2">
            <li>Exposure is capped at 80% of your bond</li>
            <li>Rigged moments are slashed</li>
          </ul>
          <p className="num mt-4 text-[13px] text-fg-2">{dir === "post" ? "Max exposure after posting" : "Max exposure after withdrawing"}: <span className="font-semibold text-fg-1">{money(toUnit(capAfter, mode), mode)}</span></p>
        </div>
        <BondSummary />
      </div>
    </div>
  );
}
