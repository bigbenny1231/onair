/**
 * In-memory implementation of every service contract. Same contracts as src/data/solana; the money math lives in
 * ../math so both layers agree to the unit.
 */
import { coins, creators, perps, segmentMarkets, streams, vaults } from "../fixtures";
import type { Dispute, Position, Proof, ProofStep, Resolver, ShowPack, Side, VaultLogEntry } from "../types";
import type { HostCall, Services, StudioState } from "../services/contracts";
import { curvePrice, disputeBond, fromUnit, GRADUATION_M, knockedOut, OPEN_FEE, payoutMultiplier, perpPnl, perpQuote, sha256Hex, toUnit, winPayout } from "../math";
import { engine, resolveHooks, rides, rideHooks, streamOf } from "./engine";
import { getBundle, houseFeed, verifyBundle } from "./house";
import { ledger } from "./ledger";
import { Emitter, latency, sig, sleep, uid } from "./util";
import { copy } from "../source";

const round = (v: number, mode: "play" | "real") => +v.toFixed(mode === "play" ? 0 : 4);

// ---------- calls: settle user positions on resolution ----------
resolveHooks.on((c) => {
  for (const p of ledger.get().positions) {
    if (p.kind !== "call" || p.callId !== c.id || p.status !== "open") continue;
    if (c.voided || !c.outcome) { ledger.update(p.id, { status: "closed", payout: p.size }); ledger.credit(p.mode, p.size, 0); continue; }
    const won = p.side === c.outcome;
    const payout = won ? round(winPayout(p.size, c.yesPool, c.noPool, p.side as Side), p.mode) : 0;
    ledger.update(p.id, { status: won ? "won" : "lost", payout });
    if (won) ledger.credit(p.mode, payout, payout - p.size); else ledger.credit(p.mode, 0, -p.size);
  }
});

// ---------- rides: a bust zeroes every open rider ----------
rideHooks.on(({ ride, survived }) => {
  if (survived) return;
  for (const p of ledger.get().positions) {
    if (p.kind !== "ride" || p.rideId !== ride.id || p.status !== "open") continue;
    ledger.update(p.id, { status: "lost", payout: 0, rungs: ride.rung - (p.rung ?? 1), callId: ride.history[ride.history.length - 1]?.callId });
    ledger.credit(p.mode, 0, -p.size);
  }
});

// ---------- perps: live marks, knock-outs ----------
const marks = new Map(perps.map((p) => [p.sym, p.mark]));
const markEm = new Map<string, Emitter<{ time: number; value: number }>>();
const perpOf = (sym: string) => perps.find((p) => p.sym === sym)!;
setInterval(() => {
  const t = Math.floor(Date.now() / 1000);
  for (const p of perps) {
    const v = Math.min(97, Math.max(3, (marks.get(p.sym) ?? 50) + (Math.random() - 0.5) * 0.5));
    marks.set(p.sym, +v.toFixed(2));
    markEm.get(p.sym)?.emit({ time: t, value: +v.toFixed(2) });
  }
  for (const pos of ledger.get().positions) {
    if (pos.kind !== "perp" || pos.status !== "open" || pos.knockOut == null) continue;
    if (knockedOut(pos.side as "LONG" | "SHORT", marks.get(pos.sym!) ?? 50, pos.knockOut)) { ledger.update(pos.id, { status: "lost", payout: 0 }); ledger.credit(pos.mode, 0, -pos.size); }
  }
}, 1000);
const markOf = (sym: string) => marks.get(sym) ?? 50;

// ---------- coins: curve supply ----------
const supply = new Map(coins.map((c) => [c.sym, c.supply]));
const MAX = new Map(coins.map((c) => [c.sym, c.maxSupply || GRADUATION_M]));

// ---------- markets: a constant-product stand-in for pm-AMM (yes/no reserves) ----------
const mkt = new Map(segmentMarkets.map((m) => [m.id, { ...m, yesR: 1000 * (100 - m.yes) / 50, noR: 1000 * m.yes / 50 }]));
const yesPrice = (r: { yesR: number; noR: number }) => (r.noR / (r.yesR + r.noR)) * 100;

// ---------- vault log feed ----------
const vlog: VaultLogEntry[] = vaults.flatMap((v) => v.log.map(([agent, text], i) => ({ id: uid(), vault: v.id, agent, text, signed: v.quorum, tx: sig(), at: Date.now() - (i + 1) * 9e5 })));
const vlogEm = new Emitter<VaultLogEntry>();
const VLINES: [string, string][] = [
  ["sentinel", "seeded both sides of the next Botball call"], ["sentinel", "seeded rung {n} of the Botball ride"], ["oracle", "added liquidity to 'Claude wins this game'"],
  ["tempo", "reserved max gain on a new BOTS-SWEEP long"], ["tempo", "hedged {n}0 units on CLAUDE-MATCH"], ["herald", "deepened the MARROW pool"], ["oracle", "routed fees from 'Blue wins the set'"],
];
setInterval(() => {
  const [vid, t] = VLINES[Math.floor(Math.random() * VLINES.length)]; const v = vaults.find((x) => x.id === vid)!;
  const e: VaultLogEntry = { id: uid(), vault: vid, agent: `agent-${1 + Math.floor(Math.random() * v.agents)}`, text: t.replace("{n}", String(2 + Math.floor(Math.random() * 7))), signed: v.quorum, tx: sig(), at: Date.now() };
  vlog.unshift(e); vlog.length = Math.min(vlog.length, 60); vlogEm.emit(e);
}, 7000);

// ---------- resolvers + disputes ----------
const resolverList: Resolver[] = [
  ...["atlas", "kiln", "moss", "vanta", "juno"].map((n, i) => ({ name: `house.resolver.${n}`, tier: "Gold" as const, stake: 420 - i * 40, accuracy: 99.2 - i * 0.3, votes: 1880 - i * 210, house: true, status: (i < 2 ? "panel" : "active") as Resolver["status"] })),
  { name: "drift_owl", tier: "Silver", stake: 160, accuracy: 97.9, votes: 411, status: "active" }, { name: "quartzfox", tier: "Gold", stake: 310, accuracy: 98.8, votes: 902, status: "active" },
  { name: "grainfield", tier: "Silver", stake: 100, accuracy: 96.4, votes: 133, status: "cooldown" },
];
const disputeList: Dispute[] = [
  { id: "d1", callId: "#48190", question: "Does the chain break on the next card?", bond: 5, opener: "hexapod_jo", status: "rejected", endsAt: Date.now() - 6e5, votes: { uphold: 2, reject: 9 }, panel: 11 },
  { id: "d2", callId: "#48177", question: "Chef Oro plates first this round?", bond: 6.2, opener: "neonmilo", status: "open", endsAt: Date.now() + 7.5 * 6e4, votes: { uphold: 3, reject: 4 }, panel: 11 },
];
const resEm = new Emitter<void>();
let yourStake = 0;

// ---------- studio + shows ----------
const marrow = creators.find((c) => c.id === "nova")!;
let studio: StudioState = {
  live: true, ingestUrl: "rtmps://ingest.onair.local/live", bond: marrow.bond, exposure: marrow.exposure, exposureCap: marrow.exposureCap, fees30d: { calls: 3.1, markets: 1.4, coin: 0.9 },
  source: "sample", registered: true, ingest: { kind: "sample", proof: "sample" }, bridgeStatus: { state: "no-key", via: "sample" }, withdrawable: 0, disputesOpen: 0,
};
const hostCalls: Record<number, HostCall> = {};
const studioEm = new Emitter<void>();
const setStudio = (p: Partial<StudioState>) => { studio = { ...studio, ...p }; studioEm.emit(); };
let pack: ShowPack | undefined;
const showEm = new Emitter<void>();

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
    multiplier: (c, side) => payoutMultiplier(c.yesPool, c.noPool, side, 0),
    async place({ callId, streamId, side, amount, mode }) {
      const c = engine.current(streamId);
      if (!c || c.id !== callId || c.status !== "open" || Date.now() >= c.lockAt) throw new Error("This call is locked");
      ledger.debit(mode, amount);
      const position: Position = { id: uid(), kind: "call", label: c.question, side, size: amount, entry: 0, status: "pending", mode, at: Date.now(), callId, streamId };
      ledger.add(position);
      await latency();
      const tx = sig();
      ledger.update(position.id, { status: "open", tx });
      engine.addFlow(streamId, side, fromUnit(amount, mode));
      engine.pushChat(streamId, { id: uid(), who: "you", text: "", kind: "call", side, amount: mode === "play" ? amount : amount * 100 });
      return { ok: true, tx, at: Date.now(), position: { ...position, status: "open", tx } };
    },
  },
  rides: {
    streams: () => streams.filter((s) => s.bust).map((s) => s.id),
    subscribe: (sid, cb) => rides.subscribe(sid, cb),
    current: (sid) => rides.get(sid),
    async join({ streamId, amount, mode }) {
      const r = rides.get(streamId);
      if (!r || r.phase !== "boarding") throw new Error("Boards at the next rung's open phase");
      ledger.debit(mode, amount);
      const position: Position = { id: uid(), kind: "ride", label: r.question, side: "NO", size: amount, entry: r.index, rung: r.rung, rideId: r.id, status: "pending", mode, at: Date.now(), streamId };
      ledger.add(position); await latency(); const tx = sig();
      rides.addRider(streamId, fromUnit(amount, mode)); ledger.update(position.id, { status: "open", tx });
      return { ok: true, tx, at: Date.now(), position: { ...position, status: "open", tx } };
    },
    async cashOut(id) {
      const p = ledger.get().positions.find((x) => x.id === id);
      if (!p || p.status !== "open") throw new Error("Nothing to cash out");
      const r = rides.get(p.streamId!);
      if (!r || r.id !== p.rideId || r.phase !== "boarding") throw new Error("Cash out between rungs, while calls are open");
      await latency();
      const index = r.index / p.entry; const payout = round(p.size * index, p.mode); const rungs = r.rung - (p.rung ?? 1);
      rides.removeRider(p.streamId!, fromUnit(payout, p.mode));
      ledger.update(id, { status: "won", payout, rungs, callId: r.history[r.history.length - 1]?.callId }); ledger.credit(p.mode, payout, payout - p.size);
      return { payout, rungs, index };
    },
  },
  markets: {
    list: async (sid) => { await latency(); return [...mkt.values()].filter((m) => !sid || m.streamId === sid).map((m) => ({ ...m, yes: Math.round(yesPrice(m)) })); },
    quote({ id, side, amount }) {
      const m = mkt.get(id)!; const sol = amount; const k = m.yesR * m.noR;
      // buy `side` with `sol`: add to both reserves, take shares of the side out (complete-set mint + swap)
      const [a, b] = side === "YES" ? [m.yesR + sol, m.noR + sol] : [m.noR + sol, m.yesR + sol];
      const keep = k / b; const shares = a - keep;
      const after = side === "YES" ? (b / (keep + b)) * 100 : (keep / (keep + b)) * 100;
      return { shares, avg: sol / Math.max(1e-9, shares), after };
    },
    async buy({ id, side, amount, mode }) {
      const m = mkt.get(id)!; const sol = fromUnit(amount, mode);
      const q = this.quote({ id, side, amount: sol });
      ledger.debit(mode, amount);
      const position: Position = { id: uid(), kind: "market", label: m.question, side, size: amount, entry: q.avg * 100, shares: q.shares, marketId: id, streamId: m.streamId, status: "pending", mode, at: Date.now() };
      ledger.add(position); await latency();
      if (side === "YES") { m.noR += sol; m.yesR = m.yesR + sol - q.shares; } else { m.yesR += sol; m.noR = m.noR + sol - q.shares; }
      const tx = sig(); ledger.update(position.id, { status: "open", tx });
      return { ok: true, tx, at: Date.now(), position: { ...position, status: "open", tx } };
    },
    async sell(id) {
      const p = ledger.get().positions.find((x) => x.id === id)!; const m = mkt.get(p.marketId!)!;
      const sh = p.shares ?? 0;
      // sell shares: add them to their side's reserve, swap for the other side and redeem complete sets
      const k = m.yesR * m.noR;
      const [own, other] = p.side === "YES" ? [m.yesR + sh, m.noR] : [m.noR + sh, m.yesR];
      const sets = (own + other - Math.sqrt((own - other) ** 2 + 4 * (other * own - k) + 4 * 0)) / 2;
      const solOut = Math.max(0, Math.min(sh, sets));
      if (p.side === "YES") { m.yesR = own - solOut; m.noR = other - solOut; } else { m.noR = own - solOut; m.yesR = other - solOut; }
      await latency(); const proceeds = round(toUnit(solOut, p.mode), p.mode);
      ledger.update(id, { status: "closed", payout: proceeds }); ledger.credit(p.mode, proceeds, proceeds - p.size);
      return { proceeds };
    },
    async refund({ id, mode }) {
      // Demo markets do not void; a refund pays 0.5 per share held, as on chain.
      const held = ledger.get().positions.filter((x) => x.kind === "market" && x.marketId === id && x.mode === mode && x.status === "open");
      if (!held.length) throw new Error("No shares of this market to refund");
      await latency();
      let refunded = 0;
      for (const p of held) { const out = round(toUnit((p.shares ?? 0) * 0.5, p.mode), p.mode); refunded += out; ledger.update(p.id, { status: "closed", payout: out }); ledger.credit(p.mode, out, out - p.size); }
      return { refunded: round(refunded, mode), tx: sig() };
    },
  },
  perps: {
    list: async () => { await latency(); return perps.map((p) => ({ ...p, mark: markOf(p.sym) })); },
    mark: markOf,
    subscribeMark: (sym, cb) => { if (!markEm.has(sym)) markEm.set(sym, new Emitter()); return markEm.get(sym)!.on(cb); },
    quote: ({ sym, side, collateral, lev }) => { const p = perpOf(sym); return perpQuote({ yesMark: markOf(sym), side, collateral, lev, moment: p.moment, borrowPerHour: p.borrowPerHour }); },
    async open({ sym, side, collateral, lev, mode }) {
      const p = perpOf(sym); const entry = markOf(sym);
      const q = perpQuote({ yesMark: entry, side, collateral, lev, moment: p.moment, borrowPerHour: p.borrowPerHour });
      const fee = q.notional * OPEN_FEE;
      ledger.debit(mode, collateral + fee);
      const position: Position = { id: uid(), kind: "perp", label: sym, sym, side, size: collateral, lev: q.lev, entry, knockOut: q.knockOut, maxGain: q.maxGain, status: "pending", mode, at: Date.now() };
      ledger.add(position); await latency(); const tx = sig(); ledger.update(position.id, { status: "open", tx });
      return { ok: true, tx, at: Date.now(), position: { ...position, status: "open", tx } };
    },
    pnl(pos, mark) { const p = perpOf(pos.sym!); return perpPnl({ side: pos.side as "LONG" | "SHORT", entryYes: pos.entry, markYes: mark ?? markOf(pos.sym!), collateral: pos.size, lev: pos.lev ?? 1, moment: p.moment }); },
    async close(id) {
      const pos = ledger.get().positions.find((x) => x.id === id)!;
      const hours = (Date.now() - pos.at) / 36e5; const p = perpOf(pos.sym!);
      const borrow = pos.size * (pos.lev ?? 1) * p.borrowPerHour * hours;
      const pnl = round(this.pnl(pos) - borrow, pos.mode);
      await latency(); const out = Math.max(0, pos.size + pnl);
      ledger.update(id, { status: "closed", payout: out }); ledger.credit(pos.mode, out, pnl);
      return { pnl };
    },
  },
  coins: {
    list: async () => { await latency(); return coins.map((c) => ({ ...c, supply: supply.get(c.sym)! })); },
    price: (sym) => curvePrice(supply.get(sym) ?? 1),
    curvePrice,
    quote(sym, sol) {
      const s0 = supply.get(sym) ?? 1; const max = MAX.get(sym) ?? GRADUATION_M; let s = s0, left = sol;
      const step = 0.01; // million tokens
      while (left > 0 && s < max) { const cost = curvePrice(s) * step * 1e6; if (cost > left) { s += (left / cost) * step; left = 0; } else { left -= cost; s += step; } }
      const tokens = (s - s0) * 1e6; const p0 = curvePrice(s0), p1 = curvePrice(s);
      return { tokens, avg: tokens ? (sol - left) / tokens : p0, impact: ((p1 - p0) / p0) * 100, after: s };
    },
    sellQuote(sym, tokens) {
      const s0 = supply.get(sym) ?? 1; let s = s0, left = tokens / 1e6, sol = 0; const step = 0.01;
      while (left > 1e-12 && s > 0) { const d = Math.min(step, left, s); sol += curvePrice(s - d / 2) * d * 1e6; s -= d; left -= d; }
      const p0 = curvePrice(s0), p1 = curvePrice(s);
      return { sol, avg: tokens ? sol / tokens : p0, impact: ((p1 - p0) / p0) * 100, after: s };
    },
    held: (sym, mode) => ledger.get().positions.filter((p) => p.kind === "coin" && p.sym === sym && p.mode === mode && p.status === "open").reduce((a, p) => a + p.size, 0),
    async buy({ sym, sol, mode }) {
      const q = this.quote(sym, sol);
      ledger.debit(mode, toUnit(sol, mode));
      const position: Position = { id: uid(), kind: "coin", label: `$${sym}`, sym, size: Math.round(q.tokens), entry: q.avg, status: "pending", mode, at: Date.now() };
      ledger.add(position); await latency(); const tx = sig(); supply.set(sym, q.after); ledger.update(position.id, { status: "open", tx });
      return { ok: true, tx, at: Date.now(), position: { ...position, status: "open", tx } };
    },
    async sell({ sym, tokens, mode }) {
      const have = this.held(sym, mode);
      const amt = Math.min(tokens, have); if (amt <= 0) throw new Error(`No $${sym} to sell`);
      const q = this.sellQuote(sym, amt);
      await latency();
      let left = amt; let cost = 0;
      for (const p of ledger.get().positions.filter((x) => x.kind === "coin" && x.sym === sym && x.mode === mode && x.status === "open").reverse()) {
        if (left <= 0) break; const take = Math.min(p.size, left); left -= take; cost += take * p.entry;
        ledger.update(p.id, take >= p.size ? { size: 0, status: "closed" } : { size: p.size - take });
      }
      supply.set(sym, q.after); const out = round(toUnit(q.sol, mode), mode);
      ledger.credit(mode, out, out - toUnit(cost, mode));
      return { sol: q.sol, tx: sig() };
    },
  },
  vaults: {
    list: async () => { await latency(); return vaults; },
    async deposit({ id, amount, mode }) {
      ledger.debit(mode, amount);
      const position: Position = { id: uid(), kind: "vault", label: vaults.find((v) => v.id === id)!.name, size: amount, entry: 1, status: "open", mode, at: Date.now(), tx: sig() };
      await latency(); ledger.add(position); return { ok: true, tx: position.tx!, at: Date.now(), position };
    },
    subscribeLog: (cb) => vlogEm.on(cb),
    log: () => vlog,
  },
  proof: {
    async get(callId) {
      await sleep(200);
      const c = engine.byId(callId) ?? engine.all()[0];
      const s = streamOf(c.streamId);
      // Demo data too: until the sample call resolves there is no outcome, so the sheet says Pending and no sample votes show.
      const outcome: Side | undefined = c.outcome;
      const done = c.status === "resolved", watching = c.status === "watch", verdict = c.status === "resolving";
      const past = (k: string) => ({ open: 0, closed: 1, watch: 2, resolving: 3, resolved: 4 }[c.status] > ({ open: 0, lock: 1, watch: 2, verdict: 3 } as Record<string, number>)[k]);
      const st = (k: string, active: boolean): ProofStep["state"] => (past(k) ? "done" : active ? "active" : "todo");
      const bundle = getBundle(c.id);
      const grade = s.grade;
      const steps: ProofStep[] = grade === "R" ? [
        { key: "config", label: "House config posted", detail: "Code, sim build and coach prompts fingerprinted before air", state: "done" },
        { key: "seal", label: "Window sealed", detail: "Secret's fingerprint posted at open", state: "done" },
        { key: "lock", label: "Calls locked", detail: c.drandRound ? `drand round ${c.drandRound} fixed at lock` : "drand round fixed at lock", state: st("lock", c.status === "open") },
        { key: "watch", label: "Checkpoints signed", detail: "State hash every 2 s from the house runner", state: st("watch", watching) },
        { key: "reveal", label: "Secret revealed", detail: "House key signs the outcome", state: done ? "done" : verdict ? "active" : "todo" },
        { key: "paid", label: "Paid out", detail: "Verify replay any time; 10 min dispute window", state: done ? "done" : "todo" },
      ] : grade === "C" ? [
        { key: "commit", label: "Pack committed", detail: "Every answer salted and hashed before air", state: "done" },
        { key: "lock", label: "Calls locked", detail: "Pool splits hidden from host and contestant", state: st("lock", c.status === "open") },
        { key: "watch", label: "30-second window", detail: "The card plays out", state: st("watch", watching) },
        { key: "reveal", label: "Answer revealed", detail: "Answer and salt re-hashed by the program", state: done ? "done" : verdict ? "active" : "todo" },
        { key: "dispute", label: "Dispute window", detail: "10 min, bond-backed", state: done ? "active" : "todo" },
        { key: "paid", label: "Paid out", detail: "Instant to winners", state: done ? "done" : "todo" },
      ] : [
        { key: "hash", label: grade === "F" ? "Feed signed" : "Frames committed", detail: grade === "F" ? "Bridge signs each game event with the bonded key" : "Hash every 2 s to Solana", state: "done" },
        { key: "lock", label: "Call locked", detail: "Before the window starts", state: st("lock", c.status === "open") },
        { key: "ai", label: grade === "F" ? "Scoreboard check" : "AI verdict", detail: grade === "F" ? "One model cross-checks the feed" : "Two vision models agree", state: done || verdict ? "done" : watching ? "active" : "todo" },
        { key: "panel", label: "Resolver panel", detail: grade === "F" ? "Only if the feed and the check disagree" : "Drawn if the models disagree or fall under 90%", state: done ? "done" : verdict ? "active" : "todo" },
        { key: "dispute", label: "Dispute window", detail: "10 min, paid from slashed bonds", state: done ? "active" : "todo" },
        { key: "paid", label: "Paid out", detail: "Instant to winners", state: done ? "done" : "todo" },
      ];
      const proof: Proof = {
        callId: c.id, question: c.question, outcome, confidence: outcome ? (grade === "M" ? 97.4 : 100) : 0, grade, verdictIn: !!outcome,
        steps, frames: bundle?.checkpoints.slice(0, 6) ?? Array.from({ length: 6 }, () => sig(10)),
        resolvers: outcome ? resolverList.slice(0, 5).map((r) => ({ name: r.name, vote: outcome, stake: r.stake })) : [],
        feedSig: grade === "F" || grade === "R" ? sig() : undefined,
        root: { kind: s.kind === "house" ? "checkpoint" : "frame", hash: bundle?.stateHash ?? sig(64) },
        drandRound: c.drandRound, replayUrl: s.kind === "house" && done ? `replay/${c.id.replace("#", "")}.json` : undefined,
        disputeEndsAt: Date.now() + 9.5 * 60e3, slot: 318443141 + Math.floor(Math.random() * 1000), sig: sig(),
      };
      return proof;
    },
    /** Mock data has no frames on chain, so there is nothing to check: the UI shows "Sample proof". */
    verifyClip: async () => undefined,
  },
  resolvers: {
    list: async () => { await latency(); return resolverList.map((r) => ({ ...r })); },
    disputes: async () => { await latency(); return disputeList.map((d) => ({ ...d })); },
    subscribe: (cb) => resEm.on(cb),
    requirements: (mode) => ({ stake: mode === "play" ? 10000 : 100, tier: "Silver", yourTier: "Silver" }),
    async join({ stake, mode }) {
      if (stake < this.requirements(mode).stake) throw new Error("Stake below the minimum");
      ledger.debit(mode, stake); await latency(); yourStake += fromUnit(stake, mode);
      resolverList.push({ name: "you", tier: "Silver", stake: yourStake, accuracy: 100, votes: 0, you: true, status: "active" }); resEm.emit();
      return { tx: sig() };
    },
    disputeBond(callId) { const c = engine.byId(callId); return disputeBond(c ? c.yesPool + c.noPool : 0); },
    async openDispute({ callId, mode }) {
      const c = engine.byId(callId); const bond = this.disputeBond(callId);
      ledger.debit(mode, toUnit(bond, mode)); await latency();
      const d: Dispute = { id: uid(), callId, question: c?.question ?? "", bond, opener: "you", status: "open", endsAt: Date.now() + 10 * 6e4, votes: { uphold: 0, reject: 0 }, panel: 11 };
      disputeList.unshift(d); resEm.emit(); return d;
    },
    async vote({ disputeId, uphold }) {
      const d = disputeList.find((x) => x.id === disputeId); if (!d || d.status !== "open") throw new Error("Dispute closed");
      await latency(); d.votes = { uphold: d.votes.uphold + (uphold ? 1 : 0), reject: d.votes.reject + (uphold ? 0 : 1) }; resEm.emit();
      return { tx: sig() };
    },
  },
  studio: {
    state: () => studio,
    subscribe: (cb) => studioEm.on(cb),
    async goLive() { await latency(); const streamKey = `live_${sig(24)}`; setStudio({ live: true, streamKey }); return { ingestUrl: studio.ingestUrl, streamKey }; },
    async endLive() { await latency(); setStudio({ live: false }); },
    async connectGame({ game, key }) { await latency(); const k = key?.trim() || sig(44); setStudio({ bridge: { game, key: k, at: Date.now() }, feedKey: k, bridgeStatus: { state: "key-on-chain", via: "sample", game } }); return { key: k }; },
    async postBond({ amount, mode }) { ledger.debit(mode, amount); await latency(); const bond = studio.bond + fromUnit(amount, mode); setStudio({ bond, exposureCap: bond * 0.8 }); return { tx: sig() }; },
    async withdrawBond() { await latency(); throw new Error("Demo data: markets on your stream still count against this bond"); },
    async *launchCoin({ sym }) {
      for (const step of copy.launchSteps) { await sleep(700); yield { step, ok: true }; }
      setStudio({ coinLaunched: sym, screening: { status: "passed", checks: [{ id: "symbol_format", pass: true, detail: "sample check" }], sample: true } }); return { tx: sig() };
    },
  },
  shows: {
    async commitPack({ title, questions }) {
      const qs = await Promise.all(questions.map(async (q) => { const salt = sig(16); return { ...q, salt, hash: await sha256Hex(`${q.q}|${q.answer}|${salt}`) }; }));
      const root = await sha256Hex(qs.map((q) => q.hash).join(""));
      pack = { id: uid(), title, root, questions: qs, committedAt: Date.now() }; showEm.emit(); return pack;
    },
    pack: () => pack,
    async open(i) {
      if (!pack) throw new Error("Commit a pack first"); await latency();
      const callId = `#${49000 + i}`; const t = Date.now();
      hostCalls[i] = { callId, status: "open", yes: 0, no: 0, lockAt: t + 12_000, watchEndsAt: t + 42_000 }; showEm.emit();
      return { callId, hash: pack.questions[i].hash! };
    },
    async reveal(i) {
      if (!pack) throw new Error("Commit a pack first"); const q = pack.questions[i];
      const ok = (await sha256Hex(`${q.q}|${q.answer}|${q.salt}`)) === q.hash; await latency();
      if (hostCalls[i]) { hostCalls[i] = { ...hostCalls[i], status: "settled", revealed: true, ok, answer: q.answer, verdict: "provisional" }; showEm.emit(); }
      return { ok, question: q };
    },
    subscribe: (cb) => showEm.on(cb),
    calls: () => hostCalls,
    async settle() { await latency(); return { tx: sig() }; },
    disputes: () => [],
    async advanceDispute() { throw new Error("Demo data: no disputes"); },
  },
  house: {
    subscribeTicks: (sid, cb) => houseFeed.subscribe(sid, cb),
    coaches: (sid) => houseFeed.coaches(sid),
    subscribeCoaches: (sid, cb) => houseFeed.subscribeCoaches(sid, cb),
    replay: async (callId) => { await sleep(160); return getBundle(callId); },
    verify: (b) => verifyBundle(b),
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
