// Final integration pass: R3-1 residual. The keeper draws an OPEN dispute's panel at the first opportunity (permissionless), so nobody can engineer a
// lapse_dispute (a no-slash VOID for a valid losing house verdict), and it never lapses a dispute on anything but the program's own NotEnoughResolvers.
import { describe, expect, it } from "vitest";
import { generateKeyPairSigner, type Instruction } from "@solana/kit";
import { ChainError, DISPUTE_STATUS, LAPSE_SECS, OnairClient, VERDICT_STATUS } from "../src/chain/onair-client.ts";
import { DISPUTE_STATUS_OFFSET, Keeper } from "../src/keeper/keeper.ts";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ZERO = "11111111111111111111111111111111";
const NOW = 2_000_000_000;
const PANEL_SLOT = 1000n;

class Mock extends OnairClient {
  sent: { name: string }[] = [];
  lists: Record<string, any[]> = {};
  accs = new Map<string, any>();
  raws = new Map<string, any>();
  slot = 1100n;
  /** program error per instruction name (thrown as a ChainError), or a plain Error for "transport" */
  fail: Record<string, string | "transport"> = {};
  constructor() { super({ rpcUrl: "http://127.0.0.1:1" }); Object.defineProperty(this, "rpc", { value: { getSlot: () => ({ send: async () => this.slot }) } }); }
  async accounts(_p: any, name: string): Promise<any> { return this.lists[name] ?? []; }
  async addresses(): Promise<string[]> { return []; }
  async account(_p: any, addr: string): Promise<any> { return this.accs.get(addr) ?? null; }
  async fetchRaw(addr: string) { return this.raws.get(addr) ?? null; }
  async ix(_p: any, name: string): Promise<Instruction> { return { programAddress: ZERO, accounts: [], data: new Uint8Array(), name } as any; }
  async send(ixs: Instruction[]): Promise<any> {
    const name = (ixs[0] as any).name as string;
    this.sent.push({ name });
    const f = this.fail[name];
    if (f === "transport") throw new Error("fetch failed");
    if (f) throw new ChainError(f, { code: 6000, errorName: f });
    return { signature: `sig${this.sent.length}`, slot: 1, events: [], logs: [] };
  }
}

async function world(o: { openedAgo?: number; panelDrawn?: boolean } = {}) {
  const c = new Mock();
  const signer = await generateKeyPairSigner();
  const creator = (await generateKeyPairSigner()).address, subject = (await generateKeyPairSigner()).address;
  const verdict = await c.pdas.proof.verdict(creator, subject);
  const dispute = await c.pdas.proof.dispute(verdict);
  c.accs.set(verdict, { creator, subject, mode: 0, grade: 1, status: VERDICT_STATUS.DISPUTED, panel_slot: PANEL_SLOT, settled_at: BigInt(NOW - 7 * 3600), dispute_ends_at: 0n });
  c.accs.set(await c.pdas.proof.snapshot(verdict), { payer: creator });
  c.accs.set(dispute, { verdict, disputer: creator, mode: 0, status: DISPUTE_STATUS.OPEN, opened_at: BigInt(NOW - (o.openedAgo ?? 10)) });
  c.lists.Dispute = [{ address: dispute, data: c.accs.get(dispute) }];
  c.lists.Verdict = [{ address: verdict, data: c.accs.get(verdict) }];
  if (o.panelDrawn) c.raws.set(await c.pdas.proof.panel(verdict, 1), { owner: c.ids.onair_proof, data: new Uint8Array(8), lamports: 1n });
  const keeper = new Keeper({ client: c, signer, now: async () => NOW, closeEveryPasses: 1000 });
  return { c, keeper, verdict };
}
const names = (c: Mock) => c.sent.map((s) => s.name);

describe("R3-1 residual: dispute panels are drawn at once", () => {
  it("draws the panel the first pass after the committed slot, before any other crank, and never lapses a dispute that was just heard", async () => {
    const w = await world({ openedAgo: LAPSE_SECS + 5 }); // even a dispute whose lapse is already due
    const acts = await w.keeper.runOnce();
    expect(names(w.c)[0]).toBe("draw_panel");
    expect(acts.find((a) => a.action === "draw_panel(dispute)")).toMatchObject({ ok: true, target: w.verdict });
    // the draw happened in the first phase; once the panel exists nothing lapses
    w.c.raws.set(await w.c.pdas.proof.panel(w.verdict, 1), { owner: w.c.ids.onair_proof, data: new Uint8Array(8), lamports: 1n });
    w.c.sent.length = 0;
    await w.keeper.runOnce();
    expect(names(w.c)).not.toContain("lapse_dispute");
  });
  it("waits for the committed slot (the program refuses an earlier draw) and lapses nothing meanwhile", async () => {
    const w = await world({ openedAgo: LAPSE_SECS + 5 });
    w.c.slot = PANEL_SLOT;
    await w.keeper.runOnce();
    expect(names(w.c)).toEqual([]);
  });
  it("a slot hash that aged out is recommitted, even with the lapse due, and the dispute is not lapsed", async () => {
    const w = await world({ openedAgo: LAPSE_SECS + 5 });
    w.c.fail.draw_panel = "SlotHashUnavailable";
    await w.keeper.runOnce();
    expect(names(w.c)).toContain("recommit_panel_slot");
    expect(names(w.c)).not.toContain("lapse_dispute");
  });
  it("a transport error or any other refusal is retried next pass: never a lapse", async () => {
    const t = await world({ openedAgo: LAPSE_SECS + 5 });
    t.c.fail.draw_panel = "transport";
    await t.keeper.runOnce();
    expect(names(t.c)).not.toContain("lapse_dispute");
    const o = await world({ openedAgo: LAPSE_SECS + 5 });
    o.c.fail.draw_panel = "BadSnapshot";
    await o.keeper.runOnce();
    expect(names(o.c)).not.toContain("lapse_dispute");
  });
  it("only the program's own NotEnoughResolvers, with the lapse due, lapses the dispute; not before the lapse is due", async () => {
    const due = await world({ openedAgo: LAPSE_SECS + 5 });
    due.c.fail.draw_panel = "NotEnoughResolvers";
    const acts = await due.keeper.runOnce();
    expect(acts.find((a) => a.action === 'lapse_dispute')).toBeDefined();
    expect(names(due.c)).toContain("lapse_dispute");
    const early = await world({ openedAgo: 60 });
    early.c.fail.draw_panel = "NotEnoughResolvers";
    await early.keeper.runOnce();
    expect(names(early.c)).not.toContain("lapse_dispute");
    expect(names(early.c).filter((n) => n === "draw_panel").length).toBeGreaterThan(0);
  });
});

describe("fin-off2: disputePanels asks the RPC for OPEN disputes only (no history-sized scan every pass)", () => {
  it("the memcmp offset is Dispute.status in the program's own layout", () => {
    const idl = JSON.parse(readFileSync(fileURLToPath(new URL("../../../idls/onair_proof.json", import.meta.url)), "utf8")) as { types: { name: string; type: { fields: { name: string; type: unknown }[] } }[] };
    const sizes: Record<string, number> = { pubkey: 32, u64: 8, i64: 8, u8: 1, u16: 2, bool: 1, u32: 4 };
    let off = 8;
    for (const f of idl.types.find((t) => t.name === "Dispute")!.type.fields) {
      if (f.name === "status") break;
      off += sizes[f.type as string] ?? 0;
    }
    expect(DISPUTE_STATUS_OFFSET).toBe(off);
  });
  it("sends the status filter, so ruled disputes kept for 120 days are never fetched or walked", async () => {
    const w = await world();
    const seen: { name: string; filters: { offset: number; bytes: string }[] }[] = [];
    const ruled = Array.from({ length: 50 }, (_, i) => ({ address: `ruled${i}`, data: { verdict: `v${i}`, status: DISPUTE_STATUS.UPHELD } }));
    const open = w.c.lists.Dispute!;
    w.c.lists.Dispute = [...ruled, ...open];
    const reads: string[] = [];
    // a faithful fake of the server-side filter: only rows whose status byte matches come back
    (w.c as any).accounts = async (_p: any, name: string, filters: { offset: number; bytes: string }[] = []) => {
      seen.push({ name, filters });
      const f = filters.find((x) => x.offset === DISPUTE_STATUS_OFFSET);
      return (w.c.lists[name] ?? []).filter((r: any) => !f || (name === "Dispute" && r.data.status === DISPUTE_STATUS.OPEN));
    };
    const orig = (w.c as any).account.bind(w.c);
    (w.c as any).account = async (p: any, addr: string, n?: string) => { reads.push(addr); return orig(p, addr, n); };
    await w.keeper.disputePanels(NOW);
    const q = seen.find((x) => x.name === "Dispute")!;
    expect(q.filters).toHaveLength(1);
    expect(q.filters[0]!.offset).toBe(DISPUTE_STATUS_OFFSET);
    expect(reads.some((a) => a.startsWith("v"))).toBe(false); // none of the 50 ruled disputes' verdicts was read
    expect(names(w.c)).toEqual(["draw_panel"]);
  });
});
