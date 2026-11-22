import { useEffect, useState } from "react";
import { Icon, iconNames } from "@/components/icons";
import { CoinMark, CreatorMark, Identicon, IconTile, TIER, VaultMark, VerifiedBadge, tierForHolders, type Tier } from "@/components/marks";
import { Ticker } from "@/components/ui/Ticker";
import { Page } from "@/components/layout/Shell";
import { coins, creators, fmt } from "@/data";

/** Design-system sheet: icons, marks, tiers and tickers in one place (also used by visual review). */
export default function Kit() {
  const [n, setN] = useState(26840);
  useEffect(() => { const i = setInterval(() => setN((x) => x + Math.round((Math.random() - 0.4) * 900)), 1400); return () => clearInterval(i); }, []);
  return (
    <Page className="space-y-14 pt-10">
      <header><div className="text-micro uppercase text-tally">Design system</div><h1 className="display mt-2 text-d2">Marks &amp; icons</h1></header>
      <section>
        <h2 className="text-h3 text-fg-2">Icons · 24 grid · optical stroke</h2>
        <div className="mt-5 grid grid-cols-4 gap-2 sm:grid-cols-8 lg:grid-cols-12">
          {iconNames.map((k) => <div key={k} className="surface grid place-items-center gap-2 rounded-[14px] py-4 text-fg-1"><Icon name={k} size={22} /><span className="text-[10px] text-fg-3">{k}</span></div>)}
        </div>
        <div className="mt-4 flex flex-wrap items-center gap-5 text-fg-2">{[14, 16, 18, 20, 24, 32].map((s) => <Icon key={s} name="call" size={s} />)}{[14, 16, 18, 20, 24, 32].map((s) => <Icon key={`p${s}`} name="proof" size={s} />)}</div>
      </section>
      <section>
        <h2 className="text-h3 text-fg-2">Show Coin marks · tiers</h2>
        <div className="mt-5 flex flex-wrap items-end gap-8">{coins.map((c) => <div key={c.sym} className="grid justify-items-center gap-2"><CoinMark sym={c.sym} hue={c.hue} tier={tierForHolders(c.holders)} size={96} ring /><span className="num text-[12px] text-fg-2">${c.sym} · {TIER[tierForHolders(c.holders)].label}</span></div>)}</div>
        <div className="mt-6 flex flex-wrap items-center gap-4">{coins.map((c) => [56, 40, 28, 20].map((s) => <CoinMark key={c.sym + s} sym={c.sym} hue={c.hue} tier={tierForHolders(c.holders)} size={s} />))}</div>
        <div className="mt-6 flex flex-wrap gap-6">{(["bronze", "silver", "gold", "platinum"] as Tier[]).map((t) => <CoinMark key={t} sym="NOVA" hue="#ff7a59" tier={t} size={72} ring />)}</div>
      </section>
      <section>
        <h2 className="text-h3 text-fg-2">Creators · live ring · verified</h2>
        <div className="mt-5 flex flex-wrap items-center gap-6">{creators.map((c, i) => <CreatorMark key={c.id} name={c.name} hue={c.hue} size={72} live={i % 2 === 0} verified={c.verified} />)}</div>
        <div className="mt-4 flex flex-wrap items-center gap-4">{creators.map((c, i) => [44, 32, 24].map((s) => <CreatorMark key={c.id + s} name={c.name} hue={c.hue} size={s} live={i % 3 === 0} verified={c.verified && s > 24} />))}<VerifiedBadge size={18} /></div>
      </section>
      <section>
        <h2 className="text-h3 text-fg-2">Resolvers · agents · holders · vaults</h2>
        <div className="mt-5 flex flex-wrap items-center gap-4">{["panel-7", "panel-2", "panel-9", "panel-4", "panel-11"].map((s) => <Identicon key={s} seed={s} size={48} kind="resolver" />)}{["agent-1", "agent-2", "agent-3", "agent-4"].map((s) => <Identicon key={s} seed={s} size={48} kind="agent" />)}{["whale.sol", "mint.sol", "orbit.otter"].map((s) => <Identicon key={s} seed={s} size={40} kind="holder" />)}<Identicon seed="you" kind="you" tone="#7d9dff" size={40} /></div>
        <div className="mt-4 flex flex-wrap gap-4"><VaultMark risk="Low" size={56} /><VaultMark risk="Medium" size={56} /><VaultMark risk="High" size={56} />{(["music", "irl", "gaming", "gameshow", "tv", "dice", "sports"] as const).map((k, i) => <IconTile key={k} name={k} size={56} tone={["#c06bff", "#ff7a59", "#56c2ff", "#e7b75f", "#ff5d8f", "#ffc43d", "#3ddc97"][i]} />)}</div>
      </section>
      <section>
        <h2 className="text-h3 text-fg-2">Ticker</h2>
        <div className="mt-4 text-[48px] font-semibold tracking-[-0.04em]"><Ticker value={n} format={(v) => `${fmt(v)} pts`} flash /></div>
      </section>
    </Page>
  );
}
