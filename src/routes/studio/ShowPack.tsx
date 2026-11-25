/* Show pack: write every question and its answer before air, then seal them on chain. Moved from the original Studio, behaviour unchanged. */
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Icon } from "@/components/icons";
import { Button, Micro, Segmented } from "@/components/ui";
import { HoldButton } from "@/components/ui/HoldButton";
import { api } from "@/data";
import type { Side } from "@/data/types";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { inputCls, useShowPack } from "./shared";

export function ShowPackScreen() {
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
      <div className="surface min-w-0 rounded-[24px] p-5 md:p-6">
        <h2 className="text-h3">Show pack</h2>
        <p className="mt-1 text-[13px] text-fg-3">Write every question and its answer before air. Each answer is salted and hashed; the pack's root goes on chain, so nobody (you included) can change an answer once calls open.</p>
        <label className="mt-5 block"><span className="text-[12.5px] text-fg-3">Pack title</span><input value={title} onChange={(e) => setTitle(e.target.value)} className={cn(inputCls, "mt-1.5")} /></label>
        <div className="mt-4 space-y-2">
          {qs.map((x, i) => (
            <div key={i} className="flex flex-wrap items-start gap-2 rounded-[16px] border border-line-1 bg-white/[.02] p-3">
              <span className="num w-6 pt-2.5 text-center text-[12px] text-fg-3">{i + 1}</span>
              <textarea value={x.q} rows={2} onChange={(e) => set(i, { q: e.target.value })} aria-label={`Question ${i + 1}`} className="min-w-0 basis-[calc(100%-3.5rem)] flex-1 resize-y break-words rounded-[12px] bg-white/[.04] px-3 py-2 text-[14px] leading-snug outline-none ring-1 ring-line-1 focus:ring-white/25 sm:basis-0" />
              <Segmented size="sm" value={x.answer} onChange={(v) => set(i, { answer: v })} tone={(v) => (v === "YES" ? "!bg-yes/20" : "!bg-no/20")} options={[{ v: "YES", l: "Yes" }, { v: "NO", l: "No" }]} />
              <Button size="icon" variant="ghost" aria-label={`Remove question ${i + 1}`} onClick={() => setQs((xs) => xs.filter((_, j) => j !== i))}><Icon name="close" size={15} /></Button>
            </div>
          ))}
        </div>
        <Button variant="secondary" size="md" className="mt-2 w-full" onClick={() => setQs((xs) => [...xs, { q: "", answer: "YES" }])}><Icon name="plus" size={15} />Add a question</Button>
        <div className="mt-5"><HoldButton tone="primary" state={st} disabled={!qs.length || qs.some((x) => !x.q.trim())} onConfirm={async () => { setSt("pending"); try { await api.shows.commitPack({ title, questions: qs }); } catch (e) { setSt("idle"); toast({ title: (e as Error).message, tone: "no" }); return; } setSt("done"); toast({ title: "Pack committed", body: `${qs.length} answers sealed before air`, tone: "yes" }); setTimeout(() => setSt("idle"), 1200); }}>Hold to commit {qs.length} answers</HoldButton></div>
      </div>
      <div className="surface h-fit min-w-0 rounded-[24px] p-5">
        <Micro>Committed pack</Micro>
        {pack ? (
          <div className="mt-3">
            <div className="break-words text-[15px] font-semibold">{pack.title}</div>
            <div className="num mt-2 break-all rounded-[12px] bg-black/30 p-3 text-[11.5px] text-fg-2">root {pack.root}</div>
            <div className="num mt-2 space-y-1 text-[11.5px] text-fg-3">{pack.questions.map((q, i) => <div key={i} className="truncate">#{i + 1} {q.hash?.slice(0, 24)}…</div>)}</div>
            {pack.backup?.state === "failed" && <p className="mt-3 text-[12.5px] text-fg-3">Backup not saved ({pack.backup.reason ?? "the indexer did not take it"}). Your answers are safe on this device, sealed, but not on another one.{api.shows.backupPack && <Button variant="ghost" size="md" className="ml-1" onClick={async () => { try { const b = await api.shows.backupPack!(); toast({ title: b?.state === "saved" ? "Backup saved" : "Backup still not saved", body: b?.reason, tone: b?.state === "saved" ? "yes" : "no" }); } catch (e) { toast({ title: (e as Error).message, tone: "no" }); } }}>Try again</Button>}</p>}
            <Button variant="primary" className="mt-4 w-full" onClick={() => nav("/studio/host")}><Icon name="tv" size={15} />Open the host console</Button>
          </div>
        ) : <>
          <p className="mt-3 text-[13px] text-fg-3">Nothing committed yet. Answers stay on this device until you commit.</p>
          {api.shows.recoverPack && <Button variant="secondary" className="mt-3 w-full" onClick={async () => { try { const r = await api.shows.recoverPack!(); const bad = api.shows.recoverIssues?.() ?? []; toast(r ? { title: "Pack recovered", body: bad.length ? `Your answers are back. ${bad.length} older backup${bad.length === 1 ? " was" : "s were"} not opened` : "Your answers are back", tone: "yes" } : bad.length ? { title: `${bad.length} backup${bad.length === 1 ? "" : "s"} found but not opened`, body: bad[0]!.reason, tone: "no" } : { title: "No backup found", body: "Nothing was committed from this wallet", tone: "neutral" }); } catch (e) { toast({ title: (e as Error).message, tone: "no" }); } }}>Recover pack</Button>}
        </>}
      </div>
    </div>
  );
}
