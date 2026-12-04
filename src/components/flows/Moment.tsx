import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import confetti from "canvas-confetti";
import { Icon } from "@/components/icons";
import { api, money, streams, useRide, useWallet } from "@/data";
import type { Position } from "@/data/types";
import { useUI, type Moment } from "@/state/ui";
import { Button, Num } from "../ui";
import { StreamVideo } from "../media/StreamVideo";
import { spring } from "@/design/tokens";
import { haptic } from "@/hooks";
import { renderShareCard } from "./shareCard";
import { cn } from "@/lib/cn";

/** Watches the ledger for settled calls and raises the win / loss moment. */
export function useSettlementWatcher() {
  const w = useWallet();
  const seen = useRef(new Map<string, Position["status"]>());
  const setMoment = useUI((s) => s.setMoment);
  useEffect(() => {
    for (const p of w.positions) {
      const prev = seen.current.get(p.id);
      if (prev && prev !== p.status && (p.status === "won" || p.status === "lost") && (p.kind === "call" || p.kind === "ride")) setMoment({ position: p, outcome: p.status === "won" ? (p.side as "YES" | "NO") : p.side === "YES" ? "NO" : "YES", streamId: p.streamId! });
      seen.current.set(p.id, p.status);
    }
  }, [w.positions, setMoment]);
}

export function MomentOverlay() {
  const m = useUI((s) => s.moment);
  const setMoment = useUI((s) => s.setMoment);
  const reduce = useReducedMotion();
  const won = m?.position.status === "won";
  useEffect(() => {
    if (!m) return;
    if (won) {
      haptic([20, 60, 30, 60, 50]);
      if (!reduce) {
        const colors = ["#23e5a1", "#ff4f1a", "#ffffff", "#f2c14e"];
        confetti({ particleCount: 90, spread: 75, startVelocity: 48, origin: { y: 0.62 }, colors, scalar: 1.05, ticks: 220, zIndex: 120, disableForReducedMotion: true });
        setTimeout(() => { confetti({ particleCount: 60, angle: 60, spread: 60, origin: { x: 0, y: 0.7 }, colors, zIndex: 120 }); confetti({ particleCount: 60, angle: 120, spread: 60, origin: { x: 1, y: 0.7 }, colors, zIndex: 120 }); }, 280);
      }
    } else { const t = setTimeout(() => setMoment(null), 6000); return () => clearTimeout(t); }
  }, [m, won, reduce, setMoment]);
  useEffect(() => { const h = (e: KeyboardEvent) => e.key === "Escape" && setMoment(null); window.addEventListener("keydown", h); return () => window.removeEventListener("keydown", h); }, [setMoment]);
  return <AnimatePresence>{m && <MomentCard key={m.position.id} m={m} />}</AnimatePresence>;
}

function MomentCard({ m }: { m: Moment }) {
  const { setMoment, open, toast } = useUI();
  const p = m.position; const won = p.status === "won";
  const s = streams.find((x) => x.id === m.streamId)!;
  const [card, setCard] = useState<string>();
  const [sharing, setSharing] = useState(false);
  const net = (p.payout ?? 0) - p.size;
  const ride = p.kind === "ride";
  const rideLine = ride && won ? `Rode ${p.rungs ?? 0} rungs, ${((p.payout ?? 0) / p.size).toFixed(1)}x, ${p.rungs ?? 0} proofs` : undefined;
  // "Ride it": roll the winnings into this stream's Ride (or the first stream that runs one); boards at the next open phase. Shown only while
  // that Ride actually exists (on chain in solana mode: useRide reads the stream's active ride), never for a stream with none.
  const rideStreams = api.rides.streams();
  const rideTo = rideStreams.includes(s.id) ? s.id : rideStreams[0];
  const rideLive = useRide(rideTo);
  const rideIt = async () => {
    if (!rideTo) return;
    const amount = p.payout ?? p.size; setMoment(null);
    const board = () => api.rides.join({ streamId: rideTo, amount, mode: p.mode }).then(() => toast({ title: `Riding ${money(amount, p.mode)}`, body: "Survive a rung, the index steps up. Cash out between rungs.", tone: "yes" }));
    if (api.rides.current(rideTo)?.phase === "boarding") { board().catch((e: Error) => toast({ title: e.message, tone: "no" })); return; }
    toast({ title: "Boarding at the next open phase", tone: "neutral" });
    const off = api.rides.subscribe(rideTo, (r) => { if (r.phase === "boarding") { off(); board().catch((e: Error) => toast({ title: e.message, tone: "no" })); } });
  };
  const share = async () => {
    setSharing(true);
    const blob = await renderShareCard({ poster: s.poster, question: p.label, side: p.side as string, outcome: m.outcome, won, payout: won ? `+${money(net, p.mode)}` : money(-p.size, p.mode), stake: money(p.size, p.mode), stream: s.title, callId: p.callId ?? "", ride: ride && won ? { rungs: p.rungs ?? 0, index: (p.payout ?? 0) / p.size } : undefined });
    setCard(URL.createObjectURL(blob)); setSharing(false);
  };
  return (
    <motion.div className="fixed inset-0 z-[110] grid place-items-center overflow-y-auto p-4" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, transition: { duration: 0.25 } }} role="dialog" aria-label={won ? "You won" : "Result"}>
      <motion.div className="absolute inset-0 bg-black/70 backdrop-blur-md" onClick={() => setMoment(null)} />
      {won && <motion.div aria-hidden className="pointer-events-none absolute left-1/2 top-1/2 h-[900px] w-[900px] -translate-x-1/2 -translate-y-1/2 rounded-full" style={{ background: "conic-gradient(from 0deg, transparent, rgba(35,229,161,.18), transparent 30%, rgba(255,79,26,.14), transparent 60%, rgba(35,229,161,.12), transparent)" }} animate={{ rotate: 360 }} transition={{ duration: 18, repeat: Infinity, ease: "linear" }} />}
      <motion.div initial={{ y: 60, scale: 0.9, opacity: 0 }} animate={{ y: 0, scale: 1, opacity: 1 }} exit={{ y: 30, scale: 0.96, opacity: 0 }} transition={{ ...spring.bouncy, delay: 0.05 }}
        className={cn("relative w-full max-w-[440px] overflow-hidden rounded-[32px] shadow-float", won ? "ring-1 ring-yes/40" : "ring-1 ring-white/10")}>
        <div className="relative aspect-[16/10] overflow-hidden bg-ink-2">
          {card ? <img src={card} alt="Share card preview" className="h-full w-full object-cover object-top" /> : <StreamVideo src={s.video} poster={s.poster} className={cn(!won && "grayscale-[.6] brightness-75")} />}
          <div className="absolute inset-0 bg-gradient-to-t from-ink-1 via-ink-1/30 to-transparent" />
          <button onClick={() => setMoment(null)} className="absolute right-4 top-4 grid h-9 w-9 place-items-center rounded-full bg-black/50 text-white/80 backdrop-blur-md hover:text-white" aria-label="Close"><Icon name="close" size={16} /></button>
          <motion.div initial={{ scale: 2.4, opacity: 0, rotate: -8 }} animate={{ scale: 1, opacity: 1, rotate: -4 }} transition={{ ...spring.bouncy, delay: 0.25 }}
            className={cn("absolute bottom-5 left-5 rounded-[10px] px-3 py-1.5 text-[13px] font-extrabold tracking-[.14em]", won ? "bg-yes text-ink-0 shadow-yes" : "bg-white/15 text-white backdrop-blur-md")}>
            {ride ? (won ? "RODE IT" : "BUST") : won ? "CALLED IT" : `RESULT · ${m.outcome}`}
          </motion.div>
        </div>
        <div className="bg-ink-1 px-6 pb-6 pt-5">
          <div className="text-[14px] text-fg-2">{rideLine ?? p.label}</div>
          <div className="mt-3 flex items-end justify-between gap-4">
            <div className="min-w-0">
              <div className="text-[13px] text-fg-3">{won ? (net > 0 ? "You won" : "You were right") : "Not this time"}</div>
              <div className={cn("num whitespace-nowrap text-[44px] font-semibold leading-none tracking-[-0.05em] sm:text-[54px]", won ? "text-yes" : "text-fg-2")}>
                {won ? (net > 0 ? <>+<Num value={net} duration={1.4} format={(n) => money(n, p.mode)} /></> : "Stake back") : `−${money(p.size, p.mode)}`}
              </div>
            </div>
            <div className="shrink-0 text-right text-[12px] text-fg-3"><div>{ride ? <>Ride · <b className="text-fg-1">{p.rungs ?? 0} rungs</b></> : <>You called <b className={p.side === "YES" ? "text-yes" : "text-no"}>{p.side}</b></>}</div><div className="num">{won ? `paid ${money(p.payout ?? 0, p.mode)}` : `stake ${money(p.size, p.mode)}`}</div></div>
          </div>
          {won && net <= 0 && !ride && <p className="mt-3 text-[13px] leading-relaxed text-fg-3">Nobody called the other side, so there was nothing to win this time. Your stake is back in your balance.</p>}
          {!won && <p className="mt-3 text-[13px] leading-relaxed text-fg-3">{ride ? "The rung went the other way. A new Ride boards with the next call." : "Next call opens in seconds. Streak resets; balance doesn't."}</p>}
          <div className="mt-6 grid grid-cols-2 gap-2.5">
            {won ? (card ? <a href={card} download={`onair-${p.callId?.replace("#", "")}.png`} className="col-span-2"><Button variant="yes" size="lg" className="w-full"><Icon name="download" size={17} />Save share card</Button></a>
              : <Button variant="yes" size="lg" className="col-span-2" onClick={share} disabled={sharing}><Icon name="share" size={17} />{sharing ? "Rendering card…" : "Share the moment"}</Button>) : null}
            {won && rideTo && rideLive && rideLive.phase !== "bust" && <Button variant="primary" size="lg" className="col-span-2" onClick={rideIt}><Icon name="trendUp" size={17} />Ride it · {money(p.payout ?? 0, p.mode)}</Button>}
            {card && <Button variant="secondary" onClick={() => { navigator.clipboard?.writeText(location.href).catch(() => {}); toast({ title: "Link copied", body: "This page's link. Moments don't have their own pages yet", tone: "neutral" }); }}><Icon name="link" size={16} />Copy link</Button>}
            <Button variant="secondary" disabled={!p.callId} onClick={() => { setMoment(null); open({ k: "proof", callId: p.callId!, streamId: m.streamId }); }}><Icon name="proof" size={16} />See the proof</Button>
            <Button variant={won ? "secondary" : "primary"} className={cn(!card && !won && "", card && "col-span-2")} onClick={() => setMoment(null)}><Icon name="replay" size={16} />Next call</Button>
          </div>
        </div>
      </motion.div>
    </motion.div>
  );
}
