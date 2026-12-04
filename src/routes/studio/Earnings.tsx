/* Earnings: what the creator's streams, markets and coin paid out over 30 days, and where each number comes from. */
import { useState } from "react";
import { Bar, Button, Micro } from "@/components/ui";
import { api, money, toUnit, useEarnings, useOwn, useStudio } from "@/data";
import { useUI } from "@/state/ui";
import { graduated } from "@/components/coins/model";

export function Earnings() {
  const own = useOwn();
  const mode = useUI((s) => s.mode);
  const toast = useUI((s) => s.toast);
  const all = useEarnings();
  // On chain only the sources with a real figure are shown (call fees from the indexer's settled calls); none earned yet: no figure at all.
  const known = useStudio().fees30dKnown;
  const rows = known ? all.rows.filter((r) => known[r.id as keyof typeof known]) : all.rows;
  const e = { rows, total: rows.reduce((a, r) => a + r.amount, 0) };
  const none = !!known && e.total <= 0;
  const [busy, setBusy] = useState(false);
  const coin = own?.coin;
  const collect = async () => {
    if (busy || !api.coins.claimFees || !coin) return;
    setBusy(true);
    try {
      await api.coins.claimFees({ sym: coin.sym, kind: "creation", mode });
      if (graduated(coin)) {
        await api.coins.claimFees({ sym: coin.sym, kind: "surplus", mode });
        await api.coins.claimFees({ sym: coin.sym, kind: "migration", mode });
        toast({ title: "Migration fees collected", tone: "neutral" });
      } else {
        toast({ title: "Pool-creation fee collected", tone: "neutral" });
      }
    } catch (err) { toast({ title: (err as Error).message, tone: "no" }); }
    setBusy(false);
  };
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <div className="surface min-w-0 rounded-[24px] p-5 md:p-6">
        <Micro>Creator earnings · 30 days</Micro>
        {none ? <p data-earnings-empty className="mt-3 text-[14px] text-fg-3">Earnings appear after your first settled call.</p> : <>
        <div className="num mt-2 break-words text-[36px] font-semibold tracking-[-0.04em]">{money(toUnit(e.total, mode), mode)}</div>
        <div className="mt-5 divide-y divide-line-1">
          {e.rows.map((r) => (
            <div key={r.id} className="py-4">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <div className="min-w-0">
                  <div className="text-[14.5px] font-semibold">{r.label}</div>
                  <div className="break-words text-[12.5px] text-fg-3">{r.rate}</div>
                </div>
                <span className="num text-[15px] font-semibold">{money(toUnit(r.amount, mode), mode)}</span>
              </div>
              <Bar value={e.total > 0 ? (r.amount / e.total) * 100 : 0} color="#ff4f1a" className="mt-3" />
            </div>
          ))}
        </div></>}
        {api.coins.claimFees && coin && (
          <div className="mt-4">
            <Button variant="secondary" size="md" disabled={busy} onClick={collect}>{busy ? "Collecting…" : "Collect fees"}</Button>
          </div>
        )}
      </div>
      <div className="surface min-w-0 rounded-[24px] p-5 md:p-6">
        <h2 className="text-h3">Where it comes from</h2>
        <div className="mt-3 space-y-3 text-[13.5px] leading-relaxed text-fg-3">
          <p>The 2% call fee comes from the losing pool only: 0.8% to you, 0.7% protocol, 0.3% holder fund, 0.2% resolvers.</p>
          <p>Segment markets on pm-AMM pay you 0.5% of volume.</p>
          <p>Your coin's trading fees go to the holder fund and you can collect pool-creation and migration fees.</p>
        </div>
      </div>
    </div>
  );
}
