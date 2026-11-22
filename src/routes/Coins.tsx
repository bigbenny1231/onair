import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { motion } from "framer-motion";
import { Icon } from "@/components/icons";
import { api, coinPx, coinPxLabel, coins, compact, fmt, money, streams, useWallet } from "@/data";
import { Ticker } from "@/components/ui/Ticker";
import type { Coin } from "@/data/types";
import { CurveChart } from "@/components/charts/CurveChart";
import { HoldButton } from "@/components/ui/HoldButton";
import { Bar, Button, Chip, Glow, Micro, Segmented, Stat } from "@/components/ui";
import { StreamVideo } from "@/components/media/StreamVideo";
import { Page } from "@/components/layout/Shell";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { spring } from "@/design/tokens";
import { Identicon } from "@/components/marks";
import { Coin as CoinBadge } from "@/components/marks/bound";

export default function Coins() {
  const mode = useUI((s) => s.mode);
  return (
    <Page className="pt-10">
      <h1 className="display text-d2">Show Coins</h1>
      <p className="mt-2 max-w-[600px] text-[15px] text-fg-2">Every creator and show can launch a coin on a bonding curve. Holding unlocks perks, gated rooms and votes that spawn new markets. At 100% the coin graduates to an open market.</p>
      <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {coins.map((c, i) => { const cr = api.streams.creator(c.creatorId)!; const s = streams.find((x) => x.creatorId === c.creatorId); return (
          <motion.div key={c.sym} initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} transition={{ ...spring.smooth, delay: i * 0.05 }}>
            <Link to={`/coins/${c.sym}`}>
              <Glow className="overflow-hidden rounded-[22px] transition-transform duration-300 hover:-translate-y-1">
                <div className="relative h-28 overflow-hidden">{s && <img src={s.poster} alt="" className="h-full w-full object-cover opacity-60" />}<div className="absolute inset-0 bg-gradient-to-t from-ink-1 to-transparent" /></div>
                <div className="relative z-[2] -mt-8 p-5 pt-0">
                  <div className="flex items-end justify-between"><motion.div layoutId={`coin-av-${c.sym}`}><CoinBadge sym={c.sym} size={64} ring /></motion.div><span className={cn("num text-[13px] font-semibold", c.change24h >= 0 ? "text-yes" : "text-no")}>{c.change24h >= 0 ? "+" : ""}{c.change24h}% 24h</span></div>
                  <div className="num mt-3 text-[20px] font-semibold">${c.sym}</div>
                  <div className="text-[13px] text-fg-3">{cr.name} · {compact(c.holders)} holders</div>
                  <Bar value={(c.supply / c.maxSupply) * 100} color={c.hue} className="mt-4" />
                  <div className="mt-1.5 flex justify-between text-[11.5px] text-fg-3"><span>{Math.round((c.supply / c.maxSupply) * 100)}% to graduation</span><span className="num">{coinPxLabel(c.sym, mode)} / 1M</span></div>
                </div>
              </Glow>
            </Link>
          </motion.div>); })}
      </div>
    </Page>
  );
}

export function CoinDetail() {
  const { sym = "NOVA" } = useParams();
  const c = coins.find((x) => x.sym === sym) ?? coins[0];
  const cr = api.streams.creator(c.creatorId)!;
  const s = streams.find((x) => x.creatorId === c.creatorId);
  const w = useWallet();
  const mode = useUI((x) => x.mode);
  const held = w.positions.filter((p) => p.kind === "coin" && p.sym === c.sym).reduce((a, p) => a + p.size, 0);
  const [solIn, setSolIn] = useState(0.5);
  const [sec, setSec] = useState<"perks" | "votes" | "fund" | "holders">("perks");
  const q = api.coins.quote(c.sym, solIn);
  const supplyNow = api.coins.quote(c.sym, 0).after; // live supply from the curve service
  const price = api.coins.price(c.sym);
  return (
    <Page className="pt-6 md:pt-8">
      <Link to="/coins" className="inline-flex items-center gap-1.5 text-[13.5px] font-semibold text-fg-3 hover:text-fg-1"><Icon name="arrowLeft" size={15} />Show Coins</Link>
      <div className="surface relative mt-5 overflow-hidden rounded-[28px]">
        {s && <div className="absolute inset-0 opacity-35"><StreamVideo src={s.video} poster={s.poster} /></div>}
        <div className="absolute inset-0 bg-gradient-to-r from-ink-1 via-ink-1/85 to-ink-1/30" />
        <div className="relative flex flex-wrap items-center gap-5 p-6 md:p-8">
          <motion.div layoutId={`coin-av-${c.sym}`}><CoinBadge sym={c.sym} size={84} ring /></motion.div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2"><h1 className="num text-[30px] font-semibold tracking-[-0.03em]">${c.sym}</h1>{s && <Link to={`/live/${s.id}`}><Chip tone="tally"><Icon name="live" size={12} />Live now</Chip></Link>}</div>
            <div className="text-[14px] text-fg-2">{cr.name} · @{cr.handle}</div>
          </div>
          <div className="basis-full sm:basis-auto sm:text-right"><div className="text-[26px] font-semibold tracking-[-0.03em] md:text-[30px]"><Ticker value={coinPx(c.sym, mode)} format={(v) => (mode === "play" ? fmt(Math.round(v)) : v.toFixed(3))} flash /> <span className="num text-[14px] text-fg-3">{mode === "play" ? "pts" : "SOL"} / 1M</span></div><div className={cn("num text-[13px] font-semibold", c.change24h >= 0 ? "text-yes" : "text-no")}>{c.change24h >= 0 ? "+" : ""}{c.change24h}% today</div></div>
        </div>
        <div className="relative grid grid-cols-2 gap-5 border-t border-line-1 p-6 md:grid-cols-4 md:px-8">
          <Stat label="Market cap" value={`${compact(price * supplyNow * 1e6 * (mode === "play" ? 100 : 1))} ${mode === "play" ? "pts" : "SOL"}`} sub="circulating" />
          <Stat label="Holders" value={fmt(c.holders)} />
          <Stat label="You hold" value={compact(held)} sub={held ? c.perks.filter((p) => held >= p.hold).at(-1)?.name ?? "No perks yet" : "No perks yet"} />
          <div><Micro>Curve progress</Micro><div className="num mt-1.5 text-[22px] font-semibold">{Math.round((supplyNow / c.maxSupply) * 100)}%</div><Bar value={(supplyNow / c.maxSupply) * 100} color={c.hue} className="mt-2" /></div>
        </div>
      </div>

      <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="surface rounded-[24px] p-5 md:p-6">
          <div className="flex items-end justify-between"><div><h2 className="text-h3">Bonding curve</h2><p className="mt-1 text-[13px] text-fg-3">Price rises as supply is bought. White marks where your buy lands.</p></div></div>
          <div className="mt-4"><CurveChart supply={supplyNow} max={c.maxSupply} after={q.after} hue={c.hue} fmtPrice={(p) => (mode === "play" ? `${fmt(Math.round(p * 1e8))} pts` : `${(p * 1e6).toFixed(3)} SOL`)} /></div>
        </div>
        <BuyPanel c={c} solIn={solIn} setSolIn={setSolIn} q={q} />
      </div>

      <Segmented className="mt-6 w-full md:hidden" value={sec} onChange={setSec} options={[{ v: "perks", l: "Perks" }, { v: "votes", l: "Votes" }, ...(c.fund ? [{ v: "fund" as const, l: "Fund" }] : []), { v: "holders", l: "Holders" }]} />
      <div className="mt-4 grid grid-cols-1 gap-6 md:mt-6 lg:grid-cols-2">
        <section className={cn("surface rounded-[24px] p-5 md:p-6", sec !== "perks" && "hidden md:block")}>
          <h2 className="flex items-center gap-2 text-h3"><Icon name="gift" size={17} className="text-tally" />Perks</h2><p className="mt-1 text-[13px] text-fg-3">Unlocked automatically by what you hold.</p>
          <div className="mt-4 space-y-2">{c.perks.map((p, i) => { const ok = held >= p.hold; const prev = i ? c.perks[i - 1].hold : 0; const prog = ok ? 100 : Math.max(0, ((held - prev) / (p.hold - prev)) * 100); return (
            <div key={p.name} className={cn("flex items-center gap-3 rounded-[16px] border p-3.5", ok ? "border-yes/25 bg-yes-soft" : "border-line-1")}>
              <span className={cn("grid h-10 w-10 shrink-0 place-items-center rounded-[12px]", ok ? "bg-yes text-ink-0" : "bg-white/[.05] text-fg-3")}>{ok ? <Icon name="check" size={17} /> : <Icon name="lock" size={16} />}</span>
              <div className="min-w-0 flex-1"><div className="text-[14px] font-semibold">{p.name}</div><div className="text-[12px] text-fg-3">{p.desc}</div>{!ok && <Bar value={prog} color={c.hue} className="mt-2 h-1" />}</div>
              <span className="num shrink-0 text-[12px] text-fg-3">{compact(p.hold)}</span>
            </div>); })}</div>
        </section>
        <div className="space-y-6 max-md:space-y-0">
          <section className={cn("surface rounded-[24px] p-5 md:p-6", sec !== "votes" && "hidden md:block")}>
            <h2 className="flex items-center gap-2 text-h3"><Icon name="vote" size={17} className="text-play" />Holder votes</h2><p className="mt-1 text-[13px] text-fg-3">Passing votes can spawn new markets on stream.</p>
            <div className="mt-4 space-y-5">{c.votes.map((v) => <VoteRow key={v.id} v={v} />)}</div>
          </section>
          {c.fund && <section className={cn("surface rounded-[24px] p-5 md:p-6", sec !== "fund" && "hidden md:block")}>
            <div className="flex items-center gap-2 text-micro uppercase text-fg-3"><Icon name="fund" size={14} />Fundraise</div>
            <h2 className="mt-2 text-h3">{c.fund.title}</h2>
            <div className="num mt-3 text-[30px] font-semibold tracking-[-0.03em]">{money(mode === "play" ? c.fund.raised * 100 : c.fund.raised, mode)} <span className="text-[14px] text-fg-3">of {money(mode === "play" ? c.fund.goal * 100 : c.fund.goal, mode)}</span></div>
            <Bar value={(c.fund.raised / c.fund.goal) * 100} color="#23e5a1" className="mt-3 h-2" />
            <p className="mt-2 text-[12.5px] text-fg-3">{fmt(c.fund.backers)} backers · held in on-chain escrow, released when holders approve each milestone.</p>
          </section>}
          <section className={cn("surface rounded-[24px] p-5 md:p-6", sec !== "holders" && "hidden md:block")}>
            <h2 className="text-h3">Top holders</h2>
            <div className="mt-3 divide-y divide-line-1">{c.topHolders.map((h, i) => <div key={h.name} className="flex items-center gap-3 py-2.5 text-[13.5px]"><span className="num w-4 text-fg-3">{i + 1}</span><Identicon seed={h.name} kind="holder" size={26} /><span className="flex-1">{h.name}</span><span className="num text-fg-2">{h.amount}M</span><span className="num w-14 text-right text-fg-3">{((h.amount / c.supply) * 100).toFixed(1)}%</span></div>)}</div>
          </section>
        </div>
      </div>
    </Page>
  );
}

function BuyPanel({ c, solIn, setSolIn, q }: { c: Coin; solIn: number; setSolIn: (n: number) => void; q: ReturnType<typeof api.coins.quote> }) {
  const mode = useUI((s) => s.mode); const toast = useUI((s) => s.toast);
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [st, setSt] = useState<"idle" | "pending" | "done">("idle");
  const unit = mode === "play" ? solIn * 100 : solIn;
  const next = c.perks.find((p) => p.hold > q.tokens);
  return (
    <aside className="surface h-fit rounded-[24px] p-5">
      <Segmented className="w-full" value={side} onChange={setSide} options={[{ v: "buy", l: "Buy" }, { v: "sell", l: "Sell" }]} />
      <div className="mt-5 flex h-14 items-center rounded-[14px] bg-white/[.04] px-4 ring-1 ring-line-1"><input aria-label="Amount" inputMode="decimal" value={mode === "play" ? Math.round(unit) : solIn} onChange={(e) => setSolIn(Math.max(0, (+e.target.value || 0) / (mode === "play" ? 100 : 1)))} className="num w-full bg-transparent text-[22px] font-semibold outline-none" /><span className="text-[13px] text-fg-3">{mode === "play" ? "pts" : "SOL"}</span></div>
      <div className="mt-2 grid grid-cols-4 gap-1.5">{[0.1, 0.5, 1, 5].map((x) => <button key={x} onClick={() => setSolIn(x)} className={cn("num h-8 rounded-[9px] text-[12.5px] font-semibold", solIn === x ? "bg-fg-1 text-ink-0" : "bg-white/[.05] text-fg-2")}>{mode === "play" ? x * 100 : x}</button>)}</div>
      <div className="mt-5 space-y-2 rounded-[14px] bg-white/[.025] p-3.5 text-[13px]">
        <div className="flex justify-between"><span className="text-fg-3">You receive</span><span className="num font-semibold">{compact(q.tokens)} ${c.sym}</span></div>
        <div className="flex justify-between"><span className="text-fg-3">Price impact</span><span className={cn("num font-semibold", q.impact > 2 && "text-warn")}>{q.impact.toFixed(3)}%</span></div>
        <div className="flex justify-between"><span className="text-fg-3">Unlocks</span><span className="font-semibold">{c.perks.filter((p) => q.tokens >= p.hold).at(-1)?.name ?? "—"}</span></div>
        {next && <div className="flex justify-between text-[12px]"><span className="text-fg-3">Next perk</span><span className="text-fg-2">{next.name} at {compact(next.hold)}</span></div>}
      </div>
      <div className="mt-5"><HoldButton tone="primary" state={st} disabled={side === "sell"} onConfirm={async () => { setSt("pending"); await api.coins.buy({ sym: c.sym, sol: solIn, mode }); setSt("done"); toast({ title: `Bought ${compact(q.tokens)} $${c.sym}`, body: "Perks unlock instantly", tone: "yes" }); setTimeout(() => setSt("idle"), 1400); }}>{side === "sell" ? "You don't hold any yet" : `Hold to buy $${c.sym}`}</HoldButton></div>
      <p className="mt-3 flex items-center gap-1.5 text-[11.5px] text-fg-3"><Icon name="spark" size={12} />1% creator fee · 0.5% to the holder fund</p>
    </aside>
  );
}

function VoteRow({ v }: { v: Coin["votes"][number] }) {
  const [mine, setMine] = useState<number | null>(null);
  const toast = useUI((s) => s.toast);
  const split = mine === null ? v.split : mine === 0 ? Math.min(99, v.split + 1) : Math.max(1, v.split - 1);
  return (
    <div>
      <div className="flex items-start justify-between gap-3"><div className="text-[14.5px] font-semibold">{v.q}</div><span className="shrink-0 text-[12px] text-fg-3">{v.endsIn} left</span></div>
      <div className="mt-2 flex h-2 gap-1"><motion.span className="rounded-full bg-fg-1" animate={{ flexGrow: split }} style={{ flexBasis: 0 }} transition={spring.smooth} /><motion.span className="rounded-full bg-white/15" animate={{ flexGrow: 100 - split }} style={{ flexBasis: 0 }} transition={spring.smooth} /></div>
      <div className="num mt-1 flex justify-between text-[11.5px] text-fg-3"><span>{v.options[0]} {split}%</span><span>{100 - split}% {v.options[1]}</span></div>
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        {v.options.map((o, i) => <Button key={o} size="sm" variant={mine === i ? "primary" : "secondary"} onClick={() => { setMine(i); toast({ title: `Voted "${o}"`, body: "Weighted by your holdings", tone: "neutral" }); }}>{mine === i && <Icon name="check" size={13} />}{o}</Button>)}
        {v.spawnsMarket && <Chip className="h-6"><Icon name="spark" size={11} />Spawns a market</Chip>}
      </div>
    </div>
  );
}
