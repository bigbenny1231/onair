import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { motion } from "framer-motion";
import { Icon } from "@/components/icons";
import { api, fmt, money, onChain, onSlippage, realModeLine, setSlippageBps, SLIPPAGE_CHOICES, slippageBps, streams, useApiList, useWallet, vaults } from "@/data";
import type { Position } from "@/data/types";
import { LiveChart } from "@/components/charts/LiveChart";
import { Button, Chip, Glow, Segmented, Sparkline, Stat, Tabs } from "@/components/ui";
import { Ticker } from "@/components/ui/Ticker";
import { IconTile, Identicon, VaultMark } from "@/components/marks";
import { Coin } from "@/components/marks/bound";
import { ModeSwitch, Page } from "@/components/layout/Shell";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { getFreePoints } from "@/lib/freePoints";
import { spring } from "@/design/tokens";

/** On chain, Play only: the free refill for a wallet that is not connected yet or has no points. Sits by the big number so it shows at phone width. */
function FreePoints() {
  const toast = useUI((s) => s.toast);
  const [busy, setBusy] = useState(false);
  return (
    <Button variant="primary" size="lg" disabled={busy} onClick={async () => { setBusy(true); try { await getFreePoints(toast); } finally { setBusy(false); } }}>
      {busy ? "Getting points…" : "Get free points"}
    </Button>
  );
}

export default function Portfolio() {
  const mode = useUI((s) => s.mode);
  const w = useWallet();
  const [tab, setTab] = useState<"positions" | "activity" | "vaults">("positions");
  const mine = w.positions.filter((p) => p.mode === mode);
  const open = mine.filter((p) => p.status === "open" || p.status === "pending");
  const calls = mine.filter((p) => p.kind === "call" && (p.status === "won" || p.status === "lost"));
  const won = calls.filter((p) => p.status === "won").length;
  const pnlSeries = useMemo(() => (onChain ? realPnl(mine) : samplePnl(mode)), [mode, mine]);
  // Mock mode shows a sample history under the session's own calls; on chain only the wallet's own record.
  const past = onChain ? { won: 0, total: 0 } : { won: 123, total: 212 };
  const hitRate = past.total + calls.length ? Math.round(((past.won + won) / (past.total + calls.length)) * 100) : 0;
  return (
    <Page className="pt-8">
      <section className="surface mb-6 flex flex-col gap-4 rounded-[24px] p-5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
        <div className="flex min-w-0 items-center gap-3">
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-tally-soft text-tally"><Icon name="studio" size={18} /></span>
          <div className="min-w-0"><div className="text-[15px] font-semibold">Run your own show</div><div className="text-[13px] text-fg-3">Go live, take calls and launch a Show Coin.</div></div>
        </div>
        <Link to="/studio" className="w-full shrink-0 sm:w-auto"><Button variant="tally" size="lg" className="w-full sm:w-auto"><Icon name="studio" size={16} />Open Creator Studio</Button></Link>
      </section>
      <section className={cn("relative overflow-hidden rounded-[28px] p-6 md:p-9", "surface")}>
        <motion.div key={mode} initial={{ opacity: 0 }} animate={{ opacity: 1 }} className={cn("pointer-events-none absolute -right-32 -top-40 h-[420px] w-[420px] rounded-full blur-[100px]", mode === "play" ? "bg-play/20" : "bg-real/20")} />
        <div className="relative flex flex-wrap items-start justify-between gap-4">
          <div>
            <Chip tone={mode === "play" ? "play" : "real"}>{mode === "play" ? "Play mode · free points" : realModeLine}</Chip>
            <div className="mt-4 text-[46px] font-semibold leading-none tracking-[-0.05em] md:text-[72px]"><Ticker value={w.balance[mode]} format={(n) => money(n, mode)} flash /></div>
            <p className="mt-3 text-[14px] text-fg-3">{onChain
              ? (mode === "play" ? `Points have no cash value. Daily refill +1,000 pts${w.rank ? ` · 30-day rank #${fmt(w.rank)}` : ""}` : `Wallet ${w.address || "not connected"}${w.testWallet ? " · devnet test wallet, saved in this browser" : ""}${w.eligible ? " · eligibility pass active" : ""}`)
              : (mode === "play" ? "Points have no cash value. Daily refill +1,000 pts · Season 4 rank #1,204" : `Wallet ${w.address} (sample) · eligibility pass active`)}</p>
            {/* The header balance already counts the app wallet, so an empty balance means no points in either. */}
            {onChain && mode === "play" && w.freePoints !== false && (!w.address || w.balance.play <= 0) && <div className="mt-4"><FreePoints /></div>}
          </div>
          <ModeSwitch />
        </div>
        <div className="relative mt-8 grid grid-cols-2 gap-6 md:grid-cols-4">
          <Stat label="P&L · 30d" value={`${w.pnl30[mode] >= 0 ? "+" : ""}${money(w.pnl30[mode], mode)}`} tone={w.pnl30[mode] >= 0 ? "yes" : "no"} />
          <Stat label="Calls won" value={`${past.won + won} / ${past.total + calls.length}`} sub={`${hitRate}% hit rate`} />
          <Stat label="Best streak" value={onChain ? `${bestStreak(calls)} straight` : "9 straight"} />
          <Stat label="Open positions" value={open.length} />
        </div>
        {onChain && <WalletActions />}
      </section>

      <Tabs className="mt-10" value={tab} onChange={setTab} options={[{ v: "positions", l: "Positions", n: open.length }, { v: "activity", l: "Activity" }, { v: "vaults", l: "Vaults" }]} />

      {tab === "positions" && (
        <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
          <div className="surface rounded-[24px] p-5">
            <div className="flex items-center justify-between"><h2 className="text-h3">Performance</h2><span className="text-[12px] text-fg-3">30 days</span></div>
            <div className="mt-3"><LiveChart key={mode} data={pnlSeries} color="#23e5a1" height={260} mobileHeight={220} suffix={mode === "play" ? " pts" : " SOL"} decimals={mode === "play" ? 0 : 2} axis="date" /></div>
          </div>
          <div className="surface rounded-[24px] p-5">
            <h2 className="text-h3">Open now</h2>
            <div className="mt-3 divide-y divide-line-1">{open.length ? open.map((p) => <PosRow key={p.id} p={p} />) : <div className="grid place-items-center py-10 text-center"><IconTile name="call" size={44} tone="#7d9dff" /><div className="mt-3 text-[15px] font-semibold">Nothing open</div><p className="mt-1 text-[13px] text-fg-3">Your live calls and trades show up here.</p><Link to="/live" className="press mt-4 inline-flex h-9 items-center gap-1.5 rounded-full bg-fg-1 px-4 text-[13px] font-semibold text-ink-0">Make a call<Icon name="arrowRight" size={14} /></Link></div>}</div>
          </div>
        </div>
      )}
      {tab === "activity" && (
        <div className="surface mt-6 divide-y divide-line-1 rounded-[24px]">
          {mine.length ? mine.map((p) => <ActivityRow key={p.id} p={p} />) : <div className="py-14 text-center text-[14px] text-fg-3">No activity in {mode === "play" ? "Play" : "Real"} mode yet.</div>}
        </div>
      )}
      {tab === "vaults" && <VaultsTab />}
    </Page>
  );
}

/**
 * Solana mode: the exits and the safety knob that live next to the balance. Withdraw sends the app wallet back to the owner's own wallet
 * (and ends the session key), Claim takes settled wins and overturned-verdict dispute payouts into the app wallet, and Slippage bounds every swap and perp open.
 */
/** The devnet test wallet (a key kept in this browser): says so, and can forget it after a second tap. */
function TestWallet() {
  const toast = useUI((s) => s.toast);
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (!sure) return; const t = setTimeout(() => setSure(false), 5000); return () => clearTimeout(t); }, [sure]);
  const forget = async () => {
    if (!sure) { setSure(true); return; }
    setBusy(true);
    try { await api.wallet.forgetTestWallet?.(); toast({ title: "Test wallet forgotten", body: "Its key is gone from this browser. The next connect makes a new one.", tone: "neutral" }); }
    catch (e) { toast({ title: "Couldn't forget the wallet", body: (e as Error).message, tone: "no" }); }
    finally { setBusy(false); setSure(false); }
  };
  return (
    <div className="flex w-full flex-wrap items-center gap-2 rounded-[12px] bg-white/[.03] px-3 py-2 text-[12.5px] text-fg-3 ring-1 ring-line-1">
      <Icon name="info" size={14} className="shrink-0" /><span className="min-w-0 flex-1">Devnet test wallet, saved in this browser{forgetWarning(sure)}</span>
      {api.wallet.forgetTestWallet && <Button variant="secondary" size="sm" disabled={busy} onClick={() => void forget()}>{busy ? "Forgetting…" : sure ? "Tap again to forget" : "Forget this wallet"}</Button>}
    </div>
  );
}
/** The warning shown while a forget waits for its second tap. */
const forgetWarning = (sure: boolean) => (sure ? ". Forgetting deletes its key here, and its test SOL and points with it." : "");

function WalletActions() {
  const mode = useUI((s) => s.mode); const toast = useUI((s) => s.toast);
  const w = useWallet();
  const [busy, setBusy] = useState<"" | "withdraw" | "claim">("");
  const [slip, setSlip] = useState(slippageBps());
  useEffect(() => onSlippage(() => setSlip(slippageBps())), []);
  const held = w.appWallet?.[mode] ?? 0;
  const due = (w.claimable?.wins ?? 0) + (w.claimable?.disputes ?? 0);
  const run = async (what: "withdraw" | "claim") => {
    setBusy(what);
    try {
      if (what === "withdraw") { const r = await api.wallet.withdraw!({ mode }); toast({ title: r.amount > 0 ? `Withdrew ${money(r.amount, mode)}` : "Session ended", body: `tx ${r.tx.slice(0, 6)}…${r.tx.slice(-6)}`, tone: "yes" }); }
      else { const r = await api.wallet.claimDue!(); toast({ title: `Claimed ${r.claimed}`, tone: "yes" }); }
    } catch (e) { toast({ title: what === "withdraw" ? "Couldn't withdraw" : "Couldn't claim", body: (e as Error).message, tone: "no" }); } finally { setBusy(""); }
  };
  return (
    <div className="relative mt-6 flex flex-wrap items-center gap-3 border-t border-line-1 pt-5">
      <div className="num text-[12.5px] text-fg-3">In the app wallet <span className="font-semibold text-fg-2">{money(held, mode)}</span></div>
      {mode === "real" && (w.wrappedSol ?? 0) > 0 && <div className="num text-[12.5px] text-fg-3">Wrapped SOL waiting <span className="font-semibold text-fg-2">{money(w.wrappedSol!, mode)}</span></div>}
      <Button variant="secondary" size="sm" disabled={busy !== "" || !api.wallet.withdraw} onClick={() => run("withdraw")}><Icon name="download" size={14} />{busy === "withdraw" ? "Withdrawing…" : "Withdraw to wallet"}</Button>
      {due > 0 && <Button variant="secondary" size="sm" disabled={busy !== ""} onClick={() => run("claim")}><Icon name="check" size={14} />{busy === "claim" ? "Claiming…" : `Claim ${due} ${due === 1 ? "payout" : "payouts"}`}</Button>}
      {w.testWallet && <TestWallet />}
      <div className="ml-auto flex items-center gap-2 text-[12.5px] text-fg-3"><span>Slippage</span>
        <Segmented size="sm" value={String(slip)} onChange={(v) => setSlippageBps(+v)} options={SLIPPAGE_CHOICES.map((b) => ({ v: String(b), l: `${b / 100}%` }))} /></div>
    </div>
  );
}

function PosRow({ p }: { p: Position }) {

  return (
    <Link to={p.kind === "perp" ? `/markets/${p.sym}` : p.kind === "coin" ? `/coins/${p.sym}` : p.kind === "vault" ? "/portfolio" : `/live/${p.streamId}`} className="group -mx-2 flex items-center gap-3 rounded-[14px] px-2 py-3 transition-colors hover:bg-white/[.03] focus-visible:bg-white/[.04] focus-visible:outline-none">
      {p.kind === "coin" && p.sym ? <Coin sym={p.sym} size={40} /> : <IconTile name={p.kind === "perp" ? "perps" : p.kind === "ride" ? "trendUp" : p.kind === "market" ? "markets" : p.kind === "vault" ? "vault" : "call"} size={40} tone={p.kind === "perp" || p.kind === "vault" ? "#7d9dff" : p.kind === "ride" ? "#ff4f1a" : p.side === "NO" ? "#ff3f6b" : "#23e5a1"} />}
      <div className="min-w-0 flex-1"><div className="truncate text-[14px] font-semibold">{p.label}{p.lev ? ` ${p.side} ${p.lev}×` : p.side ? ` · ${p.side}` : ""}</div><div className="num text-[12px] text-fg-3">{p.kind === "coin" ? `${fmt(p.size)} held` : p.kind === "ride" ? `${money(p.size, p.mode)} · rung ${p.rung ?? 0} · ${p.entry.toFixed(2)}×` : p.kind === "market" && p.shares ? `${fmt(p.shares)} shares · ${money(p.size, p.mode)}` : money(p.size, p.mode)}{p.status === "pending" && " · confirming…"}</div></div>
      <Icon name="arrowUpRight" size={16} className="text-fg-3 transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-fg-1" />
    </Link>
  );
}

function ActivityRow({ p }: { p: Position }) {
  const s = streams.find((x) => x.id === p.streamId);
  const { open } = useUI();
  const label = p.status === "won" ? ((p.payout ?? 0) - p.size > 0 ? `+${money((p.payout ?? 0) - p.size, p.mode)}` : "Stake back") : p.status === "lost" ? `−${money(p.size, p.mode)}` : p.kind === "coin" ? `${fmt(p.size)} tokens` : money(p.size, p.mode);
  return (
    <div className="flex items-center gap-3 px-5 py-4">
      {s ? <img src={s.poster} alt="" className="h-10 w-16 rounded-[8px] object-cover" /> : <span className="h-10 w-16 rounded-[8px] bg-white/[.05]" />}
      <div className="min-w-0 flex-1">
        <div className="truncate text-[14px] font-semibold">{p.label}</div>
        <div className="mt-0.5 flex items-center gap-2 text-[12px] text-fg-3"><span className="capitalize">{p.kind}</span>{p.side && <span className={p.side === "YES" || p.side === "LONG" ? "text-yes" : "text-no"}>{p.side}</span>}<span>{new Date(p.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</span>{p.tx && <span className="num hidden items-center gap-1 sm:flex">tx {p.tx.slice(0, 6)}… <Icon name="external" size={11} /></span>}</div>
      </div>
      {p.kind === "call" && (p.status === "won" || p.status === "lost") && <button onClick={() => open({ k: "proof", callId: p.callId!, streamId: p.streamId! })} className="hidden items-center gap-1 text-[12px] font-semibold text-fg-3 hover:text-fg-1 sm:flex"><Icon name="proof" size={13} />Proof</button>}
      <span className={cn("num text-[14px] font-semibold", p.status === "won" && "text-yes", p.status === "lost" && "text-no")}>{label}</span>
    </div>
  );
}

function VaultsTab() {
  const { open, mode } = useUI();
  // On chain: TVL, NAV and quorum read from quorum_vaults through the indexer; mock: the samples.
  const { items: list, loading, error } = useApiList(`vaults:${mode}`, () => api.vaults.list(), vaults);
  return (
    <div className="mt-6">
      <div className="surface flex items-start gap-4 rounded-[22px] p-5"><IconTile name="agent" size={44} tone="#7d9dff" /><div><div className="text-[15px] font-semibold">Quorum agent vaults</div><p className="mt-1 max-w-[760px] text-[13.5px] leading-relaxed text-fg-3">Agents quote markets with the SOL you deposit. A quorum signs every move, and each one is logged {onChain ? "on chain" : "(demo log)"}.</p></div></div>
      {!list.length && <div className="surface mt-4 grid place-items-center rounded-[22px] px-5 py-12 text-center text-[13.5px] text-fg-3">{loading ? "Loading…" : error ? "Couldn't load, retrying…" : "No vaults on chain in this mode yet."}</div>}
      <div className="mt-4 grid gap-4 md:grid-cols-2">
        {list.map((v, i) => (
          <motion.button key={v.id} data-vault={v.id} initial={{ opacity: 0, y: 14 }} animate={{ opacity: 1, y: 0 }} transition={{ ...spring.smooth, delay: i * 0.06 }} onClick={() => open({ k: "vault", id: v.id })} className="press rounded-[22px] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-tally">
            <Glow className="rounded-[22px] p-5 transition-transform duration-300 hover:-translate-y-0.5">
              <div className="relative z-[2]">
                <div className="flex items-start gap-4"><VaultMark risk={v.risk} size={48} /><div className="min-w-0 flex-1"><div className="text-[16px] font-semibold">{v.name}</div><div className="text-[13px] text-fg-3">{v.tagline}</div></div><Chip tone={v.risk === "Low" ? "yes" : v.risk === "Medium" ? "play" : "tally"}>{v.risk} risk</Chip></div>
                <div className="mt-5 flex items-end justify-between gap-6"><Stat label="NAV · 30 days" value={`${v.navChange30d >= 0 ? "+" : ""}${v.navChange30d}%`} tone="yes" /><div className="w-40"><Sparkline data={v.series} color="#23e5a1" height={44} /></div></div>
                <div className="num mt-4 flex justify-between text-[12px] text-fg-3"><span>TVL {money(mode === "play" ? v.tvl * 100 : v.tvl, mode)}</span><span className="flex items-center gap-2"><span className="flex -space-x-1.5">{Array.from({ length: Math.min(4, v.agents) }, (_, k) => <Identicon key={k} seed={`${v.id}-agent-${k}`} kind="agent" size={18} />)}</span>{v.agents} agents · max DD {v.drawdown}%</span></div>
              </div>
            </Glow>
          </motion.button>
        ))}
      </div>
    </div>
  );
}

/** Mock mode: a sample 30-day curve. */
function samplePnl(mode: "play" | "real") { const now = Math.floor(Date.now() / 1000); let v = 0; return Array.from({ length: 30 }, (_, i) => { v += (Math.sin(i * 1.7) + 0.9) * (mode === "play" ? 80 : 0.8); return { time: now - (30 - i) * 86400, value: +v.toFixed(2) }; }); }
/** On chain: cumulative result of the wallet's settled positions, per day over 30 days. */
function realPnl(ps: Position[]) {
  const now = Math.floor(Date.now() / 1000), day = 86400;
  const done = ps.filter((p) => (p.status === "won" || p.status === "lost" || p.status === "closed") && p.payout != null);
  let v = 0;
  return Array.from({ length: 30 }, (_, i) => {
    const from = now - (30 - i) * day, to = from + day;
    for (const p of done) { const t = p.at / 1000; if (t >= from && t < to) v += (p.payout ?? 0) - p.size; }
    return { time: from, value: +v.toFixed(2) };
  });
}
/** Longest run of won calls, oldest first. */
function bestStreak(calls: Position[]) { let best = 0, run = 0; for (const p of [...calls].sort((a, b) => a.at - b.at)) { run = p.status === "won" ? run + 1 : 0; best = Math.max(best, run); } return best; }
