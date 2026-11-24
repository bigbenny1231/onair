/** In-memory stand-in for on-chain account state (balances + positions). */
import type { Mode, Position } from "../types";
import type { WalletState } from "../services/contracts";
import { Emitter, sig } from "./util";

const now = Date.now();
const seedPositions: Position[] = [
  { id: "p1", kind: "perp", label: "BOTS-SWEEP", sym: "BOTS-SWEEP", side: "LONG", size: 400, entry: 51.2, lev: 4, knockOut: 38.4, maxGain: 800, status: "open", mode: "play", at: now - 864e5, tx: sig() },
  { id: "p2", kind: "coin", label: "$NOVA", sym: "NOVA", size: 1190400, entry: 0.0000021, status: "open", mode: "play", at: now - 3 * 864e5, tx: sig() },
  { id: "p3", kind: "call", label: "Does the chain break on the next card?", side: "NO", size: 50, entry: 0.61, status: "won", payout: 82, mode: "play", at: now - 36e5, tx: sig(), streamId: "hilo", callId: "#48190" },
  { id: "p4", kind: "call", label: "Survives the next 30 seconds?", side: "YES", size: 120, entry: 0.48, status: "lost", mode: "play", at: now - 72e5, tx: sig(), streamId: "ranked", callId: "#48102" },
  { id: "p5", kind: "call", label: "Flames reach the hood in the next 30 s?", side: "YES", size: 80, entry: 0.42, status: "won", payout: 190, mode: "play", at: now - 9e6, tx: sig(), streamId: "velvet-kitchen", callId: "#47988" },
  { id: "p6", kind: "ride", label: "Blue concedes in the next 30 s?", side: "NO", size: 60, entry: 1, rung: 1, rungs: 6, status: "won", payout: 204, mode: "play", at: now - 54e5, tx: sig(), streamId: "botball" },
];

class Ledger {
  state: WalletState = { balance: { play: 26840, real: 12.46 }, positions: seedPositions, address: "7xQe…Dm0", eligible: false, pnl30: { play: 2298, real: 22.98 } };
  private e = new Emitter<void>();
  subscribe = (cb: () => void) => this.e.on(cb);
  get = () => this.state;
  private set(p: Partial<WalletState>) { this.state = { ...this.state, ...p }; this.e.emit(); }
  debit(mode: Mode, amt: number) { if (this.state.balance[mode] < amt) throw new Error("Insufficient balance"); this.set({ balance: { ...this.state.balance, [mode]: +(this.state.balance[mode] - amt).toFixed(4) } }); }
  credit(mode: Mode, amt: number, profit = 0) { this.set({ balance: { ...this.state.balance, [mode]: +(this.state.balance[mode] + amt).toFixed(4) }, pnl30: { ...this.state.pnl30, [mode]: +(this.state.pnl30[mode] + profit).toFixed(2) } }); }
  add(p: Position) { this.set({ positions: [p, ...this.state.positions] }); }
  update(id: string, patch: Partial<Position>) { this.set({ positions: this.state.positions.map((p) => (p.id === id ? { ...p, ...patch } : p)) }); }
  setEligible(v: boolean) { this.set({ eligible: v }); }
}
export const ledger = new Ledger();
