import { useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import { AnimatePresence, motion } from "framer-motion";
import { Icon } from "@/components/icons";
import { api, money, toUnit, useOwn, useStudio } from "@/data";
import type { CreatorKind, Mode, ShowPack } from "@/data/types";
import type { LaunchTemplate } from "@/data/services/contracts";
import { Chip, Button, Micro, Segmented } from "@/components/ui";
import { HoldButton } from "@/components/ui/HoldButton";
import { Lamp } from "@/components/brand/Logo";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { ease } from "@/design/tokens";
import { applyTemplate, LAUNCH_TEMPLATES, templateBlockReason, type LaunchDraft } from "@/lib/launchTemplates";
// The one source of Bridge question text (plain module, no imports): what is shown here is exactly what the Bridge pins and what is hashed on chain.
import { paramNeedsAny } from "@/lib/questionParams";
import { canonicalQuestionText, QUESTION_TEMPLATES, questionTemplate } from "../../../packages/onair-sdk/src/questions";
import { inputCls } from "./shared";

/**
 * Wave 1g: market liquidity counts against the creator's bond (exposure may reach 80% of it), so a market's
 * liquidity needs a bond of 125% of it. Numbers are SOL-equivalent, like the rest of the Studio state.
 */
function bondFit(st: { bond: number; exposure: number; exposureCap: number }, liquidity: number, mode: Mode) {
  const capShare = st.bond > 0 && st.exposureCap > 0 ? st.exposureCap / st.bond : 0.8;
  const room = Math.max(0, st.exposureCap - st.exposure);
  const need = (st.exposure + liquidity) / capShare;
  const short = liquidity > room + 1e-9;
  const amt = (v: number) => money(toUnit(v, mode), mode);
  const message = short ? `Your bond covers ${amt(room)} more market liquidity; this market needs a bond of ${amt(need)} (${Math.round(100 / capShare)}% of the liquidity at stake). Post ${amt(Math.max(0, need - st.bond))} more bond first.` : "";
  return { room, need, short, message };
}

const useShowPack = (): ShowPack | undefined => useSyncExternalStore(api.shows.subscribe, api.shows.pack);

/** The on-air tile's label for each template kind: a call is a live call, the others name what went on air. */
const TILE_LABEL: Record<LaunchTemplate, string> = {
  call: "LIVE CALL", seg: "SEGMENT MARKET", ou: "OVER / UNDER MARKET", h2h: "HEAD TO HEAD", show: "GAME SHOW", perp: "SEASON PERP", chal: "VIEWER CHALLENGE", vote: "HOLDER VOTE",
};

/** Markets: pick a template, write the question, set its length and exposure, then put it on air. */
export function Launch() {
  const st = useStudio();
  const own = useOwn();
  const pack = useShowPack();
  const mode = useUI((s) => s.mode);
  const toast = useUI((s) => s.toast);
  const kind: CreatorKind = st.profile?.kind ?? "IRL";
  const name = own?.creator.name ?? "";
  const [d, setD] = useState<LaunchDraft>(() => applyTemplate(undefined, "call", name, kind));
  const [busy, setBusy] = useState(false);
  const [opened, setOpened] = useState<{ title: string; body: string } | null>(null);
  // A call judged by the creator's own Bridge: the text is the template's canonical sentence (what the chain hashes and the Bridge pins), never free text.
  const [judge, setJudge] = useState<"own" | "bridge">("own");
  const [tpl, setTpl] = useState(QUESTION_TEMPLATES[0]!.id);
  const [params, setParams] = useState<Record<string, string>>({});
  const bond = bondFit(st, d.exp, mode);
  const bridged = d.t === "call" && judge === "bridge" && !!api.shows.openBridgeCall;
  const bridgeText = bridged ? canonicalQuestionText(tpl, params) : null;
  const shown = bridgeText ?? d.q;
  const spec = questionTemplate(tpl)!;
  const block = templateBlockReason(d.t, { coin: own?.coin?.sym, pack: !!pack, bond: st.bond });
  const pick = (k: LaunchTemplate) => { setD(applyTemplate(d, k, name, kind)); setOpened(null); };

  const putOnAir = async () => {
    setBusy(true);
    try {
      if (bridged) {
        const r = await api.shows.openBridgeCall!({ template: tpl, params });
        setOpened({ title: "Call is on air", body: `Your Bridge judges: ${r.question}` });
        toast({ title: "Call is on air", body: `Your Bridge judges: ${r.question}`, tone: "tally" });
      } else {
        // On chain every template really opens something (a call, a funded market, a perp, a show question, a challenge fund or a holder vote); a failure is shown, never a success toast.
        if (!api.shows.launch) throw new Error("Markets can't open here");
        const r = await api.shows.launch({ template: d.t, question: d.q, dur: d.dur, exposure: d.exp, mode });
        setOpened({ title: r.title, body: r.body });
        toast({ title: r.title, body: r.body, tone: "tally" });
      }
    } catch (e) {
      toast({ title: (e as Error).message, tone: "no" });
    }
    setBusy(false);
  };

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_420px]">
      <div className="surface min-w-0 rounded-[24px] p-5 md:p-6">
        {!st.live && (
          <div role="status" className="mb-5 flex flex-wrap items-center gap-3 rounded-[14px] bg-white/[.04] p-3.5 text-[13px] text-fg-2 ring-1 ring-line-1">
            <Icon name="info" size={15} className="text-fg-3" />
            <span className="min-w-0 flex-1">You're off air: calls open when you go live.</span>
            <Link to="/studio/live" className="font-semibold text-fg-1 underline-offset-4 hover:underline">Go live</Link>
          </div>
        )}
        <Micro>1 · Pick a template</Micro>
        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
          {LAUNCH_TEMPLATES.map((x) => (
            <button key={x.k} onClick={() => pick(x.k)} aria-pressed={d.t === x.k} className={cn("relative flex min-h-[72px] min-w-0 flex-col items-start gap-3 rounded-[16px] border p-3.5 text-left text-[13.5px] font-semibold transition", d.t === x.k ? "border-tally/50 bg-tally-soft text-fg-1" : "border-line-1 text-fg-2 hover:border-line-2 hover:text-fg-1")}>
              <Icon name={x.icon} size={18} className={d.t === x.k ? "text-tally" : "text-fg-3"} />{x.l}
            </button>
          ))}
        </div>
        <Micro className="mt-7">2 · Write the question</Micro>
        {d.t === "call" && api.shows.openBridgeCall && <Segmented className="mt-3" value={judge} onChange={setJudge} options={[{ v: "own", l: "Free question" }, { v: "bridge", l: "Judged by my Bridge" }]} />}
        {bridged && (
          <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
            <select value={tpl} onChange={(e) => { setTpl(e.target.value); setParams({}); }} aria-label="Bridge question" className={cn(inputCls, "sm:col-span-2")}>
              {QUESTION_TEMPLATES.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
            </select>
            {Object.entries(spec.params).map(([k, vals]) => {
              // A param left out can read differently from its first value (a capture of ANY piece vs of a pawn): then the picker starts on "any",
              // so what it shows is exactly what the shown (and hashed) sentence says.
              const anyDiffers = paramNeedsAny(tpl, params, k, vals);
              return (
                <select key={k} value={params[k] ?? (anyDiffers ? "" : vals[0])} onChange={(e) => setParams((p) => { const { [k]: _o, ...r } = p; return e.target.value === "" ? r : { ...r, [k]: e.target.value }; })} aria-label={k} className={inputCls}>
                  {anyDiffers && <option value="">{k}: any</option>}
                  {vals.map((v) => <option key={v} value={v}>{k}: {v}</option>)}
                </select>
              );
            })}
          </div>
        )}
        {/* A textarea wraps the whole question at phone width (a one-line input cut it off), growing to three lines for a long one. */}
        <textarea value={shown} readOnly={bridged} rows={Math.min(3, Math.max(2, Math.ceil(shown.length / 34)))} onChange={(e) => setD({ ...d, q: e.target.value })} aria-label="Question" className="mt-3 block w-full min-w-0 resize-none whitespace-normal break-words rounded-[14px] bg-white/[.04] px-4 py-3 text-[16px] font-medium leading-snug outline-none ring-1 ring-line-1 focus:ring-white/25" />
        <p className="mt-2 text-[12px] text-fg-3">{bridged ? "This exact sentence goes on chain; your Bridge settles the call from your game's signed events." : d.t === "show" ? "Game show answers are sealed in a pack before air. Write the pack in Show pack." : "Make it a clear yes or no that a camera can see. The AI checks this before it goes live."}</p>
        <Micro className="mt-7">3 · Settings</Micro>
        <Segmented className="mt-3 max-w-full overflow-x-auto scrollbar-none" value={d.dur} onChange={(v) => setD({ ...d, dur: v })} options={[{ v: "30s", l: "30s" }, { v: "5m", l: "5 min" }, { v: "Segment", l: "Segment" }, { v: "Stream", l: "Stream" }]} />
        <div className="mt-4 flex flex-wrap gap-2"><Chip><Icon name="proof" size={12} />Resolved by two vision models + panel</Chip><p className="w-full min-w-0 break-words rounded-[10px] bg-warn/15 px-2.5 py-1.5 text-[12px] font-semibold leading-snug text-warn">You can influence this, so it counts against your bond</p></div>
        <div className="mt-5 flex items-center justify-between gap-3 text-[13px]"><span className="text-fg-3">Max exposure</span><span className="num font-semibold">{money(toUnit(d.exp, mode), mode)}</span></div>
        <input aria-label="Max exposure" type="range" min={0.1} max={9.5} step={0.1} value={d.exp} onChange={(e) => setD({ ...d, exp: +e.target.value })} className="rng mt-1" style={{ ["--p" as string]: `${((d.exp - 0.1) / 9.4) * 100}%`, ["--fill" as string]: "#ff4f1a" }} />
        {bond.short && <div role="alert" className="mt-4 flex items-start gap-2.5 rounded-[14px] bg-warn/10 p-3.5 text-[13px] leading-relaxed text-fg-2 ring-1 ring-warn/25"><Icon name="proof" size={15} className="mt-0.5 shrink-0 text-warn" /><span>{bond.message} <Link to="/studio/bond" className="font-semibold text-fg-1 underline-offset-4 hover:underline">Top up bond</Link></span></div>}
        {block && <p className="mt-4 text-[13px] text-warn">{block}{block === "Post your bond first" && <> · <Link to="/studio/bond" className="font-semibold text-fg-1 underline-offset-4 hover:underline">Bond</Link></>}{block === "Commit a Show pack first" && <> · <Link to="/studio/show" className="font-semibold text-fg-1 underline-offset-4 hover:underline">Show pack</Link></>}{block === "Launch your Show Coin first" && <> · <Link to="/studio/coin" className="font-semibold text-fg-1 underline-offset-4 hover:underline">Show Coin</Link></>}</p>}
        <div className="mt-6">
          <HoldButton tone="tally" state={busy ? "pending" : "idle"} disabled={!!block || bond.short || busy} onConfirm={putOnAir}><Icon name="live" size={18} />Hold to put it on air</HoldButton>
        </div>
        <AnimatePresence>
          {opened && (
            <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.3, ease: ease.out }} role="status" className="mt-5 rounded-[16px] bg-tally-soft p-4 ring-1 ring-tally/30">
              <div className="text-[14.5px] font-semibold text-fg-1">{opened.title}</div>
              <p className="mt-1 text-[13px] leading-relaxed text-fg-2">{opened.body}</p>
              <div className="mt-3 flex flex-wrap gap-2">
                {own && <Link to={`/live/${own.stream.id}`}><Button variant="secondary" size="sm"><Icon name="eye" size={14} />View as viewer</Button></Link>}
                <Button variant="ghost" size="sm" onClick={() => setOpened(null)}><Icon name="plus" size={14} />Add a market</Button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
      <div className="min-w-0">
        <Micro>What viewers will see</Micro>
        <div className="surface mt-3 overflow-hidden rounded-[24px]">
          <div className="vid-shade relative aspect-video bg-ink-0">
            {own && <img src={own.stream.poster} alt="" className={cn("h-full w-full object-cover", !st.live && "grayscale-[.6] brightness-75")} />}
            <div className="absolute left-3 top-3 flex items-center gap-1.5 rounded-[8px] bg-black/55 px-2 py-1 backdrop-blur-md"><Lamp size={8} /><span className="text-[10px] font-bold tracking-[.16em]">ON AIR</span></div>
            <AnimatePresence mode="wait"><motion.div key={shown + d.dur} initial={{ clipPath: "inset(0 100% 0 0 round 10px)" }} animate={{ clipPath: "inset(0 0% 0 0 round 10px)" }} transition={{ duration: 0.6, ease: ease.broadcast }} className="absolute bottom-3 left-3 right-3 flex overflow-hidden rounded-[10px]">
              <div className="flex flex-col justify-center bg-tally px-2.5 text-white"><span className="whitespace-nowrap text-[8.5px] font-bold tracking-[.18em]">{TILE_LABEL[d.t]}</span><span className="num text-[17px] font-bold">{d.dur === "30s" ? "0:12" : d.dur === "5m" ? "5:00" : "LIVE"}</span></div>
              <div className="min-w-0 flex-1 bg-black/70 px-3 py-2 text-[13px] font-semibold leading-snug text-white backdrop-blur-xl">{shown || "Your question"}</div>
            </motion.div></AnimatePresence>
          </div>
          <div className="p-4"><div className="text-[16px] font-semibold">{shown || "Your question"}</div><div className="mt-3 flex h-1.5 gap-1"><span className="flex-1 rounded-full bg-yes" /><span className="flex-1 rounded-full bg-no" /></div><div className="mt-3 grid grid-cols-2 gap-2"><span className="num grid h-10 place-items-center rounded-[11px] bg-yes text-[14px] font-semibold text-ink-0">Yes 50¢</span><span className="num grid h-10 place-items-center rounded-[11px] bg-no text-[14px] font-semibold text-white">No 50¢</span></div></div>
        </div>
        <p className="mt-3 flex items-start gap-1.5 text-[12px] text-fg-3"><Icon name="spark" size={13} className="mt-px shrink-0" />Calls open for 20 s, lock, then the next 30 seconds decide it. Quorum Sentinel seeds both sides.</p>
      </div>
    </div>
  );
}
