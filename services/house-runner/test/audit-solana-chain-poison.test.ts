// Audit verify-house: OFF-HOUSE-KEEPERS-1 / -11 (house-runner side). Asserts CORRECT behaviour.
import { describe, expect, it } from "vitest";
import { generateKeyPairSigner } from "@solana/kit";
import { signerFromSeed, sha256, utf8ToBytes } from "@onair/house-sim";
import { SolanaHouseChain } from "../src/solana-chain.ts";
import { base58Encode } from "../src/chain/idl-codec.ts";

const SYSTEM = "11111111111111111111111111111111";
const feed = signerFromSeed(sha256(utf8ToBytes("audit feed")));
const feedAddr = base58Encode(feed.publicKey);

async function mk() {
  const keeper = await generateKeyPairSigner();
  const authority = (await generateKeyPairSigner()).address;
  const stream = (await generateKeyPairSigner()).address;
  const call = (await generateKeyPairSigner()).address;
  const logs: string[] = [];
  const chain = new SolanaHouseChain({ rpcUrl: "http://127.0.0.1:1", keeper, feed, houseAuthority: authority, streams: { botball: stream } as any, log: (m) => logs.push(m) });
  const creator = await chain.client.pdas.core.creator(authority);
  const verdictAddr = await chain.client.pdas.proof.verdict(creator, call);
  const poisoned = new Set<string>();
  const sent: unknown[] = [];
  const c: any = chain.client;
  const origAccount = c.account.bind(c);
  c.fetchRaw = async (a: string) => (poisoned.has(a) ? { data: new Uint8Array(0), owner: SYSTEM, lamports: 890_880n } : null);
  c.account = async (p: string, a: string, name?: string) => {
    if (name === "Creator") return { feed_key: feedAddr, is_house: true };
    if (name === "Call") return { phase: 1, stream, drand_round: 7n };
    if (name === "Stream") return { creator, mode: 0, is_house: true };
    if (name === "Commitment") return { revealed: true, hash: new Uint8Array(32) };
    return origAccount(p, a, name);
  };
  c.send = async (...args: unknown[]) => { sent.push(args); return { signature: "sig", slot: 1 }; };
  (chain as any).checkBond = async () => [];
  (chain as any).calls = { botball: { "1": call } };
  return { chain, logs, poisoned, verdictAddr, creator, call, sent };
}

function verdictMsg(): Uint8Array {
  const m = new Uint8Array(218);
  m.set(new TextEncoder().encode("ONAIR/HOUSE/VERDICT/v1"), 0);
  new DataView(m.buffer).setBigUint64(23, 1n, true);
  new DataView(m.buffer).setBigUint64(31, 7n, true);
  m[215] = 1;
  return m;
}

describe("OFF-HOUSE-KEEPERS-1: house settle with System-owned account at the Verdict PDA", () => {
  it("settle() does not fail with an owner-mismatch error", async () => {
    const t = await mk();
    t.poisoned.add(t.verdictAddr);
    await t.chain.settle({ channel: "botball", windowId: 1, outcome: "YES", verdictMsg: verdictMsg() } as any).catch(() => undefined); // a settle that gives up rejects now (the runner keeps its pending marker)
    await t.chain.drain();
    const owner = t.chain.failures.filter((f) => /is owned by/.test(f.error));
    expect(owner).toEqual([]);
  });
});

describe("OFF-HOUSE-KEEPERS-11: Commitment PDA pre-funded", () => {
  it("commitHouseConfig does not fail with an owner-mismatch error", async () => {
    const t = await mk();
    const root = "ab".repeat(32);
    const subject = base58Encode(Uint8Array.from(Buffer.from(root, "hex")));
    t.poisoned.add(await t.chain.client.pdas.proof.commit(t.creator, subject, 1));
    const c: any = t.chain.client;
    const prev = c.account;
    c.account = async (p: string, a: string, name?: string) => (name === "Commitment" ? (await c.fetchRaw(a), prev.call(c, p, a, name)) : prev(p, a, name));
    // use the real account() for this one
    const real = Object.getPrototypeOf(c).account.bind(c);
    c.account = async (p: string, a: string, name?: string) => (name === "Commitment" ? real(p, a, name) : prev(p, a, name));
    await t.chain.commitHouseConfig({ configRoot: root });
    await t.chain.drain();
    expect(t.chain.failures.filter((f) => /is owned by/.test(f.error))).toEqual([]);
  });
});
