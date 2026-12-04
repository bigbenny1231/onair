import { useEffect, useState } from "react";
import { motion } from "framer-motion";
import { Icon } from "@/components/icons";
import { api, fmt, money, onChain, toUnit, useWallet } from "@/data";
import type { Dispute, Resolver } from "@/data/types";
import { HoldButton } from "@/components/ui/HoldButton";
import { Bar, Button, Chip, Micro, Segmented, Stat } from "@/components/ui";
import { Page, PageHead } from "@/components/layout/Shell";
import { Identicon } from "@/components/marks";
import { useUI } from "@/state/ui";
import { useRemaining } from "@/hooks";
import { cn } from "@/lib/cn";
import { spring } from "@/design/tokens";

/** A resolver's stake in its own pool's unit: Play stakes points, Real stakes SOL (stake is SOL-equivalent). */
const stakeLabel = (r: Resolver) => (r.mode === "real" ? `${fmt(r.stake, 3)} SOL` : `${fmt(r.stake * 100)} pts`);
/** Total staked, per pool: points in Play, SOL in Real. */
function stakedLine(list: Resolver[]) {
  const pts = list.filter((r) => r.mode !== "real").reduce((a, r) => a + r.stake * 100, 0);
  const solTotal = list.filter((r) => r.mode === "real").reduce((a, r) => a + r.stake, 0);
  return solTotal > 0 ? `${fmt(pts)} pts · ${fmt(solTotal, 2)} SOL` : `${fmt(pts)} pts`;
}

/** Resolver registry and open disputes. Resolvers stake to sit on panels; a panel is drawn only when checks disagree or someone disputes. */
export default function Resolvers() {
  const [tab, setTab] = useState<"disputes" | "registry">("disputes");
  const [list, setList] = useState<Resolver[]>([]);
  const [disputes, setDisputes] = useState<Dispute[]>([]);
  useEffect(() => {
    const load = () => { api.resolvers.list().then(setList); api.resolvers.disputes().then(setDisputes); };
    load(); return api.resolvers.subscribe(load);
  }, []);
  const mode = useUI((s) => s.mode);
  const open = disputes.filter((d) => d.status === "open").length;
  const staked = list.reduce((a, r) => a + r.stake, 0);
  return (
    <Page className="pt-10">
      <PageHead kicker="Resolvers" title="Who checks the checkers." sub="Most calls settle from a signed feed, a sealed answer, a replay or two vision models. When they disagree, or someone disputes, a staked panel votes. Wrong votes are slashed." right={<Segmented value={tab} onChange={setTab} options={[{ v: "disputes", l: <>Disputes{open > 0 && <span className="num rounded-full bg-tally px-1.5 text-[10.5px] text-white">{open}</span>}</> }, { v: "registry", l: "Registry" }]} />} />
      <div className="mt-8 grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="surface rounded-[20px] p-5"><Stat label="Resolvers" value={list.length} sub={`${list.filter((r) => r.house).length} house, ${list.filter((r) => !r.house).length} community`} /></div>
        <div className="surface rounded-[20px] p-5"><Stat label="Staked" value={onChain ? stakedLine(list) : `${fmt(staked)} SOL`} sub="slashed on a wrong vote" /></div>
        <div className="surface rounded-[20px] p-5"><Stat label="Open disputes" value={open} sub="10-minute window" /></div>
        <div className="surface rounded-[20px] p-5"><Stat label="Dispute bond" value="10% of pot" sub={mode === "play" ? "min 5, max 50 pts" : "min 0.05, max 0.5 SOL"} /></div>
      </div>
      <div className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
        {tab === "disputes" ? <Disputes list={disputes} /> : <Registry list={list} />}
        <JoinCard joined={list.some((r) => r.you)} />
      </div>
    </Page>
  );
}

function Disputes({ list }: { list: Dispute[] }) {
  return (
    <div className="surface h-fit divide-y divide-line-1 rounded-[22px]">
      {!list.length && <div className="p-8 text-center text-[14px] text-fg-3">No disputes right now.</div>}
      {list.map((d) => <DisputeRow key={d.id} d={d} />)}
    </div>
  );
}
function DisputeRow({ d }: { d: Dispute }) {
  const bmode = useUI((s) => s.mode);
  const toast = useUI((s) => s.toast);
  const ms = useRemaining(d.endsAt);
  const [voted, setVoted] = useState<boolean | null>(null);
  const total = d.votes.uphold + d.votes.reject;
  const [claiming, setClaiming] = useState(false);
  const claim = async () => {
    if (!api.resolvers.claimRefund || claiming) return;
    setClaiming(true);
    try { await api.resolvers.claimRefund({ disputeId: d.id }); toast({ title: "Refund claimed", body: "It is in your wallet", tone: "yes" }); }
    catch (e) { toast({ title: (e as Error).message, tone: "no" }); }
    setClaiming(false);
  };
  const vote = async (uphold: boolean) => {
    try { await api.resolvers.vote({ disputeId: d.id, uphold }); setVoted(uphold); toast({ title: uphold ? "Voted to overturn" : "Voted to keep the result", body: "Your stake backs this vote", tone: "neutral" }); }
    catch (e) { toast({ title: (e as Error).message, tone: "no" }); }
  };
  return (
    <div className="grid gap-3 p-4 md:grid-cols-[1fr_auto] md:items-center md:px-5">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2"><Chip className="h-5 text-[10.5px]" tone={d.status === "open" ? "tally" : d.status === "upheld" ? "warn" : "neutral"}>{d.status === "open" ? "Open" : d.status === "upheld" ? "Overturned" : "Result kept"}</Chip>{d.marketSubject && <Chip className="h-5 text-[10.5px]" tone="neutral">Market</Chip>}<span className="num text-[12px] text-fg-3">{d.callId} · bond {money(toUnit(d.bond, bmode), bmode)} · opened by {d.opener}</span></div>
        <div className="mt-1.5 text-[15px] font-semibold">{d.question}</div>
        <div className="mt-2 flex items-center gap-2"><Bar value={total ? (d.votes.reject / total) * 100 : 50} color="#23e5a1" className="w-32" /><span className="num text-[12px] text-fg-2">{d.votes.reject} keep · {d.votes.uphold} overturn · panel of {d.panel}</span></div>
      </div>
      {d.status === "open" ? (
        <div className="md:w-[240px]">
          <div className="num mb-2 text-right text-[11.5px] text-fg-3">{ms > 0 ? `${Math.floor(ms / 60000)}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, "0")} left` : "closing"}</div>
          <div className="grid grid-cols-2 gap-2">
            <Button size="md" variant={voted === false ? "primary" : "secondary"} disabled={voted !== null} onClick={() => vote(false)}>Keep</Button>
            <Button size="md" variant={voted === true ? "primary" : "secondary"} disabled={voted !== null} onClick={() => vote(true)}>Overturn</Button>
          </div>
        </div>
      ) : d.refundDue ? (
        <div className="md:w-[240px]">
          <div className="mb-2 text-right text-[12px] text-fg-3">{money(toUnit(d.refundDue, bmode), bmode)} is waiting in escrow for you</div>
          <Button size="md" variant="primary" className="w-full" disabled={claiming} onClick={claim}>{claiming ? "Sending…" : "Claim your dispute refund"}</Button>
        </div>
      ) : <span className="text-[12.5px] text-fg-3">{d.status === "upheld" ? "Bond paid back plus the slashed stakes" : "Bond went to the panel"}</span>}
    </div>
  );
}

function Registry({ list }: { list: Resolver[] }) {
  return (
    <div className="surface h-fit overflow-hidden rounded-[22px]">
      <div className="hidden grid-cols-[1fr_90px_90px_90px] gap-4 border-b border-line-1 px-5 py-3 text-micro uppercase text-fg-3 md:grid"><span>Resolver</span><span>Stake</span><span>Accuracy</span><span>Votes</span></div>
      {list.map((r, i) => (
        <motion.div key={r.name} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ ...spring.smooth, delay: i * 0.03 }} className={cn("grid grid-cols-[1fr_auto] items-center gap-4 border-b border-line-1 px-5 py-3.5 last:border-0 md:grid-cols-[1fr_90px_90px_90px]", r.you && "bg-tally-soft")}>
          <div className="flex min-w-0 items-center gap-3">
            <Identicon seed={r.name} kind="resolver" size={30} className="rounded-[10px]" />
            <div className="min-w-0"><div className="truncate text-[14px] font-semibold">{r.you ? "You" : r.name}</div><div className="flex items-center gap-1.5 text-[11.5px] text-fg-3"><span className={r.tier === "Gold" ? "text-real" : "text-fg-2"}>{r.tier}</span>{r.house && <span>· house</span>}{r.status === "panel" && <span className="text-tally">· on a panel</span>}{r.status === "cooldown" && <span>· cooldown</span>}</div></div>
          </div>
          <span className="num text-[13px] md:text-fg-1">{onChain ? stakeLabel(r) : `${fmt(r.stake)} SOL`}</span>
          <span className="num hidden text-[13px] text-fg-2 md:block">{r.accuracy.toFixed(1)}%</span>
          <span className="num hidden text-[13px] text-fg-2 md:block">{fmt(r.votes)}</span>
        </motion.div>
      ))}
    </div>
  );
}

function JoinCard({ joined }: { joined: boolean }) {
  const mode = useUI((s) => s.mode); const toast = useUI((s) => s.toast);
  const w = useWallet();
  const req = api.resolvers.requirements(mode);
  // On chain the Play pool takes points (ProofConfig.resolver_stake) and the Real pool wrapped SOL (real_resolver_stake).
  const pts = onChain && mode === "play";
  const stakeBalance = w.balance[mode];
  const [st, setSt] = useState<"idle" | "pending" | "done">("idle");
  return (
    <div className="surface h-fit rounded-[22px] p-5">
      <div className="flex items-center gap-2 text-[15px] font-semibold"><Icon name="resolver" size={17} className="text-real" />Become a resolver</div>
      <p className="mt-1.5 text-[13px] leading-relaxed text-fg-3">Stake to sit on panels. Vote with the evidence and you share the dispute bonds; vote against it and your stake is slashed.</p>
      <div className="mt-4 space-y-2 rounded-[14px] bg-white/[.025] p-3.5 text-[13px]">
        <div className="flex justify-between"><span className="text-fg-3">Reputation needed</span><span className="font-semibold">{req.tier} <span className={req.yourTier === "Bronze" ? "text-no" : "text-yes"}>· you're {req.yourTier}</span></span></div>
        <div className="flex justify-between"><span className="text-fg-3">Stake</span><span className="num font-semibold">{pts ? `${fmt(req.stake)} pts` : money(req.stake, mode)}</span></div>
        <div className="flex justify-between"><span className="text-fg-3">Balance</span><span className="num font-semibold">{money(stakeBalance, mode)}</span></div>
      </div>
      <Micro className="mt-4">Panels</Micro>
      <p className="mt-1.5 text-[12.5px] text-fg-3">Eleven resolvers per dispute, drawn by stake and reputation. House resolvers never sit on a house stream's panel.</p>
      <div className="mt-4"><HoldButton tone="primary" state={joined ? "done" : st} disabled={joined || stakeBalance < req.stake} onConfirm={async () => { setSt("pending"); try { await api.resolvers.join({ stake: req.stake, mode }); setSt("done"); toast({ title: "You're in the registry", body: "You'll be drawn for panels from now on", tone: "yes" }); } catch (e) { setSt("idle"); toast({ title: (e as Error).message, tone: "no" }); } }}>{joined ? "You're a resolver" : `Hold to stake ${money(req.stake, mode)}`}</HoldButton></div>
      {joined && <ExitControls />}
    </div>
  );
}

/** A staked resolver's way out: announce the exit (the stake stays drawable for the delay), then take it back. Same card, same buttons. */
function ExitControls() {
  const toast = useUI((st) => st.toast);
  const [me, setMe] = useState<Awaited<ReturnType<NonNullable<typeof api.resolvers.self>>>>();
  const [busy, setBusy] = useState(false);
  const left = useRemaining(me?.exitReadyAt ?? 0);
  const load = () => { void api.resolvers.self?.().then(setMe, () => undefined); };
  useEffect(() => { load(); return api.resolvers.subscribe(load); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!api.resolvers.self || !me) return null;
  const run = async (f: () => Promise<unknown>, done: string) => { setBusy(true); try { await f(); toast({ title: done, tone: "neutral" }); load(); } catch (e) { toast({ title: (e as Error).message, tone: "no" }); } setBusy(false); };
  return me.exitRequestedAt ? (
    <div className="mt-3">
      <p className="text-[12.5px] text-fg-3">{left > 0 ? `Exit announced. You can take your stake back in ${Math.ceil(left / 3_600_000)} h; you can still be drawn until then.` : "Exit announced. Your stake is ready to take back."}</p>
      <Button className="mt-2 w-full" variant="secondary" disabled={busy || left > 0} onClick={() => void run(() => api.resolvers.unstake!(), "Stake returned")}>Take my stake back</Button>
      {api.resolvers.cancelExit && <Button className="mt-2 w-full" variant="secondary" disabled={busy} onClick={() => void run(() => api.resolvers.cancelExit!(), "Exit cancelled")}>Cancel exit</Button>}
    </div>
  ) : (
    <div className="mt-3"><Button className="w-full" variant="secondary" disabled={busy} onClick={() => void run(() => api.resolvers.requestExit!(), "Exit announced")}>Leave the registry</Button></div>
  );
}
