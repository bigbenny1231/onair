/**
 * Live engine: simulates every stream's rolling sequence of short calls, pool flow, resolution
 * (frame-hash → AI verdict → resolver panel) and chat. In production this is replaced by the
 * room websocket + on-chain account subscriptions.
 */
import { chatLines, chatNames, questions, streams } from "../fixtures";
import type { LiveCall, Side } from "../types";
import type { ChatMsg } from "../services/contracts";
import { Emitter, uid } from "./util";

/** Demo params work before or after the hash route: `/?call=12#/live/x` or `/#/live/x?call=12`. */
const qp = (() => {
  if (typeof location === "undefined") return new URLSearchParams();
  const p = new URLSearchParams(location.search); const h = location.hash.split("?")[1];
  if (h) new URLSearchParams(h).forEach((v, k) => p.set(k, v));
  return p;
})();
/** Call length. Demo default 30s (product supports 30s–5m). `?call=12` shortens it for recordings. */
export const CALL_MS = (Number(qp.get("call")) || 30) * 1000;
/** `?win=1` makes every call you hold resolve your way (for scripted demos). */
const FORCE_WIN = qp.get("win") === "1";
const LOCK_MS = 1200, RESOLVE_MS = 2600, SHOW_MS = 4200;

let seq = 48213;
const callEm = new Map<string, Emitter<LiveCall>>();
const chatEm = new Map<string, Emitter<ChatMsg>>();
const calls = new Map<string, LiveCall>();
const qIdx = new Map<string, number>();
/** callId → side the user holds (so the engine can bias outcomes toward a satisfying demo) */
export const userHeld = new Map<string, Side>();
export const resolveHooks = new Emitter<LiveCall>();

function newCall(streamId: string, offset = 0): LiveCall {
  const qs = questions[streamId] ?? ["What happens next?"];
  const i = (qIdx.get(streamId) ?? Math.floor(Math.random() * qs.length)) % qs.length;
  qIdx.set(streamId, i + 1);
  const now = Date.now();
  const yes = 20 + Math.random() * 30, no = 20 + Math.random() * 30;
  const prev = calls.get(streamId);
  const history: Side[] = prev ? [...prev.history.slice(-9), prev.outcome ?? "NO"] : Array.from({ length: 10 }, () => (Math.random() > 0.5 ? "YES" : "NO"));
  return { id: `#${seq++}`, streamId, question: qs[i], opensAt: now - offset, closesAt: now - offset + CALL_MS, yesPool: yes, noPool: no, status: "open", history };
}

for (const s of streams) calls.set(s.id, newCall(s.id, Math.random() * CALL_MS * 0.6));
// make the flagship streams start with comfortable time on the clock
for (const id of ["fruit-machine", "pulse-main", "night-run"]) calls.set(id, newCall(id, 2000));

function emit(c: LiveCall) { calls.set(c.streamId, c); callEm.get(c.streamId)?.emit(c); }

function tick() {
  const now = Date.now();
  for (const c of calls.values()) {
    if (c.status === "open") {
      if (now >= c.closesAt) { emit({ ...c, status: "closed" }); continue; }
      // order flow: random, slightly mean-reverting, heavier when the stream is watched
      const w = (callEm.get(c.streamId)?.size ?? 0) > 0 ? 1 : 0.3;
      const tilt = c.yesPool / (c.yesPool + c.noPool);
      const y = Math.random() * 1.6 * w * (tilt < 0.7 ? 1 : 0.5), n = Math.random() * 1.6 * w * (tilt > 0.3 ? 1 : 0.5);
      emit({ ...c, yesPool: c.yesPool + y, noPool: c.noPool + n });
    } else if (c.status === "closed" && now >= c.closesAt + LOCK_MS) emit({ ...c, status: "resolving" });
    else if (c.status === "resolving" && now >= c.closesAt + LOCK_MS + RESOLVE_MS) {
      const held = userHeld.get(c.id);
      const pYes = c.yesPool / (c.yesPool + c.noPool);
      let outcome: Side = Math.random() < pYes ? "YES" : "NO";
      if (held && (FORCE_WIN || Math.random() < 0.7)) outcome = held; // demo: tilt toward a satisfying first experience
      const r = { ...c, status: "resolved" as const, outcome };
      emit(r); resolveHooks.emit(r);
    } else if (c.status === "resolved" && now >= c.closesAt + LOCK_MS + RESOLVE_MS + SHOW_MS) emit(newCall(c.streamId));
  }
}
setInterval(tick, 400);

// chat
setInterval(() => {
  for (const [sid, em] of chatEm) {
    if (!em.size || Math.random() < 0.35) continue;
    const r = Math.random();
    const who = chatNames[Math.floor(Math.random() * chatNames.length)];
    if (r < 0.22) em.emit({ id: uid(), who, text: "", kind: "call", side: Math.random() > 0.5 ? "YES" : "NO", amount: [10, 25, 50, 100, 250][Math.floor(Math.random() * 5)] * 10 });
    else em.emit({ id: uid(), who, text: chatLines[Math.floor(Math.random() * chatLines.length)], kind: "msg" });
    void sid;
  }
}, 900);

export const engine = {
  current: (sid: string) => calls.get(sid)!,
  subscribe(sid: string, cb: (c: LiveCall) => void) {
    if (!callEm.has(sid)) callEm.set(sid, new Emitter());
    const off = callEm.get(sid)!.on(cb); cb(calls.get(sid)!); return off;
  },
  subscribeChat(sid: string, cb: (m: ChatMsg) => void) {
    if (!chatEm.has(sid)) chatEm.set(sid, new Emitter());
    return chatEm.get(sid)!.on(cb);
  },
  pushChat(sid: string, m: ChatMsg) { chatEm.get(sid)?.emit(m); },
  addFlow(sid: string, side: Side, amt: number) { const c = calls.get(sid); if (c && c.status === "open") emit(side === "YES" ? { ...c, yesPool: c.yesPool + amt } : { ...c, noPool: c.noPool + amt }); },
};
