// Zero-residual round, P5-01 (close cranks, process_withdrawals) and P5-02 (priority fee, rebroadcast, fresh retry, concurrency).
import { describe, expect, it } from "vitest";
import { generateKeyPairSigner, type Instruction } from "@solana/kit";
import { ChainError, OnairClient, SYSTEM_PROGRAM } from "../src/chain/onair-client.ts";
import { PM_AMM_PROGRAM } from "../src/chain/onair-ix.ts";
import { claimsOver, CLOSE_GRACE_SECS, Keeper, pooled, POSITION_CLAIMED_OFFSET, RIDE_STATUS_OFFSET, runPokes } from "../src/keeper/keeper.ts";

const ZERO = "11111111111111111111111111111111";
const NOW = 2_000_000_000;

interface Sent { names: string[]; opts: any }
class Mock extends OnairClient {
  sent: Sent[] = [];
  failOn = new Set<string>();
  lists: Record<string, any[]> = {};
  accs = new Map<string, any>();
  raws = new Map<string, any>();
  constructor() { super({ rpcUrl: "http://127.0.0.1:1" }); }
  // The keeper filters by phase / claimed / status itself as well, so returning every row is a faithful (stricter) fake.
  // Position / RidePosition are read per call / ride (memcmp on the owner field): the fake filters the same way.
  async accounts(_p: any, name: string, filters: { offset: number; bytes: string }[] = []): Promise<any> {
    const key = filters.find((f) => f.offset === 8)?.bytes;
    return (this.lists[name] ?? []).filter((r: any) => key === undefined || (r.data.call ?? r.data.ride) === key);
  }
  // incremental closeouts list addresses first (no data), then read the due ones
  async addresses(_p: any, name: string): Promise<string[]> { return (this.lists[name] ?? []).map((r: any) => r.address).sort(); }
  async account(_p: any, addr: string, _name?: string): Promise<any> {
    if (this.accs.has(addr)) return this.accs.get(addr);
    for (const rows of Object.values(this.lists)) { const r = rows.find((x: any) => x.address === addr); if (r) return r.data; }
    return null;
  }
  async fetchRaw(addr: string) { return this.raws.get(addr) ?? null; }
  async ix(_program: any, name: string, args: any, given: any): Promise<Instruction> {
    return { programAddress: ZERO, accounts: Object.entries(given).map(([k, v]) => ({ address: String(v), role: 1, k })), data: new Uint8Array(), name, args } as any;
  }
  async send(ixs: Instruction[], opts: any = {}): Promise<any> {
    const names = ixs.map((i: any) => i.name);
    this.sent.push({ names, opts });
    if (names.some((n) => this.failOn.has(`${n}`)) && this.failFirst(names)) throw new ChainError("boom", { code: 6000, errorName: "Boom" });
    return { signature: `sig${this.sent.length}`, slot: 1, events: [], logs: [] };
  }
  private seen = new Set<string>();
  private failFirst(names: string[]) { const k = names.join(); if (this.seen.has(k)) return false; this.seen.add(k); return true; }
}

async function world() {
  const c = new Mock();
  const s = await generateKeyPairSigner();
  const creator = (await generateKeyPairSigner()).address;
  const stream = (await generateKeyPairSigner()).address;
  c.accs.set(stream, { creator, is_house: false, mode: 0 });
  const keeper = new Keeper({ client: c, signer: s, now: async () => NOW, closeEveryPasses: 1, rebroadcastMs: 2000, priorityMicroLamports: 777 });
  return { c, keeper, stream, creator };
}
const call = (stream: string, o: Record<string, unknown> = {}) => ({ stream, phase: 2, open_positions: 2, exposure: 0n, settled_at: BigInt(NOW - CLOSE_GRACE_SECS - 10), rent_payer: "RentCall", outcome: 1, ride: ZERO, ...o });
const position = (callAddr: string, payer: string, o: Record<string, unknown> = {}) => ({ call: callAddr, claimed: true, dispute_claimed: false, rent_payer: payer, ...o });

describe("claims_over mirrors the program", () => {
  it("FINAL always, OVERTURNED and none after the grace, other statuses never", () => {
    const old = NOW - CLOSE_GRACE_SECS - 1;
    expect(claimsOver({ status: 2 } as any, NOW, NOW)).toBe(true);
    expect(claimsOver({ status: 4 } as any, NOW, NOW)).toBe(false);
    expect(claimsOver({ status: 4 } as any, old, NOW)).toBe(true);
    expect(claimsOver(null, NOW, NOW)).toBe(false);
    expect(claimsOver(null, old, NOW)).toBe(true);
    expect(claimsOver({ status: 1 } as any, old, NOW)).toBe(false);
    expect(POSITION_CLAIMED_OFFSET).toBe(88);
    expect(RIDE_STATUS_OFFSET).toBe(81);
  });
});

describe("P5-01 closeouts", () => {
  it("a settled call past grace: both positions closed, then the call, each once, rent to the payer", async () => {
    const { c, keeper, stream } = await world();
    const callAddr = (await generateKeyPairSigner()).address;
    c.lists.Call = [{ address: callAddr, data: call(stream) }];
    c.lists.Position = [{ address: "P1", data: position(callAddr, "PayerA") }, { address: "P2", data: position(callAddr, "PayerB") }];
    const acts = await keeper.closeouts(NOW);
    expect(acts.map((a) => a.action)).toEqual(["close_position", "close_position", "close_call"]);
    expect(acts.every((a) => a.ok)).toBe(true);
    expect(c.sent.filter((s) => s.names.includes("close_call"))).toHaveLength(1);
    expect(c.sent.map((s) => s.names.at(-1))).toEqual(["close_position", "close_position", "close_call"]);
  });
  it("runs only every closeEveryPasses passes inside runOnce (so a second pass does not close again)", async () => {
    const { c, stream } = await world();
    const k = new Keeper({ client: c, signer: await generateKeyPairSigner(), now: async () => NOW, closeEveryPasses: 15 });
    const callAddr = (await generateKeyPairSigner()).address;
    c.lists.Call = [{ address: callAddr, data: call(stream, { open_positions: 0 }) }];
    await k.runOnce();
    const first = c.sent.filter((s) => s.names.includes("close_call")).length;
    await k.runOnce();
    expect(first).toBe(1);
    expect(c.sent.filter((s) => s.names.includes("close_call"))).toHaveLength(1);
  });
  it("nothing is closed while the verdict can still change the claims, or exposure is deferred", async () => {
    const { c, keeper, stream, creator } = await world();
    const callAddr = (await generateKeyPairSigner()).address;
    c.lists.Call = [{ address: callAddr, data: call(stream, { settled_at: BigInt(NOW - 60), open_positions: 1 }) }];
    c.lists.Position = [{ address: "P1", data: position(callAddr, "PayerA") }];
    expect(await keeper.closeouts(NOW)).toEqual([]); // no verdict, grace not over
    // exposure keeps close_call back even when everything else is over
    c.lists.Call = [{ address: callAddr, data: call(stream, { open_positions: 0, exposure: 5n }) }];
    c.lists.Position = [];
    expect(await keeper.closeouts(NOW)).toEqual([]);
    void creator;
  });
  it("a failing item is skipped: the other position still closes, the call waits for the next pass", async () => {
    const { c, keeper, stream } = await world();
    const callAddr = (await generateKeyPairSigner()).address;
    c.lists.Call = [{ address: callAddr, data: call(stream) }];
    c.lists.Position = [{ address: "P1", data: position(callAddr, "PayerA") }, { address: "P2", data: position(callAddr, "PayerB") }];
    c.failOn.add("close_position");
    const acts = await keeper.closeouts(NOW);
    expect(acts.map((a) => [a.action, a.ok])).toEqual([["close_position", false], ["close_position", true]]);
    expect(acts.find((a) => a.action === "close_call")).toBeUndefined();
  });
  it("the per-pass budget bounds the closes", async () => {
    const { c, stream } = await world();
    const k = new Keeper({ client: c, signer: await generateKeyPairSigner(), now: async () => NOW, closeBudget: 3 });
    const callAddr = (await generateKeyPairSigner()).address;
    c.lists.Call = [{ address: callAddr, data: call(stream, { open_positions: 10 }) }];
    c.lists.Position = Array.from({ length: 10 }, (_, i) => ({ address: `P${i}`, data: position(callAddr, "PayerA") }));
    const acts = await k.closeouts(NOW);
    expect(acts).toHaveLength(3);
  });
  it("a busted ride: rider closed (busting call already closed), then the ride", async () => {
    const { c, keeper, stream } = await world();
    const ride = (await generateKeyPairSigner()).address;
    c.lists.RideRound = [{ address: ride, data: { stream, status: 1, riders: 1, total_shares: 10n, rung_call: ZERO, rent_payer: "RideRent", bust_call: (await generateKeyPairSigner()).address } }];
    c.lists.RidePosition = [{ address: "R1", data: { ride, shares: 10n, bust_shares: 0n, cashed_out: false, dispute_claimed: false, rent_payer: "RiderRent" } }];
    const acts = await keeper.closeouts(NOW);
    expect(acts.map((a) => a.action)).toEqual(["close_ride_position", "close_ride"]);
  });
  it("an ended ride whose rider has not cashed out is left alone; an active-looking rung_call blocks close_ride", async () => {
    const { c, keeper, stream } = await world();
    const ride = (await generateKeyPairSigner()).address;
    c.lists.RideRound = [{ address: ride, data: { stream, status: 2, riders: 1, total_shares: 10n, rung_call: ZERO, rent_payer: "RideRent", bust_call: ZERO } }];
    c.lists.RidePosition = [{ address: "R1", data: { ride, shares: 10n, bust_shares: 0n, cashed_out: false, dispute_claimed: false, rent_payer: "RiderRent" } }];
    expect(await keeper.closeouts(NOW)).toEqual([]);
    c.lists.RidePosition = [];
    c.lists.RideRound = [{ address: ride, data: { stream, status: 2, riders: 0, total_shares: 0n, rung_call: "SomeCall111", rent_payer: "RideRent", bust_call: ZERO } }];
    expect(await keeper.closeouts(NOW)).toEqual([]);
  });
});

describe("P5-01 process_withdrawals", () => {
  it("cranks a ready queue head with the owner's accounts, and skips a paused vault or one just marked", async () => {
    const { c, keeper } = await world();
    const owner = (await generateKeyPairSigner()).address;
    const vault = (await generateKeyPairSigner()).address;
    const mint = (await generateKeyPairSigner()).address;
    const v = { mint, treasury: "T", share_mint: "S", paused: false, nav_marked_at: BigInt(NOW - 10), queue_head: 4n, queue_tail: 6n };
    c.lists.Vault = [{ address: vault, data: v }];
    // both requests exist and are ready; the owner's ATA exists
    (c as any).pda = async (_p: any, seeds: any[]) => `req${new DataView(seeds[2].buffer, seeds[2].byteOffset).getBigUint64(0, true)}`;
    for (const seq of [4, 5]) c.accs.set(`req${seq}`, { vault, owner, seq: BigInt(seq), shares: 5n, ready_at: BigInt(NOW - 1) });
    (c as any).ata = async () => "OwnerAta";
    c.raws.set("OwnerAta", { data: new Uint8Array(1), owner: ZERO, lamports: 1n });
    let acts = await keeper.withdrawals(NOW);
    expect(acts.map((a) => a.action)).toEqual(["process_withdrawals"]);
    expect(c.sent.at(-1)!.names).toEqual(["process_withdrawals"]);
    // paused / marked this second: nothing
    c.sent = [];
    c.lists.Vault = [{ address: vault, data: { ...v, paused: true } }];
    expect(await keeper.withdrawals(NOW)).toEqual([]);
    c.lists.Vault = [{ address: vault, data: { ...v, nav_marked_at: BigInt(NOW) } }];
    expect(await keeper.withdrawals(NOW)).toEqual([]);
    // the head is not ready yet: nothing
    c.accs.set("req4", { vault, owner, seq: 4n, shares: 5n, ready_at: BigInt(NOW + 100) });
    c.lists.Vault = [{ address: vault, data: v }];
    acts = await keeper.withdrawals(NOW);
    expect(acts).toEqual([]);
    expect(c.sent).toHaveLength(0);
  });
});

describe("P5-02 send options reach every keeper transaction", () => {
  it("priority fee, rebroadcast and the fresh-blockhash retry are on", async () => {
    const { c, keeper, stream } = await world();
    const callAddr = (await generateKeyPairSigner()).address;
    c.lists.Call = [{ address: callAddr, data: call(stream, { open_positions: 0 }) }];
    await keeper.closeouts(NOW);
    expect(c.sent[0]!.opts).toMatchObject({ priorityFee: 777, rebroadcastMs: 2000, freshRetry: true });
  });
  it("pooled runs at most n at once and keeps order", async () => {
    let active = 0, peak = 0;
    const out = await pooled([1, 2, 3, 4, 5, 6, 7], 3, async (x) => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 5)); active--; return x * 2; });
    expect(out).toEqual([2, 4, 6, 8, 10, 12, 14]);
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
  });
});

describe("P5-02 OnairClient.send rebroadcast", () => {
  function fakeRpc(opts: { confirmAfterPolls: number; expireFirst?: boolean }) {
    const log = { sends: [] as string[], blockhashes: 0, polls: 0, statusLookups: 0 };
    const rpc = {
      getLatestBlockhash: () => ({ send: async () => ({ value: { blockhash: log.blockhashes++ === 0 ? "11111111111111111111111111111111" : "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi", lastValidBlockHeight: 100n } }) }),
      sendTransaction: (wire: string) => ({ send: async () => { log.sends.push(wire); return "sig"; } }),
      getSignatureStatuses: () => ({ send: async () => {
        log.statusLookups++;
        const second = log.blockhashes >= 2;
        const ready = second || !opts.expireFirst ? ++log.polls >= opts.confirmAfterPolls : false;
        return { value: [ready ? { confirmationStatus: "confirmed", slot: 9n, err: null } : null] };
      } }),
      getBlockHeight: () => ({ send: async () => (opts.expireFirst && log.blockhashes < 2 ? 101n : 5n) }),
    };
    return { rpc, log };
  }
  const ix = { programAddress: SYSTEM_PROGRAM, accounts: [], data: Uint8Array.of(1) } as unknown as Instruction;

  it("re-sends the same signed transaction until it confirms and includes the priority fee", async () => {
    const payer = await generateKeyPairSigner();
    const c = new OnairClient({ rpcUrl: "http://127.0.0.1:1", pollMs: 5 });
    const { rpc, log } = fakeRpc({ confirmAfterPolls: 12 });
    (c as any).rpc = rpc;
    const r = await c.send([ix], { payer, priorityFee: 12345, rebroadcastMs: 15 });
    expect(r.slot).toBe(9);
    expect(log.sends.length).toBeGreaterThan(1);
    expect(new Set(log.sends).size).toBe(1); // same blockhash, same bytes: it can land at most once
    expect(Buffer.from(log.sends[0]!, "base64").toString("hex")).toContain("033930000000000000"); // SetComputeUnitPrice(12345)
  });
  it("without rebroadcastMs it sends exactly once", async () => {
    const payer = await generateKeyPairSigner();
    const c = new OnairClient({ rpcUrl: "http://127.0.0.1:1", pollMs: 5 });
    const { rpc, log } = fakeRpc({ confirmAfterPolls: 6 });
    (c as any).rpc = rpc;
    await c.send([ix], { payer });
    expect(log.sends).toHaveLength(1);
  });
  it("after the blockhash expires it retries once on a fresh blockhash; without freshRetry it throws", async () => {
    const payer = await generateKeyPairSigner();
    const c = new OnairClient({ rpcUrl: "http://127.0.0.1:1", pollMs: 5 });
    const a = fakeRpc({ confirmAfterPolls: 1, expireFirst: true });
    (c as any).rpc = a.rpc;
    const r = await c.send([ix], { payer, freshRetry: true });
    expect(r.slot).toBe(9);
    expect(a.log.blockhashes).toBe(2);
    expect(new Set(a.log.sends).size).toBe(2);
    const c2 = new OnairClient({ rpcUrl: "http://127.0.0.1:1", pollMs: 5 });
    (c2 as any).rpc = fakeRpc({ confirmAfterPolls: 1, expireFirst: true }).rpc;
    await expect(c2.send([ix], { payer })).rejects.toThrow(/blockhash expired/);
  });
});

describe("NF-8 sync_holder_base crank", () => {
  it("books base tokens that reached holder_base outside the claim paths, and leaves a coin with nothing to book alone", async () => {
    const c = new Mock();
    const held = new Map<string, bigint>();
    (c as any).tokenBalance = async () => held.get("cur") ?? 0n;
    c.lists.Coin = [{ address: (await generateKeyPairSigner()).address, data: { holder_base_in: 100n, holder_base_out: 40n } }];
    const keeper = new Keeper({ client: c, signer: await generateKeyPairSigner(), now: async () => NOW, closeEveryPasses: 1 });
    held.set("cur", 60n); // exactly what is accounted: in 100 - out 40
    expect(await keeper.closeouts(NOW)).toEqual([]);
    held.set("cur", 75n); // 15 arrived by direct transfer, but the coin was examined: wait for the recheck
    expect(await keeper.closeouts(NOW)).toEqual([]);
    const acts = await keeper.closeouts(NOW + 3601);
    expect(acts.map((a) => [a.action, a.ok])).toEqual([["sync_holder_base", true]]);
    expect(c.sent.at(-1)!.names).toEqual(["sync_holder_base"]);
  });
});

describe("P5-02 a still-processed first signature at expiry", () => {
  const ix = { programAddress: SYSTEM_PROGRAM, accounts: [], data: Uint8Array.of(1) } as unknown as Instruction;
  const mk = (after: "confirmed" | "processed" | null) => {
    const log = { sends: 0, lookups: 0 };
    const rpc = {
      getLatestBlockhash: () => ({ send: async () => ({ value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 100n } }) }),
      sendTransaction: () => ({ send: async () => { log.sends++; return "sig"; } }),
      getSignatureStatuses: () => ({ send: async () => {
        log.lookups++;
        // the first few lookups (inside confirm) see nothing; after the expiry the transaction shows up as processed, then as `after`
        const v = log.lookups <= 1 ? null : log.lookups <= 4 ? { confirmationStatus: "processed", slot: 9n, err: null } : after ? { confirmationStatus: after, slot: 9n, err: null } : null;
        return { value: [v] };
      } }),
      getBlockHeight: () => ({ send: async () => 101n }),
    };
    return { rpc, log };
  };
  it("waits for it to confirm instead of sending a second transaction", async () => {
    const payer = await generateKeyPairSigner();
    const c = new OnairClient({ rpcUrl: "http://127.0.0.1:1", pollMs: 2 });
    const { rpc, log } = mk("confirmed");
    (c as any).rpc = rpc;
    const r = await c.send([ix], { payer, freshRetry: true });
    expect(r.slot).toBe(9);
    expect(log.sends).toBe(1);
  });
  it("a signature that stays processed is not re-sent: the call fails retryably and sends once", async () => {
    const payer = await generateKeyPairSigner();
    const c = new OnairClient({ rpcUrl: "http://127.0.0.1:1", pollMs: 1 });
    const { rpc, log } = mk("processed");
    (c as any).rpc = rpc;
    await expect(c.send([ix], { payer, freshRetry: true })).rejects.toThrow(/still processed/);
    expect(log.sends).toBe(1);
  });
});

describe("P1 close hooks and incremental closeouts (integration)", () => {
  const V = (o: Record<string, unknown>) => ({ status: 4, original_outcome: 1, outcome: 2, ...o }) as any;
  const C = (o: Record<string, unknown> = {}) => ({ phase: 2, outcome: 1, ride_claims_open: 0, settled_at: BigInt(NOW - 1000), ...o }) as any;
  it("close_call waits for the riders' overturn claims (P1-05) until they are done or the 90 day escape passed", async () => {
    const { rideClaimsDone, RIDE_CLAIM_ESCAPE_SECS } = await import("../src/keeper/keeper.ts");
    expect(rideClaimsDone(V({}), C({ ride_claims_open: 2 }), NOW)).toBe(false);
    expect(rideClaimsDone(V({}), C({ ride_claims_open: 0 }), NOW)).toBe(true);
    expect(rideClaimsDone(V({}), C({ ride_claims_open: 2, settled_at: BigInt(NOW - RIDE_CLAIM_ESCAPE_SECS - 1) }), NOW)).toBe(true);
    expect(rideClaimsDone(V({ status: 2 }), C({ ride_claims_open: 2 }), NOW)).toBe(true); // not overturned: nothing to claim
  });
  it("the dispute remainder is pending after an overturn or an unpaid house void penalty, inside the sweep window only (P1-11)", async () => {
    const { remainderPending, SWEEP_WINDOW_SECS } = await import("../src/keeper/keeper.ts");
    expect(remainderPending(V({}), C(), false, NOW)).toBe(true);
    expect(remainderPending(V({ status: 2 }), C(), false, NOW)).toBe(false);
    expect(remainderPending(null, C({ phase: 3, void_reason: 1, void_penalty_set: true, void_penalty: 10n, void_penalty_paid: 4n }), true, NOW)).toBe(true);
    expect(remainderPending(null, C({ phase: 3, void_reason: 1, void_penalty_set: true, void_penalty: 10n, void_penalty_paid: 10n }), true, NOW)).toBe(false);
    expect(remainderPending(V({}), C({ settled_at: BigInt(NOW - SWEEP_WINDOW_SECS - 1) }), false, NOW)).toBe(false);
  });
  it("a call that needed nothing is not read again until the recheck delay has passed", async () => {
    const { c, keeper, stream } = await world();
    const callAddr = (await generateKeyPairSigner()).address;
    // settled a moment ago, positions still open and none claimed: nothing to do
    c.lists.Call = [{ address: callAddr, data: call(stream, { settled_at: BigInt(NOW - 5) }) }];
    let reads = 0;
    const inner = c.account.bind(c);
    c.account = (async (...a: any[]) => { if (a[2] === "Call") reads++; return (inner as any)(...a); }) as never;
    await keeper.closeouts(NOW);
    await keeper.closeouts(NOW + 60);
    expect(reads).toBe(1);
    await keeper.closeouts(NOW + 4000);
    expect(reads).toBe(2);
  });
});

describe("final round: sweep_dispute_remainder never follows a claim_seed_dispute that may still land", () => {
  async function overturned() {
    const w = await world();
    w.c.accs.set(w.stream, { creator: w.creator, is_house: true, mode: 0 });
    const callAddr = (await generateKeyPairSigner()).address;
    w.c.lists.Call = [{ address: callAddr, data: call(w.stream, { open_positions: 0, outcome: 1, seed_each: 5n, seed_dispute_claimed: false, ride_claims_open: 0 }) }];
    (w.keeper as any).verdictOf = async () => ({ status: 4, original_outcome: 1, outcome: 2 });
    const mk = (name: string) => async () => ({ programAddress: ZERO, accounts: [], data: new Uint8Array(), name }) as any;
    const ix = (w.keeper as any).closeIx;
    ix.claimSeedDispute = mk("claim_seed_dispute");
    ix.sweepDisputeRemainder = mk("sweep_dispute_remainder");
    ix.closeCall = mk("close_call");
    return { ...w, callAddr };
  }
  const names = (c: any) => c.sent.map((s: any) => s.names[0]);

  it("a transient failure of the claim: no sweep, no close; the claim is retried and the sweep follows only after it landed", async () => {
    const { c, keeper } = await overturned();
    let n = 0;
    const origSend = c.send.bind(c);
    (c as any).send = async (ixs: any, o: any) => { if (ixs[0].name === "claim_seed_dispute" && n++ === 0) throw new ChainError("boom", { code: 6000, errorName: "Boom" }); return origSend(ixs, o); };
    const a1 = await keeper.closeouts(NOW);
    expect(a1.map((a) => a.action)).toEqual(["claim_seed_dispute"]);
    expect(a1[0]!.ok).toBe(false);
    expect(names(c)).toEqual([]); // the failed send landed nothing, and no sweep followed it
    // inside the retry delay: nothing at all, in particular no sweep
    expect(await keeper.closeouts(NOW + 5)).toEqual([]);
    expect(names(c)).toEqual([]);
    // after it: the claim lands, then the sweep, then the close
    const a3 = await keeper.closeouts(NOW + 31);
    expect(a3.map((a) => a.action)).toEqual(["claim_seed_dispute", "sweep_dispute_remainder", "close_call"]);
    expect(a3.every((a) => a.ok)).toBe(true);
    expect(names(c)).toEqual(["claim_seed_dispute", "sweep_dispute_remainder", "close_call"]);
  });

  it("fin-off2: a non-final failure backs off (30 s doubling, at most an hour), raises ONE alert after SEED_ALERT_AFTER tries in a row, and never gives up the claim", async () => {
    const w = await overturned();
    const alerts: string[] = [];
    const keeper = new Keeper({ client: w.c, signer: await generateKeyPairSigner(), now: async () => NOW, closeEveryPasses: 1, alert: (m) => alerts.push(m) });
    (keeper as any).verdictOf = (w.keeper as any).verdictOf;
    Object.assign((keeper as any).closeIx, { claimSeedDispute: (w.keeper as any).closeIx.claimSeedDispute, sweepDisputeRemainder: (w.keeper as any).closeIx.sweepDisputeRemainder, closeCall: (w.keeper as any).closeIx.closeCall });
    const origSend = w.c.send.bind(w.c);
    let tries = 0;
    (w.c as any).send = async (ixs: any, o: any) => { if (ixs[0].name === "claim_seed_dispute") { tries++; throw new ChainError("rpc down", { code: 6000, errorName: "Boom" }); } return origSend(ixs, o); };
    let t = NOW; const gaps: number[] = [];
    for (let i = 0; i < 9; i++) {
      const before = tries;
      await keeper.closeouts(t);
      expect(tries).toBe(before + 1);
      const at = (keeper as any).seedRetryAt.get(w.callAddr) as number;
      gaps.push(at - t);
      expect(await keeper.closeouts(t + 1)).toEqual([]); // inside the wait: nothing, no fee burnt
      t = at;
    }
    expect(gaps).toEqual([30, 60, 120, 240, 480, 960, 1920, 3600, 3600]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatch(/failed 6 times/);
    // still owed: it keeps trying at the cap, and the sweep never ran
    expect(w.c.sent.map((s: any) => s.names[0])).not.toContain("sweep_dispute_remainder");
  });

  it("a claim the program provably refuses (NothingOwed, AlreadyClaimed, NotOverturned) does not hold the sweep back", async () => {
    for (const errorName of ["NothingOwed", "AlreadyClaimed", "NotOverturned"]) {
      const { c, keeper } = await overturned();
      const origSend = c.send.bind(c);
      (c as any).send = async (ixs: any, o: any) => { if (ixs[0].name === "claim_seed_dispute") throw new ChainError("no", { code: 6001, errorName }); return origSend(ixs, o); };
      const acts = await keeper.closeouts(NOW);
      expect(acts.map((a) => a.action), errorName).toEqual(["claim_seed_dispute", "sweep_dispute_remainder", "close_call"]);
      // and it is not retried
      const again = await keeper.closeouts(NOW + 100);
      expect(again.filter((a) => a.action === "claim_seed_dispute")).toHaveLength(0);
    }
  });

  it("a claim that succeeds is followed by the sweep in the same pass", async () => {
    const { c, keeper } = await overturned();
    const acts = await keeper.closeouts(NOW);
    expect(acts.map((a) => a.action)).toEqual(["claim_seed_dispute", "sweep_dispute_remainder", "close_call"]);
    expect(names(c)).toEqual(["claim_seed_dispute", "sweep_dispute_remainder", "close_call"]);
  });
});

describe("final round: closeProof is incremental (no full scan of the proof program's history)", () => {
  it("reads at most closeScan accounts per kind per pass, never an account again before its wait is over, and closes the eligible one", async () => {
    const { c, keeper } = await world();
    const subjectMarket = (await generateKeyPairSigner()).address;
    // a market's verdict (the subject is not a call) stays: many of them, all old and FINAL
    const rows: any[] = [];
    for (let i = 0; i < 300; i++) rows.push({ address: `V${String(i).padStart(4, "0")}`, data: { status: 2, settled_at: BigInt(NOW - PROOF_CLAIM_GRACE_SECS_ - 10), subject: subjectMarket, rent_payer: "R" } });
    c.lists.Verdict = rows;
    c.raws.set(subjectMarket, { data: new Uint8Array(200), owner: ZERO, lamports: 1n }); // not a Call
    (c as any).codec = () => ({ accountDiscriminator: () => Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8) });
    (c as any).pdas = { ...(c as any).pdas, proof: { dispute: async () => "NoDispute" } };
    let reads = 0;
    const inner = c.account.bind(c);
    c.account = (async (...a: any[]) => { if (a[2] === "Verdict") reads++; return (inner as any)(...a); }) as never;
    await keeper.closeouts(NOW);
    expect(reads).toBe(200); // closeScan default
    await keeper.closeouts(NOW + 10);
    expect(reads).toBe(300); // the other 100; the first 200 are waiting (6 hours: the subject is a market)
    await keeper.closeouts(NOW + 20);
    expect(reads).toBe(300);
    await keeper.closeouts(NOW + 7 * 3600);
    expect(reads).toBe(500); // all 300 are due again but only closeScan (200) are read per pass
  });
});
const PROOF_CLAIM_GRACE_SECS_ = 30 * 24 * 3600;

/** A fake RPC for the poke loop: blockhashes, sends (decoded wire), pm-AMM markets (by address) and the chain clock. */
function pokeRpc(c: Mock, o: { pm?: Map<string, { endTs: number; resolved: boolean } | null>; failPm?: boolean } = {}) {
  const st = { blockhashes: 0, sends: [] as { wire: string; opts: any }[], pmReads: 0, clockReads: 0, hash: "" };
  const codec = c.codec("onair_markets");
  const endAt = codec.fieldOffset("Market", "end_ts"), resolvedAt = codec.fieldOffset("Market", "resolved");
  const ok = <T>(v: T) => ({ send: async () => v });
  (c as any).rpc = {
    getLatestBlockhash: () => { st.blockhashes++; return ok({ value: { blockhash: st.hash, lastValidBlockHeight: 1000n } }); },
    sendTransaction: (wire: string, opts: any) => { st.sends.push({ wire, opts }); return ok("sig"); },
    getMultipleAccounts: (addrs: string[]) => {
      st.pmReads++;
      if (o.failPm) return { send: async () => { throw new Error("429"); } };
      return ok({ value: addrs.map((a) => {
        const m = o.pm?.get(String(a));
        if (m === null) return null;
        if (!m) return null;
        const d = Buffer.alloc(resolvedAt + 64);
        d.writeBigInt64LE(BigInt(m.endTs), endAt); d[resolvedAt] = m.resolved ? 1 : 0;
        return { owner: PM_AMM_PROGRAM, data: [d.toString("base64"), "base64"] };
      }) });
    },
  };
  return st;
}
const addr = async () => (await generateKeyPairSigner()).address as string;
const PM = await addr();
const perp = (address: string, o: Record<string, unknown> = {}) => ({ address, data: { settle_kind: 0, cut_ts: BigInt(NOW + 3600), last_mark_ts: BigInt(NOW - 60), pm_market: PM, ...o } });
const [PerpA, PmLive, PmResolved, PmEnded, PmGone, PerpLive, PerpResolved, PerpEnded, PerpGone, PerpCut, PerpSettled] = (await Promise.all(Array.from({ length: 11 }, addr))) as [string, string, string, string, string, string, string, string, string, string, string];
async function pokeWorld(o: Parameters<typeof pokeRpc>[1] = { pm: new Map([[PM, { endTs: NOW + 7200, resolved: false }]]) }) {
  const w = await world();
  const st = pokeRpc(w.c, o);
  st.hash = (await generateKeyPairSigner()).address;
  (w.keeper as any).ixs.pokeMark = async (m: string) => ({ programAddress: SYSTEM_PROGRAM, accounts: [{ address: m, role: 1 }], data: new Uint8Array([1]) });
  return { ...w, st };
}

describe("perp mark pokes on a slow chain", () => {
  it("does not send a second poke for a perp while the first may still be landing; no priority fee, no confirm loop", async () => {
    const { c, keeper, st } = await pokeWorld();
    c.lists.PerpMarket = [perp(PerpA)];
    expect(await keeper.pokeMarks(NOW)).toHaveLength(1);
    expect(await keeper.pokeMarks(NOW)).toHaveLength(0); // the poke was sent a moment ago
    expect(st.sends).toHaveLength(1);
    expect(c.sent).toHaveLength(0); // not through OnairClient.send (no getSignatureStatuses / rebroadcast / fresh retry)
    expect(st.sends[0]!.opts).toMatchObject({ skipPreflight: true, maxRetries: 2n });
    // no SetComputeUnitPrice (instruction 3) in the transaction: compute budget instructions are [2, u32] only
    const raw = Buffer.from(st.sends[0]!.wire, "base64");
    expect(raw.includes(Buffer.from([3, 0xe8, 0x03]))).toBe(false);
  });
  it("pokes each perp about every 2 s on one blockhash per 20 s, each poke a distinct transaction", async () => {
    const { c, keeper, st } = await pokeWorld();
    c.lists.PerpMarket = [perp(PerpA)];
    let scans = 0; const orig = c.accounts.bind(c); (c as any).accounts = async (p: any, name: string, f?: any) => { if (name === "PerpMarket") scans++; return orig(p, name, f); };
    const realNow = Date.now; let t = realNow();
    Date.now = () => t;
    try {
      await keeper.pokeMarks(NOW);
      t += 1_500; await keeper.pokeMarks(NOW + 1); // under 2 s: not again
      t += 500; await keeper.pokeMarks(NOW + 2); // 2 s after the first: poked again
      expect(st.sends).toHaveLength(2);
      expect(st.sends[0]!.wire).not.toBe(st.sends[1]!.wire); // same blockhash, different compute limit: not a duplicate
      expect(st.blockhashes).toBe(1);
      expect([scans, st.pmReads]).toEqual([1, 1]);
      t += 30_000; await keeper.pokeMarks(NOW + 32);
      await new Promise((r) => setTimeout(r, 0));
      expect([scans, st.pmReads]).toEqual([2, 2]); // the pm-AMM markets are read with the perp list, every 30 s
      expect(st.blockhashes).toBe(2);
    } finally { Date.now = realNow; }
  });
  it("stops poking a perp whose pm-AMM market is resolved, ended or gone (MarkUnavailable), and at its cut", async () => {
    const pm = new Map<string, { endTs: number; resolved: boolean } | null>([
      [PmLive, { endTs: NOW + 7200, resolved: false }],
      [PmResolved, { endTs: NOW + 7200, resolved: true }],
      [PmEnded, { endTs: NOW - 1, resolved: false }],
      [PmGone, null],
    ]);
    const { c, keeper, st } = await pokeWorld({ pm });
    c.lists.PerpMarket = [
      perp(PerpLive, { pm_market: PmLive }),
      perp(PerpResolved, { pm_market: PmResolved }),
      perp(PerpEnded, { pm_market: PmEnded }),
      perp(PerpGone, { pm_market: PmGone }),
      perp(PerpCut, { pm_market: PmLive, cut_ts: BigInt(NOW) }),
      perp(PerpSettled, { pm_market: PmLive, settle_kind: 1 }),
    ];
    const acts = await keeper.pokeMarks(NOW);
    expect(acts.map((a) => a.target)).toEqual([PerpLive]);
    expect(st.sends).toHaveLength(1);
  });
  it("perps due together go in one transaction (one fee), each reported with the same signature", async () => {
    const { c, keeper, st } = await pokeWorld();
    c.lists.PerpMarket = [perp(PerpA), perp(PerpLive), perp(PerpEnded)];
    const acts = await keeper.pokeMarks(NOW);
    expect(acts.map((a) => a.target)).toEqual([PerpA, PerpLive, PerpEnded]);
    expect(acts.every((a) => a.ok && a.signature === acts[0]!.signature)).toBe(true);
    expect(st.sends).toHaveLength(1);
  });
  it("a 429 on a poke keeps the cached blockhash; a blockhash refusal drops it", async () => {
    const { c, keeper, st } = await pokeWorld();
    c.lists.PerpMarket = [perp(PerpA), perp(PerpLive)];
    let fail = () => new Error("HTTP error (429): Too Many Requests");
    (c as any).rpc.sendTransaction = () => ({ send: async () => { throw fail(); } });
    expect((await keeper.pokeMarks(NOW)).map((a) => a.ok)).toEqual([false, false]);
    expect(st.blockhashes).toBe(1);
    (keeper as any).pokeSentAt.clear();
    await keeper.pokeMarks(NOW);
    expect(st.blockhashes).toBe(1); // still the cached one
    fail = () => new Error("send failed", { cause: new Error("Transaction simulation failed: Blockhash not found") });
    (keeper as any).pokeSentAt.clear();
    await keeper.pokeMarks(NOW);
    (keeper as any).pokeSentAt.clear();
    await keeper.pokeMarks(NOW);
    expect(st.blockhashes).toBe(2); // read again after the blockhash refusal
  });
  it("a pm-AMM read that fails leaves the perps poked as before", async () => {
    const { c, keeper, st } = await pokeWorld({ failPm: true });
    c.lists.PerpMarket = [perp(PerpA)];
    expect(await keeper.pokeMarks(NOW)).toHaveLength(1);
    expect(st.sends).toHaveLength(1);
  });
  it("reads no clock while there is nothing to poke, and the chain clock at most every 60 s (wall clock + skew between)", async () => {
    const c = new Mock();
    const st = pokeRpc(c, { pm: new Map([[PM, { endTs: NOW + 7200, resolved: false }]]) });
    st.hash = (await generateKeyPairSigner()).address;
    let clockReads = 0;
    const keeper = new Keeper({ client: c, signer: await generateKeyPairSigner(), now: async () => { clockReads++; return NOW + 100; } });
    (keeper as any).ixs.pokeMark = async (m: string) => ({ programAddress: SYSTEM_PROGRAM, accounts: [{ address: m, role: 1 }], data: new Uint8Array([1]) });
    const realNow = Date.now; let t = realNow();
    Date.now = () => t;
    try {
      c.lists.PerpMarket = [];
      await keeper.pokeMarks();
      expect(clockReads).toBe(0);
      c.lists.PerpMarket = [perp(PerpA, { cut_ts: BigInt(NOW + 110) })];
      t += 30_000; await keeper.pokeMarks();
      expect([clockReads, st.sends.length]).toEqual([1, 1]);
      for (let i = 0; i < 5; i++) { t += 3_000; await keeper.pokeMarks(); }
      // the chain said NOW + 100 once; wall clock + skew carry it: NOW + 103, 106, 109 poke, NOW + 112 and 115 are past the cut (NOW + 110)
      expect([clockReads, st.sends.length]).toEqual([1, 4]);
      c.lists.PerpMarket = [perp(PerpA, { cut_ts: BigInt(NOW + 10_000) })];
      // 60 s after the first read: both the clock and the perp list are read again, in the background: this pass pokes from the last
      // list (past its cut, so nothing), the next one from the new list
      t += 45_000; await keeper.pokeMarks();
      expect([clockReads, st.sends.length]).toEqual([2, 4]);
      await new Promise((r) => setTimeout(r, 0));
      t += 2_000; await keeper.pokeMarks();
      expect([clockReads, st.sends.length]).toEqual([2, 5]);
    } finally { Date.now = realNow; }
  });
  it("keeps poking from the last perp list while the public RPC refuses the scan, and tries the scan again only every 10 s", async () => {
    const { c, keeper, st } = await pokeWorld();
    c.lists.PerpMarket = [perp(PerpA)];
    const logs: string[] = []; (keeper as any).log = (m: string) => logs.push(m);
    let scans = 0, refuse = false;
    const orig = c.accounts.bind(c);
    (c as any).accounts = async (p: any, name: string, f?: any) => { if (name === "PerpMarket") { scans++; if (refuse) throw new Error("HTTP error (429): Too Many Requests"); } return orig(p, name, f); };
    const realNow = Date.now; let t = realNow();
    Date.now = () => t;
    try {
      await keeper.pokeMarks(NOW);
      refuse = true;
      // 60 s of passes every 2 s, from 30 s after the first read: every pass pokes, the scan is tried at 30, 40, 50 and 60 s
      t += 28_000;
      for (let i = 0; i < 16; i++) { t += 2_000; await keeper.pokeMarks(NOW + 30 + 2 * i); await new Promise((r) => setTimeout(r, 0)); }
      expect(st.sends).toHaveLength(17);
      expect(scans).toBe(1 + 4);
      expect(logs.filter((m) => m.includes("perp list not read"))).toHaveLength(4);
      refuse = false;
      t += 10_000; await keeper.pokeMarks(NOW + 70); await new Promise((r) => setTimeout(r, 0));
      expect(scans).toBe(6);
      t += 2_000; await keeper.pokeMarks(NOW + 72); await new Promise((r) => setTimeout(r, 0));
      expect(scans).toBe(6); // read: not again for 30 s
    } finally { Date.now = realNow; }
  });
  it("uses the last blockhash up to 50 s old while newer reads fail, then waits for a fresh one", async () => {
    const { c, keeper, st } = await pokeWorld();
    c.lists.PerpMarket = [perp(PerpA)];
    const realNow = Date.now; let t = realNow();
    Date.now = () => t;
    const good = (c as any).rpc.getLatestBlockhash;
    try {
      await keeper.pokeMarks(NOW);
      (c as any).rpc.getLatestBlockhash = () => { st.blockhashes++; return { send: async () => { throw new Error("HTTP error (429): Too Many Requests"); } }; };
      for (let i = 1; i <= 24; i++) { t += 2_000; await keeper.pokeMarks(NOW + 2 * i); await new Promise((r) => setTimeout(r, 0)); }
      expect(st.sends).toHaveLength(25); // up to 48 s old: still used
      (c as any).rpc.getLatestBlockhash = good;
      t += 4_000; await keeper.pokeMarks(NOW + 52); // 52 s old: this poke waits for a fresh read
      expect(st.sends).toHaveLength(26);
      const reads = st.blockhashes;
      t += 2_000; await keeper.pokeMarks(NOW + 54);
      expect([st.sends.length, st.blockhashes]).toEqual([27, reads]); // the fresh one is cached again
    } finally { Date.now = realNow; }
  });
  it("sends each poke through the poke RPC too and once more through it a second later; one taker is enough; no URL in the log", async () => {
    const { c, keeper, st } = await pokeWorld();
    c.lists.PerpMarket = [perp(PerpA)];
    const extra: string[] = [];
    let extraFails = false;
    (keeper as any).pokeRpcs = [{ sendTransaction: (wire: string) => ({ send: async () => { if (extraFails) throw new Error("HTTP error (500) at https://devnet.private-rpc.example/?api-key=SECRET123"); extra.push(wire); return "sig"; } }) }];
    const logs: string[] = []; (keeper as any).log = (m: string, x?: Record<string, unknown>) => logs.push(m + " " + JSON.stringify(x ?? {}));
    expect((await keeper.pokeMarks(NOW)).map((a) => a.ok)).toEqual([true]);
    expect([st.sends.length, extra.length]).toEqual([1, 1]);
    expect(extra[0]).toBe(st.sends[0]!.wire);
    await new Promise((r) => setTimeout(r, 1_100));
    expect([st.sends.length, extra.length]).toEqual([1, 2]); // the resend goes through the poke RPC, not the busy public one
    expect(extra[1]).toBe(st.sends[0]!.wire); // the same signed transaction: lands once, one fee
    // the main RPC refuses (429), the poke RPC takes it: sent
    (c as any).rpc.sendTransaction = () => ({ send: async () => { throw new Error("HTTP error (429): Too Many Requests"); } });
    (keeper as any).pokeSentAt.clear();
    expect((await keeper.pokeMarks(NOW)).map((a) => a.ok)).toEqual([true]);
    // both refuse: not sent, and the private URL's key is not logged
    extraFails = true;
    (keeper as any).pokeSentAt.clear();
    expect((await keeper.pokeMarks(NOW)).map((a) => a.ok)).toEqual([false]);
    expect(logs.join("\n")).not.toContain("SECRET123");
    expect(logs.join("\n")).toContain("https://devnet.private-rpc.example/…");
  });
  it("a stalled poke RPC does not hold the pass; a stalled main RPC holds it at most 5 s, and the poke RPC's answer counts", async () => {
    const { c, keeper, st } = await pokeWorld();
    c.lists.PerpMarket = [perp(PerpA)];
    let extraOk = 0;
    const hang = { send: () => new Promise(() => undefined) };
    (keeper as any).pokeRpcs = [{ sendTransaction: () => hang }];
    let t0 = Date.now();
    expect((await keeper.pokeMarks(NOW)).map((a) => a.ok)).toEqual([true]);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(st.sends).toHaveLength(1);
    (keeper as any).pokeRpcs = [{ sendTransaction: () => ({ send: async () => { extraOk++; return "sig"; } }) }];
    (c as any).rpc.sendTransaction = () => hang;
    (keeper as any).pokeSentAt.clear();
    t0 = Date.now();
    expect((await keeper.pokeMarks(NOW)).map((a) => a.ok)).toEqual([true]);
    expect(Date.now() - t0).toBeLessThan(6_500);
    expect(extraOk).toBe(2); // the send and, while the main RPC hung, the resend a second later
  }, 15_000);
  it("starts passes on the clock even when one is slow", async () => {
    let started = 0;
    const k = { pokeMarks: async () => { started++; await new Promise((r) => setTimeout(r, 300)); return []; } } as unknown as Keeper;
    const ac = new AbortController();
    const run = runPokes(k, 50, ac.signal);
    await new Promise((r) => setTimeout(r, 1050));
    ac.abort();
    await run;
    expect(started).toBeGreaterThanOrEqual(4); // one every 250 ms; waiting for each pass (300 ms, then 250 ms) would have started 2
  });
});

describe("refused actions back off (not re-sent every pass forever)", () => {
  const refuse = (c: Mock, err: () => Error) => { (c as any).send = async (ixs: Instruction[], opts: any) => { c.sent.push({ names: ixs.map((i: any) => i.name), opts }); throw err(); }; };
  const act = (k: Keeper, target = "T1") => (k as any).act("resolve_market", target, async () => []) as Promise<any>;
  it("a program refusal that is not about time: 10 min, then 20, 40, capped at 1 h; other targets and a success are not held", async () => {
    const { c, keeper } = await world();
    refuse(c, () => new ChainError("refused", { code: 6017, errorName: "WrongVerdict" }));
    const realNow = Date.now; let t = realNow();
    Date.now = () => t;
    try {
      expect(await act(keeper)).toMatchObject({ ok: false, error: "WrongVerdict" });
      expect(await act(keeper)).toMatchObject({ ok: false, error: "WrongVerdict", backedOff: true });
      expect(c.sent).toHaveLength(1);
      await act(keeper, "T2"); expect(c.sent).toHaveLength(2); // another target: its own record
      t += 10 * 60_000 - 1; await act(keeper); expect(c.sent).toHaveLength(2);
      t += 1; await act(keeper); expect(c.sent).toHaveLength(3); // refused again: 20 min
      t += 20 * 60_000 - 1; await act(keeper); expect(c.sent).toHaveLength(3);
      t += 1; await act(keeper); expect(c.sent).toHaveLength(4); // 40 min
      t += 40 * 60_000; await act(keeper); expect(c.sent).toHaveLength(5); // 80 min -> capped at 60
      t += 60 * 60_000; await act(keeper); expect(c.sent).toHaveLength(6);
      // it lands: the record is cleared
      (c as any).send = async (_ixs: Instruction[], opts: any) => { c.sent.push({ names: [], opts }); return { signature: "ok", slot: 1, events: [], logs: [] }; };
      t += 60 * 60_000; expect(await act(keeper)).toMatchObject({ ok: true });
      expect((keeper as any).refused.size).toBe(1); // only T2 is left
    } finally { Date.now = realNow; }
  });
  it("timing answers (TooEarly, DrawTooEarly, SlotHashUnavailable, NotEnoughResolvers ...), transport errors and claim_seed_dispute retry every pass", async () => {
    const { c, keeper } = await world();
    for (const name of ["TooEarly", "DrawTooEarly", "SlotHashUnavailable", "NotEnoughResolvers", "BeforeCut", "CloseNotReady"]) {
      refuse(c, () => new ChainError("not yet", { code: 6000, errorName: name }));
      const before = c.sent.length;
      await act(keeper, name); await act(keeper, name);
      expect(c.sent.length - before).toBe(2);
    }
    refuse(c, () => new ChainError("blockhash expired", { permanent: false }));
    await act(keeper, "X"); await act(keeper, "X");
    refuse(c, () => new Error("fetch failed"));
    await act(keeper, "Y"); await act(keeper, "Y");
    refuse(c, () => new ChainError("refused", { code: 6017, errorName: "WrongVerdict" }));
    await (keeper as any).act("claim_seed_dispute", "Z", async () => []); await (keeper as any).act("claim_seed_dispute", "Z", async () => []);
    expect(c.sent.filter((s) => s.opts).length).toBe(12 + 6);
  });
  it("a close refused for good is not sent again, and its call is not read again every closeouts pass", async () => {
    const { c, keeper, stream } = await world();
    const callAddr = (await generateKeyPairSigner()).address;
    c.lists.Call = [{ address: callAddr, data: call(stream, { open_positions: 0 }) }];
    let reads = 0; const orig = c.account.bind(c); (c as any).account = async (p: any, a: string, n?: string) => { if (a === callAddr) reads++; return orig(p, a, n); };
    refuse(c, () => new ChainError("refused", { code: 6047, errorName: "BadRentReceiver" }));
    await keeper.closeouts(NOW);
    await keeper.closeouts(NOW + 10); // read again (acted on last pass), the refusal is answered from memory: nothing sent
    await keeper.closeouts(NOW + 20); // nothing was sent last pass: the call waits CLOSE_RECHECK_SECS
    expect(c.sent.filter((s) => s.names.includes("close_call"))).toHaveLength(1);
    expect(reads).toBe(2);
  });
});

describe("KEEPER_CLOSE_SCAN reaches the keeper", () => {
  it("main.ts reads it, the compose file passes it, the devnet box sets 40", async () => {
    const { readFileSync } = await import("node:fs");
    const root = new URL("../../../", import.meta.url);
    const read = (p: string) => readFileSync(new URL(p, root), "utf8");
    expect(read("services/indexer/src/keeper/main.ts")).toMatch(/closeScan: num\(env\.KEEPER_CLOSE_SCAN, 200\)/);
    expect(read("deploy/docker-compose.yml")).toMatch(/KEEPER_CLOSE_SCAN: \$\{KEEPER_CLOSE_SCAN:-200\}/);
    expect(read("deploy/indexer/remote-setup.sh")).toMatch(/echo "KEEPER_CLOSE_SCAN=\$\{KEEPER_CLOSE_SCAN:-40\}"/);
  });
  it("closeScan bounds the calls read per closeouts pass", async () => {
    const { c, stream } = await world();
    const k = new Keeper({ client: c, signer: await generateKeyPairSigner(), now: async () => NOW, closeScan: 40 });
    c.lists.Call = await Promise.all(Array.from({ length: 100 }, async () => ({ address: (await generateKeyPairSigner()).address, data: call(stream, { settled_at: BigInt(NOW - 60), open_positions: 1 }) })));
    let reads = 0; const orig = c.account.bind(c); (c as any).account = async (p: any, a: string, n?: string) => { if (n === "Call") reads++; return orig(p, a, n); };
    await k.closeouts(NOW);
    expect(reads).toBe(40);
  });
});
