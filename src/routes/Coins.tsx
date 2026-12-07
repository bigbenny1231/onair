import { isHiddenId } from "@/data/curation";
import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { motion } from "framer-motion";
import { Icon } from "@/components/icons";
import { api, coinPx, coinPxFmt, coinPxLabel, coins, compact, fmt, GRADUATION_M, GRADUATION_SOL, money, onChain, pxPer1K, useApiList, useCatalogVersion, useHouseOnline, useLiveCall } from "@/data";
import type { Stream } from "@/data/types";
import { Ticker } from "@/components/ui/Ticker";
import type { Coin } from "@/data/types";
import { CurveChart, CurvePriceOnly } from "@/components/charts/CurveChart";
import { Bar, Button, Chip, Micro, Segmented, Stat } from "@/components/ui";
import { StreamVideo } from "@/components/media/StreamVideo";
import { Page, PageHead } from "@/components/layout/Shell";
import { NotFound } from "@/components/layout/NotFound";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { spring } from "@/design/tokens";
import { Identicon } from "@/components/marks";
import { Coin as CoinBadge } from "@/components/marks/bound";
import { HolderMoments, LevelPill, RisksDisclosure, ShowCoinCard, ShowCoinSteps, ShowCoinTip, TierLadder, tint, useShowCoin } from "@/components/coins";
import { CoinTrade } from "@/components/coins/sheet";
import { changeLabel, changePeriod, changeTone, costIn, holdersLabel, knows } from "@/components/coins/model";

export default function Coins() {
  const [by, setBy] = useState<"rising" | "held">("rising");
  const mode = useUI((s) => s.mode);
  // Mock: the sample coins. On chain: the coins the indexer catalogs in this mode, with indexed holders.
  const { items, loading, error } = useApiList(`coins:${mode}`, () => api.coins.list(), coins);
  const ranked = items.filter((c) => !isHiddenId(c.creatorId)).sort((a, b) => (by === "rising" ? b.change24h - a.change24h : b.holders - a.holders));
  return (
    <Page className="pt-10">
      <PageHead kicker="Show Coins" title="Back the creators you watch." sub="A Show Coin is a creator's own coin. Hold it to unlock perks in their streams. The more you hold, the higher your level." right={<ShowCoinTip align="right" />} />
      <ShowCoinSteps className="mt-8" />
      <div className="mt-8"><Segmented size="sm" value={by} onChange={setBy} options={[{ v: "rising", l: <><Icon name="trendUp" size={13} />Rising</> }, { v: "held", l: <><Icon name="users" size={13} />Most holders</> }]} /></div>
      <motion.div layout className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {ranked.map((c, i) => (
          <motion.div key={c.sym} data-coin={c.sym} layout initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} transition={{ ...spring.smooth, delay: i * 0.05 }}>
            <ShowCoinCard sym={c.sym} rank={by === "rising" ? `#${i + 1} today` : `#${i + 1} by holders`} />
          </motion.div>))}
      </motion.div>
      {!ranked.length && <div className="surface mt-4 grid place-items-center rounded-[22px] px-5 py-12 text-center text-[13.5px] text-fg-3">{loading ? "Loading…" : error ? "Couldn't load, retrying…" : "No Show Coins on chain in this mode yet."}</div>}
    </Page>
  );
}

export function CoinDetail() {
  const { sym } = useParams();
  const mode = useUI((s) => s.mode);
  useCatalogVersion();
  // Mock: the sample coins. On chain: the coin as the chain and the indexer have it (votes, fund, holders), the same list the Coins page reads;
  // a symbol the chain does not have in this mode is not found.
  const list = useApiList(`coins:${mode}`, () => api.coins.list(), coins);
  const c = list.items.find((x) => x.sym === sym);
  if (c && coins.some((x) => x.sym === c.sym)) return <CoinView c={c} />;
  if (c || list.loading || (list.error && !list.items.length)) return <Page className="pt-10"><div className="skeleton h-[420px] rounded-[24px]" /></Page>;
  return <NotFound what="Show Coin" back="/coins" label="Show Coins" />;
}

/** Whether a coin's stream is on air now: a house channel while its feed flows; a creator stream while it has a call open on chain. Mock: the simulated streams. */
function useLiveNow(s: Stream | undefined): boolean {
  const creator = !!s && s.kind !== "house";
  const call = useLiveCall(s?.id ?? "", onChain && creator);
  const houseOn = useHouseOnline(s && s.kind === "house" ? s.id : undefined);
  if (!s) return false;
  if (!onChain) return true;
  if (!creator) return houseOn;
  return !!call && (call.status === "open" || call.status === "closed" || call.status === "watch");
}

function CoinView({ c }: { c: Coin }) {
  const v = useShowCoin(c.sym)!;
  const { cr, held, lvl, mode } = v;
  const s = v.stream;
  const open = useUI((x) => x.open);
  const [sec, setSec] = useState<"votes" | "fund" | "holders">("votes");
  const supplyNow = api.coins.quote(c.sym, 0).after; // live supply from the curve service
  const price = api.coins.price(c.sym);
  const liveNow = useLiveNow(s);
  // The graduation point and the curve: the coin's own DBC config on chain (unknown until its pool is read), the shared demo curve in the mock.
  const curve = onChain ? api.coins.curve?.(c.sym) : { maxM: GRADUATION_M, gradSol: GRADUATION_SOL, priceAt: undefined };
  const supplyKnown = knows(c, "supply") && !!curve && curve.maxM > 0;
  const progress = supplyKnown ? Math.min(100, (supplyNow / curve!.maxM) * 100) : undefined;
  const showHolders = !onChain || c.topHolders.length > 0;
  const fanCost = costIn(c.sym, Math.max(0, (lvl.next?.hold ?? 0) - held), mode);
  return (
    <Page className="pt-6 md:pt-8">
      <Link to="/coins" className="inline-flex items-center gap-1.5 text-[13.5px] font-semibold text-fg-3 hover:text-fg-1"><Icon name="arrowLeft" size={15} />Show Coins</Link>

      {/* 1 — what it is, why hold, where you stand */}
      <div className="surface relative mt-5 overflow-hidden rounded-[28px]">
        {s && <div className="absolute inset-0 opacity-30"><StreamVideo src={s.video} poster={s.poster} bare /></div>}
        <div className="absolute inset-0 bg-gradient-to-r from-ink-1 via-ink-1/90 to-ink-1/40" />
        <div className="absolute inset-0" style={{ background: `radial-gradient(70% 90% at 0% 0%, ${tint(c.hue, 16)}, transparent 60%)` }} />
        <div className="relative grid gap-6 p-5 md:p-8 lg:grid-cols-[minmax(0,1fr)_340px] lg:items-end">
          <div className="min-w-0">
            <div className="flex items-center gap-4">
              <motion.div layoutId={`coin-av-${c.sym}`}><CoinBadge sym={c.sym} size={72} ring /></motion.div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2"><h1 className="num text-[28px] font-semibold tracking-[-0.03em] md:text-[32px]">${c.sym}</h1><span className="rounded-full px-2 py-0.5 text-[10.5px] font-bold uppercase tracking-[.1em]" style={{ color: c.hue, background: tint(c.hue, 14) }}>Show Coin</span><ShowCoinTip /></div>
                <div className="flex flex-wrap items-center gap-2 text-[13.5px] text-fg-2">{cr.name} · @{cr.handle}{s && liveNow && <Link to={`/live/${s.id}`}><Chip tone="tally"><span className="live-dot h-1.5 w-1.5 rounded-full bg-tally" />Live now</Chip></Link>}</div>
              </div>
            </div>
            <p className="mt-5 max-w-[620px] text-[24px] font-semibold leading-[1.15] tracking-[-0.03em] md:text-[30px]">Back {cr.name}. <span className="text-fg-2">{c.perks.length ? <>Hold ${c.sym} to unlock perks in their streams.</> : <>Hold ${c.sym} to back their show.</>}</span></p>
            <div className="mt-4 flex flex-wrap gap-2">{c.perks.slice(0, 3).map((p) => <span key={p.tier} className="inline-flex h-8 items-center gap-1.5 rounded-full bg-white/[.06] px-3 text-[12.5px] font-semibold text-fg-1 ring-1 ring-line-1"><Icon name={p.icon} size={14} style={{ color: c.hue }} />{p.name}</span>)}{c.perks.length > 3 && <span className="inline-flex h-8 items-center rounded-full px-2 text-[12.5px] text-fg-3">+{c.perks.length - 3} more levels</span>}</div>
            <div className="mt-6 flex items-center gap-3">
              <button onClick={() => open({ k: "coin", sym: c.sym, streamId: s?.id })} className="press inline-flex h-12 min-w-0 flex-1 items-center justify-center gap-2 rounded-[14px] px-4 text-[15px] sm:px-5 font-semibold text-ink-0 sm:flex-none shadow-[0_14px_36px_-14px_var(--h)] transition-[filter] hover:brightness-110" style={{ background: c.hue, ["--h" as string]: c.hue }}>
                <span className="leading-tight">{lvl.next ? <>{lvl.idx >= 0 ? `Level up to ${lvl.next.tier}` : `Get $${c.sym}`} · <span className="whitespace-nowrap">{money(fanCost, mode)}</span></> : `Buy more $${c.sym}`}</span><Icon name="arrowRight" size={16} className="shrink-0" />
              </button>
              {s && <Link to={`/live/${s.id}`} className="shrink-0" aria-label={liveNow ? "Watch live" : "Open stream"}><Button variant="secondary" size="lg" className="max-sm:w-12 max-sm:px-0"><Icon name="play" size={15} /><span className="hidden sm:inline">{liveNow ? "Watch live" : "Open stream"}</span></Button></Link>}
            </div>
          </div>
          {/* your position */}
          <div className="rounded-[20px] p-4 ring-1 backdrop-blur-md" style={{ background: "rgba(11,11,15,.6)", ["--tw-ring-color" as string]: tint(c.hue, 24) }}>
            <div className="flex items-center justify-between"><Micro>{c.perks.length > 0 ? "Your level" : "You hold"}</Micro>{c.perks.length > 0 ? <LevelPill c={c} idx={lvl.idx} size="sm" /> : <span className="text-[12px] font-semibold text-fg-3">{held > 0 ? "Holder" : "Not a holder yet"}</span>}</div>
            <div className="num mt-2 text-[26px] font-semibold tracking-[-0.03em]">{fmt(held)} <span className="text-[13px] font-medium text-fg-3">${c.sym}</span></div>
            <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-white/[.08]"><motion.div className="h-full rounded-full" style={{ background: c.hue }} initial={{ width: 0 }} animate={{ width: `${lvl.prog}%` }} transition={spring.smooth} /></div>
            <div className="mt-1.5 text-[12px] text-fg-3">{lvl.next ? <>{compact(lvl.toNext)} more to <b className="font-semibold text-fg-2">{lvl.next.tier}</b>: {lvl.next.name.toLowerCase()}</> : (c.perks.length ? "Top level reached" : "No holder levels set yet")}</div>
            <div className="num mt-4 grid grid-cols-3 gap-2 border-t border-line-1 pt-3 text-[11px] text-fg-4">
              <div><div className="uppercase tracking-[.1em]">Price / 1K</div><div className="mt-0.5 text-[14px] font-semibold text-fg-1"><Ticker value={coinPx(c.sym, mode)} format={coinPxFmt(mode)} flash /> <span className="text-[10.5px] text-fg-3">{mode === "play" ? "pts" : "SOL"}</span></div></div>
              <div><div className="uppercase tracking-[.1em]">{changePeriod(c)}</div><div className={cn("mt-0.5 text-[14px] font-semibold", changeTone(c))}>{changeLabel(c)}</div></div>
              <div><div className="uppercase tracking-[.1em]">Holders</div><div className="mt-0.5 text-[14px] font-semibold text-fg-1">{holdersLabel(c, compact)}</div></div>
            </div>
          </div>
        </div>
      </div>

      <ScreeningBanner sym={c.sym} />

      {/* 2 — what you get + how to buy */}
      <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
        <section className="surface rounded-[24px] p-5 md:p-6">
          <div className="flex items-end justify-between gap-3"><div><h2 className="flex items-center gap-2 text-h3"><Icon name="gift" size={17} style={{ color: c.hue }} />Holder levels</h2><p className="mt-1 text-[13px] text-fg-3">{c.perks.length ? "Perks unlock automatically from what you hold. Costs use the live price." : "The creator hasn't set any holder perks yet. Holding the coin still backs them."}</p></div></div>
          {c.perks.length > 0 && <div className="mt-4"><TierLadder c={c} held={held} mode={mode} /></div>}
        </section>
        <aside className="space-y-4 lg:sticky lg:top-[88px] lg:self-start">
          <div className="surface rounded-[24px] p-5"><CoinTrade sym={c.sym} /></div>
          <RisksDisclosure sym={c.sym} />
        </aside>
      </div>

      <ShowCoinSteps className="mt-6" hue={c.hue} />
      <HolderMoments sym={c.sym} streamId={s?.id} className="mt-10" />

      {/* 3 — the market underneath */}
      <section className="mt-12">
        <h2 className="text-h2">The market</h2><p className="mt-1 text-[14px] text-fg-3">For the curious: how ${c.sym} is priced and who holds it.</p>
        <div className="surface mt-4 grid grid-cols-2 gap-5 rounded-[24px] p-5 md:grid-cols-4 md:p-6">
          <Stat label="Market cap" value={price > 0 && supplyKnown ? `${compact(price * supplyNow * 1e6 * (mode === "play" ? 100 : 1))} ${mode === "play" ? "pts" : "SOL"}` : "—"} sub="sold on the curve" />
          <Stat label="Holders" value={holdersLabel(c, fmt)} />
          <Stat label="Price / 1K" value={coinPxLabel(c.sym, mode)} sub={<span className={changeTone(c)}>{changeLabel(c)} today</span>} />
          <div><Micro>Curve progress</Micro><div className="num mt-1.5 text-[22px] font-semibold">{progress !== undefined ? `${Math.round(progress)}%` : "—"}</div><Bar value={progress ?? 0} color={c.hue} className="mt-2" /></div>
        </div>
        <div className="surface mt-4 rounded-[24px] p-5 md:p-6">
          <h3 className="text-h3">Bonding curve</h3><p className="mt-1 text-[13px] text-fg-3">Price rises as supply is bought and falls as it's sold. {curve && curve.maxM > 0 ? <>At {curve.maxM >= 10 ? fmt(curve.maxM) : curve.maxM.toFixed(2)}M tokens sold ({mode === "play" ? `${fmt(curve.gradSol * 100)} points` : `${fmt(curve.gradSol, curve.gradSol < 10 ? 2 : 0)} SOL`} raised) the coin</> : "When the curve fills, the coin"} graduates to an open pool and its liquidity is locked forever.</p>
          <div className="mt-4">{curve && curve.maxM > 0 ? <CurveChart supply={supplyNow} max={curve.maxM} hue={c.hue} fmtPrice={(p) => pxPer1K(p, mode)} priceAt={curve.priceAt} /> : <CurvePriceOnly price={price} supply={knows(c, "supply") ? supplyNow : undefined} fmtPrice={(p) => pxPer1K(p, mode)} />}</div>
        </div>
      </section>

      <Segmented className="mt-6 w-full md:hidden" value={sec} onChange={setSec} options={[{ v: "votes", l: "Votes" }, ...(c.fund ? [{ v: "fund" as const, l: "Fund" }] : []), ...(showHolders ? [{ v: "holders" as const, l: "Holders" }] : [])]} />
      <div className="mt-4 grid grid-cols-1 gap-6 md:mt-6 lg:grid-cols-2">
        <section className={cn("surface rounded-[24px] p-5 md:p-6", sec !== "votes" && "hidden md:block")}>
          <h2 className="flex items-center gap-2 text-h3"><Icon name="vote" size={17} className="text-play" />Holder votes</h2><p className="mt-1 text-[13px] text-fg-3">Voters and up decide. Passing votes can spawn new markets on stream.</p>
          <div className="mt-4 space-y-5">{c.votes.map((v) => <VoteRow key={v.id} v={v} sym={c.sym} />)}{!c.votes.length && <p className="text-[13px] text-fg-3">No holder votes open right now.</p>}</div>
        </section>
        <div className="space-y-6 max-md:space-y-0">
          {c.fund && <section className={cn("surface rounded-[24px] p-5 md:p-6", sec !== "fund" && "hidden md:block")}>
            <div className="flex items-center gap-2 text-micro uppercase text-fg-3"><Icon name="fund" size={14} />Fundraise</div>
            <h2 className="mt-2 text-h3">{c.fund.title}</h2>
            <div className="num mt-3 text-[30px] font-semibold tracking-[-0.03em]">{money(mode === "play" ? c.fund.raised * 100 : c.fund.raised, mode)} <span className="text-[14px] text-fg-3">of {money(mode === "play" ? c.fund.goal * 100 : c.fund.goal, mode)}</span></div>
            <Bar value={(c.fund.raised / c.fund.goal) * 100} color="#23e5a1" className="mt-3 h-2" />
            <p className="mt-2 text-[12.5px] text-fg-3">{fmt(c.fund.backers)} backers · held in on-chain escrow, released when holders approve each milestone.</p>
            {c.fund.chain && <FundActions sym={c.sym} fund={c.fund} />}
          </section>}
          {showHolders && <section className={cn("surface rounded-[24px] p-5 md:p-6", sec !== "holders" && "hidden md:block")}>
            <h2 className="text-h3">Top holders</h2>
            <div className="mt-3 divide-y divide-line-1">{c.topHolders.map((h, i) => <div key={h.name} className="flex items-center gap-3 py-2.5 text-[13.5px]"><span className="num w-4 text-fg-3">{i + 1}</span><Identicon seed={h.name} kind="holder" size={26} /><span className="flex-1">{h.name}</span><span className="num text-fg-2">{h.amount}M</span><span className="num w-14 text-right text-fg-3">{knows(c, "supply") && c.supply > 0 ? `${((h.amount / c.supply) * 100).toFixed(1)}%` : "—"}</span></div>)}</div>
          </section>}
        </div>
      </div>
    </Page>
  );
}

function VoteRow({ v, sym }: { v: Coin["votes"][number]; sym: string }) {
  const [mine, setMine] = useState<number | null>(v.chain?.mine?.option ?? null);
  const [busy, setBusy] = useState(false);
  const toast = useUI((s) => s.toast);
  const mode = useUI((s) => s.mode);
  // On chain the split is the real tally (locked tokens); the sample nudge only applies to the demo
  const split = v.chain || mine === null ? v.split : mine === 0 ? Math.min(99, v.split + 1) : Math.max(1, v.split - 1);
  const chain = v.chain;
  const cast = async (i: 0 | 1, o: string) => {
    if (!chain) { setMine(i); toast({ title: `Voted "${o}"`, body: "Weighted by your holdings", tone: "neutral" }); return; }
    if (busy || !api.coins.castVote) return;
    setBusy(true);
    try { const r = await api.coins.castVote({ sym, voteId: v.id, option: i, mode }); setMine(i); toast({ title: `Voted "${o}"`, body: `${fmt(r.locked)} $${sym} locked until the vote ends`, tone: "neutral" }); }
    catch (e) { toast({ title: (e as Error).message, tone: "no" }); }
    setBusy(false);
  };
  const act = async (f: () => Promise<unknown>, done: string) => { if (busy) return; setBusy(true); try { await f(); toast({ title: done, tone: "neutral" }); } catch (e) { toast({ title: (e as Error).message, tone: "no" }); } setBusy(false); };
  const settle = async () => {
    if (busy || !api.coins.settleVote) return;
    setBusy(true);
    try { await api.coins.settleVote({ sym, voteId: v.id, mode }); toast({ title: chain?.open ? "Vote settled" : "Tokens unlocked", tone: "neutral" }); }
    catch (e) { toast({ title: (e as Error).message, tone: "no" }); }
    setBusy(false);
  };
  return (
    <div>
      <div className="flex items-start justify-between gap-3"><div className="text-[14.5px] font-semibold">{v.q}</div><span className="shrink-0 text-[12px] text-fg-3">{chain && !chain.open ? v.endsIn : `${v.endsIn} left`}</span></div>
      <div className="mt-2 flex h-2 gap-1"><motion.span className="rounded-full bg-fg-1" animate={{ flexGrow: split }} style={{ flexBasis: 0 }} transition={spring.smooth} /><motion.span className="rounded-full bg-white/15" animate={{ flexGrow: 100 - split }} style={{ flexBasis: 0 }} transition={spring.smooth} /></div>
      <div className="num mt-1 flex justify-between text-[11.5px] text-fg-3"><span>{v.options[0]} {split}%</span><span>{100 - split}% {v.options[1]}</span></div>
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        {(!chain || chain.open) && v.options.map((o, i) => <Button key={o} size="sm" variant={mine === i ? "primary" : "secondary"} disabled={busy || (!!chain && mine !== null && mine !== i)} onClick={() => void cast(i as 0 | 1, o)}>{mine === i && <Icon name="check" size={13} />}{o}</Button>)}
        {chain && (chain.canExecute || chain.mine?.canUnlock) && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void settle()}>{chain.open ? "Settle vote" : "Unlock tokens"}</Button>}
        {chain?.spend?.canPay && api.coins.payoutSpend && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void act(() => api.coins.payoutSpend!({ sym, voteId: v.id, mode }), "Paid out")}>Pay out</Button>}
        {chain?.spend?.canVeto && api.coins.vetoVote && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void act(() => api.coins.vetoVote!({ sym, voteId: v.id, mode }), "Veto staked")}>{chain.spend.vetoStaked ? "Add to veto" : "Veto"}</Button>}
        {chain?.spend?.vetoStaked && api.coins.releaseVeto && <Button size="sm" variant="secondary" disabled={busy || !chain.spend.canReleaseVeto} onClick={() => void act(() => api.coins.releaseVeto!({ sym, voteId: v.id, mode }), "Veto stake returned")}>{chain.spend.canReleaseVeto ? "Release veto stake" : "Veto stake locked"}</Button>}
        {chain?.spend?.canVeto && chain.spend.timelockEndsAt ? <span className="text-[12px] text-fg-3">veto window ends in {Math.max(1, Math.ceil((chain.spend.timelockEndsAt - Date.now()) / 3_600_000))} h</span> : null}
        {chain?.spend?.canVeto && chain.spend.vetoWhileOpen ? <span className="text-[12px] text-fg-3">{chain.spend.vetoDoubles === false ? "a veto now counts once (last 5 minutes)" : "a veto now counts double"}</span> : null}
        {v.spawnsMarket && <Chip className="h-6"><Icon name="spark" size={11} />Spawns a market</Chip>}
      </div>
    </div>
  );
}

/** On chain: back the fund, or take a failed fund's share back (same button style as the vote row). */
function FundActions({ sym, fund }: { sym: string; fund: NonNullable<Coin["fund"]> }) {
  const mode = useUI((st) => st.mode); const toast = useUI((st) => st.toast);
  const [busy, setBusy] = useState(false);
  const ch = fund.chain!;
  const amount = mode === "play" ? 100 : 0.1;
  const run = async (f: () => Promise<unknown>, done: string) => { if (busy) return; setBusy(true); try { await f(); toast({ title: done, tone: "neutral" }); } catch (e) { toast({ title: (e as Error).message, tone: "no" }); } setBusy(false); };
  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      {ch.canBack && api.coins.backFund && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run(() => api.coins.backFund!({ sym, fundId: ch.id, amount, mode }), `Backed with ${money(amount, mode)}`)}>Back it · {money(amount, mode)}</Button>}
      {ch.canProposeRelease && api.coins.proposeRelease && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run(() => api.coins.proposeRelease!({ sym, fundId: ch.id, mode }), "Release vote opened")}>Propose release</Button>}
      {ch.release?.open && <span className="text-[12px] text-fg-3">release vote open</span>}
      {ch.release && !ch.release.open && api.coins.releaseMilestone && <Button size="sm" variant="secondary" disabled={busy || !ch.release.canRelease} title={ch.release.releaseNote} onClick={() => void run(() => api.coins.releaseMilestone!({ sym, fundId: ch.id, mode }), "Milestone settled")}>Release milestone</Button>}
      {ch.canBackerVote && api.coins.backerVote && (["yes", "no"] as const).map((c) => <Button key={c} size="sm" variant={ch.backerVoted === c ? "primary" : "secondary"} disabled={busy} onClick={() => void run(() => api.coins.backerVote!({ sym, fundId: ch.id, approve: c === "yes", mode }), c === "yes" ? "Release approved" : "Release rejected")}>{ch.backerVoted === c && <Icon name="check" size={13} />}{c === "yes" ? "Approve release" : "Reject release"}</Button>)}
      {ch.canRefund && api.coins.refundFund && <Button size="sm" variant="secondary" disabled={busy} onClick={() => void run(() => api.coins.refundFund!({ sym, fundId: ch.id, mode }), "Refunded")}>Take my share back</Button>}
      {ch.mine ? <span className="num text-[12px] text-fg-3">you backed {money(mode === "play" ? ch.mine * 100 : ch.mine, mode)}</span> : null}
    </div>
  );
}

/** On chain: the agents refetch the screened metadata when the coin page opens; if the host serves other bytes now, say so (the screening no longer describes the coin). */
function ScreeningBanner({ sym }: { sym: string }) {
  const mode = useUI((s) => s.mode);
  const [status, setStatus] = useState<string>();
  useEffect(() => {
    let live = true;
    setStatus(undefined);
    void api.coins.screening?.(sym, mode).then((r) => live && setStatus(r?.status), () => undefined);
    return () => { live = false; };
  }, [sym, mode]);
  if (status !== "changed") return null;
  return (
    <div role="alert" className="mt-4 flex items-start gap-2.5 rounded-[14px] bg-warn/10 p-3.5 text-[13px] leading-relaxed text-fg-2 ring-1 ring-warn/25"><Icon name="proof" size={15} className="mt-0.5 shrink-0 text-warn" /><span>This coin's metadata changed after it was screened. What you see here is not what the screener judged, so buying is paused until it is screened again.</span></div>
  );
}
