/**
 * Show Coin surfaces. One vocabulary everywhere:
 *   Show Coin  — a creator's coin. Buy it to back them; hold it to unlock perks in their streams.
 *   Level      — what you hold puts you on a ladder: Fan → Voter → Insider → Producer → Co-host.
 * Every entry point (room strip, chat nudges, home, coin page, onboarding) opens the same CoinSheet.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { AnimatePresence, motion } from "framer-motion";
import { Icon } from "@/components/icons";
import { api, coinPx, coinPxFmt, coins, compact, fmt, money, onChain, pxPer1K } from "@/data";
import type { Coin as CoinT, Mode, PerkTier } from "@/data/types";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { spring } from "@/design/tokens";
import { haptic } from "@/hooks";
import { Coin } from "@/components/marks/bound";
import { Ticker } from "@/components/ui/Ticker";
import { canAct, changeShort, changeTone, costIn, holdersLabel, levelOf, mmss, momentsFor, oneLiner, useSecondsLeft, useShowCoin, type HolderMoment } from "./model";

export { oneLiner, useShowCoin, levelOf } from "./model";

export const tint = (hue: string, pct: number) => `color-mix(in oklab, ${hue} ${pct}%, transparent)`;

/* ================= atoms ================= */

/** Five pips = the five levels. Filled up to your level, the next one breathes. */
export function LevelPips({ idx, hue, total = 5, className, size = "md" }: { idx: number; hue: string; total?: number; className?: string; size?: "sm" | "md" }) {
  return (
    <span className={cn("inline-flex items-center gap-[3px]", className)} aria-hidden>
      {Array.from({ length: total }, (_, i) => (
        <span key={i} className={cn("relative overflow-hidden rounded-full bg-white/[.12]", size === "sm" ? "h-[5px] w-[9px]" : "h-1.5 w-3")}>
          {i <= idx && <motion.span className="absolute inset-0 rounded-full" style={{ background: hue }} initial={{ scaleX: 0 }} animate={{ scaleX: 1 }} transition={{ ...spring.smooth, delay: i * 0.05 }} />}
          {i === idx + 1 && <span className="live-dot absolute inset-0 rounded-full" style={{ background: tint(hue, 45) }} />}
        </span>
      ))}
    </span>
  );
}

/** "Voter ▮▮▯▯▯" — your holder level for one Show Coin. */
export function LevelPill({ c, idx, className, size = "md" }: { c: CoinT; idx: number; className?: string; size?: "sm" | "md" }) {
  const label = idx >= 0 ? c.perks[idx].tier : "Not a holder";
  return (
    <span className={cn("inline-flex items-center gap-2 whitespace-nowrap rounded-full font-semibold", size === "sm" ? "h-6 px-2.5 text-[11.5px]" : "h-7 px-3 text-[12.5px]", className)}
      style={{ color: idx >= 0 ? c.hue : "#a6a6b2", background: idx >= 0 ? tint(c.hue, 14) : "rgba(255,255,255,.06)", boxShadow: idx >= 0 ? `inset 0 0 0 1px ${tint(c.hue, 28)}` : "inset 0 0 0 1px rgba(255,255,255,.08)" }}>
      {label}<LevelPips idx={idx} hue={c.hue} size="sm" />
    </span>
  );
}

/** Tap-or-hover explainer. Works by tap on phones (no hover-only tooltips). */
export function InfoTip({ children, label = "What is this?", className, align = "left" }: { children: ReactNode; label?: string; className?: string; align?: "left" | "right" }) {
  const [open, set] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) set(false); };
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") set(false); };
    document.addEventListener("pointerdown", h); document.addEventListener("keydown", k);
    return () => { document.removeEventListener("pointerdown", h); document.removeEventListener("keydown", k); };
  }, [open]);
  return (
    <span ref={ref} className={cn("relative inline-flex", className)} onMouseEnter={() => matchMedia("(hover:hover)").matches && set(true)} onMouseLeave={() => matchMedia("(hover:hover)").matches && set(false)}>
      <button type="button" aria-label={label} aria-expanded={open} onClick={(e) => { e.stopPropagation(); e.preventDefault(); set((v) => !v); }}
        className="grid h-6 w-6 place-items-center rounded-full text-fg-3 transition-colors hover:bg-white/[.06] hover:text-fg-1"><Icon name="info" size={14} /></button>
      <AnimatePresence>{open && (
        <motion.span role="tooltip" initial={{ opacity: 0, y: 6, scale: 0.97 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 4, scale: 0.98 }} transition={spring.snappy}
          className={cn("glass-strong absolute top-[calc(100%+8px)] z-[90] block w-[min(280px,78vw)] rounded-[14px] p-3.5 text-left text-[12.5px] font-normal normal-case leading-relaxed tracking-normal text-fg-2 shadow-float", align === "left" ? "left-0" : "right-0")}>
          {children}
        </motion.span>)}
      </AnimatePresence>
    </span>
  );
}

export const ShowCoinTip = ({ align }: { align?: "left" | "right" }) => (
  <InfoTip label="What is a Show Coin?" align={align}>
    <b className="font-semibold text-fg-1">Show Coin</b> — a creator's own coin. Buy it to back them; hold it to unlock perks in their streams, like votes on what happens next and holder-only calls. The more you hold, the higher your level. Sell back anytime; the price moves.
  </InfoTip>
);

/** Small flair next to a chat name: the coin + level. */
export function HolderFlair({ sym, idx }: { sym: string; idx: number }) {
  const c = coins.find((x) => x.sym === sym); if (!c || idx < 0) return null;
  // A new Show Coin has 3 levels, but chat flair can ask for a higher one: clamp instead of reading undefined.
  const perk = c.perks[Math.min(idx, c.perks.length - 1)]; if (!perk) return null;
  return <span className="mr-1 inline-flex translate-y-[2px] items-center gap-1 rounded-full py-px pl-px pr-1.5 align-baseline text-[10px] font-bold uppercase tracking-[.06em]" style={{ color: c.hue, background: tint(c.hue, 14) }} title={`$${sym} ${perk.tier}`}><Coin sym={sym} size={13} />{perk.tier}</span>;
}

/** "Unlock with $NOVA" — the single call to action for every locked perk. */
export function UnlockButton({ sym, streamId, level, className, size = "md", short }: { sym: string; streamId?: string; level?: number; className?: string; size?: "sm" | "md"; short?: boolean }) {
  const open = useUI((s) => s.open);
  const c = coins.find((x) => x.sym === sym)!;
  return (
    <button type="button" onClick={(e) => { e.stopPropagation(); e.preventDefault(); haptic(6); open({ k: "coin", sym, streamId, focus: level }); }}
      className={cn("press inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full font-semibold text-ink-0 shadow-[0_8px_24px_-10px_var(--h)]", size === "sm" ? "h-7 pl-1 pr-2.5 text-[12px]" : "h-9 pl-1.5 pr-3.5 text-[13px]", className)}
      style={{ background: c.hue, ["--h" as string]: c.hue }}>
      <span className="grid place-items-center rounded-full bg-black/15" style={{ width: size === "sm" ? 20 : 26, height: size === "sm" ? 20 : 26 }}><Icon name="lock" size={size === "sm" ? 11 : 13} /></span>{short ? "Unlock" : `Unlock with $${sym}`}
    </button>
  );
}

const PerkGlyph = ({ icon, on, hue, size = 36 }: { icon: PerkTier["icon"]; on: boolean; hue: string; size?: number }) => (
  <span className="relative grid shrink-0 place-items-center rounded-[11px]" style={{ width: size, height: size, background: on ? `linear-gradient(140deg, ${hue}, color-mix(in oklab, ${hue} 60%, #000))` : "rgba(255,255,255,.05)", color: on ? "#060608" : "#6c6c78", boxShadow: on ? `0 6px 18px -8px ${hue}, inset 0 1px 0 rgba(255,255,255,.35)` : "inset 0 0 0 1px rgba(255,255,255,.06)" }}>
    <Icon name={icon} size={Math.round(size * 0.46)} />
  </span>
);

/* ================= tier ladder ================= */

/** The holder ladder: what you have (green), what this buy unlocks (glowing), what's still locked (with the cost to get there). */
export function TierLadder({ c, held, after, mode, compact: tight, focus }: { c: CoinT; held: number; after?: number; mode: Mode; compact?: boolean; focus?: number }) {
  const lvl = levelOf(c, held);
  if (!c.perks.length) return null; // the creator set no perk levels: no ladder
  const lvlAfter = after != null ? levelOf(c, after) : lvl;
  return (
    <ol className="relative space-y-1.5">
      <span aria-hidden className="absolute bottom-6 left-[17px] top-6 w-px bg-white/[.08]" />
      {c.perks.map((p, i) => {
        const have = i <= lvl.idx; const gets = !have && i <= lvlAfter.idx; const on = have || gets;
        const need = Math.max(0, p.hold - held);
        return (
          <motion.li key={p.tier} layout className={cn("relative flex items-center gap-3 rounded-[14px] p-2.5 pr-3 transition-colors", gets ? "bg-white/[.04]" : have ? "" : "", focus === i && !on && "bg-white/[.035]")}
            style={gets ? { boxShadow: `inset 0 0 0 1px ${tint(c.hue, 40)}`, background: tint(c.hue, 8) } : undefined}>
            <PerkGlyph icon={p.icon} on={on} hue={c.hue} />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="text-[10.5px] font-bold uppercase tracking-[.12em]" style={{ color: on ? c.hue : "#6c6c78" }}>{p.tier}</span>
                <span className="num text-[11px] text-fg-4">· hold {compact(p.hold)}</span>
              </div>
              <div className={cn("text-[14px] font-semibold leading-snug", !on && "text-fg-2")}>{p.name}</div>
              {!tight && <div className="line-clamp-2 text-[12px] leading-snug text-fg-3 md:truncate">{p.desc}</div>}
            </div>
            <span className="shrink-0 text-right">
              {have ? <span className="inline-flex items-center gap-1 text-[12px] font-semibold text-yes"><Icon name="check" size={13} />Yours</span>
                : gets ? <motion.span initial={{ scale: 0.8, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={spring.bouncy} className="inline-flex h-6 items-center rounded-full px-2 text-[11px] font-bold uppercase tracking-[.08em] text-ink-0" style={{ background: c.hue }}>Unlocks</motion.span>
                : <span className="flex flex-col items-end"><span className="inline-flex items-center gap-1 text-[11.5px] font-semibold text-fg-3"><Icon name="lock" size={11} />Locked</span><span className="num text-[11px] text-fg-4">≈ {money(costIn(c.sym, need, mode), mode)}</span></span>}
            </span>
          </motion.li>
        );
      })}
    </ol>
  );
}

/* ================= live holder moments ================= */

export function HolderMomentCard({ c, m, unlocked, streamId, className, dense }: { c: CoinT; m: HolderMoment; unlocked: boolean; streamId?: string; className?: string; dense?: boolean }) {
  const left = useSecondsLeft(m.endsAt);
  const [pick, setPick] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const { toast, mode } = useUI();
  const ended = left === 0;
  // A pick locks the wallet's tokens on that side on chain (castVote); where the data layer has no vote to cast, the card only shows the tally.
  const cast = api.coins.castVote && !ended ? async (i: 0 | 1, o: string) => {
    if (busy) return;
    setBusy(true);
    try { const r = await api.coins.castVote!({ sym: c.sym, voteId: m.voteId, option: i, mode }); setPick(i); haptic(6); toast({ title: `Voted "${o}"`, body: `${fmt(r.locked)} $${c.sym} locked until the vote ends`, tone: "neutral" }); }
    catch (e) { toast({ title: (e as Error).message, tone: "no" }); }
    setBusy(false);
  } : undefined;
  return (
    <div className={cn("relative overflow-hidden rounded-[18px] border border-line-1 p-4", className)} style={{ background: `radial-gradient(120% 140% at 0% 0%, ${tint(c.hue, 12)}, transparent 55%), rgba(255,255,255,.02)` }}>
      <div className="flex items-center gap-2">
        <span className="flex items-center gap-1.5 text-[10.5px] font-bold uppercase tracking-[.12em]" style={{ color: c.hue }}><Icon name={m.icon} size={13} />{m.kicker}</span>
        <span className="ml-auto inline-flex items-center gap-1.5 rounded-full bg-white/[.06] px-2 py-0.5 text-[11.5px] font-semibold text-fg-2">{left !== undefined ? (ended ? "Ended" : <><span className="live-dot h-1.5 w-1.5 rounded-full bg-tally" /><span className="num">{mmss(left)}</span></>) : <span className="num">{m.endsIn}</span>}</span>
      </div>
      <div className={cn("mt-2 font-semibold leading-snug tracking-[-0.01em]", dense ? "text-[14px]" : "text-[15.5px]")}>{m.title}</div>
      <div className="relative mt-3">
        <div className={cn("transition-[filter,opacity] duration-300", !unlocked && "pointer-events-none select-none opacity-50 blur-[3px]")} aria-hidden={!unlocked}>
          <div className="flex h-2 gap-1"><motion.span className="rounded-full" style={{ flexBasis: 0, background: c.hue }} animate={{ flexGrow: m.split }} transition={spring.smooth} /><motion.span className="rounded-full bg-white/15" style={{ flexBasis: 0 }} animate={{ flexGrow: 100 - m.split }} transition={spring.smooth} /></div>
          {cast ? <div className="mt-2.5 grid grid-cols-2 gap-2">{m.options.map((o, i) => (
            <button key={o} tabIndex={unlocked ? 0 : -1} disabled={busy} onClick={() => void cast(i as 0 | 1, o)}
              className={cn("press flex h-10 items-center justify-between gap-2 rounded-[11px] px-3 text-[13px] font-semibold ring-1 disabled:opacity-60", pick === i ? "text-ink-0 ring-transparent" : "bg-white/[.05] text-fg-1 ring-line-1 hover:bg-white/[.09]")} style={pick === i ? { background: c.hue } : undefined}>
              <span className="truncate">{pick === i && "✓ "}{o}</span><span className="num text-[12px] opacity-70">{i === 0 ? m.split : 100 - m.split}%</span>
            </button>))}</div>
          : <div className="num mt-2 flex justify-between text-[12px] text-fg-3"><span>{m.options[0]} {m.split}%</span><span>{m.options[1]} {100 - m.split}%</span></div>}
        </div>
        {!unlocked && <div className="absolute inset-0 flex items-center justify-center gap-2">
          <UnlockButton sym={c.sym} streamId={streamId} level={m.level >= 0 ? m.level : undefined} />
          {m.perk && <span className="hidden text-[12px] font-semibold text-fg-2 drop-shadow sm:inline">{m.perk} level</span>}
        </div>}
      </div>
    </div>
  );
}

/** Live holder moments for a stream, sized for the room's main column. */
export function HolderMoments({ sym, streamId, className }: { sym: string; streamId?: string; className?: string }) {
  const v = useShowCoin(sym); if (!v) return null;
  const ms = momentsFor(v.c, streamId);
  if (!ms.length) return null; // no open holder vote: nothing to show
  return (
    <section className={className} aria-label={`$${sym} holder votes open now`}>
      <div className="flex items-end justify-between gap-3">
        <div className="min-w-0"><h2 className="flex items-center gap-2 text-h3"><Coin sym={sym} size={22} />Holder votes</h2><p className="mt-1 text-[13px] text-fg-3">Open now for ${sym} holders.</p></div>
        {v.c.perks.length > 0 && <LevelPill c={v.c} idx={v.lvl.idx} size="sm" className="shrink-0" />}
      </div>
      <div className="mt-3 grid gap-3 md:grid-cols-2">{ms.map((m) => <HolderMomentCard key={m.id} c={v.c} m={m} unlocked={canAct(m, v.held, v.lvl.idx)} streamId={streamId} />)}</div>
    </section>
  );
}

/* ================= stream room entry ================= */

/** Always-visible coin strip in the stream room. Tapping anywhere opens the Show Coin sheet. */
export function CoinEntry({ sym, streamId, className }: { sym: string; streamId?: string; className?: string }) {
  const v = useShowCoin(sym); const open = useUI((s) => s.open);
  if (!v) return null;
  const { c, cr, lvl, mode } = v;
  const nextCost = lvl.next ? costIn(c.sym, lvl.toNext, mode) : 0;
  return (
    <motion.button type="button" onClick={() => { haptic(6); open({ k: "coin", sym, streamId }); }} whileTap={{ scale: 0.985 }} transition={spring.snappy}
      className={cn("group relative block w-full overflow-hidden rounded-[20px] border text-left transition-[border-color,background] duration-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tally", className)}
      style={{ borderColor: tint(c.hue, 22), background: `linear-gradient(100deg, ${tint(c.hue, 13)}, ${tint(c.hue, 3)} 55%, rgba(255,255,255,.015))` }}
      aria-label={`$${sym} Show Coin: ${oneLiner(cr.name, sym, c.perks.length > 0)} Open to see perks and buy.`}>
      <span aria-hidden className="coin-entry-sheen pointer-events-none absolute inset-y-0 -left-1/3 w-1/3" />
      {/* phone: three tidy rows, nothing truncated that matters */}
      <div className="relative p-3.5 sm:hidden">
        <div className="flex items-start gap-3">
          <Coin sym={sym} size={44} ring className="shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2"><span className="num text-[15.5px] font-semibold">${sym}</span><span className="rounded-full px-1.5 py-px text-[9.5px] font-bold uppercase tracking-[.1em]" style={{ color: c.hue, background: tint(c.hue, 14) }}>Show Coin</span>
              <span className="num ml-auto whitespace-nowrap text-[12.5px] font-semibold text-fg-1">{coinPxLabel2(sym, mode)}{!api.coins.graduated?.(sym) && <span className="font-normal text-fg-3">/1K</span>}</span></div>
            <div className="mt-0.5 flex items-start gap-2"><span className="min-w-0 flex-1 text-[13px] leading-snug text-fg-2">{c.pitch}</span><span className={cn("num shrink-0 text-[12px] font-semibold", changeTone(c))}>{changeShort(c)}</span></div>
          </div>
        </div>
        <div className="mt-3 flex items-center gap-2.5 border-t pt-3" style={{ borderColor: tint(c.hue, 14) }}>
          <LevelPips idx={lvl.idx} hue={c.hue} size="sm" />
          <span className="line-clamp-2 min-w-0 flex-1 text-[12px] leading-snug text-fg-3">{lvl.idx >= 0 ? <><b className="font-semibold" style={{ color: c.hue }}>{lvl.cur!.tier}</b>{lvl.next ? <> · {money(nextCost, mode)} to {lvl.next.tier}</> : " · top level"}</> : <>Fan from <b className="font-semibold text-fg-2">{money(nextCost, mode)}</b> · {holdersLabel(c, compact)} holders</>}</span>
          <span className="inline-flex h-8 shrink-0 items-center gap-0.5 rounded-full pl-3 pr-2 text-[12.5px] font-semibold text-ink-0" style={{ background: c.hue }}>{lvl.idx >= 0 ? "Level up" : `Get $${sym}`}<Icon name="chevronRight" size={14} /></span>
        </div>
      </div>
      {/* tablet / desktop: one row */}
      <div className="relative hidden items-center gap-4 p-3.5 sm:flex">
        <Coin sym={sym} size={46} ring className="shrink-0 transition-transform duration-500 group-hover:rotate-[14deg]" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="num text-[15.5px] font-semibold tracking-[-0.01em]">${sym}</span>
            <span className="rounded-full px-1.5 py-px text-[10px] font-bold uppercase tracking-[.1em]" style={{ color: c.hue, background: tint(c.hue, 14) }}>Show Coin</span>
          </div>
          <div className="mt-0.5 line-clamp-2 text-[12.5px] leading-snug text-fg-2">Back {cr.name.split(" ")[0]} · {c.pitch}</div>
          <div className="mt-1.5 flex items-center gap-2 text-[11.5px] text-fg-3">
            <LevelPips idx={lvl.idx} hue={c.hue} size="sm" />
            <span className="truncate">{lvl.idx >= 0 ? <><b className="font-semibold" style={{ color: c.hue }}>{lvl.cur!.tier}</b>{lvl.next ? <> · {money(nextCost, mode)} to {lvl.next.tier}</> : " · top level"}</> : <>Not a holder · <b className="font-semibold text-fg-2">Fan from {money(nextCost, mode)}</b></>}</span>
          </div>
        </div>
        <div className="shrink-0 text-right">
          <div className="num text-[15px] font-semibold"><Ticker value={coinPx(sym, mode)} format={coinPxFmt(mode)} flash /> <span className="text-[11.5px] font-medium text-fg-3">{mode === "play" ? "pts" : "SOL"}/1K</span></div>
          <div className="num text-[12px] text-fg-3"><span className={cn("font-semibold", changeTone(c))}>{changeShort(c)}</span> · {holdersLabel(c, compact)} holders</div>
        </div>
        <span className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-[12px] px-4 text-[13.5px] font-semibold text-ink-0 shadow-[0_10px_28px_-12px_var(--h)] transition-[filter] group-hover:brightness-110" style={{ background: c.hue, ["--h" as string]: c.hue }}>{lvl.idx >= 0 ? "Level up" : `Get $${sym}`}<Icon name="arrowRight" size={14} /></span>
      </div>
    </motion.button>
  );
}
const coinPxLabel2 = (sym: string, mode: Mode) => (api.coins.graduated?.(sym) ? "Graduated" : pxPer1K(api.coins.price(sym), mode));

/** Compact coin panel for the side rail / mobile tab. */
export function CoinPanel({ sym, streamId }: { sym: string; streamId?: string }) {
  const v = useShowCoin(sym); const open = useUI((s) => s.open);
  if (!v) return null;
  const { c, cr, held, lvl, mode } = v;
  const ms = momentsFor(c, streamId);
  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3">
        <Coin sym={sym} size={44} ring />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5"><span className="num text-[16px] font-semibold">${sym}</span><span className="text-[12px] text-fg-3">Show Coin</span><ShowCoinTip align="right" /></div>
          <p className="text-[13px] leading-snug text-fg-2">{oneLiner(cr.name, sym, c.perks.length > 0)}</p>
        </div>
      </div>
      <div className="rounded-[14px] bg-white/[.03] p-3 ring-1 ring-line-1">
        <div className="flex items-center justify-between text-[12px]"><span className="text-fg-3">You hold <b className="num font-semibold text-fg-1">{compact(held)}</b></span>{c.perks.length > 0 && <LevelPill c={c} idx={lvl.idx} size="sm" />}</div>
        {c.perks.length > 0 && <>
          <div className="mt-2.5 h-1.5 overflow-hidden rounded-full bg-white/[.07]"><motion.div className="h-full rounded-full" style={{ background: c.hue }} initial={{ width: 0 }} animate={{ width: `${lvl.prog}%` }} transition={spring.smooth} /></div>
          <div className="mt-1.5 text-[11.5px] text-fg-3">{lvl.next ? <>{compact(lvl.toNext)} more to <b className="font-semibold text-fg-2">{lvl.next.tier}</b>: {lvl.next.name.toLowerCase()}</> : (c.perks.length ? "Top level reached" : "No holder levels set yet")}</div>
        </>}
      </div>
      {ms.length > 0 && <div className="space-y-2">{ms.map((m) => <HolderMomentCard key={m.id} c={c} m={m} unlocked={canAct(m, held, lvl.idx)} streamId={streamId} dense />)}</div>}
      <TierLadder c={c} held={held} mode={mode} compact />
      <button onClick={() => open({ k: "coin", sym, streamId })} className="press flex h-12 w-full items-center justify-center gap-2 rounded-[14px] text-[15px] font-semibold text-ink-0" style={{ background: c.hue }}>{lvl.idx >= 0 ? `Level up · get more $${sym}` : `Get $${sym}`}<Icon name="arrowRight" size={15} /></button>
    </div>
  );
}

/* ================= explainer (home, coin page, onboarding) ================= */

export const STEPS = [
  { icon: "showcoin" as const, t: "Back a creator", b: "Any creator can launch a Show Coin from Studio. Holding it unlocks perks in their streams." },
  { icon: "gift" as const, t: "Unlock perks", b: "Hold more, level up: badges, votes on what happens next, holder-only calls." },
  { icon: "call" as const, t: "Buy in one tap", b: "Pick a level, hold to confirm. Sell back anytime; the price moves." },
];
export function ShowCoinSteps({ className, hue = "#ff4f1a" }: { className?: string; hue?: string }) {
  return (
    <ol className={cn("grid divide-y divide-line-1 rounded-[18px] border border-line-1 bg-white/[.02] sm:grid-cols-3 sm:gap-3 sm:divide-y-0 sm:rounded-none sm:border-0 sm:bg-transparent", className)}>
      {STEPS.map((s, i) => (
        <motion.li key={s.t} initial={{ opacity: 0, y: 14 }} whileInView={{ opacity: 1, y: 0 }} viewport={{ once: true, margin: "-30px" }} transition={{ ...spring.smooth, delay: i * 0.07 }}
          className="relative flex items-start gap-3 p-3.5 sm:rounded-[18px] sm:border sm:border-line-1 sm:bg-white/[.02] sm:p-4">
          <span className="relative grid h-10 w-10 shrink-0 place-items-center rounded-[12px]" style={{ background: tint(hue, 14), color: hue }}><Icon name={s.icon} size={19} /><span className="num absolute -right-1.5 -top-1.5 grid h-5 w-5 place-items-center rounded-full bg-ink-0 text-[10.5px] font-bold text-fg-2 ring-1 ring-line-2">{i + 1}</span></span>
          <div className="min-w-0"><div className="text-[14.5px] font-semibold tracking-[-0.01em]">{s.t}</div><p className="mt-0.5 text-[12.5px] leading-relaxed text-fg-3">{s.b}</p></div>
        </motion.li>
      ))}
    </ol>
  );
}

/** When a coin graduates, from its own pool on chain (unknown until read), the demo curve's point in the mock. */
function graduationWhen(sym: string): string {
  if (!onChain) return "At 47M tokens sold (85 SOL, 8,500 points in Play)";
  const g = api.coins.curve?.(sym);
  return g && g.maxM > 0 ? `At ${g.maxM >= 10 ? fmt(g.maxM) : g.maxM.toFixed(2)}M tokens sold (${fmt(g.gradSol, g.gradSol < 10 ? 2 : 0)} SOL, ${fmt(g.gradSol * 100)} points in Play)` : "When the curve fills,";
}

export function RisksDisclosure({ sym, className, defaultOpen }: { sym: string; className?: string; defaultOpen?: boolean }) {
  const [o, set] = useState(!!defaultOpen);
  const rows: [string, string][] = [
    ["Price follows a curve", `Every buy nudges the $${sym} price up and every sell nudges it down. Early backers pay less.`],
    ["Perks follow what you hold", "Your level updates the moment your balance changes. Sell below a level and its perks lock again."],
    ["Sell anytime", "Sell back to the curve whenever you want. You may get back less than you paid."],
    ["Graduation", `${graduationWhen(sym)} the coin graduates to an open pool and its liquidity is locked forever.`],
    ["For perks, not a payout", "Show Coins are for perks and backing creators. Nothing here promises you'll get back more than you paid."],
  ];
  return (
    <div className={cn("rounded-[14px] border border-line-1", className)}>
      <button type="button" aria-expanded={o} onClick={() => set(!o)} className="flex w-full items-center gap-2 px-3.5 py-3 text-left text-[13px] font-semibold text-fg-2 hover:text-fg-1">
        <Icon name="info" size={15} className="text-fg-3" />How it works &amp; risks<motion.span className="ml-auto" animate={{ rotate: o ? 180 : 0 }} transition={spring.snappy}><Icon name="chevronDown" size={16} /></motion.span>
      </button>
      <AnimatePresence initial={false}>{o && (
        <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={spring.smooth} className="overflow-hidden">
          <dl className="space-y-2.5 px-3.5 pb-3.5">{rows.map(([t, b]) => <div key={t}><dt className="text-[12.5px] font-semibold text-fg-1">{t}</dt><dd className="text-[12px] leading-relaxed text-fg-3">{b}</dd></div>)}</dl>
        </motion.div>)}
      </AnimatePresence>
    </div>
  );
}

/* ================= card (home + coins list) ================= */

/** A Show Coin pitched by its reason to hold. Whole card → coin page; the button → buy sheet. */
export function ShowCoinCard({ sym, rank, className }: { sym: string; rank?: string; className?: string }) {
  const v = useShowCoin(sym); const open = useUI((s) => s.open);
  if (!v) return null;
  const { c, cr, lvl, mode } = v;
  const fanCost = c.perks[0] ? costIn(c.sym, Math.max(0, c.perks[0].hold - v.held), mode) : 0;
  const headline = c.perks[c.pitchAt ?? 1] ?? c.perks[0];
  return (
    <div className={cn("glow surface lift group relative flex h-full flex-col overflow-hidden rounded-[22px] p-5", className)} style={{ background: `radial-gradient(110% 90% at 100% 0%, ${tint(c.hue, 11)}, transparent 55%), linear-gradient(180deg, rgba(255,255,255,.035), rgba(255,255,255,.015))` }}>
      <div className="flex items-start gap-3.5">
        <Coin sym={sym} size={54} ring className="transition-transform duration-500 group-hover:rotate-[14deg]" />
        <div className="min-w-0 flex-1">
          <Link to={`/coins/${sym}`} className="num block text-[18px] font-semibold tracking-[-0.02em] after:absolute after:inset-0 after:z-[1] after:rounded-[22px] focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-tally">${sym}</Link>
          <div className="truncate text-[13px] text-fg-3">{cr.name}</div>
        </div>
        <div className="flex flex-col items-end gap-1">
          <span className={cn("num rounded-full px-2 py-0.5 text-[12px] font-semibold", changeTone(c, true))}>{changeShort(c)}</span>
          {rank && <span className="text-[10.5px] font-semibold uppercase tracking-[.1em] text-fg-4">{rank}</span>}
        </div>
      </div>
      <div className="mt-4 rounded-[14px] p-3" style={{ background: tint(c.hue, 8), boxShadow: `inset 0 0 0 1px ${tint(c.hue, 18)}` }}>
        <div className="flex items-center gap-1.5 text-[10.5px] font-bold uppercase tracking-[.12em]" style={{ color: c.hue }}><Icon name={headline?.icon ?? "gift"} size={12} />Why hold</div>
        <div className="mt-1 text-[15px] font-semibold leading-snug tracking-[-0.01em]">{c.pitch}</div>
        {headline && <div className="mt-1 text-[12px] text-fg-3">From the {headline.tier} level: {headline.name}</div>}
      </div>
      <div className="num mt-4 grid grid-cols-3 gap-2 text-[11px] text-fg-4">
        <div><div className="uppercase tracking-[.1em]">Price / 1K</div><div className="mt-0.5 text-[14px] font-semibold text-fg-1"><Ticker value={coinPx(sym, mode)} format={coinPxFmt(mode)} /> <span className="text-[11px] font-medium text-fg-3">{mode === "play" ? "pts" : "SOL"}</span></div></div>
        <div><div className="uppercase tracking-[.1em]">Holders</div><div className="mt-0.5 text-[14px] font-semibold text-fg-1">{holdersLabel(c, compact)}</div></div>
        <div><div className="uppercase tracking-[.1em]">You</div><div className="mt-1"><LevelPips idx={lvl.idx} hue={c.hue} size="sm" /></div></div>
      </div>
      <div className="relative z-[2] mt-auto flex items-center gap-2 pt-4">
        <button type="button" onClick={() => { haptic(6); open({ k: "coin", sym }); }} className="press inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-[12px] text-[13.5px] font-semibold text-ink-0 transition-[filter] hover:brightness-110" style={{ background: c.hue }}>
          {lvl.idx >= 0 ? <>Level up · you're {lvl.cur!.tier}</> : fanCost > 0 ? <>Get ${sym} · from {money(fanCost, mode)}</> : <>Get ${sym}</>}
        </button>
        <Link to={`/coins/${sym}`} aria-label={`$${sym} details`} className="press grid h-10 w-10 place-items-center rounded-[12px] bg-white/[.06] text-fg-2 ring-1 ring-line-1 hover:text-fg-1"><Icon name="arrowRight" size={16} /></Link>
      </div>
    </div>
  );
}
