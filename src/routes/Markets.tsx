import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { motion } from "framer-motion";
import { Icon } from "@/components/icons";
import { api, compact, fmt, markOf, maxLeverage, money, onChain, perps, segmentMarkets, streams, toUnit, useApiList, useMark, useWallet } from "@/data";
import type { Position } from "@/data/types";
import { LiveChart } from "@/components/charts/LiveChart";
import { HoldButton } from "@/components/ui/HoldButton";
import { Ticker } from "@/components/ui/Ticker";
import { Bar, Button, Chip, Micro, Segmented, Stat } from "@/components/ui";
import { StreamVideo } from "@/components/media/StreamVideo";
import { Page, PageHead } from "@/components/layout/Shell";
import { NotFound } from "@/components/layout/NotFound";
import type { Perp } from "@/data/types";
import { PerpCard } from "@/components/markets/PerpCard";
import { RefundButton, refundNote } from "@/components/markets/RefundButton";
import { closesLabel, marketEnded } from "@/components/markets/marketLabels";
import { markAvgLabel, markFeedLabel } from "@/components/markets/markLabels";
import { collateralPresets, DEFAULT_LEVERAGE, defaultCollateral, localDateTime, perpStopped, tradingStopsAt } from "@/components/markets/perpOrder";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { tokens } from "@/design/tokens";

export default function Markets() {
  const [tab, setTab] = useState<"perps" | "all">("perps");
  const mode = useUI((s) => s.mode);
  // Mock: the sample lists. On chain: only what the indexer catalogs, with live marks, odds and liquidity.
  const perpList = useApiList(`perps:${mode}`, () => api.perps.list(), perps);
  const marketList = useApiList(`markets:${mode}`, () => api.markets.list(), segmentMarkets);
  const empty = (what: "perps" | "markets") => { const l = what === "perps" ? perpList : marketList; return <div data-empty={what} className="grid place-items-center px-5 py-12 text-center text-[13.5px] text-fg-3">{l.loading ? "Loading…" : l.error ? "Couldn't load, retrying…" : what === "perps" ? "No perps open yet." : "No markets open yet."}</div>; };
  // Only rows whose stream this page can show (a market on a stream the app does not list is left out rather than drawn without one).
  const rows = marketList.items.map((m) => ({ m, s: streams.find((x) => x.id === m.streamId) })).filter((r): r is { m: typeof r.m; s: NonNullable<typeof r.s> } => !!r.s);
  return (
    <Page className="pt-10">
      <PageHead kicker="Markets" title="Trade the odds." sub="Long if the chance rises, short if it falls. Every perp settles at 0 or 100¢." right={<Segmented value={tab} onChange={setTab} options={[{ v: "perps", l: "Odds Perps" }, { v: "all", l: "All markets" }]} />} />
      {tab === "perps" ? (
        perpList.items.length ? <div className="mt-8 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{perpList.items.map((p) => <PerpCard key={p.sym} p={p} />)}</div> : <div className="surface mt-8 rounded-[22px]">{empty("perps")}</div>
      ) : (
        <div className="surface mt-8 overflow-hidden rounded-[22px]">
          <div className="hidden grid-cols-[1fr_140px_120px_200px] gap-4 border-b border-line-1 px-5 py-3 text-micro uppercase text-fg-3 md:grid"><span>Market</span><span>Chance</span><span>Liquidity</span><span /></div>
          {!rows.length && empty("markets")}
          {rows.map(({ m, s }) => { return (
            <div key={m.id} data-market={m.id} className="grid gap-3 border-b border-line-1 px-5 py-4 last:border-0 md:grid-cols-[1fr_140px_120px_200px] md:items-center md:gap-4">
              <Link to={`/live/${s.id}`} className="flex min-w-0 items-center gap-3"><span className="relative h-10 w-16 shrink-0 overflow-hidden rounded-[8px]"><img src={s.poster} alt="" className="h-full w-full object-cover" /></span><span className="min-w-0"><span className="line-clamp-2 block text-[14.5px] font-semibold leading-snug">{m.question}</span><span className="block truncate text-[12px] text-fg-3">{s.title} · {m.kind} · {m.voided ? refundNote(m) : closesLabel(m)}</span></span></Link>
              <div className="flex items-center gap-2"><Bar value={m.yes} color="#23e5a1" className="w-16" /><span className="num text-[13px]">{m.voided ? "Void" : `${m.yes}%`}</span></div>
              <span className="num hidden text-[13px] text-fg-2 md:block">{money(toUnit(m.volume, mode), mode)}</span>
              {m.voided ? <RefundButton m={m} onDone={marketList.reload} /> : marketEnded(m) ? <div data-trade-note className="grid h-9 place-items-center rounded-[10px] bg-white/[.04] px-2 text-center text-[12px] font-semibold text-fg-3">{m.outcome ? `${m.outcome} won` : "Trading ended · result pending"}</div> : <div className="grid grid-cols-2 gap-2"><Link to={`/live/${s.id}`} className="num grid h-9 place-items-center rounded-[10px] bg-yes-soft text-[13px] font-semibold text-yes">Yes {m.yes}¢</Link><Link to={`/live/${s.id}`} className="num grid h-9 place-items-center rounded-[10px] bg-no-soft text-[13px] font-semibold text-no">No {100 - m.yes}¢</Link></div>}
            </div>); })}
        </div>
      )}
    </Page>
  );
}

export function PerpDetail() {
  const { sym } = useParams();
  const mode = useUI((s) => s.mode);
  // Demo: the fixtures. On chain: the indexer's perp (live mark, open interest, borrow, mark history); an unknown symbol is not found.
  const live = useApiList(`perps:${mode}`, () => api.perps.list(), perps);
  const p = live.items.find((x) => x.sym === sym);
  if (!p) return live.loading ? <Page className="pt-10"><div className="skeleton h-[420px] rounded-[24px]" /></Page> : <NotFound what="market" back="/markets" label="Markets" />;
  return <PerpView p={p} />;
}

function PerpView({ p }: { p: Perp }) {
  const mode = useUI((s) => s.mode);
  const s = streams.find((x) => x.id === p.streamId);
  const mark = useMark(p.sym, p.mark);
  const [tf, setTf] = useState<"1H" | "4H" | "10H">("4H");
  const history = p.series;
  // By time, not by count: the history is one mark a minute, then every mark of the last few minutes (they land every few seconds).
  const data = useMemo(() => {
    const end = history[history.length - 1]?.time ?? 0;
    const from = end - { "1H": 1, "4H": 4, "10H": 10 }[tf] * 3600;
    return history.filter((x) => x.time >= from);
  }, [history, tf]);
  const first = data[0]?.value ?? mark;
  const up = mark >= first;
  // The mark's words come from the market itself: its averaging window and the cadence marks really land at (no fixed figures).
  const [nowMs, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(t); }, []);
  const feed = markFeedLabel(p, nowMs);
  const avg = markAvgLabel(p);
  const color = up ? tokens.color.yes.DEFAULT : tokens.color.no.DEFAULT;
  return (
    <Page className="pt-6 md:pt-8">
      <Link to="/markets" className="inline-flex items-center gap-1.5 text-[13.5px] font-semibold text-fg-3 hover:text-fg-1"><Icon name="arrowLeft" size={15} />Markets</Link>
      <div className="mt-5 grid gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="min-w-0 space-y-6">
          <div className="surface rounded-[24px] p-5 md:p-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="min-w-0">
                <motion.div layoutId={`perp-sym-${p.sym}`} className="num text-[13px] font-semibold text-fg-3">{p.sym}-PERP · implied chance</motion.div>
                <h1 className="mt-1 text-[22px] font-semibold leading-tight tracking-[-0.02em] md:text-[26px]">{p.title}</h1>
              </div>
              <div className="text-right">
                <motion.div layoutId={`perp-mark-${p.sym}`} className="text-[40px] font-semibold leading-none tracking-[-0.045em]"><Ticker value={mark} format={(v) => `${v.toFixed(2)}¢`} flash /></motion.div>
                <div className={cn("num mt-1 text-[13px] font-semibold", up ? "text-yes" : "text-no")}>{up ? "+" : ""}{(mark - first).toFixed(2)} · {tf}</div>
              </div>
            </div>
            <div className="mt-4 flex items-center justify-between">
              <Segmented size="sm" value={tf} onChange={setTf} options={[{ v: "1H", l: "1H" }, { v: "4H", l: "4H" }, { v: "10H", l: "10H" }]} />
              <span data-mark-feed className="flex items-center gap-1.5 text-[12px] text-fg-3">{feed.live && <span className="live-dot h-1.5 w-1.5 rounded-full bg-tally" />}{feed.text}</span>
            </div>
            <div className="mt-3">{data.length > 1 || !onChain ? <LiveChart key={`${p.sym}-${tf}-${up}`} data={data} color={color} height={340} mobileHeight={240} decimals={2} minSpan={2} subscribe={(cb) => api.perps.subscribeMark(p.sym, cb)} /> : <div className="grid h-[240px] place-items-center rounded-[16px] border border-dashed border-line-2 text-center text-[13px] text-fg-3 md:h-[340px]">The chart builds as marks arrive.</div>}</div>
            <div className="mt-4 grid grid-cols-2 gap-5 border-t border-line-1 pt-5 md:grid-cols-4">
              <Stat label="Open interest" value={compact(toUnit(p.oi, mode))} sub={mode === "play" ? "pts" : "SOL"} />
              <Stat label="Borrow / 1h" value={`${(p.borrowPerHour * 100).toFixed(3)}%`} sub="on notional" />
              {avg && <Stat label="Mark" value={avg} sub="pm-AMM price" />}
              <Stat label="Settles" value="0 or 100¢" sub="when the show ends" />
            </div>
          </div>
          {s && <Link to={`/live/${s.id}`} className="surface group flex items-center gap-4 rounded-[20px] p-3 pr-5 transition hover:bg-white/[.04]">
            <span className="relative h-16 w-28 shrink-0 overflow-hidden rounded-[12px]"><StreamVideo src={s.video} poster={s.poster} /></span>
            <span className="min-w-0 flex-1"><span className="flex items-center gap-1.5 text-[12px] font-semibold text-tally"><Icon name="live" size={13} />{onChain ? "Underlying stream" : "Underlying stream is live"}</span><span className="line-clamp-2 block text-[15px] font-semibold leading-snug">{s.title}</span></span>
            <span className="flex items-center gap-1 text-[13px] font-semibold text-fg-2 group-hover:text-fg-1">Watch<Icon name="arrowRight" size={14} className="transition-transform group-hover:translate-x-0.5" /></span>
          </Link>}
          <PerpPositions sym={p.sym} />
        </div>
        <OrderPanel perp={p} mark={mark} />
      </div>
    </Page>
  );
}

function OrderPanel({ perp, mark }: { perp: Perp; mark: number }) {
  const sym = perp.sym;
  const mode = useUI((s) => s.mode); const toast = useUI((s) => s.toast);
  const w = useWallet();
  const [side, setSide] = useState<"LONG" | "SHORT">("LONG");
  // null until the person picks or types an amount: the default then follows the side's room (it can be a few points on a live perp).
  const [picked, setCol] = useState<number | null>(null);
  const [levIn, setLev] = useState(DEFAULT_LEVERAGE);
  const [st, setSt] = useState<"idle" | "pending" | "done">("idle");
  useEffect(() => setCol(null), [mode]);
  // Wave 1h: each side's open notional is capped on chain (a share of the pool's depth); room is what is left at the mark.
  const room = perp.room ? (side === "LONG" ? perp.room.long : perp.room.short) : undefined;
  const maxLev = maxLeverage(side === "LONG" ? mark : 100 - mark, perp.moment);
  const lev = Math.min(levIn, maxLev);
  // Presets scale to the room either side has (1 / 2 / 5 / 10 pts when it is about 12); the usual 100 / 250 / 500 / 1000 when it is large.
  const presets = collateralPresets(perp.room ? Math.max(perp.room.long, perp.room.short) : undefined, mode);
  const col = picked ?? defaultCollateral(presets, room, lev, mode);
  const q = api.perps.quote({ sym, side, collateral: col, lev });
  // When opens stop (close-only from cut_ts - close_only_secs) and whether it already settled: no order after that.
  const [nowMs, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 15_000); return () => clearInterval(t); }, []);
  const stopsAt = tradingStopsAt(perp);
  const stopped = perpStopped(perp, nowMs);
  const submit = async () => {
    setSt("pending");
    const r = await api.perps.open({ sym, side, collateral: col, lev, mode }).catch((e: Error) => { toast({ title: e.message, tone: "no" }); return null; });
    if (!r) { setSt("idle"); return; }
    setSt("done"); toast({ title: `${side === "LONG" ? "Long" : "Short"} ${sym} ${lev}× opened`, body: `entry ${mark.toFixed(2)}¢ · tx ${r.tx.slice(0, 6)}…`, tone: side === "LONG" ? "yes" : "no" });
    setTimeout(() => setSt("idle"), 1200);
  };
  return (
    <aside className="surface h-fit rounded-[24px] p-5 lg:sticky lg:top-[88px]">
      <div className="text-[16px] font-semibold">Place order</div>
      <Segmented className="mt-4 w-full" value={side} onChange={setSide} tone={(v) => (v === "LONG" ? "!bg-yes/20" : "!bg-no/20")} options={[{ v: "LONG", l: <span className={cn("flex items-center gap-1", side === "LONG" && "text-yes")}><Icon name="arrowUp" size={14} />Long</span> }, { v: "SHORT", l: <span className={cn("flex items-center gap-1", side === "SHORT" && "text-no")}><Icon name="arrowDown" size={14} />Short</span> }]} />
      <div className="mt-5 flex justify-between text-[12.5px]"><span className="text-fg-3">Collateral</span><span className="num text-fg-3">Bal {money(w.balance[mode], mode)}</span></div>
      <div className="mt-2 flex h-14 items-center rounded-[14px] bg-white/[.04] px-4 ring-1 ring-line-1 focus-within:ring-white/20">
        <input aria-label="Collateral" inputMode="decimal" value={col} onChange={(e) => setCol(Math.max(0, +e.target.value || 0))} className="num w-full bg-transparent text-[22px] font-semibold outline-none" />
        <span className="text-[13px] text-fg-3">{mode === "play" ? "pts" : "SOL"}</span>
      </div>
      <div className="mt-2 grid grid-cols-4 gap-1.5">{presets.map((x) => <button key={x} onClick={() => setCol(x)} className={cn("press num h-9 rounded-[10px] text-[12.5px] font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tally", col === x ? "bg-fg-1 text-ink-0" : "bg-white/[.05] text-fg-2 hover:bg-white/[.09] hover:text-fg-1")}>{x}</button>)}</div>
      <div className="mt-5 flex items-center justify-between text-[12.5px]"><span className="text-fg-3">Leverage</span><span className="num text-[15px] font-semibold">{lev > 0 ? `${lev}×` : "No leverage here"}</span></div>
      <input aria-label="Leverage" type="range" min={1} max={Math.max(2, maxLev)} value={lev} disabled={maxLev <= 1} onChange={(e) => setLev(+e.target.value)} className="rng mt-1" style={{ ["--p" as string]: `${maxLev > 1 ? ((lev - 1) / (maxLev - 1)) * 100 : 0}%`, ["--fill" as string]: side === "LONG" ? "#23e5a1" : "#ff3f6b" }} />
      <div className="num flex justify-between text-[11px] text-fg-3"><span>1×</span><span>{perp.moment ? "moment market" : maxLev < 20 ? "max shrinks near the edges" : ""}</span><span>{maxLev}×</span></div>
      <div className="mt-5 space-y-2 rounded-[14px] bg-white/[.025] p-3.5 text-[13px]">
        <div className="flex justify-between"><span className="text-fg-3">Position size</span><span className="num font-semibold">{money(col * lev, mode)}</span></div>
        <div className="flex justify-between"><span className="text-fg-3">Entry</span><span className="num font-semibold">{mark.toFixed(2)}¢</span></div>
        <div className="flex justify-between"><span className="text-fg-3">Knock-out</span><span className="num font-semibold text-warn">{q.knockOut.toFixed(2)}¢</span></div>
        <div className="flex justify-between"><span className="text-fg-3">Max gain</span><span className="num font-semibold text-yes">+{money(q.maxGain, mode)} <span className="text-fg-3">at {q.maxGainAt.toFixed(1)}¢</span></span></div>
        <div className="flex justify-between"><span className="text-fg-3">Borrow / 1h</span><span className="num font-semibold">{mode === "play" ? `${fmt(q.borrowPerHour, 2)} pts` : money(q.borrowPerHour, mode, 4)}</span></div>
        <div className="flex justify-between"><span className="text-fg-3">Open fee</span><span className="num font-semibold">{mode === "play" ? `${fmt(q.openFee, 2)} pts` : money(q.openFee, mode, 4)}</span></div>
        {stopsAt !== undefined && <div data-trading-stops className="flex justify-between"><span className="text-fg-3">{stopped ? "Trading stopped" : "Trading stops"}</span><span className="num font-semibold">{localDateTime(stopsAt)}</span></div>}
        {room !== undefined && <div data-oi-room className="flex justify-between"><span className="text-fg-3">Room on this side</span><span className={cn("num font-semibold", col * lev > room && "text-no")}>{money(room, mode)} <span className="text-fg-3">of {money(side === "LONG" ? (perp.oiCap ?? 0) * 2 * (mark / 100) : (perp.oiCap ?? 0) * 2 * (1 - mark / 100), mode)}</span></span></div>}
      </div>
      {room !== undefined && col * lev > room && <p className="mt-2 text-[12px] text-no">{room > 0 ? `This side has room for ${money(room, mode)} more. Use a smaller size or less leverage.` : "This side is full for now: open positions are capped at a share of the pool's depth."}</p>}
      {stopped && <p data-perp-stopped className="mt-2 text-[12px] text-no">Trading has stopped; this perp settles at the market's result.</p>}
      {lev < 1 && <p className="mt-2 text-[12px] text-no">Too close to 0 or 100¢ to open a position: the program needs the side price at least 2¢ from the edge.</p>}
      <div className="mt-5"><HoldButton tone={side === "LONG" ? "yes" : "no"} state={st} disabled={stopped || lev < 1 || col <= 0 || col + q.openFee > w.balance[mode] || (room !== undefined && col * lev > room)} onConfirm={submit}>Hold to {side === "LONG" ? "long" : "short"} · {lev}×</HoldButton></div>
      <p className="mt-3 text-[11.5px] leading-relaxed text-fg-3">If the mark reaches the knock-out, the position closes and the collateral is gone, never more. Gains stop at the max gain. {side === "SHORT" ? "A short tracks the NO price." : ""}</p>
    </aside>
  );
}

function PerpPositions({ sym }: { sym: string }) {
  const w = useWallet(); const mode = useUI((s) => s.mode);
  const list = w.positions.filter((p) => p.kind === "perp" && p.status !== "closed" && p.mode === mode);
  return (
    <section>
      <div className="flex items-center justify-between"><h2 className="text-h3">Your perp positions</h2><Micro>{list.length} open</Micro></div>
      <div className="surface mt-3 divide-y divide-line-1 rounded-[20px]">
        {list.length === 0 && <div className="grid place-items-center p-8 text-center"><Icon name="perps" size={24} className="text-fg-4" /><div className="mt-2 text-[14px] font-semibold">No open positions</div><div className="text-[13px] text-fg-3">Go long or short from the order panel.</div></div>}
        {list.map((p) => <PerpRow key={p.id} p={p} highlight={p.sym === sym} />)}
      </div>
    </section>
  );
}
function PerpRow({ p, highlight }: { p: Position; highlight: boolean }) {
  const mark = useMark(p.sym!, markOf(p.sym!));
  const toast = useUI((s) => s.toast);
  const [closing, setClosing] = useState(false);
  const out = p.status === "lost";
  const pnl = out ? -p.size : api.perps.pnl(p, mark);
  return (
    <motion.div layout initial={{ opacity: 0 }} animate={{ opacity: 1 }} className={cn("flex items-center gap-3 p-4", highlight && "bg-white/[.015]")}>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2"><span className="num text-[14px] font-semibold">{p.sym}</span><Chip tone={p.side === "LONG" ? "yes" : "no"} className="h-5 text-[10.5px]">{p.side} {p.lev}×</Chip>{p.status === "pending" && <Chip className="h-5 text-[10.5px]">confirming…</Chip>}{out && <Chip tone="warn" className="h-5 text-[10.5px]">knocked out</Chip>}</div>
        <div className="num mt-1 text-[12px] text-fg-3">{money(p.size, p.mode)} · entry {p.entry.toFixed(2)}¢ → {mark.toFixed(2)}¢{p.knockOut != null && ` · KO ${p.knockOut.toFixed(1)}¢`}</div>
      </div>
      <span className={cn("text-[15px] font-semibold", pnl >= 0 ? "text-yes" : "text-no")}><Ticker value={pnl} format={(v) => `${v >= 0 ? "+" : "−"}${money(Math.abs(v), p.mode)}`} /></span>
      {!out && <Button size="sm" variant="secondary" disabled={closing || p.status !== "open"} onClick={async () => { setClosing(true); const r = await api.perps.close(p.id); toast({ title: `Closed ${p.sym}`, body: `${r.pnl >= 0 ? "+" : ""}${fmt(r.pnl, p.mode === "play" ? 0 : 3)} ${p.mode === "play" ? "pts" : "SOL"} realized`, tone: r.pnl >= 0 ? "yes" : "no" }); }}>Close</Button>}
    </motion.div>
  );
}
