/* Overview: the numbers that matter this month, the setup checklist, and what is on air on the creator's stream. */
import { Link } from "react-router-dom";
import { Icon } from "@/components/icons";
import { Button, LiveBadge, Stat } from "@/components/ui";
import { fmt, money, toUnit, useEarnings, useLiveCall, useOwn, useStudio } from "@/data";
import { holdersLabel } from "@/components/coins/model";
import { closesLabel, liquidityLabel } from "@/components/markets/marketLabels";
import { useUI } from "@/state/ui";
import { BondSummary, SetupChecklist, bondView, useStreamMarkets } from "./shared";

export function Overview() {
  const st = useStudio();
  const own = useOwn();
  const mode = useUI((s) => s.mode);
  const earnings = useEarnings();
  const call = useLiveCall(own?.stream.id ?? "");
  const markets = useStreamMarkets(own?.stream.id);
  if (!own) return null;
  const coin = own.coin;
  const bond = bondView(st, mode);
  const stats = [
    // On chain only the call fees have a source (the indexer's settled calls); none yet: no figure.
    st.fees30dKnown
      ? { label: "Creator earnings · 30d", value: st.fees30dKnown.calls && st.fees30d.calls > 0 ? money(toUnit(st.fees30d.calls, mode), mode) : "—", sub: st.fees30dKnown.calls && st.fees30d.calls > 0 ? "from settled calls" : "appear after your first settled call", tone: "yes" as const }
      : { label: "Creator earnings · 30d", value: money(toUnit(earnings.total, mode), mode), sub: "calls, markets and coin", tone: "yes" as const },
    { label: "Bond", value: `${fmt(bond.u(st.bond), bond.d)} ${bond.unit}`, sub: `cap ${fmt(bond.u(st.exposureCap), bond.d)} ${bond.unit}`, tone: undefined },
    { label: "Exposure", value: `${Math.round(bond.ratio * 100)}%`, sub: `${fmt(bond.u(st.exposure), bond.d)} of ${fmt(bond.u(st.exposureCap), bond.d)} ${bond.unit}`, tone: undefined },
    { label: coin ? `$${coin.sym} holders` : "Show Coin", value: coin ? holdersLabel(coin, fmt) : "Not launched", sub: coin ? "from the indexer" : "launch it to start earning", tone: undefined },
  ];
  const rows = [
    ...(call && st.live ? [{ key: "call", q: call.question, live: true, meta: `30-second call · ${money(toUnit(call.yesPool + call.noPool, mode), mode)} pooled` }] : []),
    ...markets.map((m) => ({ key: m.id, q: m.question, live: false, meta: `${m.kind} · ${liquidityLabel(m.volume, mode)} · ${closesLabel(m)}` })),
  ];
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {stats.map((s) => (
          <div key={s.label} className="surface min-w-0 rounded-[20px] p-5"><Stat label={s.label} value={s.value} sub={s.sub} tone={s.tone} /></div>
        ))}
      </div>
      <SetupChecklist />
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        <div className="surface min-w-0 rounded-[24px] p-5 md:p-6">
          <div className="flex items-center justify-between gap-3"><h2 className="min-w-0 text-h3">Live markets on your stream</h2><Link to="/studio/launch"><Button size="md"><Icon name="plus" size={14} />New</Button></Link></div>
          {rows.length ? (
            <div className="mt-3 divide-y divide-line-1">
              {rows.map((r) => (
                <div key={r.key} className="flex min-w-0 items-start gap-3 py-3.5">
                  <div className="min-w-0 flex-1">
                    {r.live && <LiveBadge className="mb-1.5" />}
                    <div className="line-clamp-2 break-words text-[14px] font-semibold leading-snug">{r.q}</div>
                    <div className="mt-0.5 break-words text-[12px] text-fg-3">{r.meta}</div>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="mt-4 grid place-items-center rounded-[16px] border border-dashed border-line-2 px-5 py-10 text-center">
              <Icon name="live" size={24} className="text-fg-4" />
              <p className="mt-3 text-[15px] font-semibold">Nothing on air yet</p>
              <p className="mt-1 max-w-xs text-[13px] text-fg-3">Open a call or a segment market and it shows up here.</p>
              <Link to="/studio/launch" className="mt-4 block"><Button variant="secondary" size="md"><Icon name="plus" size={15} />New market</Button></Link>
            </div>
          )}
        </div>
        <BondSummary cta />
      </div>
    </div>
  );
}
