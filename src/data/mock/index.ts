import { coins, creators, perps, segmentMarkets, streams, vaults } from "../fixtures";
import type { Mode, Position, Proof, Side } from "../types";
import type { Services } from "../services/contracts";
import { engine, resolveHooks, userHeld } from "./engine";
import { ledger } from "./ledger";
import { Emitter, latency, sig, sleep, uid } from "./util";

/** points are the Play-mode unit: 1 SOL-equivalent = 100 pts */
export const toUnit = (sol: number, mode: Mode) => (mode === "play" ? sol * 100 : sol);
export const fromUnit = (v: number, mode: Mode) => (mode === "play" ? v / 100 : v);

// ---------- calls: settle user positions on resolution ----------
resolveHooks.on((c) => {
  for (const p of ledger.get().positions) {
    if (p.kind !== "call" || p.callId !== c.id || p.status !== "open") continue;
    const won = p.side === c.outcome;
    const total = c.yesPool + c.noPool, sidePool = p.side === "YES" ? c.yesPool : c.noPool;
    const mult = Math.max(1.05, (total * 0.98) / sidePool);
    const payout = won ? +(p.size * mult).toFixed(p.mode === "play" ? 0 : 4) : 0;
    ledger.update(p.id, { status: won ? "won" : "lost", payout });
    if (won) ledger.credit(p.mode, payout, payout - p.size); else ledger.credit(p.mode, 0, -p.size);
  }
});

// ---------- perps: live marks ----------
const marks = new Map(perps.map((p) => [p.sym, p.mark]));
const markEm = new Map<string, Emitter<{ time: number; value: number }>>();
setInterval(() => {
  const t = Math.floor(Date.now() / 1000);
  for (const p of perps) {
    const v = Math.min(97, Math.max(3, (marks.get(p.sym) ?? 50) + (Math.random() - 0.5) * 0.5));
    marks.set(p.sym, +v.toFixed(2));
    markEm.get(p.sym)?.emit({ time: t, value: +v.toFixed(2) });
  }
}, 1000);
export const markOf = (sym: string) => marks.get(sym) ?? 50;

// ---------- coins: bonding curve ----------
const supply = new Map(coins.map((c) => [c.sym, c.supply]));
export const curvePrice = (s: number) => 1e-8 * Math.pow(Math.max(1, s), 1.6); // SOL per token, s in millions

export const services: Services = {
  streams: {
    list: async () => { await latency(); return streams; },
    get: async (id) => { await sleep(120); return streams.find((s) => s.id === id); },
    creator: (id) => creators.find((c) => c.id === id),
    segmentMarkets: async (sid) => { await latency(); return segmentMarkets.filter((m) => !sid || m.streamId === sid); },
    subscribeCall: (sid, cb) => engine.subscribe(sid, cb),
    subscribeChat: (sid, cb) => engine.subscribeChat(sid, cb),
    sendChat: (sid, text) => engine.pushChat(sid, { id: uid(), who: "you", text, kind: "msg" }),
  },
  calls: {
    async place({ callId, streamId, side, amount, mode }) {
      ledger.debit(mode, amount);
      const position: Position = { id: uid(), kind: "call", label: engine.current(streamId).question, side, size: amount, entry: 0, status: "pending", mode, at: Date.now(), callId, streamId };
      ledger.add(position);
      await latency();
      const tx = sig();
      ledger.update(position.id, { status: "open", tx });
      userHeld.set(callId, side);
      engine.addFlow(streamId, side, fromUnit(amount, mode));
      engine.pushChat(streamId, { id: uid(), who: "you", text: "", kind: "call", side, amount: mode === "play" ? amount : amount * 100 });
      return { ok: true, tx, at: Date.now(), position: { ...position, status: "open", tx } };
    },
  },
  perps: {
    list: async () => { await latency(); return perps.map((p) => ({ ...p, mark: markOf(p.sym) })); },
    subscribeMark: (sym, cb) => { if (!markEm.has(sym)) markEm.set(sym, new Emitter()); return markEm.get(sym)!.on(cb); },
    async open({ sym, side, collateral, lev, mode }) {
      ledger.debit(mode, collateral);
      const position: Position = { id: uid(), kind: "perp", label: sym, sym, side, size: collateral, lev, entry: markOf(sym), status: "pending", mode, at: Date.now() };
      ledger.add(position); await latency(); const tx = sig(); ledger.update(position.id, { status: "open", tx });
      return { ok: true, tx, at: Date.now(), position };
    },
    async close(id) {
      const p = ledger.get().positions.find((x) => x.id === id)!;
      const dir = p.side === "LONG" ? 1 : -1;
      const pnl = +((dir * (markOf(p.sym!) - p.entry) / p.entry) * p.size * (p.lev ?? 1)).toFixed(p.mode === "play" ? 0 : 4);
      await latency(); ledger.update(id, { status: "closed", payout: p.size + pnl }); ledger.credit(p.mode, Math.max(0, p.size + pnl), pnl);
      return { pnl };
    },
  },
  coins: {
    list: async () => { await latency(); return coins.map((c) => ({ ...c, supply: supply.get(c.sym)! })); },
    price: (sym) => curvePrice(supply.get(sym) ?? 1),
    quote(sym, sol) {
      const s0 = supply.get(sym) ?? 1; let s = s0, left = sol;
      const step = 0.05; // million tokens
      while (left > 0 && s < 800) { const cost = curvePrice(s) * step * 1e6; if (cost > left) { s += (left / cost) * step; left = 0; } else { left -= cost; s += step; } }
      const tokens = (s - s0) * 1e6; const p0 = curvePrice(s0), p1 = curvePrice(s);
      return { tokens, avg: tokens ? sol / tokens : p0, impact: ((p1 - p0) / p0) * 100, after: s };
    },
    async buy({ sym, sol, mode }) {
      const q = this.quote(sym, sol);
      ledger.debit(mode, mode === "play" ? sol * 100 : sol);
      const position: Position = { id: uid(), kind: "coin", label: `$${sym}`, sym, size: Math.round(q.tokens), entry: q.avg, status: "pending", mode, at: Date.now() };
      ledger.add(position); await latency(); const tx = sig(); supply.set(sym, q.after); ledger.update(position.id, { status: "open", tx });
      return { ok: true, tx, at: Date.now(), position };
    },
  },
  vaults: {
    list: async () => { await latency(); return vaults; },
    async deposit({ id, amount, mode }) {
      ledger.debit(mode, amount);
      const position: Position = { id: uid(), kind: "coin", label: vaults.find((v) => v.id === id)!.name, size: amount, entry: 1, status: "open", mode, at: Date.now(), tx: sig() };
      await latency(); return { ok: true, tx: position.tx!, at: Date.now(), position };
    },
  },
  proof: {
    async get(callId) {
      await sleep(200);
      const all = [...streams.map((s) => engine.current(s.id))];
      const c = all.find((x) => x.id === callId) ?? all[0];
      const s = streams.find((x) => x.id === c.streamId)!;
      const outcome: Side = c.outcome ?? (c.yesPool > c.noPool ? "YES" : "NO");
      const done = c.status === "resolved";
      const proof: Proof = {
        callId: c.id, question: c.question, outcome, confidence: 97.4,
        steps: [
          { key: "hash", label: "Frames committed", detail: "Hash every 2s to Solana", state: "done" },
          { key: "close", label: "Call closed", detail: "Final frame locked", state: c.status === "open" ? "active" : "done" },
          { key: "ai", label: "AI verdict", detail: "97.4% confidence", state: done || c.status === "resolving" ? "done" : "todo" },
          { key: "panel", label: "Resolver panel", detail: "5 of 5 agree", state: done ? "done" : c.status === "resolving" ? "active" : "todo" },
          { key: "dispute", label: "Dispute window", detail: "10 min, bond-backed", state: done ? "active" : "todo" },
          { key: "paid", label: "Paid out", detail: "Instant to winners", state: done ? "done" : "todo" },
        ],
        frames: Array.from({ length: 6 }, () => sig(10)), resolvers: [
          { name: "resolver.atlas", vote: outcome, stake: 420 }, { name: "resolver.kiln", vote: outcome, stake: 310 }, { name: "resolver.moss", vote: outcome, stake: 288 }, { name: "resolver.vanta", vote: outcome, stake: 250 }, { name: "resolver.juno", vote: outcome, stake: 199 },
        ],
        disputeEndsAt: Date.now() + 9.5 * 60e3, slot: 318443141 + Math.floor(Math.random() * 1000), sig: sig(),
      };
      void s; return proof;
    },
  },
  wallet: {
    get: () => ledger.get(),
    subscribe: (cb) => ledger.subscribe(cb),
    async *checkEligibility() {
      const steps = ["Region: outside restricted jurisdictions", "Age 18+ confirmed", "Wallet screening passed", "Eligibility pass issued (non-transferable)"];
      for (const step of steps) { await sleep(650); yield { step, ok: true }; }
      ledger.setEligible(true); return true;
    },
  },
};
