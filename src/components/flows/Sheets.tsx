import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { useNavigate } from "react-router-dom";
import { Icon } from "@/components/icons";
import { api, coins, copy, fmt, money, onChain, realFunds, realModeLine, streams, toUnit, useApiList, useVaultLog, useWallet, vaults } from "@/data";
import type { Vault } from "@/data/types";
import type { Proof } from "@/data/types";
import { useUI } from "@/state/ui";
import { Sheet } from "../ui/Sheet";
import { HoldButton } from "../ui/HoldButton";
import { Bar, Button, Chip, Kbd, Micro, Sparkline, Stat } from "../ui";
import { StreamVideo } from "../media/StreamVideo";
import { Lamp } from "../brand/Logo";
import { cn } from "@/lib/cn";
import { spring } from "@/design/tokens";
import { Identicon, VaultMark } from "@/components/marks";
import { Coin as CoinBadge } from "@/components/marks/bound";

/* ============ Proof of Moment ============ */
export function ProofSheet() {
  const sheet = useUI((s) => s.sheet); const close = useUI((s) => s.close);
  const open = sheet?.k === "proof";
  return <Sheet open={open} onClose={close} title="Proof of Moment" wide>{open && <ProofBody callId={sheet.callId} streamId={sheet.streamId} />}</Sheet>;
}
function ProofBody({ callId, streamId }: { callId: string; streamId: string }) {
  // Re-read every few seconds until the call is paid out: a verdict, its dispute window and the payout all land after the sheet opens.
  const [p, setP] = useState<Proof | undefined>();
  useEffect(() => {
    let live = true; let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try { const x = await api.proof.get(callId); if (!live) return; setP(x); if (onChain && !(x && x.steps.every((st) => st.state === "done"))) timer = setTimeout(load, 4000); }
      catch { if (live && onChain) timer = setTimeout(load, 8000); }
    };
    void load();
    return () => { live = false; if (timer) clearTimeout(timer); };
  }, [callId]);
  const s = streams.find((x) => x.id === streamId)!;
  const { toast, mode } = useUI();
  const [tech, setTech] = useState(false);
  const [t, setT] = useState(0.72);
  const [replay, setReplay] = useState<"idle" | "running" | "ok" | "bad">("idle");
  const [trust, setTrust] = useState<string | undefined>(() => api.house.trust?.(streamId)); // the live window's label while the call is open, the bundle's once it exists
  useEffect(() => { if (!onChain || s.kind !== "house" || !p?.callId) return; let live = true; void api.house.replay(p.callId).then((b) => live && setTrust(b?.trust), () => undefined); return () => { live = false; }; }, [p?.callId]); // eslint-disable-line react-hooks/exhaustive-deps
  const [attest, setAttest] = useState<string | null | undefined>();
  const [clip, setClip] = useState<"idle" | "running">("idle");
  if (!p) return <div className="space-y-4"><div className="skeleton h-8 w-2/3" /><div className="skeleton h-24" /><div className="skeleton h-56" /></div>;
  const doneCount = p.steps.filter((x) => x.state === "done").length;
  const house = s.kind === "house";
  const grade = GRADES[p.grade];
  const bond = api.resolvers.disputeBond(p.callId);
  const verifyReplay = async () => {
    setReplay("running");
    const b = await api.house.replay(p.callId);
    if (!b) { setReplay("idle"); toast({ title: "Replay posts when the window settles", tone: "neutral" }); return; }
    setTrust(b.trust);
    const r = await api.house.verify(b);
    // P4-01: "gateway-attested" now means independently checked. A bundle that claims it but whose moves could not be checked reads operator-trusted.
    if (r.trust) setTrust(r.trust);
    setAttest(r.attest);
    setReplay(r.ok ? "ok" : "bad");
    toast({ title: r.ok ? (r.method === "signature chain" ? "Signatures match" : r.independent === false ? (r.seedPinned === false ? "Replay matches, pack seed not pinned" : "Replay matches, operator-trusted moves") : "Replay matches") : "Replay does not match", body: r.detail ?? (r.ok ? `Re-ran ${b.checkpoints.length} checkpoints from seed · state hash ${r.hash.slice(0, 10)}…` : "The posted state hash differs. Open a dispute."), tone: r.ok ? "yes" : "no" });
  };
  const verifyClip = async () => {
    setClip("running");
    try {
      const r = await api.proof.verifyClip(p.callId);
      if (!r) toast(onChain ? { title: "No clip to check yet", body: "This call's frame hashes are not on chain yet, so there is nothing to compare", tone: "neutral" } : { title: "Sample proof", body: "Demo data: these frames are samples, so no clip check runs", tone: "neutral" });
      else toast({ title: r.ok ? (r.title ?? "Check passed") : "Check failed", body: r.detail, tone: r.ok ? "yes" : "no" });
    } catch (e) { toast({ title: "Could not check the clip", body: (e as Error).message, tone: "no" }); }
    finally { setClip("idle"); }
  };
  const dispute = async () => {
    try { const d = await api.resolvers.openDispute({ callId: p.callId, mode }); toast({ title: "Dispute opened", body: `Bond ${onChain ? money(toUnit(d.bond, mode), mode) : `${fmt(d.bond, 1)} SOL`} · an 11-resolver panel votes within 10 min`, tone: "neutral" }); }
    catch (e) { toast({ title: "Couldn't open the dispute", body: (e as Error).message, tone: "no" }); }
  };
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 pr-10"><Chip tone="yes"><Icon name="proof" size={13} />Proof of Moment</Chip><Chip tone="outline">Grade {p.grade} · {grade.name}</Chip>{house && <Chip tone="real"><Icon name="tv" size={12} />House stream, run by Onair</Chip>}{house && trust && <Chip tone="outline">{attest ? ATTEST_LABEL[attest] ?? TRUST_LABEL[trust] ?? trust : TRUST_LABEL[trust] ?? trust}</Chip>}<span className="num text-xs text-fg-3">{p.callId} · slot {fmt(p.slot)}</span></div>
      <div className="mt-3 flex flex-wrap items-end justify-between gap-4">
        <h2 className="max-w-[560px] text-[22px] font-semibold leading-[1.1] tracking-[-0.03em] md:text-[26px]">{p.question}</h2>
        <motion.div initial={{ scale: 1.6, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={spring.bouncy} className={cn("rounded-[14px] px-4 py-2 text-[22px] font-extrabold tracking-tight", p.voided ? "bg-white/[.06] text-fg-1" : !p.outcome ? "bg-white/[.06] text-fg-2" : p.outcome === "YES" ? "bg-yes-soft text-yes" : "bg-no-soft text-no")}>{p.voided ? "VOID" : p.outcome ?? "PENDING"}{p.voided && p.provisional && <span className="ml-2 align-middle text-[11px] font-semibold uppercase tracking-[.14em] text-fg-3">provisional</span>}</motion.div>
      </div>
      {/* stepper */}
      <div className="relative mt-7">
        <div className="absolute left-[15px] right-[15px] top-[15px] hidden h-[2px] bg-white/[.08] md:block" />
        <motion.div className="absolute left-[15px] top-[15px] hidden h-[2px] origin-left bg-yes md:block" initial={{ width: 0 }} animate={{ width: `calc(${((doneCount - 0.5) / (p.steps.length - 1)) * 100}% - 15px)` }} transition={{ duration: 1.2, ease: [0.16, 1, 0.3, 1] }} />
        <ol className="grid md:grid-cols-6 md:gap-2">
          {p.steps.map((st, i) => (
            <motion.li key={st.key} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.1 + i * 0.12, ...spring.smooth }} className="relative flex items-start gap-3 pb-4 last:pb-0 md:flex-col md:gap-2.5 md:pb-0">
              {i < p.steps.length - 1 && <span aria-hidden className={cn("absolute left-[14px] top-[32px] bottom-0 w-[2px] rounded-full md:hidden", st.state === "done" ? "bg-yes/60" : "bg-white/[.08]")} />}
              <span className={cn("relative z-10 grid h-[30px] w-[30px] shrink-0 place-items-center rounded-full text-[12px] font-bold ring-4 ring-ink-1", st.state === "done" ? "bg-yes text-ink-0" : st.state === "active" ? "bg-fg-1 text-ink-0" : "bg-ink-4 text-fg-3")}>
                {st.state === "done" ? <Icon name="check" size={15} strokeWidth={3} /> : i + 1}
                {st.state === "active" && <span className="absolute inset-0 animate-ping rounded-full bg-white/30" />}
              </span>
              <div className="pt-1 md:pt-0"><div className="text-[14px] font-semibold leading-tight">{st.label}</div><div className="mt-0.5 text-[12.5px] leading-snug text-fg-3">{st.detail}</div></div>
            </motion.li>
          ))}
        </ol>
      </div>
      {/* replay + verdict */}
      <div className="mt-7 grid gap-4 md:grid-cols-[1.35fr_1fr]">
        <div className="overflow-hidden rounded-[18px] border border-line-1 bg-black">
          <div className="vid-shade relative aspect-video"><StreamVideo src={s.video} poster={s.poster} />
            <div className="absolute left-3 top-3 flex items-center gap-1.5 rounded-[8px] bg-black/60 px-2.5 py-1 text-[12px] font-semibold backdrop-blur-md"><Icon name="play" size={12} />{!onChain ? "Replay · 30 s window" : house ? "Channel still · Verify replay re-runs the window" : "Stream still · the ticks below are its frame hashes"}</div>
            <div className="num absolute right-3 top-3 rounded-[8px] bg-black/60 px-2 py-1 text-[11px] text-white/70 backdrop-blur-md">{house ? "checkpoint" : "frame"} {p.frames[Math.min(p.frames.length - 1, Math.floor(t * p.frames.length))]?.slice(0, 10)}</div>
          </div>
          <div className="px-4 py-3">
            <div className="relative h-8">
              <div className="absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-white/10" />
              <div className="absolute left-0 top-1/2 h-1 -translate-y-1/2 rounded-full bg-tally" style={{ width: `${t * 100}%` }} />
              {p.frames.map((_, i) => <span key={i} className="absolute top-1/2 h-3 w-[2px] -translate-y-1/2 rounded bg-yes" style={{ left: `${(i + 0.5) * (100 / p.frames.length)}%` }} title={house ? "State checkpoint signed" : "Frame hash committed"} />)}
              <input aria-label="Scrub replay" type="range" min={0} max={1} step={0.001} value={t} onChange={(e) => setT(+e.target.value)} className="absolute inset-0 w-full cursor-pointer opacity-0" />
              <motion.span className="pointer-events-none absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow" style={{ left: `${t * 100}%` }} />
            </div>
            <div className="flex justify-between text-[11px] text-fg-3"><span className="num">T−30.0s</span><span>{house ? "Green ticks = state checkpoints, signed" : copy.frameTicks}</span><span className="num">verdict</span></div>
          </div>
        </div>
        <div className="space-y-3">
          <div className="rounded-[18px] border border-line-1 bg-white/[.02] p-4">
            <div className="flex items-center gap-2 text-[13px] font-semibold"><Icon name={grade.icon} size={16} className="text-play" />{grade.verdict}</div>
            <div className="mt-2 flex items-baseline gap-2"><span className={cn("text-[20px] font-bold", !p.outcome ? "text-fg-2" : p.outcome === "YES" ? "text-yes" : "text-no")}>{p.voided ? "VOID" : p.outcome ?? "Pending"}</span><span className="num text-[13px] text-fg-2">{!p.outcome && !p.voided ? "waiting for a verdict" : p.grade === "M" ? `${p.confidence}% confidence` : grade.measure}</span></div>
            <Bar value={p.confidence} color={!p.outcome ? "#a6a6b2" : p.outcome === "YES" ? "#23e5a1" : "#ff3f6b"} className="mt-2" />
            <p className="mt-2 text-[12.5px] leading-relaxed text-fg-3">{grade.how}</p>
          </div>
          <div className="rounded-[18px] border border-line-1 bg-white/[.02] p-4">
            <div className="flex items-center justify-between"><span className="flex items-center gap-2 text-[13px] font-semibold"><Icon name="users" size={16} className="text-real" />Resolver panel</span><span className="num text-[12px] text-fg-3">{p.resolvers.length} on call · {onChain ? money(toUnit(p.resolvers.reduce((a, r) => a + r.stake, 0), mode), mode) : `${fmt(p.resolvers.reduce((a, r) => a + r.stake, 0))} SOL`} staked</span></div>
            <div className="mt-3 flex -space-x-2">{p.resolvers.map((r, i) => <motion.span key={r.name} initial={{ scale: 0 }} animate={{ scale: 1 }} transition={{ delay: 0.5 + i * 0.08, ...spring.bouncy }}><Identicon seed={r.name} kind="resolver" size={30} className="rounded-[10px] ring-2 ring-ink-1" /></motion.span>)}</div>
            <p className="mt-2 text-[12px] text-fg-3">Drawn only when a check disagrees or someone disputes.</p>
          </div>
          <div className="flex gap-2">
            <Button variant="secondary" className="flex-1" disabled={!p.outcome && !p.voided} onClick={dispute}><Icon name="resolver" size={15} />Dispute · {onChain ? money(toUnit(bond, mode), mode) : `${fmt(bond, 1)} SOL`}</Button>
            {house
              ? <Button variant="secondary" className="flex-1" disabled={replay === "running"} onClick={verifyReplay}><Icon name={replay === "ok" ? "check" : "replay"} size={15} />{replay === "running" ? "Re-running…" : replay === "ok" ? "Replay matches" : replay === "bad" ? "Mismatch" : "Verify replay"}</Button>
              : <Button variant="secondary" className="flex-1" disabled={clip === "running"} onClick={verifyClip}><Icon name="fingerprint" size={15} />{clip === "running" ? "Checking…" : "Verify clip"}</Button>}
          </div>
        </div>
      </div>
      <button onClick={() => setTech(!tech)} className="mt-5 flex items-center gap-1.5 text-[13px] font-medium text-fg-3 hover:text-fg-1"><Icon name="hash" size={14} />Technical details<Icon name="chevronDown" size={14} className={cn("transition", tech && "rotate-180")} /></button>
      <AnimatePresence>{tech && <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} className="overflow-hidden">
        <div className="num mt-3 grid gap-1.5 rounded-[14px] bg-black/40 p-4 text-[11.5px] text-fg-3">
          <div>settlement sig <span className="text-fg-2">{p.sig.slice(0, 44)}…</span></div>
          <div>{p.root.kind === "checkpoint" ? "checkpoint root" : "frame root"} <span className="text-fg-2">{p.root.hash.slice(0, 44)}…</span></div>
          <div>{house ? "checkpoints" : "frame commits"} <span className="text-fg-2">{p.frames.map((f) => f.slice(0, 10)).join(" · ")}</span></div>
          {p.feedSig && <div>{house ? "house key sig" : "bridge feed sig"} <span className="text-fg-2">{p.feedSig.slice(0, 44)}…</span></div>}
          {p.drandRound && <div>drand round <span className="text-fg-2">{fmt(p.drandRound)}</span> · fixed at lock</div>}
          {p.replayUrl && <div>replay bundle <span className="text-fg-2">{p.replayUrl}</span></div>}
          <div>program <span className="text-fg-2">{copy.programLine}</span></div>
        </div></motion.div>}</AnimatePresence>
    </div>
  );
}

const GRADES: Record<Proof["grade"], { name: string; verdict: string; measure: string; how: string; icon: "agent" | "hash" | "replay" | "lock" }> = {
  F: { name: "signed feed", verdict: "Signed game feed", measure: "feed + scoreboard agree", icon: "hash", how: "The creator's Bridge signs each game event with a key tied to their bond. One model cross-checks the scoreboard." },
  C: { name: "committed answer", verdict: "Committed answer", measure: "hash matches", icon: "lock", how: "The answer was salted and hashed before air. The program re-hashed the reveal and it matched." },
  R: { name: "replayable", verdict: "House runner", measure: "replay matches", icon: "replay", how: "The window ran from a seed fixed at lock. Verify replay re-runs it in your browser and compares the state hash." },
  M: { name: "two vision models", verdict: "AI verdict", measure: "", icon: "agent", how: "Two vision models read the committed frames independently and agree." },
};

/* ============ Eligibility ============ */
export function EligibilitySheet() {
  const sheet = useUI((s) => s.sheet); const close = useUI((s) => s.close);
  const open = sheet?.k === "eligibility";
  return <Sheet open={open} onClose={close} title="Eligibility check">{open && <EligBody />}</Sheet>;
}
function EligBody() {
  const [steps, setSteps] = useState<string[]>([]);
  const [done, setDone] = useState(false);
  const { setMode, close, toast } = useUI();
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return; started.current = true;
    (async () => { const it = api.wallet.checkEligibility(); for (;;) { const r = await it.next(); if (r.done) { if (r.value) setDone(true); else { toast({ title: "No eligibility pass on this wallet yet", tone: "neutral" }); close(); } break; } setSteps((s) => [...s, r.value.step]); } })().catch((e: Error) => { toast({ title: e.message, tone: "no" }); close(); });
  }, []);
  return (
    <div className="pt-1">
      <Chip tone="real"><Icon name="wallet" size={13} />{realModeLine}</Chip>
      <h2 className="mt-3 text-[26px] font-semibold leading-tight tracking-[-0.03em]">Quick eligibility check</h2>
      <p className="mt-2 text-[14px] leading-relaxed text-fg-2">Real mode runs with {realFunds}, and is only open in eligible regions. Play mode stays open to everyone, everywhere.</p>
      <div className="mt-6 space-y-2">
        {["Region: outside restricted jurisdictions", "Age 18+ confirmed", "Wallet screening passed", "Eligibility pass issued (non-transferable)"].map((l, i) => {
          const ok = steps.length > i; const active = steps.length === i && !done;
          return (
            <div key={l} className={cn("flex items-center gap-3 rounded-[14px] border px-4 py-3 transition-colors", ok ? "border-yes/25 bg-yes-soft" : "border-line-1 bg-white/[.02]")}>
              <span className={cn("grid h-6 w-6 place-items-center rounded-full", ok ? "bg-yes text-ink-0" : "bg-white/[.06]")}>
                {ok ? <motion.span initial={{ scale: 0 }} animate={{ scale: 1 }} transition={spring.bouncy}><Icon name="check" size={14} strokeWidth={3} /></motion.span> : active ? <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/30 border-t-white" /> : null}
              </span>
              <span className={cn("text-[14px]", ok ? "text-fg-1" : "text-fg-3")}>{l}</span>
            </div>
          );
        })}
      </div>
      <div className="mt-6"><HoldButton tone="primary" disabled={!done} onConfirm={() => { setMode("real"); close(); toast({ title: "Real mode on", body: `Balances in ${realFunds}`, tone: "tally" }); }}>{done ? "Hold to switch to Real mode" : "Checking…"}</HoldButton></div>
      <p className="mt-3 text-center text-[12px] text-fg-3">Pass renews every 90 days. Restricted regions stay in Play mode.</p>
    </div>
  );
}

/* ============ Onboarding ============ */
type Slide = { icon: "live" | "call" | "trophy" | "showcoin" | "wallet"; k: string; t: string; b: string; v: string; visual?: "coin" | "mode" };
const SLIDES: Slide[] = [
  { icon: "live", k: "Watch", t: "Every live stream is a market", b: "Streams, game shows, IRL runs and house channels. Something's always about to happen.", v: "festival-dj" },
  { icon: "call", k: "Call it", t: "Call the next 30 seconds", b: "Yes or no on what happens next. Hold to confirm. Your payout is set by the pool.", v: "kitchen-grill" },
  { icon: "trophy", k: "Get paid", t: "Paid the second it's proven", b: "Every call carries a proof on Solana: frames or game state hashed, then checked before winners are paid.", v: "ranked-hands" },
  { icon: "showcoin", k: "Show Coins", t: "Back creators. Unlock perks.", b: "Any creator can launch a Show Coin from Studio. Holding it unlocks perks in their streams, like voting on what happens next. Buy in one tap, sell anytime.", v: "night-market", visual: "coin" },
  { icon: "wallet", k: "Play or Real", t: "Start free. Go Real when ready.", b: `Play uses free points with no cash value. Real uses ${realFunds}, only in eligible regions, after a quick check. Switch anytime up top.`, v: "ranked-hands", visual: "mode" },
];
export function OnboardingSheet() {
  const sheet = useUI((s) => s.sheet); const { close, setOnboarded } = useUI();
  const open = sheet?.k === "onboarding";
  return <Sheet open={open} onClose={() => { setOnboarded(); close(); }} title="Welcome to Onair" className="md:p-0" hideClose>{open && <OnbBody start={sheet?.k === "onboarding" ? sheet.step : undefined} />}</Sheet>;
}

const mobileOnb = () => typeof window !== "undefined" && window.innerWidth < 640;
/** Slide 4 visual: a Show Coin mints in, and the levels it unlocks stack up beside it. */
function CoinVisual() {
  const c = coins.find((x) => x.sym === "NOVA")!;
  const rows = c.perks.slice(0, 3);
  return (
    <div className="absolute inset-0 overflow-hidden" style={{ background: `radial-gradient(80% 90% at 30% 40%, color-mix(in oklab, ${c.hue} 30%, transparent), transparent 70%), #08080b` }}>
      <img src={`${import.meta.env.BASE_URL}media/night-market.jpg`} alt="" className="absolute inset-0 h-full w-full scale-110 object-cover opacity-25 blur-[18px]" />
      <div className="absolute inset-x-0 bottom-9 top-12 flex items-center gap-4 px-5 sm:bottom-10 sm:top-12 sm:gap-6 sm:px-8">
        <motion.div className="shrink-0" initial={{ rotateY: -180, scale: 0.6, opacity: 0 }} animate={{ rotateY: 0, scale: 1, opacity: 1 }} transition={{ ...spring.bouncy, delay: 0.1 }} style={{ perspective: 600 }}>
          <div className="relative"><span className="absolute inset-[-18%] rounded-full blur-2xl" style={{ background: `color-mix(in oklab, ${c.hue} 45%, transparent)` }} /><CoinBadge sym="NOVA" size={mobileOnb() ? 84 : 104} ring className="relative" /></div>
          <div className="mt-2 text-center"><div className="num text-[15px] font-semibold">$NOVA</div><div className="text-[11px] text-white/60">Nova Kettle</div></div>
        </motion.div>
        <div className="min-w-0 flex-1 space-y-2">
          {rows.map((p, i) => (
            <motion.div key={p.tier} initial={{ opacity: 0, x: 24 }} animate={{ opacity: 1, x: 0 }} transition={{ ...spring.smooth, delay: 0.45 + i * 0.22 }}
              className="flex items-center gap-2.5 rounded-[12px] bg-black/45 px-2.5 py-1.5 ring-1 ring-white/10 backdrop-blur-md sm:py-2">
              <span className="grid h-7 w-7 shrink-0 place-items-center rounded-[8px] text-ink-0" style={{ background: c.hue }}><Icon name={p.icon} size={14} /></span>
              <div className="min-w-0"><div className="text-[9.5px] font-bold uppercase tracking-[.12em]" style={{ color: c.hue }}>{p.tier}</div><div className="text-[12.5px] font-semibold leading-tight text-white">{p.name}</div></div>
            </motion.div>))}
          <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ ...spring.smooth, delay: 1.25 }} className="hidden h-8 items-center gap-1.5 rounded-full px-3 text-[12px] font-semibold text-ink-0 sm:inline-flex" style={{ background: c.hue }}>Get $NOVA<span className="opacity-70">· one tap</span></motion.div>
        </div>
      </div>
    </div>
  );
}

/** Slide 5 visual: the Play / Real switch, flipping on its own. */
function ModeVisual() {
  const [m, setM] = useState<"play" | "real">("play");
  useEffect(() => { const i = setInterval(() => setM((x) => (x === "play" ? "real" : "play")), 1800); return () => clearInterval(i); }, []);
  const cards = [
    { k: "play" as const, t: "Play", s: "Free points · open to everyone", v: "1,000 pts", c: "#7d9dff" },
    { k: "real" as const, t: "Real", s: "Devnet test SOL · no value", v: "0.25 SOL", c: "#f2c14e" },
  ];
  return (
    <div className="absolute inset-0 grid place-items-center overflow-hidden bg-[#08080b]">
      <motion.div className="absolute inset-0" animate={{ background: `radial-gradient(70% 80% at 50% 45%, ${m === "play" ? "#7d9dff33" : "#f2c14e30"}, transparent 70%)` }} transition={{ duration: 0.8 }} />
      <div className="relative w-[78%] max-w-[340px]">
        <div className="relative mx-auto flex w-fit rounded-full bg-white/[.06] p-1 ring-1 ring-white/10">
          {cards.map((x) => <span key={x.k} className="relative z-10 flex h-8 w-20 items-center justify-center text-[12.5px] font-semibold" style={{ color: m === x.k ? "#060608" : "#a6a6b2" }}>{m === x.k && <motion.span layoutId="onb-mode" className="absolute inset-0 -z-10 rounded-full" style={{ background: x.c }} transition={spring.snappy} />}{x.t}</span>)}
        </div>
        <div className="mt-4 space-y-2">{cards.map((x) => (
          <motion.div key={x.k} animate={{ opacity: m === x.k ? 1 : 0.4, scale: m === x.k ? 1 : 0.97 }} transition={spring.smooth} className="flex items-center gap-3 rounded-[14px] bg-black/40 p-3 ring-1" style={{ ["--tw-ring-color" as string]: m === x.k ? x.c : "rgba(255,255,255,.08)" }}>
            <span className="h-2.5 w-2.5 rounded-full" style={{ background: x.c }} />
            <div className="min-w-0 flex-1"><div className="text-[13.5px] font-semibold">{x.t}</div><div className="line-clamp-2 text-[11.5px] leading-snug text-fg-3">{x.s}</div></div>
            <span className="num text-[13px] font-semibold" style={{ color: x.c }}>{x.v}</span>
          </motion.div>))}
        </div>
      </div>
    </div>
  );
}

function OnbBody({ start = 0 }: { start?: number }) {
  const [i, setI] = useState(start);
  const { close, setOnboarded, toast } = useUI();
  const nav = useNavigate();
  const s = SLIDES[i];
  const finish = () => { setOnboarded(); close(); toast({ title: "1,000 free points added", body: "Play mode · make your first call", tone: "tally" }); nav("/live/botball"); };
  return (
    <div className="-mx-5 -mt-2 md:mx-0 md:mt-0">
      <div className={cn("relative aspect-[16/11] overflow-hidden md:rounded-t-[28px]", !s.visual && "vid-shade")}>
        <AnimatePresence mode="popLayout"><motion.div key={i} className="absolute inset-0" initial={{ opacity: 0, scale: 1.06 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.6 }}>
          {s.visual === "coin" ? <CoinVisual /> : s.visual === "mode" ? <ModeVisual /> : <StreamVideo src={`${import.meta.env.BASE_URL}media/${s.v}.mp4`} poster={`${import.meta.env.BASE_URL}media/${s.v}.jpg`} />}
        </motion.div></AnimatePresence>
        <div className="absolute left-5 top-5 flex items-center gap-2 rounded-[8px] bg-black/55 px-2.5 py-1 backdrop-blur-md"><Lamp size={9} /><span className="text-[11px] font-bold tracking-[.16em]">ON AIR</span></div>
        {i > 0 && <button onClick={() => { setOnboarded(); close(); }} className="absolute right-4 top-4 rounded-full bg-black/50 px-3 py-1.5 text-[12.5px] font-semibold text-white/80 backdrop-blur-md hover:text-white">Skip</button>}
        <div className="absolute bottom-0 left-0 right-0 p-5"><div className="flex gap-1.5">{SLIDES.map((x, j) => <button key={j} type="button" aria-label={`Step ${j + 1}: ${x.k}`} onClick={() => setI(j)} className="flex h-4 flex-1 items-center"><span className="block h-1 w-full overflow-hidden rounded-full bg-white/20">{j <= i && <motion.span className="block h-full bg-white" initial={{ width: j < i ? "100%" : 0 }} animate={{ width: "100%" }} transition={{ duration: j === i ? 0.5 : 0 }} />}</span></button>)}</div></div>
      </div>
      <div className="px-6 pb-6 pt-5">
        <AnimatePresence mode="wait"><motion.div key={i} initial={{ opacity: 0, x: 20 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -20 }} transition={spring.smooth} className="min-h-[148px]">
          <div className="flex items-center gap-2 text-[12px] font-semibold uppercase tracking-[.14em] text-tally"><Icon name={s.icon} size={14} />{i + 1} of {SLIDES.length} · {s.k}</div>
          <h2 className="mt-2 text-[28px] font-semibold leading-[1.05] tracking-[-0.035em]">{s.t}</h2>
          <p className="mt-2.5 text-[15px] leading-relaxed text-fg-2">{s.b}</p>
        </motion.div></AnimatePresence>
        <div className="mt-5 flex items-center justify-between">
          {i > 0 ? <button className="text-[14px] font-medium text-fg-3 hover:text-fg-1" onClick={() => setI(i - 1)}>Back</button> : <button className="text-[14px] font-medium text-fg-3 hover:text-fg-1" onClick={() => { setOnboarded(); close(); }}>Skip</button>}
          {i < SLIDES.length - 1 ? <Button variant="primary" size="lg" onClick={() => setI(i + 1)}>Next</Button> : <Button variant="tally" size="lg" onClick={finish}>Start with 1,000 free pts</Button>}
        </div>
      </div>
    </div>
  );
}

/* ============ Vault ============ */
export function VaultSheet() {
  const sheet = useUI((s) => s.sheet); const close = useUI((s) => s.close);
  const open = sheet?.k === "vault";
  return <Sheet open={open} onClose={close} title="Vault">{open && <VaultBody id={sheet.id} />}</Sheet>;
}
function VaultBody({ id }: { id: string }) {
  const mode = useUI((s) => s.mode);
  // Mock: the samples. On chain: the vault as the indexer reads it from quorum_vaults (the list the Vaults tab shows); none: nothing to show.
  const list = useApiList(`vaults:${mode}`, () => api.vaults.list(), vaults);
  const v = list.items.find((x) => x.id === id);
  if (!v) return <div className="grid place-items-center py-12 text-center text-[13.5px] text-fg-3">{list.loading ? "Loading…" : list.error ? "Couldn't load, retrying…" : "This vault is not on chain in this mode."}</div>;
  return <VaultView v={v} id={id} />;
}
function VaultView({ v, id }: { v: Vault; id: string }) {
  const mode = useUI((s) => s.mode); const { toast, close } = useUI();
  const w = useWallet();
  const [amt, setAmt] = useState(mode === "play" ? 1000 : 1);
  const [st, setSt] = useState<"idle" | "pending" | "done">("idle");
  const tvl = mode === "play" ? v.tvl * 100 : v.tvl;
  const log = useVaultLog(v.id, 6);
  return (
    <div className="pt-1">
      <div className="flex items-center gap-2 pr-10"><VaultMark risk={v.risk} size={36} /><Chip><Icon name="agent" size={13} />{v.agents} agents</Chip><Chip tone={v.risk === "Low" ? "yes" : v.risk === "Medium" ? "warn" : "no"}>{v.risk} risk</Chip></div>
      <h2 className="mt-3 text-[26px] font-semibold tracking-[-0.03em]">{v.name}</h2>
      <p className="mt-1 text-[14px] text-fg-2">{v.tagline}</p>
      <div className="mt-5 grid grid-cols-3 gap-2">
        <div className="rounded-[14px] bg-white/[.03] p-3"><Stat label="NAV · 30d" value={`${v.navChange30d >= 0 ? "+" : ""}${v.navChange30d}%`} tone="yes" /></div>
        <div className="rounded-[14px] bg-white/[.03] p-3"><Stat label="Max DD" value={`−${v.drawdown}%`} /></div>
        <div className="rounded-[14px] bg-white/[.03] p-3"><Stat label="Quorum" value={`${v.quorum[0]}/${v.quorum[1]}`} /></div>
      </div>
      <div className="mt-4"><Sparkline data={v.series} color="#23e5a1" height={70} width={400} /></div>
      <Micro className="mt-5">Where the money goes</Micro>
      {!v.alloc.length && <p className="mt-2 text-[13px] text-fg-3">Nothing deployed yet.</p>}
      <div className="mt-2.5 space-y-2">{v.alloc.map(([k, n]) => <div key={k} className="grid grid-cols-[130px_1fr_40px] items-center gap-3 text-[13px]"><span className="text-fg-2">{k}</span><Bar value={n} /><span className="num text-right text-fg-2">{n}%</span></div>)}</div>
      <Micro className="mt-5">Agent log</Micro>
      <div className="num mt-2 space-y-1.5 rounded-[14px] bg-black/30 p-3 text-[12px]">{log.map((e) => <div key={e.id} className="flex items-center gap-2.5"><Identicon seed={`${v.id}-${e.agent}`} kind="agent" size={20} /><span className="shrink-0 text-play">{e.agent}</span><span className="min-w-0 flex-1 text-fg-2">{e.text}</span><span className="shrink-0 text-fg-3">{e.signed[0]}/{e.signed[1]} signed</span></div>)}</div>
      <div className="mt-5 flex items-center justify-between text-[12px] text-fg-3"><span>TVL <span className="num text-fg-2">{money(tvl, mode)}</span></span><span>Balance <span className="num text-fg-2">{money(w.balance[mode], mode)}</span></span></div>
      <div className="mt-2 grid grid-cols-4 gap-2">{(mode === "play" ? [500, 1000, 2500, 5000] : [0.5, 1, 2, 5]).map((p) => <button key={p} onClick={() => setAmt(p)} className={cn("num h-10 rounded-[12px] text-[14px] font-semibold", amt === p ? "bg-fg-1 text-ink-0" : "bg-white/[.06] text-fg-2")}>{p}</button>)}</div>
      <div className="mt-4"><HoldButton tone="primary" state={st} onConfirm={async () => { setSt("pending"); await api.vaults.deposit({ id, amount: amt, mode }); setSt("done"); toast({ title: `Deposited ${money(amt, mode)}`, body: onChain ? `${v.name} · withdrawals queue until the next epoch` : `${v.name} · withdraw any epoch`, tone: "yes" }); setTimeout(close, 500); }}>Hold to deposit {money(amt, mode)}</HoldButton></div>
      {onChain && <VaultExit id={id} />}
      <p className="mt-3 text-center text-[11.5px] text-fg-3">{onChain ? "Past results aren't a promise. Withdrawals queue until the vault's next epoch, then pay out at NAV." : "Sample numbers. Past results aren't a promise. Withdraw any epoch."}</p>
    </div>
  );
}

/** What the window's play depends on (bundle.display.trust): shown next to a house call once its replay bundle is fetched (P6-10). */
export const TRUST_LABEL: Record<string, string> = { "operator-trusted": "Operator-trusted moves", "gateway-attested": "Gateway-attested moves", deterministic: "Replayable from the seed" };
/** After Verify: how the attested moves were independently checked (P4-01). */
export const ATTEST_LABEL: Record<string, string> = { rederived: "Moves re-derived by the committed model", "expected-key": "Moves signed by the pinned gateway key" };

/** Solana mode: the owner's shares and exit queue. A request moves shares into the vault's queue; Cancel takes them back until the epoch processes it. */
function VaultExit({ id }: { id: string }) {
  const mode = useUI((s) => s.mode); const { toast } = useUI();
  const [mine, setMine] = useState<{ shares: number; value?: number; requests: { id: string; shares: number; value?: number; readyAt: number }[] }>();
  const [busy, setBusy] = useState(false);
  const load = () => api.vaults.mine?.(id, mode).then(setMine).catch(() => setMine({ shares: 0, requests: [] }));
  useEffect(() => { setMine(undefined); void load(); }, [id, mode]); // eslint-disable-line react-hooks/exhaustive-deps
  const run = async (f: () => Promise<{ tx: string }>, ok: string) => {
    setBusy(true);
    try { await f(); toast({ title: ok, tone: "yes" }); await load(); } catch (e) { toast({ title: "Couldn't update the queue", body: (e as Error).message, tone: "no" }); } finally { setBusy(false); }
  };
  if (!api.vaults.mine) return null;
  return (
    <div className="mt-5">
      <Micro>Your shares</Micro>
      <div className="num mt-2 space-y-2 rounded-[14px] bg-black/30 p-3 text-[12px]">
        <div className="flex items-center justify-between"><span className="text-fg-2">{mine ? `${fmt(mine.shares, mine.shares < 10 ? 3 : 1)} shares held${mine.value !== undefined ? ` · worth ${money(mine.value, mode)}` : ""}` : "Loading…"}</span>
          <Button variant="secondary" size="sm" disabled={busy || !mine || mine.shares <= 0} onClick={() => run(() => api.vaults.requestWithdraw!({ id, mode, fraction: 1 }), "Withdraw queued")}>Request withdraw</Button></div>
        {mine?.requests.map((r) => (
          <div key={r.id} className="flex items-center justify-between border-t border-line-1 pt-2"><span className="text-fg-2">{fmt(r.shares, r.shares < 10 ? 3 : 1)} shares queued{r.value !== undefined ? ` (${money(r.value, mode)})` : ""} · ready {new Date(r.readyAt).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</span>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => run(() => api.vaults.cancelWithdraw!({ id, mode, request: r.id }), "Withdraw cancelled")}>Cancel</Button></div>
        ))}
      </div>
    </div>
  );
}

/* ============ Shortcuts ============ */
export function ShortcutsSheet() {
  const sheet = useUI((s) => s.sheet); const close = useUI((s) => s.close);
  const rows: [string, string[]][] = [["Command palette", ["⌘", "K"]], ["Call YES / NO in a stream", ["Y", "N"]], ["Confirm in a sheet", ["Enter"]], ["Next / previous stream (feed)", ["↓", "↑"]], ["Go to Home · Live · Markets · Coins · Portfolio", ["G", "H/L/M/C/P"]], ["This list", ["?"]]];
  return <Sheet open={sheet?.k === "shortcuts"} onClose={close} title="Keyboard shortcuts">
    <h2 className="text-[22px] font-semibold tracking-[-0.02em]">Keyboard shortcuts</h2>
    <div className="mt-5 divide-y divide-line-1">{rows.map(([l, ks]) => <div key={l} className="flex items-center justify-between py-3 text-[14px]"><span className="text-fg-2">{l}</span><span className="flex gap-1">{ks.map((k) => <Kbd key={k}>{k}</Kbd>)}</span></div>)}</div>
  </Sheet>;
}
