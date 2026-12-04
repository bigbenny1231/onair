import { useState } from "react";
import { Icon } from "@/components/icons";
import { api, fmt, money, onChain, pxPer1K, useCatalogVersion, useOwn, useStudio } from "@/data";
import type { Coin } from "@/data/types";
import { CurveChart, CurvePriceOnly } from "@/components/charts/CurveChart";
import { graduated, holdersLabel, knows } from "@/components/coins/model";
import { Button, Stat } from "@/components/ui";
import { Coin as CoinMark } from "@/components/marks/bound";
import { useUI } from "@/state/ui";
import { graduationLine, MAX_PERKS } from "@/lib/coinLaunch";
import { LaunchedCard, LaunchWizard, type LaunchPhase } from "./LaunchWizard";
import { PerkEditor } from "./PerkEditor";

/** Show Coin tab: the launch wizard until the creator has a coin, then the coin's manager. */
export function CoinScreen() {
  const own = useOwn();
  const [phase, setPhase] = useState<LaunchPhase>("idle");
  // "Add a perk" on the success card opens the manager straight in the perk editor.
  const [openAdd, setOpenAdd] = useState(false);
  if (own?.coin && phase === "launched") return <LaunchedCard coin={own.coin} onManage={() => { setOpenAdd(true); setPhase("idle"); }} />;
  if (!own?.coin || phase !== "idle") return <LaunchWizard onPhase={setPhase} />;
  return <CoinManager coin={own.coin} startAdding={openAdd} />;
}

const holdLabel = (hold: number) => (hold >= 1e6 ? `${hold / 1e6}M` : hold >= 1000 ? `${hold / 1000}K` : String(hold));

function CoinManager({ coin: c, startAdding = false }: { coin: Coin; startAdding?: boolean }) {
  const mode = useUI((s) => s.mode);
  const toast = useUI((s) => s.toast);
  const st = useStudio();
  const chain = st.source === "chain";
  const [busy, setBusy] = useState(false);
  // null = closed; {} = adding; {index} = editing that holder level
  const [editing, setEditing] = useState<{ index?: number } | null>(() => (startAdding ? {} : null));

  const collect = async (kind: "creation" | "surplus" | "migration", done: string) => {
    if (busy || !api.coins.claimFees) return;
    setBusy(true);
    try { await api.coins.claimFees({ sym: c.sym, kind, mode }); toast({ title: done, tone: "neutral" }); } catch (e) { toast({ title: (e as Error).message, tone: "no" }); }
    setBusy(false);
  };

  useCatalogVersion(); // the pool's figures arrive after the first render
  // The graduation point and the curve: the coin's own DBC config on chain (unknown until its pool is read), the demo curve in the mock.
  const curve = onChain ? api.coins.curve?.(c.sym) : undefined;
  const supplyKnown = knows(c, "supply") && c.maxSupply > 0;
  const remaining = Math.max(0, c.maxSupply - c.supply);
  const feesKnown = !st.fees30dKnown || st.fees30dKnown.coin;
  // Lowest holder level first; `index` stays the position the service knows the perk by.
  const levels = c.perks.map((p, index) => ({ p, index })).sort((a, b) => a.p.hold - b.p.hold);
  const full = c.perks.length >= MAX_PERKS;

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
      <div className="surface rounded-[24px] p-5 md:p-6">
        <div className="flex items-center gap-3">
          <CoinMark sym={c.sym} size={52} ring />
          <div className="min-w-0">
            <div className="num truncate text-[20px] font-semibold">${c.sym}</div>
            <div className="text-[13px] text-fg-3">{supplyKnown ? `${Math.round((c.supply / c.maxSupply) * 100)}% to graduation` : "Graduation —"} · {holdersLabel(c, fmt)} holders</div>
          </div>
        </div>
        <div className="mt-5">{!onChain ? <CurveChart supply={c.supply} max={c.maxSupply} hue={c.hue} fmtPrice={(p) => pxPer1K(p, mode)} /> : curve && curve.maxM > 0 ? <CurveChart supply={c.supply} max={curve.maxM} hue={c.hue} fmtPrice={(p) => pxPer1K(p, mode)} priceAt={curve.priceAt} /> : <CurvePriceOnly price={api.coins.price(c.sym)} supply={supplyKnown ? c.supply : undefined} fmtPrice={(p) => pxPer1K(p, mode)} />}</div>
        <div className="mt-4 grid grid-cols-2 gap-4 border-t border-line-1 pt-4 sm:grid-cols-3">
          {feesKnown && <Stat label="Your fees · 30d" value={money(st.fees30d.coin, mode, 1)} tone="yes" />}
          <Stat label="Holder fund" value="Trading fees" sub="coin trading fees go to the holder fund" />
          <Stat className="col-span-2 sm:col-span-1" label="Graduation" value={supplyKnown ? `${fmt(remaining, remaining < 10 ? 2 : 1)}M left` : "—"} sub={!onChain ? graduationLine() : curve ? `${fmt(curve.maxM, curve.maxM < 10 ? 2 : 0)}M tokens · ${mode === "play" ? `${fmt(curve.gradSol * 100)} pts` : `${fmt(curve.gradSol, 2)} SOL`}` : "read from the coin's pool"} />
        </div>
      </div>

      <div className="surface rounded-[24px] p-5 md:p-6">
        <h2 className="text-h3">Holder levels</h2>
        <p className="mt-1 text-[13px] text-fg-3">Holders unlock these automatically.</p>
        <div className="mt-4 space-y-2">
          {levels.map(({ p, index }) => (
            <div key={index} className="flex items-center gap-3 rounded-[14px] border border-line-1 p-3">
              <span className="num w-14 shrink-0 text-[12px] text-fg-3">{holdLabel(p.hold)}</span>
              <span className="min-w-0 flex-1 text-[13.5px] font-semibold">
                <span className="mr-2 text-[10.5px] font-bold uppercase tracking-[.1em]" style={{ color: c.hue }}>{p.tier}</span>
                <span className="break-words">{p.name}</span>
              </span>
              <Button size="md" variant="ghost" onClick={() => setEditing({ index })}>Edit</Button>
            </div>
          ))}
          {levels.length === 0 && <p className="rounded-[14px] border border-dashed border-line-2 p-4 text-[13px] text-fg-3">No holder levels yet.</p>}
        </div>
        <Button variant="secondary" size="lg" className="mt-3 w-full" disabled={full} onClick={() => setEditing({})}>
          <Icon name="plus" size={15} />Add a perk
        </Button>
        {full && <p className="mt-2 text-[12px] text-fg-3">A coin has at most {MAX_PERKS} holder levels.</p>}
        {chain && api.coins.claimFees && <div className="mt-3 flex flex-wrap gap-2">
          <Button size="md" variant="secondary" disabled={busy} onClick={() => void collect("creation", "Pool-creation fee collected")}>Collect pool-creation fee</Button>
          {graduated(c) && <Button size="md" variant="secondary" disabled={busy} onClick={() => void collect("surplus", "Pool surplus collected").then(() => collect("migration", "Migration fee collected"))}>Collect migration fees</Button>}
        </div>}
      </div>

      {editing && <PerkEditor key={editing.index ?? "new"} coin={c} index={editing.index} onClose={() => setEditing(null)} />}
    </div>
  );
}
