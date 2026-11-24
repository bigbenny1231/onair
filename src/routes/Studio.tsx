import { useState, useSyncExternalStore } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { AnimatePresence, motion } from "framer-motion";
import { Icon } from "@/components/icons";
import { api, coins, creatorExamples, fmt, GRADUATION_M, money, pxPer1K, streams } from "@/data";
import type { Side } from "@/data/types";
import { StreamVideo } from "@/components/media/StreamVideo";
import { CurveChart } from "@/components/charts/CurveChart";
import { HoldButton } from "@/components/ui/HoldButton";
import { Bar, Button, Chip, LiveBadge, Micro, Segmented, Stat, Tabs } from "@/components/ui";
import { Lamp } from "@/components/brand/Logo";
import { Page } from "@/components/layout/Shell";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { ease, spring } from "@/design/tokens";
import { CreatorMark } from "@/components/marks";
import { Coin } from "@/components/marks/bound";

const S = streams.find((s) => s.id === "night-run")!;
const C = api.streams.creator(S.creatorId)!;
const useStudio = () => useSyncExternalStore(api.studio.subscribe, api.studio.state);
const useShowPack = () => useSyncExternalStore(api.shows.subscribe, api.shows.pack);

type Tab = "overview" | "live" | "game" | "bond" | "launch" | "coin" | "new-coin" | "show" | "host";
const TABS: { v: Tab; l: string }[] = [
  { v: "overview", l: "Overview" }, { v: "live", l: "Go live" }, { v: "game", l: "Connect your game" }, { v: "bond", l: "Bond" }, { v: "launch", l: "Markets" },
  { v: "coin", l: "Show Coin" }, { v: "new-coin", l: "Launch coin" }, { v: "show", l: "Show pack" }, { v: "host", l: "Host console" },
];
const inputCls = "h-12 w-full rounded-[14px] bg-white/[.04] px-4 text-[15px] font-medium outline-none ring-1 ring-line-1 focus:ring-white/25";

export default function Studio() {
  const { pathname } = useLocation();
  const nav = useNavigate();
  const seg = pathname.replace(/^\/studio\/?/, "").split("/")[0] as Tab;
  const tab: Tab = TABS.some((t) => t.v === seg) ? seg : "overview";
  const st = useStudio();
  return (
    <Page className="pt-8">
      <section className="relative overflow-hidden rounded-[28px] border border-tally/20">
        <div className="absolute inset-0 opacity-40"><StreamVideo src={S.video} poster={S.poster} /></div>
        <div className="absolute inset-0 bg-gradient-to-r from-ink-0 via-ink-0/85 to-ink-0/40" />
        <div className="relative flex flex-wrap items-center gap-5 p-6 md:p-8">
          <CreatorMark name={C.name} hue={C.hue} size={64} live={st.live} verified={C.verified} />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2"><span className="text-micro uppercase text-fg-3">Creator Studio</span>{st.live ? <LiveBadge label="ON AIR" /> : <Chip>Off air</Chip>}</div>
            <h1 className="mt-1 text-[30px] font-semibold tracking-[-0.03em]">{C.name}</h1>
            <div className="text-[13.5px] text-fg-2">{S.title} · {fmt(S.viewers)} watching · 3 live markets</div>
          </div>
          <div className="flex gap-2"><Link to={`/live/${S.id}`}><Button variant="glass" size="lg"><Icon name="eye" size={16} />View as viewer</Button></Link><Link to="/studio/launch"><Button variant="tally" size="lg"><Icon name="plus" size={16} />New market</Button></Link></div>
        </div>
      </section>
      <div className="scrollbar-none -mx-4 mt-6 overflow-x-auto px-4 md:mx-0 md:px-0">
        <Tabs className="w-max min-w-full" value={tab} onChange={(v) => nav(v === "overview" ? "/studio" : `/studio/${v}`)} options={TABS} />
      </div>
      <AnimatePresence mode="wait">
        <motion.div key={tab} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.3, ease: ease.out }} className="mt-8">
          {tab === "overview" ? <Overview /> : tab === "launch" ? <Launch /> : tab === "coin" ? <CoinStudio /> : tab === "live" ? <GoLive /> : tab === "game" ? <ConnectGame /> : tab === "bond" ? <PostBond /> : tab === "new-coin" ? <LaunchCoin /> : tab === "show" ? <ShowPackScreen /> : <HostConsole />}
        </motion.div>
      </AnimatePresence>
    </Page>
  );
}

/* ---------------- shared bits ---------------- */
function BondSummary({ cta }: { cta?: boolean }) {
  const st = useStudio();
  return (
    <div className="surface rounded-[24px] p-5 md:p-6">
      <div className="flex items-center justify-between"><h2 className="flex items-center gap-2 text-h3"><Icon name="proof" size={17} className="text-yes" />Fair-play bond</h2><Chip tone={st.exposure / st.exposureCap < 0.85 ? "yes" : "warn"}>{st.exposure / st.exposureCap < 0.85 ? "Healthy" : "Near cap"}</Chip></div>
      <div className="num mt-3 text-[34px] font-semibold tracking-[-0.04em]">{fmt(st.bond, 1)} <span className="text-[14px] text-fg-3">SOL</span></div>
      <Bar value={(st.exposure / st.exposureCap) * 100} className="mt-3 h-2" />
      <div className="num mt-1.5 flex justify-between text-[12px] text-fg-3"><span>exposure {fmt(st.exposure, 1)}</span><span>cap {fmt(st.exposureCap, 1)}</span></div>
      <p className="mt-3 text-[13px] leading-relaxed text-fg-3">Rig a moment and the bond is slashed to the pool. Bigger bond, bigger markets.</p>
      {cta && <Link to="/studio/bond"><Button variant="secondary" className="mt-4 w-full"><Icon name="plus" size={15} />Top up bond</Button></Link>}
    </div>
  );
}
function StepRows({ steps, done }: { steps: string[]; done: number }) {
  return (
    <div className="space-y-2">
      {steps.map((l, i) => {
        const ok = done > i; const active = done === i;
        return (
          <div key={l} className={cn("flex items-center gap-3 rounded-[14px] border px-4 py-3 transition-colors", ok ? "border-yes/25 bg-yes-soft" : "border-line-1 bg-white/[.02]")}>
            <span className={cn("grid h-6 w-6 place-items-center rounded-full", ok ? "bg-yes text-ink-0" : "bg-white/[.06]")}>
              {ok ? <motion.span initial={{ scale: 0 }} animate={{ scale: 1 }} transition={spring.bouncy}><Icon name="check" size={14} strokeWidth={3} /></motion.span> : active ? <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/30 border-t-white" /> : <span className="num text-[11px] text-fg-3">{i + 1}</span>}
            </span>
            <span className={cn("text-[14px]", ok ? "text-fg-1" : "text-fg-3")}>{l}</span>
          </div>
        );
      })}
    </div>
  );
}
function Field({ label, value, mono, secret }: { label: string; value: string; mono?: boolean; secret?: boolean }) {
  const toast = useUI((s) => s.toast);
  const [show, setShow] = useState(!secret);
  return (
    <div>
      <div className="flex items-center justify-between text-[12.5px]"><span className="text-fg-3">{label}</span>{secret && <button onClick={() => setShow(!show)} className="font-semibold text-fg-2 hover:text-fg-1">{show ? "Hide" : "Reveal"}</button>}</div>
      <div className="mt-1.5 flex gap-2">
        <div className={cn("flex h-12 min-w-0 flex-1 items-center truncate rounded-[14px] bg-white/[.04] px-4 ring-1 ring-line-1", mono && "num text-[13.5px]")}>{show ? value : "•".repeat(Math.min(28, value.length))}</div>
        <Button variant="secondary" size="icon" aria-label={`Copy ${label}`} onClick={() => { navigator.clipboard?.writeText(value).catch(() => {}); toast({ title: `${label} copied`, tone: "neutral" }); }}><Icon name="link" size={16} /></Button>
      </div>
    </div>
  );
}

/* ---------------- Overview ---------------- */
function Overview() {
  const st = useStudio();
  const fees = st.fees30d.calls + st.fees30d.markets + st.fees30d.coin;
  const weeks = [0.6, 0.9, 0.8, 1.1, 1.3, 1.2, 1.5, 1.7];
  const top = Math.max(...weeks);
  const coin = coins.find((x) => x.sym === C.coin);
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[["Creator fees · 30d", `${fmt(fees, 1)} SOL`, "calls, markets and coin", "yes"], ["Bond", `${fmt(st.bond, 1)} SOL`, `exposure cap ${fmt(st.exposureCap, 1)}`], [`$${C.coin} holders`, fmt(coin?.holders ?? 0), "from the coin's pool"], ["Proof grade", "M", "frames + two vision models"]].map(([l, v, s, t]) => (
          <div key={l} className="surface rounded-[20px] p-5"><Stat label={l} value={v} sub={s} tone={t as "yes" | undefined} /></div>
        ))}
      </div>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
        <div className="surface rounded-[24px] p-5 md:p-6">
          <div className="flex items-center justify-between gap-3"><h2 className="min-w-0 text-h3">Live markets on your stream</h2><Link to="/studio/launch"><Button size="sm"><Icon name="plus" size={14} />New</Button></Link></div>
          <div className="mt-3 divide-y divide-line-1">
            {[["Finishes the volcano noodles in 30 s", "30-second call", "23.8 SOL", 3.8], ["Tries all 8 stalls tonight", "Stream", "14.5 SOL", 2.4], ["Spice level 5 gets ordered", "Segment", "5.1 SOL", 1.2]].map(([q, k, v, e]) => (
              <div key={q as string} className="flex items-center gap-3 py-3.5">
                <LiveBadge className="shrink-0" />
                <div className="min-w-0 flex-1"><div className="truncate text-[14px] font-semibold">{q}</div><div className="text-[12px] text-fg-3">{k} · {v} traded · {e} SOL exposure</div></div>
                <Button size="sm" variant="ghost">End</Button>
              </div>
            ))}
          </div>
        </div>
        <BondSummary cta />
      </div>
      <div className="surface rounded-[24px] p-5 md:p-6">
        <div className="flex items-end justify-between"><div><h2 className="text-h3">Creator fees</h2><p className="text-[13px] text-fg-3">Weekly, all sources</p></div><span className="num text-[13px] text-fg-2">{fmt(fees, 1)} SOL · 30d</span></div>
        <div className="mt-6 grid gap-8 md:grid-cols-[1.4fr_1fr]">
          <div className="flex h-44 items-end gap-2.5">
            {weeks.map((v, i) => (
              <div key={i} className="flex h-full flex-1 flex-col items-center justify-end gap-2">
                <motion.div initial={{ height: 0 }} animate={{ height: `${(v / top) * 100}%` }} transition={{ ...spring.soft, delay: i * 0.05 }} className={cn("w-full rounded-[8px]", i === weeks.length - 1 ? "bg-tally shadow-[0_0_30px_-6px_rgba(255,79,26,.8)]" : "bg-white/[.09]")} />
                <span className="num text-[11px] text-fg-3">W{i + 1}</span>
              </div>
            ))}
          </div>
          <div className="space-y-2.5 text-[13.5px]">
            {([["30-second calls · 0.8% of each pot", st.fees30d.calls], ["Markets you host", st.fees30d.markets], [`$${C.coin} trading fees`, st.fees30d.coin]] as [string, number][]).map(([k, v]) => <div key={k} className="flex items-center gap-3"><span className="flex-1 text-fg-2">{k}</span><Bar value={(v / st.fees30d.calls) * 100} color="#ff4f1a" className="w-24" /><span className="num w-16 text-right">{fmt(v, 1)} SOL</span></div>)}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ---------------- Go live ---------------- */
function GoLive() {
  const st = useStudio();
  const toast = useUI((s) => s.toast);
  const [busy, setBusy] = useState<"idle" | "pending" | "done">("idle");
  const steps = ["Paste the server URL and stream key into OBS or Streamlabs", "Start streaming from your encoder", "Onair picks up the feed and starts hashing frames every 2 s"];
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_420px]">
      <div className="surface rounded-[24px] p-5 md:p-6">
        <Micro>1 · Point your encoder here</Micro>
        <div className="mt-3 space-y-4">
          <Field label="Server URL" value={st.ingestUrl} mono />
          {st.streamKey ? <Field label="Stream key" value={st.streamKey} mono secret /> : <div className="rounded-[14px] border border-dashed border-line-2 p-4 text-[13px] text-fg-3">Your stream key appears here when you go live. It's new every session.</div>}
        </div>
        <Micro className="mt-7">2 · Then</Micro>
        <div className="mt-3"><StepRows steps={steps} done={st.live && st.streamKey ? 3 : st.streamKey ? 1 : 0} /></div>
        <div className="mt-6">
          {st.live && st.streamKey
            ? <HoldButton tone="no" state={busy} onConfirm={async () => { setBusy("pending"); await api.studio.endLive(); setBusy("idle"); toast({ title: "You're off air", body: "Open calls finish, then markets pause", tone: "neutral" }); }}><Icon name="close" size={18} />Hold to end the stream</HoldButton>
            : <HoldButton tone="tally" state={busy} onConfirm={async () => { setBusy("pending"); await api.studio.goLive(); setBusy("done"); toast({ title: "Stream key ready", body: "Start your encoder to go on air", tone: "tally" }); setTimeout(() => setBusy("idle"), 1200); }}><Icon name="live" size={18} />Hold to go live</HoldButton>}
        </div>
      </div>
      <div>
        <Micro>Preview</Micro>
        <div className="surface mt-3 overflow-hidden rounded-[24px]">
          <div className="vid-shade relative aspect-video"><StreamVideo src={S.video} poster={S.poster} className={cn(!st.live && "grayscale-[.6] brightness-75")} />
            <div className="absolute left-3 top-3 flex items-center gap-1.5 rounded-[8px] bg-black/55 px-2 py-1 backdrop-blur-md"><Lamp size={8} /><span className="text-[10px] font-bold tracking-[.16em]">{st.live ? "ON AIR" : "OFF AIR"}</span></div>
          </div>
          <div className="flex flex-wrap gap-2 p-4"><Chip><Icon name="live" size={12} />LiveKit ingress · RTMPS or WHIP</Chip><Chip><Icon name="hash" size={12} />Frame hash every 2 s</Chip><Chip tone="yes"><Icon name="proof" size={12} />Grade M proofs</Chip></div>
        </div>
        <p className="mt-3 flex items-center gap-1.5 text-[12px] text-fg-3"><Icon name="info" size={13} />Playing a supported game? Connect it for signed-feed (Grade F) calls.</p>
      </div>
    </div>
  );
}

/* ---------------- Connect your game ---------------- */
function ConnectGame() {
  const st = useStudio();
  const toast = useUI((s) => s.toast);
  const [busy, setBusy] = useState<string | null>(null);
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
      <div className="surface rounded-[24px] p-5 md:p-6">
        <h2 className="text-h3">Connect your game</h2>
        <p className="mt-1 text-[13px] text-fg-3">The Onair Bridge reads your game's own events and signs each one with a key tied to your bond. Calls on those events settle from the signed feed.</p>
        <div className="mt-5 space-y-2">
          {creatorExamples.map((g) => {
            const on = st.bridge?.game === g.game;
            return (
              <div key={g.title} className={cn("flex flex-wrap items-center gap-3 rounded-[16px] border p-4", on ? "border-yes/30 bg-yes-soft" : "border-line-1 bg-white/[.02]")}>
                <Coin sym={g.coin} size={36} />
                <div className="min-w-0 flex-1"><div className="flex items-center gap-2 text-[14.5px] font-semibold">{g.game}<span className="text-[12px] font-normal text-fg-3">· {g.title}</span></div><div className="truncate text-[12.5px] text-fg-3">{g.feed}</div></div>
                {g.cleared ? <Chip tone="yes">Cleared</Chip> : <Chip tone="warn">Not yet cleared</Chip>}
                <Button size="sm" variant={on ? "ghost" : "secondary"} disabled={!g.cleared || busy !== null} onClick={async () => { setBusy(g.game); await api.studio.connectGame({ game: g.game }); setBusy(null); toast({ title: `${g.game} connected`, body: "Bridge key issued. Your next calls can use the signed feed.", tone: "yes" }); }}>{on ? <><Icon name="check" size={14} />Connected</> : busy === g.game ? "Connecting…" : "Connect"}</Button>
              </div>
            );
          })}
        </div>
      </div>
      <div className="space-y-4">
        <div className="surface rounded-[24px] p-5">
          <Micro>Bridge key</Micro>
          {st.bridge ? <div className="mt-3"><Field label={st.bridge.game} value={st.bridge.key} mono secret /><p className="mt-3 text-[12.5px] text-fg-3">Paste it into the Bridge app on the machine that runs your game. Revoking it pauses signed-feed calls.</p></div>
            : <p className="mt-3 text-[13px] text-fg-3">Connect a cleared game to get a key.</p>}
        </div>
        <div className="surface rounded-[24px] p-5 text-[13px] leading-relaxed text-fg-3"><div className="mb-1.5 flex items-center gap-2 font-semibold text-fg-1"><Icon name="proof" size={15} className="text-yes" />Why "cleared"</div>A game is cleared once its publisher's terms allow third-party stats tools and its feed can't be edited by the player. Games that aren't cleared can still stream with frame-checked calls.</div>
      </div>
    </div>
  );
}

/* ---------------- Bond ---------------- */
function PostBond() {
  const mode = useUI((s) => s.mode); const toast = useUI((s) => s.toast);
  const presets = mode === "play" ? [500, 1000, 2500, 5000] : [1, 2, 5, 10];
  const [amt, setAmt] = useState(presets[1]);
  const [st, setSt] = useState<"idle" | "pending" | "done">("idle");
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_420px]">
      <div className="surface rounded-[24px] p-5 md:p-6">
        <h2 className="text-h3">Post bond</h2>
        <p className="mt-1 text-[13px] text-fg-3">Your bond backs every market you can influence. Markets on your stream count against 80% of it.</p>
        <div className="mt-5 grid grid-cols-4 gap-2">{presets.map((p) => <button key={p} onClick={() => setAmt(p)} className={cn("num h-11 rounded-[12px] text-[14px] font-semibold", amt === p ? "bg-fg-1 text-ink-0" : "bg-white/[.06] text-fg-2")}>{p}</button>)}</div>
        <div className="mt-5 space-y-2 rounded-[14px] bg-white/[.025] p-3.5 text-[13px]">
          <div className="flex justify-between"><span className="text-fg-3">Adds</span><span className="num font-semibold">{money(amt, mode)}</span></div>
          <div className="flex justify-between"><span className="text-fg-3">Exposure cap after</span><span className="num font-semibold">{fmt((api.studio.state().bond + (mode === "play" ? amt / 100 : amt)) * 0.8, 1)} SOL</span></div>
        </div>
        <div className="mt-5"><HoldButton tone="primary" state={st} onConfirm={async () => { setSt("pending"); try { await api.studio.postBond({ amount: amt, mode }); setSt("done"); toast({ title: `Bond topped up · ${money(amt, mode)}`, tone: "yes" }); } catch (e) { setSt("idle"); toast({ title: (e as Error).message, tone: "no" }); return; } setTimeout(() => setSt("idle"), 1200); }}>Hold to post {money(amt, mode)}</HoldButton></div>
        <p className="mt-3 text-[12px] text-fg-3">If a dispute shows you rigged a moment, the bond is slashed to that market's pool.</p>
      </div>
      <BondSummary />
    </div>
  );
}

/* ---------------- Launch a market ---------------- */
const TEMPLATES = [
  { k: "call", l: "30-second call", icon: "call" as const }, { k: "seg", l: "Segment", icon: "clock" as const }, { k: "ou", l: "Over / under", icon: "sliders" as const }, { k: "h2h", l: "Head to head", icon: "versus" as const },
  { k: "show", l: "Game show", icon: "gameshow" as const }, { k: "perp", l: "Season perp", icon: "perps" as const }, { k: "chal", l: "Viewer challenge", icon: "streak" as const }, { k: "vote", l: "Holder vote", icon: "vote" as const },
];
function Launch() {
  const [t, setT] = useState("call");
  const [q, setQ] = useState("Does Nova finish the volcano noodles in 30 s?");
  const [dur, setDur] = useState<"30s" | "5m" | "Segment" | "Stream">("30s");
  const [exp, setExp] = useState(1.5);
  const [live, setLive] = useState(false);
  const toast = useUI((s) => s.toast);
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_420px]">
      <div className="surface rounded-[24px] p-5 md:p-6">
        <Micro>1 · Pick a template</Micro>
        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
          {TEMPLATES.map((x) => (
            <button key={x.k} onClick={() => setT(x.k)} className={cn("relative flex flex-col items-start gap-3 rounded-[16px] border p-3.5 text-left text-[13.5px] font-semibold transition", t === x.k ? "border-tally/50 bg-tally-soft text-fg-1" : "border-line-1 text-fg-2 hover:border-line-2 hover:text-fg-1")}>
              <Icon name={x.icon} size={18} className={t === x.k ? "text-tally" : "text-fg-3"} />{x.l}
            </button>
          ))}
        </div>
        <Micro className="mt-7">2 · Write the question</Micro>
        <input value={q} onChange={(e) => setQ(e.target.value)} aria-label="Question" className="mt-3 h-14 w-full rounded-[14px] bg-white/[.04] px-4 text-[16px] font-medium outline-none ring-1 ring-line-1 focus:ring-white/25" />
        <p className="mt-2 text-[12px] text-fg-3">{t === "show" ? "Game show answers are sealed in a pack before air. Write the pack in Show pack." : "Make it a clear yes or no that a camera can see. The AI checks this before it goes live."}</p>
        <Micro className="mt-7">3 · Settings</Micro>
        <Segmented className="mt-3" value={dur} onChange={setDur} options={[{ v: "30s", l: "30s" }, { v: "5m", l: "5 min" }, { v: "Segment", l: "Segment" }, { v: "Stream", l: "Stream" }]} />
        <div className="mt-4 flex flex-wrap gap-2"><Chip><Icon name="proof" size={12} />Resolved by two vision models + panel</Chip><Chip tone="warn">You can influence this — counts against your bond</Chip></div>
        <div className="mt-5 flex items-center justify-between text-[13px]"><span className="text-fg-3">Max exposure</span><span className="num font-semibold">{exp.toFixed(1)} SOL</span></div>
        <input aria-label="Max exposure" type="range" min={0.5} max={9.5} step={0.5} value={exp} onChange={(e) => setExp(+e.target.value)} className="rng mt-1" style={{ ["--p" as string]: `${((exp - 0.5) / 9) * 100}%`, ["--fill" as string]: "#ff4f1a" }} />
        <div className="mt-6"><HoldButton tone="tally" state={live ? "done" : "idle"} onConfirm={() => { setLive(true); toast({ title: "Market is on air", body: "Opened with liquidity from Quorum Sentinel", tone: "tally" }); setTimeout(() => setLive(false), 3500); }}><Icon name="live" size={18} />Hold to put it on air</HoldButton></div>
      </div>
      <div>
        <Micro>What viewers will see</Micro>
        <div className="surface mt-3 overflow-hidden rounded-[24px]">
          <div className="vid-shade relative aspect-video"><StreamVideo src={S.video} poster={S.poster} />
            <div className="absolute left-3 top-3 flex items-center gap-1.5 rounded-[8px] bg-black/55 px-2 py-1 backdrop-blur-md"><Lamp size={8} /><span className="text-[10px] font-bold tracking-[.16em]">ON AIR</span></div>
            <AnimatePresence mode="wait"><motion.div key={q + dur} initial={{ clipPath: "inset(0 100% 0 0 round 10px)" }} animate={{ clipPath: "inset(0 0% 0 0 round 10px)" }} transition={{ duration: 0.6, ease: ease.broadcast }} className="absolute bottom-3 left-3 right-3 flex overflow-hidden rounded-[10px]">
              <div className="flex flex-col justify-center bg-tally px-2.5 text-white"><span className="text-[8.5px] font-bold tracking-[.18em]">LIVE CALL</span><span className="num text-[17px] font-bold">{dur === "30s" ? "0:12" : dur === "5m" ? "5:00" : "LIVE"}</span></div>
              <div className="flex-1 bg-black/70 px-3 py-2 text-[13px] font-semibold leading-snug text-white backdrop-blur-xl">{q || "Your question"}</div>
            </motion.div></AnimatePresence>
          </div>
          <div className="p-4"><div className="text-[16px] font-semibold">{q || "Your question"}</div><div className="mt-3 flex h-1.5 gap-1"><span className="flex-1 rounded-full bg-yes" /><span className="flex-1 rounded-full bg-no" /></div><div className="mt-3 grid grid-cols-2 gap-2"><span className="num grid h-10 place-items-center rounded-[11px] bg-yes text-[14px] font-semibold text-ink-0">Yes 50¢</span><span className="num grid h-10 place-items-center rounded-[11px] bg-no text-[14px] font-semibold text-white">No 50¢</span></div></div>
        </div>
        <p className="mt-3 flex items-center gap-1.5 text-[12px] text-fg-3"><Icon name="spark" size={13} />Calls open for 12 s, lock, then the next 30 seconds decide it. Quorum Sentinel seeds both sides.</p>
      </div>
    </div>
  );
}

/* ---------------- Show Coin ---------------- */
function CoinStudio() {
  const c = coins.find((x) => x.sym === C.coin) ?? coins[0];
  const mode = useUI((s) => s.mode);
  const st = useStudio();
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
      <div className="surface rounded-[24px] p-5 md:p-6">
        <div className="flex items-center gap-3"><Coin sym={c.sym} size={52} ring /><div><div className="num text-[20px] font-semibold">${c.sym}</div><div className="text-[13px] text-fg-3">{Math.round((c.supply / c.maxSupply) * 100)}% to graduation · {fmt(c.holders)} holders</div></div></div>
        <div className="mt-5"><CurveChart supply={c.supply} max={c.maxSupply} hue={c.hue} fmtPrice={(p) => pxPer1K(p, mode)} /></div>
        <div className="mt-4 grid grid-cols-3 gap-4 border-t border-line-1 pt-4"><Stat label="Your fees · 30d" value={`${fmt(st.fees30d.coin, 1)} SOL`} tone="yes" /><Stat label="Holder fund" value="0.3% of pots" /><Stat label="Graduation" value={`${fmt(Math.max(0, c.maxSupply - c.supply), 1)}M left`} /></div>
      </div>
      <div className="surface rounded-[24px] p-5 md:p-6">
        <h2 className="text-h3">Holder levels</h2><p className="mt-1 text-[13px] text-fg-3">Holders unlock these automatically.</p>
        <div className="mt-4 space-y-2">{c.perks.map((p) => <div key={p.name} className="flex items-center gap-3 rounded-[14px] border border-line-1 p-3"><span className="num w-14 text-[12px] text-fg-3">{p.hold >= 1e6 ? `${p.hold / 1e6}M` : p.hold >= 1000 ? `${p.hold / 1000}K` : p.hold}</span><span className="flex-1 text-[13.5px] font-semibold"><span className="mr-2 text-[10.5px] font-bold uppercase tracking-[.1em]" style={{ color: c.hue }}>{p.tier}</span>{p.name}</span><Button size="sm" variant="ghost">Edit</Button></div>)}</div>
        <Button variant="secondary" className="mt-3 w-full"><Icon name="plus" size={15} />Add a perk</Button>
      </div>
    </div>
  );
}

/* ---------------- Launch coin ---------------- */
function LaunchCoin() {
  const mode = useUI((s) => s.mode); const toast = useUI((s) => s.toast);
  const st = useStudio();
  const [sym, setSym] = useState("KETTLE");
  const [name, setName] = useState("Kettle Club");
  const [pitch, setPitch] = useState("Vote on the next stall and get holder-only calls on night runs.");
  const [done, setDone] = useState<string[]>([]);
  const [run, setRun] = useState<"idle" | "pending" | "done">("idle");
  const steps = ["Name and ticker screened", "Creator bond checked", "Screening swarm signed (3 of 3)", "Coin registered with onair_coins", "DBC pool opened"];
  const go = async () => {
    setRun("pending"); setDone([]);
    const it = api.studio.launchCoin({ sym, name, pitch, mode });
    for (;;) { const r = await it.next(); if (r.done) break; setDone((d) => [...d, r.value.step]); }
    setRun("done"); toast({ title: `$${sym} is live`, body: "First buyers pay the lowest price on the curve", tone: "tally" });
  };
  const launched = st.coinLaunched;
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_420px]">
      <div className="surface rounded-[24px] p-5 md:p-6">
        <h2 className="text-h3">Launch your Show Coin</h2>
        <p className="mt-1 text-[13px] text-fg-3">One coin per creator. Holders unlock perks in your streams; you take a share of its trading fees.</p>
        <div className="mt-5 grid gap-3 sm:grid-cols-[160px_1fr]">
          <label className="block"><span className="text-[12.5px] text-fg-3">Ticker</span><input value={sym} maxLength={8} onChange={(e) => setSym(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""))} className={cn(inputCls, "num mt-1.5")} disabled={!!launched} /></label>
          <label className="block"><span className="text-[12.5px] text-fg-3">Name</span><input value={name} onChange={(e) => setName(e.target.value)} className={cn(inputCls, "mt-1.5")} disabled={!!launched} /></label>
        </div>
        <label className="mt-3 block"><span className="text-[12.5px] text-fg-3">Why hold it</span><input value={pitch} onChange={(e) => setPitch(e.target.value)} className={cn(inputCls, "mt-1.5")} disabled={!!launched} /></label>
        <div className="mt-5"><StepRows steps={steps} done={launched ? steps.length : run === "pending" ? done.length : 0} /></div>
        <div className="mt-5"><HoldButton tone="tally" state={launched ? "done" : run} disabled={!!launched || sym.length < 3 || !name.trim()} onConfirm={go}>{launched ? `$${launched} launched` : `Hold to launch $${sym || "…"}`}</HoldButton></div>
        <p className="mt-3 text-[12px] text-fg-3">The screening swarm blocks names that copy another creator, brand or coin.</p>
      </div>
      <div className="surface rounded-[24px] p-5 md:p-6">
        <Micro>The curve</Micro>
        <div className="mt-3"><CurveChart supply={1} max={GRADUATION_M} hue={C.hue} fmtPrice={(p) => pxPer1K(p, mode)} /></div>
        <div className="mt-4 space-y-2 text-[13px] leading-relaxed text-fg-3">
          <p><b className="font-semibold text-fg-1">Graduates at {GRADUATION_M}M sold.</b> The pool moves to an open market and its liquidity is locked for good.</p>
          <p><b className="font-semibold text-fg-1">No presale.</b> You buy on the same curve as everyone else.</p>
        </div>
      </div>
    </div>
  );
}

/* ---------------- Show pack ---------------- */
function ShowPackScreen() {
  const toast = useUI((s) => s.toast);
  const pack = useShowPack();
  const nav = useNavigate();
  const [title, setTitle] = useState("Night market trivia · pack 1");
  const [qs, setQs] = useState<{ q: string; answer: Side }[]>([
    { q: "Higher or lower: the noodle stall's line is over 20 people?", answer: "YES" },
    { q: "Does the mystery skewer turn out to be squid?", answer: "NO" },
    { q: "Nova guesses the price within a dollar?", answer: "YES" },
  ]);
  const [st, setSt] = useState<"idle" | "pending" | "done">("idle");
  const set = (i: number, p: Partial<{ q: string; answer: Side }>) => setQs((xs) => xs.map((x, j) => (j === i ? { ...x, ...p } : x)));
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
      <div className="surface rounded-[24px] p-5 md:p-6">
        <h2 className="text-h3">Show pack</h2>
        <p className="mt-1 text-[13px] text-fg-3">Write every question and its answer before air. Each answer is salted and hashed; the pack's root goes on chain, so nobody (you included) can change an answer once calls open.</p>
        <label className="mt-5 block"><span className="text-[12.5px] text-fg-3">Pack title</span><input value={title} onChange={(e) => setTitle(e.target.value)} className={cn(inputCls, "mt-1.5")} /></label>
        <div className="mt-4 space-y-2">
          {qs.map((x, i) => (
            <div key={i} className="flex flex-wrap items-center gap-2 rounded-[16px] border border-line-1 bg-white/[.02] p-3">
              <span className="num w-6 text-center text-[12px] text-fg-3">{i + 1}</span>
              <input value={x.q} onChange={(e) => set(i, { q: e.target.value })} aria-label={`Question ${i + 1}`} className="h-10 min-w-0 flex-1 rounded-[12px] bg-white/[.04] px-3 text-[14px] outline-none ring-1 ring-line-1 focus:ring-white/25" />
              <Segmented size="sm" value={x.answer} onChange={(v) => set(i, { answer: v })} tone={(v) => (v === "YES" ? "!bg-yes/20" : "!bg-no/20")} options={[{ v: "YES", l: "Yes" }, { v: "NO", l: "No" }]} />
              <Button size="icon" variant="ghost" aria-label={`Remove question ${i + 1}`} onClick={() => setQs((xs) => xs.filter((_, j) => j !== i))}><Icon name="close" size={15} /></Button>
            </div>
          ))}
        </div>
        <Button variant="secondary" className="mt-2 w-full" onClick={() => setQs((xs) => [...xs, { q: "", answer: "YES" }])}><Icon name="plus" size={15} />Add a question</Button>
        <div className="mt-5"><HoldButton tone="primary" state={st} disabled={!qs.length || qs.some((x) => !x.q.trim())} onConfirm={async () => { setSt("pending"); await api.shows.commitPack({ title, questions: qs }); setSt("done"); toast({ title: "Pack committed", body: `${qs.length} answers sealed before air`, tone: "yes" }); setTimeout(() => setSt("idle"), 1200); }}>Hold to commit {qs.length} answers</HoldButton></div>
      </div>
      <div className="surface h-fit rounded-[24px] p-5">
        <Micro>Committed pack</Micro>
        {pack ? (
          <div className="mt-3">
            <div className="text-[15px] font-semibold">{pack.title}</div>
            <div className="num mt-2 break-all rounded-[12px] bg-black/30 p-3 text-[11.5px] text-fg-2">root {pack.root}</div>
            <div className="num mt-2 space-y-1 text-[11.5px] text-fg-3">{pack.questions.map((q, i) => <div key={i} className="truncate">#{i + 1} {q.hash?.slice(0, 24)}…</div>)}</div>
            <Button variant="primary" className="mt-4 w-full" onClick={() => nav("/studio/host")}><Icon name="tv" size={15} />Open the host console</Button>
          </div>
        ) : <p className="mt-3 text-[13px] text-fg-3">Nothing committed yet. Answers stay on this device until you commit.</p>}
      </div>
    </div>
  );
}

/* ---------------- Host console ---------------- */
function HostConsole() {
  const pack = useShowPack();
  const toast = useUI((s) => s.toast);
  const [state, setState] = useState<Record<number, { callId?: string; ok?: boolean; answer?: Side }>>({});
  const [busy, setBusy] = useState<number | null>(null);
  if (!pack) return (
    <div className="grid place-items-center rounded-[24px] border border-dashed border-line-2 py-16 text-center">
      <Icon name="gameshow" size={28} className="text-fg-4" /><p className="mt-3 text-[15px] font-semibold">No pack committed</p><p className="mt-1 text-[13px] text-fg-3">Commit a show pack first. The console opens and reveals its questions one by one.</p>
      <Link to="/studio/show"><Button variant="secondary" className="mt-4">Write a show pack</Button></Link>
    </div>
  );
  return (
    <div className="surface rounded-[24px] p-5 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="text-h3">Host console</h2><p className="mt-1 text-[13px] text-fg-3">{pack.title} · open a question as a 30-second call, then reveal. The program re-hashes the answer before it pays.</p></div><Chip tone="yes"><Icon name="lock" size={12} />Pack sealed</Chip></div>
      <div className="mt-5 divide-y divide-line-1">
        {pack.questions.map((q, i) => {
          const s = state[i] ?? {};
          return (
            <div key={i} className="flex flex-wrap items-center gap-3 py-3.5">
              <span className="num w-6 text-center text-[12px] text-fg-3">{i + 1}</span>
              <div className="min-w-0 flex-1"><div className="text-[14px] font-semibold">{q.q}</div><div className="num truncate text-[11.5px] text-fg-3">{s.callId ? `${s.callId} · ` : ""}hash {q.hash?.slice(0, 20)}…</div></div>
              {s.answer ? <Chip tone={s.ok ? (s.answer === "YES" ? "yes" : "no") : "warn"}>{s.ok ? <><Icon name="check" size={12} />{s.answer} · hash matches</> : "Hash mismatch"}</Chip>
                : s.callId ? <Button size="sm" variant="primary" disabled={busy !== null} onClick={async () => { setBusy(i); const r = await api.shows.reveal(i); setBusy(null); setState((x) => ({ ...x, [i]: { ...s, ok: r.ok, answer: r.question.answer } })); toast({ title: r.ok ? `Revealed: ${r.question.answer}` : "Reveal rejected", body: r.ok ? "Answer and salt match the committed hash" : "The answer doesn't match its hash", tone: r.ok ? "yes" : "no" }); }}>{busy === i ? "Revealing…" : "Reveal"}</Button>
                : <Button size="sm" variant="secondary" disabled={busy !== null} onClick={async () => { setBusy(i); const r = await api.shows.open(i); setBusy(null); setState((x) => ({ ...x, [i]: { callId: r.callId } })); toast({ title: `Question ${i + 1} is live`, body: "Calls open for 12 s", tone: "tally" }); }}><Icon name="live" size={14} />Open</Button>}
            </div>
          );
        })}
      </div>
    </div>
  );
}
