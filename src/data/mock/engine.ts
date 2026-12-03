/**
 * Live engine: every stream's rolling sequence of 30-second calls (open 20 s → lock → 30 s watch → verdict about 4 s),
 * pool flow, rides and chat. Outcomes come only from the call's own state: house channels settle from their window sim
 * (seed fixed at lock from the call id and the drand round), game shows from the committed pack, and creator streams
 * from the moment itself, fixed when the window starts. Nobody's position changes an outcome.
 * In production this is replaced by the room WebSocket, the house tick feed and on-chain account subscriptions.
 */
import { chatLines, chatNames, questions, streams } from "../fixtures";
import type { CoachCard, LiveCall, Ride, Side, Stream } from "../types";
import type { ChatMsg } from "../services/contracts";
import { fnv, rideStep } from "../math";
import { BEACON_MS, LOCK_MS, OPEN_MS, SHOW_MS, VERDICT_MS, WATCH_MS } from "../timing";
import { houseOpen, houseOutcome, houseReveal, houseWindow, registerHouse, storeBundle, type WindowResult } from "./house";
import { Emitter, uid } from "./util";

let seq = 48213;
const callEm = new Map<string, Emitter<LiveCall>>();
const chatEm = new Map<string, Emitter<ChatMsg>>();
const calls = new Map<string, LiveCall>();
const qIdx = new Map<string, number>();
/** A question the creator typed for a stream's next call (Launch: "call"), used once by the next call that opens. */
const pendingQ = new Map<string, string>();
/** The creator's last question put on air, per stream: the following calls keep it until the creator puts a new one on air. */
const onAirQ = new Map<string, string>();
const byId = new Map<string, LiveCall>();
/** Per call: the window result (house) or the moment (creator), fixed when the window starts. */
const windows = new Map<string, { w?: WindowResult; cards?: CoachCard[]; moment?: number; seed?: number; from?: unknown }>();
export const resolveHooks = new Emitter<LiveCall>();
export const streamOf = (id: string) => streams.find((s) => s.id === id)!;

/** Mock drand: League of Entropy publishes a round every 3 s. */
const drandNow = () => Math.floor((Date.now() - 1595431050_000) / 3000);

function newCall(s: Stream, offset = 0): LiveCall {
  const qs = questions[s.id] ?? ["What happens next?"];
  const i = (qIdx.get(s.id) ?? Math.floor(Math.random() * qs.length)) % qs.length;
  qIdx.set(s.id, i + 1);
  const question = pendingQ.get(s.id) ?? onAirQ.get(s.id) ?? qs[i];
  pendingQ.delete(s.id);
  const now = Date.now() - offset;
  const lock = now + OPEN_MS, watchAt = lock + (s.kind === "house" ? BEACON_MS : LOCK_MS);
  // Sentinel seeds both sides equally; viewers add the rest.
  const seed = 10 + Math.random() * 10;
  const yes = seed + Math.random() * 25, no = seed + Math.random() * 25;
  const prev = calls.get(s.id);
  const history: Side[] = prev ? [...prev.history.slice(-9), ...(prev.outcome ? [prev.outcome] : [])].slice(-10) : Array.from({ length: 10 }, (_, k) => (fnv(`${s.id}:${k}`) % 2 ? "YES" : "NO"));
  const c: LiveCall = { id: `#${seq++}`, streamId: s.id, question, opensAt: now, closesAt: lock, lockAt: lock, watchAt, watchEndsAt: watchAt + WATCH_MS, yesPool: yes, noPool: no, status: "open", history };
  if (s.kind === "house") houseOpen(s.id, c.id, c.question);
  return c;
}

for (const s of streams) if (s.kind === "house") registerHouse(s.id, s.renderer as "botball" | "chess" | "show");
for (const s of streams) { const c = newCall(s, Math.random() * OPEN_MS * 0.6); calls.set(s.id, c); byId.set(c.id, c); }
// flagship streams start with comfortable time on the clock
for (const id of ["botball", "pulse-main", "night-run"]) { const c = newCall(streamOf(id), 1000); calls.set(id, c); byId.set(c.id, c); }

function emit(c: LiveCall) { calls.set(c.streamId, c); byId.set(c.id, c); callEm.get(c.streamId)?.emit(c); }

function startWindow(c: LiveCall) {
  const s = streamOf(c.streamId);
  if (s.kind === "house") {
    const seed = fnv(`${c.id}:${c.drandRound}`);
    const r = houseWindow(s.id, seed);
    windows.set(c.id, { w: r?.w, cards: r?.cards, seed, from: r?.from });
  } else {
    // The moment itself: what happens on stream in the window. Fixed here, read back at verdict.
    windows.set(c.id, { moment: fnv(`${c.id}:${c.watchAt}:moment`) % 1000 });
  }
}
/** Base rate for creator-stream questions; a real stream settles from its frames (M) or its signed feed (F). */
const BASE_RATE = 450;
function outcomeOf(c: LiveCall): Side {
  const s = streamOf(c.streamId); const win = windows.get(c.id);
  if (s.kind === "house" && win?.w) return houseOutcome(s.renderer as "botball" | "chess" | "show", c.question, win.w, win.cards ?? []);
  return (win?.moment ?? 999) < BASE_RATE ? "YES" : "NO";
}

function tick() {
  const now = Date.now();
  for (const c of calls.values()) {
    if (c.status === "open") {
      if (now >= c.lockAt) { emit({ ...c, status: "closed", drandRound: streamOf(c.streamId).kind === "house" ? drandNow() + 1 : undefined }); continue; }
      // order flow: random, heavier when the stream is watched. It never touches the outcome.
      const w = (callEm.get(c.streamId)?.size ?? 0) > 0 ? 1 : 0.3;
      const tilt = c.yesPool / (c.yesPool + c.noPool);
      const y = Math.random() * 1.6 * w * (tilt < 0.7 ? 1 : 0.5), n = Math.random() * 1.6 * w * (tilt > 0.3 ? 1 : 0.5);
      emit({ ...c, yesPool: c.yesPool + y, noPool: c.noPool + n });
    } else if (c.status === "closed" && now >= c.watchAt) { startWindow(c); emit({ ...c, status: "watch" }); }
    else if (c.status === "watch" && now >= c.watchEndsAt) emit({ ...c, status: "resolving" });
    else if (c.status === "resolving" && now >= c.watchEndsAt + VERDICT_MS) {
      const s = streamOf(c.streamId);
      const outcome = outcomeOf(c);
      const r = { ...c, status: "resolved" as const, outcome };
      if (s.kind === "house") {
        houseReveal(s.id, outcome);
        const win = windows.get(c.id);
        if (win?.w && win.seed != null) void storeBundle({ callId: c.id, streamId: s.id, renderer: s.renderer as "botball" | "chess" | "show", seed: win.seed, drandRound: c.drandRound ?? 0, cards: win.cards ?? [], from: win.from, w: win.w });
      }
      emit(r); resolveHooks.emit(r); rides.settle(r);
    } else if (c.status === "resolved" && now >= c.watchEndsAt + VERDICT_MS + SHOW_MS) {
      const n = newCall(streamOf(c.streamId)); emit(n); rides.open(n);
    }
  }
}
setInterval(tick, 250);

/* ---------------- rides (decisions 2 and 3): riders sit on the survive side of each rung's bust question ---------------- */
interface RideRt { r: Ride; em: Emitter<Ride> }
const rideRt = new Map<string, RideRt>();
export const rideHooks = new Emitter<{ ride: Ride; survived: boolean; step: number }>();
function freshRide(s: Stream, callId: string): Ride {
  const riders = 15 + Math.random() * 15, noCallers = 6 + Math.random() * 6, yesCallers = 4 + Math.random() * 6, seed = 2;
  const survive = riders + noCallers + seed, bust = yesCallers + seed;
  return { id: `ride-${s.id}-${uid()}`, streamId: s.id, question: s.bust!, rung: 1, index: 1, riders: Math.round(40 + Math.random() * 120), survivePool: survive, bustPool: bust, phase: "boarding", history: [], nextStep: rideStep(survive, bust), callId };
}
for (const s of streams) if (s.bust) rideRt.set(s.id, { r: freshRide(s, calls.get(s.id)!.id), em: new Emitter() });
setInterval(() => {
  // boarding flow on each ride's rung pools
  for (const rt of rideRt.values()) {
    if (rt.r.phase !== "boarding") continue;
    const sv = rt.r.survivePool + Math.random() * 0.6, bs = rt.r.bustPool + Math.random() * 0.35;
    rt.r = { ...rt.r, survivePool: sv, bustPool: bs, nextStep: rideStep(sv, bs) }; rt.em.emit(rt.r);
  }
}, 900);
setInterval(() => {
  for (const rt of rideRt.values()) {
    const c = calls.get(rt.r.streamId); if (!c) continue;
    const phase: Ride["phase"] = rt.r.phase === "bust" ? "bust" : c.status === "open" ? "boarding" : c.status === "closed" ? "locked" : c.status === "watch" ? "watch" : "verdict";
    if (phase !== rt.r.phase) { rt.r = { ...rt.r, phase }; rt.em.emit(rt.r); }
  }
}, 250);

/** Did this rung survive? Same rule as the call: from the window's own state. */
function rungSurvived(c: LiveCall): boolean {
  const s = streamOf(c.streamId); const win = windows.get(c.id);
  if (s.renderer === "botball" && win?.w) return houseOutcome("botball", s.bust!, win.w, win.cards ?? []) === "NO";
  if (s.renderer === "show") return c.outcome === "YES"; // the chain holds when the card goes the called way
  return fnv(`${c.id}:${c.watchAt}:bust`) % 1000 >= 220;
}

export const rides = {
  get: (sid: string) => rideRt.get(sid)?.r,
  subscribe(sid: string, cb: (r: Ride) => void) { const rt = rideRt.get(sid); if (!rt) return () => {}; const off = rt.em.on(cb); cb(rt.r); return off; },
  addRider(sid: string, sol: number) { const rt = rideRt.get(sid); if (!rt || rt.r.phase !== "boarding") return false; rt.r = { ...rt.r, survivePool: rt.r.survivePool + sol, riders: rt.r.riders + 1, nextStep: rideStep(rt.r.survivePool + sol, rt.r.bustPool) }; rt.em.emit(rt.r); return true; },
  removeRider(sid: string, sol: number) { const rt = rideRt.get(sid); if (!rt) return; const sv = Math.max(0.1, rt.r.survivePool - sol); rt.r = { ...rt.r, survivePool: sv, riders: Math.max(0, rt.r.riders - 1), nextStep: rideStep(sv, rt.r.bustPool) }; rt.em.emit(rt.r); },
  settle(c: LiveCall) {
    const rt = rideRt.get(c.streamId); if (!rt || rt.r.phase === "bust") return;
    const ok = rungSurvived(c);
    const step = ok ? rideStep(rt.r.survivePool, rt.r.bustPool) : 0;
    const rung = { rung: rt.r.rung, step, survived: ok, callId: c.id };
    rt.r = ok ? { ...rt.r, index: rt.r.index * step, rung: rt.r.rung + 1, history: [...rt.r.history, rung].slice(-12), phase: "verdict" } : { ...rt.r, history: [...rt.r.history, rung].slice(-12), phase: "bust" };
    rt.em.emit(rt.r); rideHooks.emit({ ride: rt.r, survived: ok, step });
  },
  open(c: LiveCall) {
    const rt = rideRt.get(c.streamId); if (!rt) return;
    if (rt.r.phase === "bust") { rt.r = freshRide(streamOf(c.streamId), c.id); }
    else {
      // survivors carry their grown balance into the next rung; new callers and a fresh Sentinel seed join
      const sv = rt.r.survivePool * 0.9 + 4 + Math.random() * 4, bs = 3 + Math.random() * 5;
      rt.r = { ...rt.r, survivePool: sv, bustPool: bs, nextStep: rideStep(sv, bs), phase: "boarding", callId: c.id };
    }
    rt.em.emit(rt.r);
  },
};

/* ---------------- chat ---------------- */
setInterval(() => {
  for (const em of chatEm.values()) {
    if (!em.size || Math.random() < 0.35) continue;
    const r = Math.random();
    const who = chatNames[Math.floor(Math.random() * chatNames.length)];
    if (r < 0.22) em.emit({ id: uid(), who, text: "", kind: "call", side: Math.random() > 0.5 ? "YES" : "NO", amount: [10, 25, 50, 100, 250][Math.floor(Math.random() * 5)] * 10 });
    else em.emit({ id: uid(), who, text: chatLines[Math.floor(Math.random() * chatLines.length)], kind: "msg" });
  }
}, 900);

export const engine = {
  current: (sid: string) => calls.get(sid)!,
  byId: (id: string) => byId.get(id),
  all: () => [...calls.values()],
  subscribe(sid: string, cb: (c: LiveCall) => void) {
    if (!callEm.has(sid)) callEm.set(sid, new Emitter());
    const off = callEm.get(sid)!.on(cb); const c = calls.get(sid); if (c) cb(c); return off;
  },
  subscribeChat(sid: string, cb: (m: ChatMsg) => void) {
    if (!chatEm.has(sid)) chatEm.set(sid, new Emitter());
    return chatEm.get(sid)!.on(cb);
  },
  pushChat(sid: string, m: ChatMsg) { chatEm.get(sid)?.emit(m); },
  /** Creator streams only: registers a stream (once) and opens its first call. No house channel is simulated. */
  addStream(s: Stream): LiveCall {
    if (!streams.includes(s)) streams.push(s);
    const c = newCall(s);
    calls.set(s.id, c); byId.set(c.id, c);
    return c;
  },
  /** Drops a stream added by addStream and everything the engine holds for it. */
  removeStream(sid: string) {
    const c = calls.get(sid);
    if (c) { byId.delete(c.id); windows.delete(c.id); }
    calls.delete(sid); qIdx.delete(sid); pendingQ.delete(sid); onAirQ.delete(sid);
    const i = streams.findIndex((s) => s.id === sid);
    if (i >= 0) streams.splice(i, 1);
  },
  /**
   * The creator's question goes on air at once: the current call shows it from now on, whatever its phase (a creator
   * stream's outcome comes from the moment in the window, not from the words). Between calls (the verdict is up) the
   * next call opens with it.
   */
  putOnAir(sid: string, text: string) {
    onAirQ.set(sid, text);
    const c = calls.get(sid);
    if (c && c.status !== "resolved" && c.status !== "resolving") emit({ ...c, question: text });
    else pendingQ.set(sid, text);
  },
  addFlow(sid: string, side: Side, amt: number) { const c = calls.get(sid); if (c && c.status === "open") emit(side === "YES" ? { ...c, yesPool: c.yesPool + amt } : { ...c, noPool: c.noPool + amt }); },
};
