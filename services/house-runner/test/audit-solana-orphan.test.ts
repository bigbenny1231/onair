// Round 2: orphan opens (send errored but the tx landed), lock_at read retries, void retries, stream mode.
import { describe, expect, it } from "vitest";
import { generateKeyPairSigner } from "@solana/kit";
import { signerFromSeed, sha256, utf8ToBytes } from "@onair/house-sim";
import { SolanaHouseChain, windowCommitment } from "../src/solana-chain.ts";
import { base58Encode } from "../src/chain/idl-codec.ts";

const feed = signerFromSeed(sha256(utf8ToBytes("orphan feed")));
const feedAddr = base58Encode(feed.publicKey);
const args = { channel: "botball" as const, windowId: 1, questionId: 101, question: "q", secretHash: "00", openAtMs: 1, lockAtMs: 2, secret: new Uint8Array(32).fill(7) };

async function mk(opts: { mode?: number } = {}) {
  const keeper = await generateKeyPairSigner();
  const authority = (await generateKeyPairSigner()).address;
  const stream = (await generateKeyPairSigner()).address;
  const logs: string[] = [];
  const chain = new SolanaHouseChain({ rpcUrl: "http://127.0.0.1:1", keeper, feed, houseAuthority: authority, streams: { botball: stream } as never, log: (m) => logs.push(m), pollMs: 1 });
  const creator = await chain.client.pdas.core.creator(authority);
  const c: any = chain.client;
  const st = {
    callOnChain: null as null | Record<string, unknown>,
    lockReads: 0,
    lockFailures: 0,
    sendMode: "ok" as "ok" | "throw-landed" | "throw-lost",
    sends: [] as unknown[],
    now: 1_000,
  };
  c.fetchRaw = async () => null;
  c.now = async () => st.now;
  c.account = async (_p: string, addr: string, name?: string) => {
    if (name === "Creator") return { feed_key: feedAddr, is_house: true };
    if (name === "Stream") return { creator, mode: opts.mode ?? 0, is_house: true, next_call: 1n };
    if (name === "Call") {
      if (st.lockFailures > 0 && st.callOnChain) { st.lockFailures -= 1; throw new Error("rpc 503"); }
      st.lockReads += 1;
      return st.callOnChain && addr ? st.callOnChain : null;
    }
    return null;
  };
  c.send = async (ixs: unknown[]) => {
    st.sends.push(ixs);
    // the open tx (2 ixs) creates the call when "landed"
    if (ixs.length === 2 && st.sendMode !== "throw-lost") {
      const call = (chain as any).pending.botball?.["1"] as string;
      st.callOnChain = { phase: 0, stream, drand_round: 0n, lock_at: 5_000n, secret_hash: windowCommitment(call, args.secret) };
    }
    if (ixs.length === 2 && st.sendMode !== "ok") throw new Error("confirm timed out");
    return { signature: "sig", slot: 1 };
  };
  (chain as any).checkBond = async () => [];
  (chain as any).ixs = new Proxy((chain as any).ixs, { get: (t, k) => (k === "voidForward" ? async () => ({ kind: "void" }) : k === "openCall" || k === "commitQuestions" ? async () => ({ kind: String(k) }) : t[k]) });
  return { chain, st, logs };
}

describe("orphan opens", () => {
  it("a send that errors but landed is adopted: the call is recorded and its lock_at returned", async () => {
    const t = await mk();
    t.st.sendMode = "throw-landed";
    const r = await t.chain.openCall(args);
    expect(r).toEqual({ lockAtMs: 5_000_000 });
    expect(t.chain.callFor("botball", 1)).toBeTruthy();
    expect((t.chain as any).pending.botball?.["1"]).toBeUndefined();
  });

  it("a send that errors and did not land leaves a pending call; abandonOpen finds nothing to void, and a late landing is voided", async () => {
    const t = await mk();
    t.st.sendMode = "throw-lost";
    expect(await t.chain.openCall(args)).toBeUndefined();
    expect(t.chain.callFor("botball", 1)).toBeUndefined();
    const pending = (t.chain as any).pending.botball["1"] as string;
    expect(pending).toBeTruthy();
    // the tx lands late (before its blockhash expired): a call with our commitment shows up
    t.st.callOnChain = { phase: 0, stream: "s", drand_round: 0n, lock_at: 5_000n, secret_hash: windowCommitment(pending, args.secret) };
    t.st.sends.length = 0;
    await t.chain.abandonOpen({ channel: "botball", windowId: 1, reason: "timeout" });
    expect((t.chain as any).voided.has(pending)).toBe(true);
    expect(t.st.sends).toHaveLength(1); // void_forward
    expect(t.chain.callFor("botball", 1)).toBe(pending);
  });

  it("abandonOpen with nothing on chain clears the pending marker and sends nothing", async () => {
    const t = await mk();
    t.st.sendMode = "throw-lost";
    await t.chain.openCall(args);
    t.st.sends.length = 0;
    await t.chain.abandonOpen({ channel: "botball", windowId: 1, reason: "timeout" });
    expect(t.st.sends).toHaveLength(0);
    expect((t.chain as any).pending.botball?.["1"]).toBeUndefined();
  });

  it("voidCall finds an unconfirmed (pending) call too", async () => {
    const t = await mk();
    t.st.sendMode = "throw-lost";
    await t.chain.openCall(args);
    const pending = (t.chain as any).pending.botball["1"] as string;
    t.st.callOnChain = { phase: 0, stream: "s", drand_round: 0n, lock_at: 5_000n, secret_hash: windowCommitment(pending, args.secret) };
    t.st.sends.length = 0;
    await t.chain.voidCall({ channel: "botball", windowId: 1, reason: "restart" });
    await t.chain.drain();
    expect(t.st.sends).toHaveLength(1);
  });
});

describe("lock_at read and stream mode", () => {
  it("lock_at is read again after an RPC error", async () => {
    const t = await mk();
    t.st.sendMode = "ok";
    // fail the first two Call reads after the open
    const orig = (t.chain.client as any).account;
    let n = 0;
    (t.chain.client as any).account = async (p: string, a: string, name?: string) => {
      if (name === "Call" && t.st.callOnChain && n++ < 2) throw new Error("rpc 503");
      return orig(p, a, name);
    };
    expect(await t.chain.openCall(args)).toEqual({ lockAtMs: 5_000_000 });
  });

  it("lock_at that stays unreadable resolves with no lock time (the runner then voids the call)", async () => {
    const t = await mk();
    const orig = (t.chain.client as any).account;
    (t.chain.client as any).account = async (p: string, a: string, name?: string) => {
      if (name === "Call" && t.st.callOnChain) throw new Error("rpc down");
      return orig(p, a, name);
    };
    expect(await t.chain.openCall(args)).toBeUndefined();
    expect(t.chain.callFor("botball", 1)).toBeTruthy();
  });

  it("modeFor reports the stream's mode once read", async () => {
    const real = await mk({ mode: 1 });
    expect(real.chain.modeFor("botball")).toBeUndefined();
    await real.chain.openCall(args);
    expect(real.chain.modeFor("botball")).toBe("real");
    const play = await mk({ mode: 0 });
    await play.chain.openCall(args);
    expect(play.chain.modeFor("botball")).toBe("play");
  });
});
