/** Show Coin buy flow + sheet. Lives in the lazily-loaded overlay chunk (and the coin page). */
import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { AnimatePresence, motion } from "framer-motion";
import { Icon } from "@/components/icons";
import { api, catalogMemo, coinPx, coinPxFmt, coins, compact, fmt, money, pxPer1K, realModeLine, useWallet } from "@/data";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { spring } from "@/design/tokens";
import { haptic, useIsMobile } from "@/hooks";
import { Coin } from "@/components/marks/bound";
import { Ticker } from "@/components/ui/Ticker";
import { HoldButton } from "@/components/ui/HoldButton";
import { Sheet } from "@/components/ui/Sheet";
import { Segmented } from "@/components/ui";
import { canAct, changeLabel, changePeriod, changeTone, costIn, holdersLabel, levelOf, momentsFor, useShowCoin } from "./model";
import { HolderMomentCard, LevelPill, RisksDisclosure, ShowCoinTip, TierLadder, tint } from "./index";

/* ================= buy ================= */

/** Buy by level: the presets are the levels you'd reach, priced from the live curve. */
export function CoinBuy({ sym, focus, onBought, className }: { sym: string; focus?: number; onBought?: (lvlIdx: number) => void; className?: string }) {
  const v = useShowCoin(sym)!;
  const { c, held, lvl, mode } = v;
  const w = useWallet(); const toast = useUI((s) => s.toast);
  const targets = c.perks.map((p, i) => ({ i, p, cost: costIn(c.sym, Math.max(0, p.hold - held), mode) })).filter((t) => t.i > lvl.idx).slice(0, 4);
  const initial = targets.find((t) => t.i === focus) ?? targets[0];
  const [pick, setPick] = useState<number | "custom">(initial ? initial.i : "custom");
  const [custom, setCustom] = useState(mode === "play" ? 500 : 1);
  const [st, setSt] = useState<"idle" | "pending" | "done">("idle");
  const amt = pick === "custom" ? custom : (targets.find((t) => t.i === pick)?.cost ?? 0);
  const roundAmt = amt;
  const sol = mode === "play" ? roundAmt / 100 : roundAmt;
  // Worked out again when the coin's pool arrives (useShowCoin re-renders on that), not only when the amount changes.
  const [quoteOf] = useState(() => catalogMemo((s: string, x: number) => api.coins.quote(s, x)));
  const q = quoteOf(c.sym, sol);
  const after = held + q.tokens; const lvlAfter = levelOf(c, after);
  const newly = c.perks.filter((_, i) => i > lvl.idx && i <= lvlAfter.idx);
  const short = w.balance[mode] < roundAmt;
  useEffect(() => { if (pick !== "custom" && !targets.some((t) => t.i === pick)) setPick(targets[0]?.i ?? "custom"); }, [lvl.idx]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className={className}>
      <div className="flex items-center justify-between"><h3 className="text-[15px] font-semibold">Pick a level</h3><span className="num text-[12px] text-fg-3">Balance {money(w.balance[mode], mode)}</span></div>
      <div className="mt-2.5 grid grid-cols-2 gap-2">
        {targets.map((t) => { const on = pick === t.i; return (
          <button key={t.i} type="button" onClick={() => { haptic(5); setPick(t.i); }} aria-pressed={on}
            className={cn("press relative overflow-hidden rounded-[14px] p-3 text-left ring-1 transition-[background,box-shadow]", on ? "ring-2" : "bg-white/[.03] ring-line-1 hover:bg-white/[.06]")}
            style={on ? { background: tint(c.hue, 12), ["--tw-ring-color" as string]: c.hue } : undefined}>
            <div className="flex items-center justify-between"><span className="text-[10.5px] font-bold uppercase tracking-[.12em]" style={{ color: on ? c.hue : "#a6a6b2" }}>{t.p.tier}</span><Icon name={t.p.icon} size={14} className={on ? "" : "text-fg-3"} style={on ? { color: c.hue } : undefined} /></div>
            <div className="num mt-1 text-[17px] font-semibold tracking-[-0.02em]">{money(t.cost, mode)}</div>
            <div className="mt-0.5 line-clamp-2 text-[11.5px] leading-snug text-fg-3">{t.p.name}</div>
          </button>); })}
        {!targets.length && <div className="col-span-2 rounded-[14px] bg-white/[.03] p-3 text-[13px] text-fg-2">{v.c.perks.length ? <>You're at the top level. Buy more any time to back {v.cr.name}.</> : <>No holder levels set yet. Buy any amount to back {v.cr.name}.</>}</div>}
      </div>
      <button type="button" onClick={() => setPick("custom")} className={cn("mt-2 flex h-11 w-full items-center gap-2 rounded-[12px] px-3 text-[13px] ring-1 transition", pick === "custom" ? "bg-white/[.06] ring-white/20" : "bg-white/[.02] text-fg-3 ring-line-1")}>
        <span className="font-semibold">Custom</span>
        {pick === "custom" ? <input autoFocus aria-label={`Amount in ${mode === "play" ? "points" : "SOL"}`} inputMode="decimal" value={custom} onChange={(e) => setCustom(Math.max(0, +e.target.value || 0))} onClick={(e) => e.stopPropagation()} className="num ml-auto w-24 bg-transparent text-right text-[15px] font-semibold text-fg-1 outline-none" /> : <span className="ml-auto">Any amount</span>}
        <span className="text-fg-3">{mode === "play" ? "pts" : "SOL"}</span>
      </button>

      <div className="mt-4 rounded-[16px] bg-white/[.025] p-3.5 ring-1 ring-line-1">
        <div className="text-[10.5px] font-bold uppercase tracking-[.12em] text-fg-3">What you'll get</div>
        <div className="mt-2 flex items-center gap-3">
          <Coin sym={sym} size={34} />
          <div className="num min-w-0 flex-1 text-[19px] font-semibold leading-tight tracking-[-0.02em]">+{compact(Math.round(q.tokens))} <span className="text-[13px] font-medium text-fg-3">${sym}</span></div>
          {/* No holder levels set: there is no level to show (it would read "Not a holder" after a buy). */}
          {c.perks.length > 0 && <AnimatePresence mode="popLayout"><motion.span key={lvlAfter.idx} initial={{ y: 8, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: -8, opacity: 0 }} transition={spring.snappy}><LevelPill c={c} idx={lvlAfter.idx} size="sm" /></motion.span></AnimatePresence>}
        </div>
        <div className="num mt-1.5 flex justify-between text-[11.5px] text-fg-3"><span>You'll hold {compact(Math.round(after))}</span><span>avg {pxPer1K(q.avg, mode)} / 1K</span></div>
        {newly.length > 0 && <ul className="mt-3 space-y-1.5 border-t border-line-1 pt-3">{newly.map((p) => <motion.li key={p.tier} initial={{ opacity: 0, x: -6 }} animate={{ opacity: 1, x: 0 }} transition={spring.smooth} className="flex items-center gap-2 text-[12.5px]"><span className="grid h-5 w-5 place-items-center rounded-full text-ink-0" style={{ background: c.hue }}><Icon name="check" size={11} /></span><span className="font-semibold">{p.name}</span></motion.li>)}</ul>}
        {!newly.length && lvlAfter.next && <p className="mt-3 border-t border-line-1 pt-3 text-[12px] text-fg-3">Adds to your balance. {compact(Math.max(0, lvlAfter.next.hold - after))} more for {lvlAfter.next.tier}.</p>}
      </div>

      <div className="mt-4"><HoldButton tone="primary" state={st} disabled={short || roundAmt <= 0 || q.tokens <= 0}
        onConfirm={async () => { setSt("pending"); try { await api.coins.buy({ sym, sol, mode }); setSt("done"); toast({ title: newly.length ? `You're a $${sym} ${lvlAfter.cur?.tier}` : `Bought ${compact(Math.round(q.tokens))} $${sym}`, body: newly.length ? `Unlocked: ${newly.map((p) => p.name.toLowerCase()).join(", ")}` : "Perks follow your balance", tone: "yes" }); onBought?.(lvlAfter.idx); setTimeout(() => setSt("idle"), 1600); } catch (e) { setSt("idle"); toast({ title: "Couldn't buy", body: (e as Error).message, tone: "no" }); } }}>
        {short ? `Not enough ${mode === "play" ? "points" : "SOL"}` : `Hold to buy · ${money(roundAmt, mode)}`}
      </HoldButton></div>
      <p className="mt-2.5 text-center text-[11.5px] text-fg-3">{mode === "play" ? "Play mode · free points, no cash value" : realModeLine} · creator and holder-fund fees · sell anytime</p>
    </div>
  );
}

/* ================= sell ================= */

/** Sell back to the curve: pick a share of what you hold, see what comes back and which levels lock again. */
export function CoinSell({ sym, className }: { sym: string; className?: string }) {
  const v = useShowCoin(sym)!;
  const { c, held, lvl, mode } = v;
  const toast = useUI((s) => s.toast);
  const [share, setShare] = useState(50);
  const [st, setSt] = useState<"idle" | "pending" | "done">("idle");
  const tokens = Math.floor((held * share) / 100);
  const [quoteOf] = useState(() => catalogMemo((s: string, n: number) => api.coins.sellQuote(s, n)));
  const q = quoteOf(c.sym, tokens);
  const out = mode === "play" ? q.sol * 100 : q.sol;
  const lvlAfter = levelOf(c, held - tokens);
  const lost = c.perks.filter((_, i) => i <= lvl.idx && i > lvlAfter.idx);
  return (
    <div className={className}>
      <div className="flex items-center justify-between"><h3 className="text-[15px] font-semibold">How much to sell</h3><span className="num text-[12px] text-fg-3">You hold {compact(held)}</span></div>
      <div className="mt-2.5 grid grid-cols-4 gap-2">{[25, 50, 75, 100].map((p) => <button key={p} type="button" onClick={() => { haptic(5); setShare(p); }} aria-pressed={share === p} className={cn("num h-10 rounded-[12px] text-[14px] font-semibold", share === p ? "bg-fg-1 text-ink-0" : "bg-white/[.06] text-fg-2")}>{p === 100 ? "All" : `${p}%`}</button>)}</div>
      <div className="mt-4 rounded-[16px] bg-white/[.025] p-3.5 ring-1 ring-line-1">
        <div className="text-[10.5px] font-bold uppercase tracking-[.12em] text-fg-3">What comes back</div>
        <div className="num mt-2 text-[19px] font-semibold tracking-[-0.02em]">{money(out, mode)} <span className="text-[13px] font-medium text-fg-3">for {compact(tokens)} ${sym}</span></div>
        <div className="num mt-1.5 flex justify-between text-[11.5px] text-fg-3"><span>avg {pxPer1K(q.avg, mode)} / 1K</span><span>price impact {q.impact.toFixed(1)}%</span></div>
        {lost.length > 0 && <p className="mt-3 border-t border-line-1 pt-3 text-[12px] text-warn">Locks again: {lost.map((p) => p.name.toLowerCase()).join(", ")}</p>}
      </div>
      <div className="mt-4"><HoldButton tone="primary" state={st} disabled={tokens <= 0}
        onConfirm={async () => { setSt("pending"); try { const r = await api.coins.sell({ sym, tokens, mode }); toast({ title: `Sold ${compact(tokens)} $${sym}`, body: `${money(mode === "play" ? r.sol * 100 : r.sol, mode)} back to your balance`, tone: "neutral" }); setSt("done"); } catch (e) { toast({ title: (e as Error).message, tone: "no" }); setSt("idle"); return; } setTimeout(() => setSt("idle"), 1600); }}>
        {tokens <= 0 ? `No $${sym} to sell` : `Hold to sell · ${money(out, mode)}`}
      </HoldButton></div>
      <p className="mt-2.5 text-center text-[11.5px] text-fg-3">Sells back to the curve · you may get back less than you paid</p>
    </div>
  );
}

/** Buy and sell share one box; Buy is the default view (the toggle shows once you hold some). */
export function CoinTrade({ sym, focus, onBought }: { sym: string; focus?: number; onBought?: (lvlIdx: number) => void }) {
  const v = useShowCoin(sym)!;
  const [side, setSide] = useState<"buy" | "sell">("buy");
  return (
    <div>
      {v.held > 0 && <Segmented size="sm" className="mb-4 w-full" value={side} onChange={setSide} options={[{ v: "buy", l: "Buy" }, { v: "sell", l: "Sell" }]} />}
      {side === "sell" && v.held > 0 ? <CoinSell sym={sym} /> : <CoinBuy key={`${v.mode}-${v.lvl.idx}`} sym={sym} focus={focus} onBought={onBought} />}
    </div>
  );
}

/* ================= the sheet ================= */

export function CoinSheet() {
  const sheet = useUI((s) => s.sheet); const close = useUI((s) => s.close);
  const open = sheet?.k === "coin";
  const sym = open ? sheet.sym : "";
  const c = coins.find((x) => x.sym === sym);
  return <Sheet open={open} onClose={close} title={c ? `$${c.sym} Show Coin` : "Show Coin"} wide>{open && c && <CoinSheetBody sym={c.sym} streamId={sheet.streamId} focus={sheet.focus} />}</Sheet>;
}

function CoinSheetBody({ sym, streamId, focus }: { sym: string; streamId?: string; focus?: number }) {
  const v = useShowCoin(sym)!;
  const { c, cr, held, lvl, mode } = v;
  const mobile = useIsMobile();
  const nav = useNavigate(); const close = useUI((s) => s.close);
  const [celebrate, setCelebrate] = useState<number | null>(null);
  const ms = momentsFor(c, streamId);
  const onBought = (idx: number) => {
    if (idx > lvl.idx) {
      setCelebrate(idx);
      import("canvas-confetti").then(({ default: confetti }) => confetti({ particleCount: 70, spread: 70, startVelocity: 38, origin: { y: mobile ? 0.55 : 0.4 }, colors: [c.hue, "#ffffff", "#f5f5f7"], zIndex: 200, disableForReducedMotion: true }));
    }
  };
  const header = (
    <div className="flex items-start gap-4 pr-10 md:pr-12">
      <motion.div initial={{ rotateY: -90, scale: 0.8 }} animate={{ rotateY: 0, scale: 1 }} transition={{ ...spring.bouncy, delay: 0.05 }}><Coin sym={sym} size={mobile ? 56 : 64} ring /></motion.div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1"><h2 className="num text-[24px] font-semibold tracking-[-0.03em]">${sym}</h2><span className="rounded-full px-2 py-0.5 text-[10.5px] font-bold uppercase tracking-[.1em]" style={{ color: c.hue, background: tint(c.hue, 14) }}>Show Coin</span><ShowCoinTip /></div>
        <div className="num mt-0.5 flex flex-wrap items-center gap-x-2 text-[12.5px] text-fg-3">
          <span className="font-semibold text-fg-1"><Ticker value={coinPx(sym, mode)} format={coinPxFmt(mode)} flash /> {mode === "play" ? "pts" : "SOL"}<span className="font-normal text-fg-3"> / 1K</span></span>
          <span className={cn("font-semibold", changeTone(c))}>{changeLabel(c)} {changePeriod(c)}</span>
          <span>{holdersLabel(c, fmt)} holders</span>
        </div>
      </div>
    </div>
  );
  const lead = <p className="mt-4 text-[19px] font-semibold leading-snug tracking-[-0.02em] md:text-[21px]">Back {cr.name}. <span className="text-fg-2">{c.perks.length ? <>Hold ${sym} to unlock perks in their streams.</> : <>Hold ${sym} to back their show.</>}</span></p>;
  const status = (
    <div className="rounded-[16px] p-3.5 ring-1" style={{ background: tint(c.hue, 7), ["--tw-ring-color" as string]: tint(c.hue, 22) }}>
      <div className="flex items-center justify-between gap-2"><span className="text-[12.5px] text-fg-3">You hold <b className="num font-semibold text-fg-1">{fmt(held)}</b> ${sym}</span>{c.perks.length > 0 && <LevelPill c={c} idx={lvl.idx} size="sm" />}</div>
      {c.perks.length > 0 && <>
        <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-white/[.08]"><motion.div className="h-full rounded-full" style={{ background: c.hue }} initial={{ width: 0 }} animate={{ width: `${lvl.prog}%` }} transition={spring.smooth} /></div>
        <div className="mt-1.5 text-[12px] text-fg-3">{lvl.next ? <>{compact(lvl.toNext)} more to <b className="font-semibold text-fg-2">{lvl.next.tier}</b> · {lvl.next.name.toLowerCase()}</> : "Top level. Thanks for backing them."}</div>
      </>}
    </div>
  );
  const moments = ms.length ? (
    <div>
      <div className="mb-2 flex items-center gap-2 text-[10.5px] font-bold uppercase tracking-[.12em] text-fg-3"><span className="live-dot h-1.5 w-1.5 rounded-full bg-tally" />Holder votes open now</div>
      <div className="space-y-2">{ms.map((m) => <HolderMomentCard key={m.id} c={c} m={m} unlocked={canAct(m, held, lvl.idx)} streamId={streamId} dense />)}</div>
    </div>
  ) : null;
  const ladder = !c.perks.length ? null : <div><div className="mb-2 flex items-center justify-between"><span className="text-[10.5px] font-bold uppercase tracking-[.12em] text-fg-3">Holder levels</span><span className="text-[11.5px] text-fg-4">Costs from the live price</span></div><TierLadder c={c} held={held} mode={mode} focus={focus} /></div>;
  const buy = <CoinTrade sym={sym} focus={focus} onBought={onBought} />;
  const footer = (
    <div className="mt-5 flex items-center justify-between gap-3 border-t border-line-1 pt-4">
      <Link to={`/coins/${sym}`} onClick={close} className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-fg-2 hover:text-fg-1">Full ${sym} page<Icon name="arrowRight" size={14} /></Link>
      {v.stream && v.stream.id !== streamId && <button onClick={() => { close(); nav(`/live/${v.stream!.id}`); }} className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-fg-2 hover:text-fg-1"><span className="live-dot h-1.5 w-1.5 rounded-full bg-tally" />Watch {cr.name.split(" ")[0]} live</button>}
    </div>
  );
  return (
    <div className="relative">
      {header}{lead}
      <AnimatePresence>{celebrate != null && (
        <motion.div initial={{ opacity: 0, scale: 0.94, y: 10 }} animate={{ opacity: 1, scale: 1, y: 0 }} exit={{ opacity: 0, scale: 0.96 }} transition={spring.bouncy}
          className="mt-4 flex items-center gap-3 rounded-[16px] p-3.5 text-ink-0" style={{ background: `linear-gradient(120deg, ${c.hue}, color-mix(in oklab, ${c.hue} 70%, #fff))` }} role="status">
          <span className="grid h-10 w-10 place-items-center rounded-full bg-black/15"><Icon name={c.perks[celebrate].icon} size={19} /></span>
          <div className="min-w-0 flex-1"><div className="text-[15px] font-bold tracking-[-0.01em]">You're {/^[AEIOU]/.test(c.perks[celebrate].tier) ? "an" : "a"} {c.perks[celebrate].tier} now</div><div className="text-[12.5px] font-medium leading-snug opacity-80">Unlocked: {c.perks[celebrate].name}</div></div>
          <button onClick={() => setCelebrate(null)} className="grid h-8 w-8 place-items-center rounded-full bg-black/10 hover:bg-black/20" aria-label="Dismiss"><Icon name="close" size={14} /></button>
        </motion.div>)}
      </AnimatePresence>
      {mobile ? (
        <div className="mt-4 space-y-5">{status}{buy}{ladder}{moments}<RisksDisclosure sym={sym} /></div>
      ) : (
        <div className="mt-5 grid grid-cols-[minmax(0,1fr)_340px] gap-6">
          <div className="space-y-5">{status}{moments}{ladder}</div>
          <div className="space-y-4"><div className="rounded-[20px] border border-line-1 bg-white/[.02] p-4">{buy}</div><RisksDisclosure sym={sym} /></div>
        </div>
      )}
      {footer}
    </div>
  );
}

