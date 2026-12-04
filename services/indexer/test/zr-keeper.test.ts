// Zero-residual round, P5-01 (close cranks, process_withdrawals) and P5-02 (priority fee, rebroadcast, fresh retry, concurrency).
import { describe, expect, it } from "vitest";
import { generateKeyPairSigner, type Instruction } from "@solana/kit";
import { ChainError, OnairClient, SYSTEM_PROGRAM } from "../src/chain/onair-client.ts";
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

describe("perp mark pokes on a slow chain", () => {
  const perp = (addr: string) => ({ address: addr, data: { settle_kind: 0, cut_ts: BigInt(NOW + 3600), last_mark_ts: BigInt(NOW - 60), pm_market: "PmMarket111111111111111111111111111111111111" } });
  it("does not send a second poke for a perp while the first may still be confirming", async () => {
    const { c, keeper } = await world();
    c.lists.PerpMarket = [perp("PerpA111111111111111111111111111111111111111")];
    (keeper as any).ixs.pokeMark = async (m: string) => ({ programAddress: ZERO, accounts: [], data: new Uint8Array(), name: `poke:${m}` });
    expect(await keeper.pokeMarks(NOW)).toHaveLength(1);
    expect(await keeper.pokeMarks(NOW)).toHaveLength(0); // the chain still shows the old sample; the poke was sent a moment ago
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0]!.opts.priorityFee).toBeUndefined(); // pokes skip the keeper's priority fee (one every 5 s per perp)
  });
  it("pokes each perp about every 3 s, reading the perp list at most every 30 s", async () => {
    const { c, keeper } = await world();
    c.lists.PerpMarket = [perp("PerpA111111111111111111111111111111111111111")];
    (keeper as any).ixs.pokeMark = async (m: string) => ({ programAddress: ZERO, accounts: [], data: new Uint8Array(), name: `poke:${m}` });
    let scans = 0; const orig = c.accounts.bind(c); (c as any).accounts = async (p: any, name: string, f?: any) => { if (name === "PerpMarket") scans++; return orig(p, name, f); };
    const realNow = Date.now; let t = realNow();
    Date.now = () => t;
    try {
      await keeper.pokeMarks(NOW);
      t += 2_000; await keeper.pokeMarks(NOW + 2); // under 3 s: not again
      t += 1_000; await keeper.pokeMarks(NOW + 3); // 3 s after the first: poked again
      expect(c.sent).toHaveLength(2);
      expect(scans).toBe(1);
      t += 30_000; await keeper.pokeMarks(NOW + 33);
      expect(scans).toBe(2);
    } finally { Date.now = realNow; }
  });
  it("starts passes on the clock while earlier ones wait for confirmation", async () => {
    let started = 0;
    const k = { now: async () => NOW, pokeMarks: async () => { started++; await new Promise((r) => setTimeout(r, 300)); return []; } } as unknown as Keeper;
    const ac = new AbortController();
    const run = runPokes(k, 50, ac.signal);
    await new Promise((r) => setTimeout(r, 1050));
    ac.abort();
    await run;
    expect(started).toBeGreaterThanOrEqual(4); // one every 250 ms; waiting for each pass (300 ms, then 250 ms) would have started 2
  });
});
