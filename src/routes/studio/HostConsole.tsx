/* Host console: open each show question as a 30-second call, reveal it, settle it, and handle disputes. Moved from the original Studio, behaviour unchanged. */
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Icon } from "@/components/icons";
import { Button, Chip } from "@/components/ui";
import { api, money, toUnit } from "@/data";
import type { Side } from "@/data/types";
import { useUI } from "@/state/ui";
import { useShowPack } from "./shared";

const useHostCalls = () => {
  const [v, setV] = useState(() => ({ calls: { ...(api.shows.calls?.() ?? {}) }, disputes: api.shows.disputes?.() ?? [], fees: api.shows.frameFees?.() }));
  useEffect(() => api.shows.subscribe(() => setV({ calls: { ...(api.shows.calls?.() ?? {}) }, disputes: [...(api.shows.disputes?.() ?? [])], fees: api.shows.frameFees?.() })), []);
  return v;
};

export function HostConsole() {
  const pack = useShowPack();
  const mode = useUI((s) => s.mode);
  const toast = useUI((s) => s.toast);
  const live = useHostCalls();
  const [state, setState] = useState<Record<number, { callId?: string; ok?: boolean; answer?: Side }>>({});
  const [busy, setBusy] = useState<number | string | null>(null);
  const act = async <T,>(key: number | string, f: () => Promise<T>) => { setBusy(key); try { return await f(); } catch (e) { toast({ title: (e as Error).message, tone: "no" }); return undefined; } finally { setBusy(null); } };
  if (!pack) return (
    <div className="grid place-items-center rounded-[24px] border border-dashed border-line-2 px-5 py-16 text-center">
      <Icon name="gameshow" size={28} className="text-fg-4" /><p className="mt-3 text-[15px] font-semibold">No pack committed</p><p className="mt-1 max-w-sm text-[13px] text-fg-3">Commit a show pack first. The console opens and reveals its questions one by one.</p>
      <Link to="/studio/show"><Button variant="secondary" size="md" className="mt-4">Write a show pack</Button></Link>
    </div>
  );
  const disputes = live.disputes;
  const fees = live.fees;
  return (
    <div className="space-y-6">
    <div className="surface min-w-0 rounded-[24px] p-5 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3"><div className="min-w-0"><h2 className="text-h3">Host console</h2><p className="mt-1 text-[13px] text-fg-3">{pack.title} · open a question as a 30-second call, then reveal. The program re-hashes the answer before it pays.</p></div><Chip tone="yes"><Icon name="lock" size={12} />Pack sealed</Chip></div>
      {fees && <p className="mt-3 text-[12.5px] leading-relaxed text-fg-3">Frame proofs for {fees.unfunded} call{fees.unfunded === 1 ? " is" : "s are"} waiting. Only creators with a bond of {(fees.minBondLamports / 1e9).toLocaleString("en-US", { maximumFractionDigits: 3 })} SOL or more have the proof fee covered; yours is {(fees.perCallLamports / 1e9).toLocaleString("en-US", { maximumFractionDigits: 4 })} SOL a call, paid from your wallet.<Button variant="ghost" size="md" className="ml-1" onClick={async () => { try { const r = await api.shows.payFrameFees!(); toast({ title: "Frame fees paid", body: `${r.calls} calls prepaid`, tone: "yes" }); } catch (e) { toast({ title: (e as Error).message, tone: "no" }); } }}>Pay for 20 calls</Button></p>}
      <div className="mt-5 divide-y divide-line-1">
        {pack.questions.map((q, i) => {
          const h = live.calls[i];
          const s = { ...state[i], ...(h ? { callId: h.callId, ...(h.revealed ? { ok: h.ok, answer: h.answer } : {}) } : {}) };
          const pots = h && (h.yes > 0 || h.no > 0 || h.status !== "open") ? `${money(toUnit(h.yes, mode), mode)} yes · ${money(toUnit(h.no, mode), mode)} no · ${h.status}${h.verdict ? ` · ${h.verdict}` : ""}` : "";
          const canSettle = !!api.shows.settle && h && h.revealed && h.status !== "settled" && h.status !== "void" && Date.now() >= h.watchEndsAt;
          return (
            <div key={i} className="flex flex-wrap items-center gap-3 py-3.5">
              <span className="num w-6 text-center text-[12px] text-fg-3">{i + 1}</span>
              <div className="min-w-0 flex-1"><div className="break-words text-[14px] font-semibold">{q.q}</div><div className="num break-all text-[11.5px] text-fg-3">{s.callId ? `${s.callId.length > 16 ? `${s.callId.slice(0, 6)}…${s.callId.slice(-4)}` : s.callId} · ` : ""}{pots || `hash ${q.hash?.slice(0, 20)}…`}</div></div>
              {canSettle && <Button size="md" variant="secondary" disabled={busy !== null} onClick={() => act(`s${i}`, async () => { await api.shows.settle!(i); toast({ title: `Question ${i + 1} settled`, tone: "yes" }); })}>{busy === `s${i}` ? "Settling…" : "Settle"}</Button>}
              {s.answer ? <Chip tone={s.ok ? (s.answer === "YES" ? "yes" : "no") : "warn"}>{s.ok ? <><Icon name="check" size={12} />{s.answer} · hash matches</> : "Hash mismatch"}</Chip>
                : s.callId ? <Button size="md" variant="primary" disabled={busy !== null} onClick={() => act(i, async () => { const r = await api.shows.reveal(i); setState((x) => ({ ...x, [i]: { ...s, ok: r.ok, answer: r.question.answer } })); toast({ title: r.ok ? `Revealed: ${r.question.answer}` : "Reveal rejected", body: r.ok ? "Answer and salt match the committed hash" : "The answer doesn't match its hash", tone: r.ok ? "yes" : "no" }); })}>{busy === i ? "Revealing…" : "Reveal"}</Button>
                : <Button size="md" variant="secondary" disabled={busy !== null} onClick={() => act(i, async () => { const r = await api.shows.open(i); setState((x) => ({ ...x, [i]: { callId: r.callId } })); toast({ title: `Question ${i + 1} is live`, body: "Calls open for 20 s", tone: "tally" }); })}><Icon name="live" size={14} />Open</Button>}
            </div>
          );
        })}
      </div>
    </div>
    {api.shows.disputes && (
      <div className="surface min-w-0 rounded-[24px] p-5 md:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-h3">Disputes on your calls</h2><Chip tone={disputes.some((d) => d.status === "open") ? "warn" : "neutral"}>{disputes.filter((d) => d.status === "open").length} open</Chip></div>
        {disputes.length ? (
          <div className="mt-3 divide-y divide-line-1">
            {disputes.map((d) => (
              <div key={d.id} className="flex flex-wrap items-center gap-3 py-3.5">
                <div className="min-w-0 flex-1"><div className="line-clamp-2 text-[14px] font-semibold leading-snug">{d.question ?? d.callId}</div><div className="num break-words text-[12px] text-fg-3">opened by {d.opener} · bond {money(toUnit(d.bond, d.mode), d.mode)}{d.panel ? ` · panel ${d.panel.votes}/${d.panel.seats} voted` : d.lapseAt && Date.now() < d.lapseAt ? ` · lapses in ${Math.ceil((d.lapseAt - Date.now()) / 3_600_000)} h without a panel` : ""}</div></div>
                <Chip tone={d.status === "open" ? "warn" : d.status === "upheld" || d.status === "lapsed" ? "yes" : "no"}>{d.status === "open" ? (d.lapseAt && Date.now() >= d.lapseAt ? "No panel in time" : "Open") : d.status === "upheld" ? "Your call stands" : d.status === "lapsed" ? "Lapsed · your call stands" : "Overturned"}</Chip>
                {d.next && api.shows.advanceDispute && <Button size="md" variant="secondary" disabled={busy !== null} onClick={() => act(d.id, async () => { await api.shows.advanceDispute!(d.id); toast({ title: d.next === "draw" ? "Panel seated" : d.next === "lapse" ? "Dispute lapsed" : "Dispute ruled", tone: "neutral" }); })}>{busy === d.id ? "Sending…" : d.next === "draw" ? "Seat panel" : d.next === "lapse" ? "Lapse" : "Rule"}</Button>}
              </div>
            ))}
          </div>
        ) : <p className="mt-3 text-[13px] text-fg-3">No disputes against your calls.</p>}
      </div>
    )}
    </div>
  );
}
