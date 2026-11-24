import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalJson, rationaleHash } from "../src/canonical.js";
import { signIntent, verifyIntent } from "../src/chain/adapter.js";
import { AgentKey, base58, verifySignature } from "../src/keys.js";

describe("canonical JSON and rationale hashing", () => {
  it("does not depend on key order, at any depth", () => {
    const a = { b: 1, a: { y: [1, { q: true, p: null }], x: "s" } };
    const b = { a: { x: "s", y: [1, { p: null, q: true }] }, b: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(canonicalJson(a)).toBe('{"a":{"x":"s","y":[1,{"p":null,"q":true}]},"b":1}');
    expect(rationaleHash(a).hex).toBe(rationaleHash(b).hex);
  });

  it("is sha256 of the canonical UTF-8 bytes and returns the 32 bytes for the approve call", () => {
    const r = { v: 1, agent: "oracle", move: { action: "deposit_liquidity", amount: 250_000_000n } };
    const h = rationaleHash(r);
    expect(h.canonical).toBe('{"agent":"oracle","move":{"action":"deposit_liquidity","amount":"250000000"},"v":1}');
    expect(h.hex).toBe(createHash("sha256").update(h.canonical, "utf8").digest("hex"));
    expect(h.bytes).toHaveLength(32);
    expect(Buffer.from(h.bytes).toString("hex")).toBe(h.hex);
  });

  it("pins a known vector so the format cannot drift silently", () => {
    const r = {
      v: 1,
      agent: "sentinel",
      mode: "play",
      slot: 123456,
      move: { action: "set_seed_size", amount: "0", params: { seedPerSide: "37500000" } },
      review: { approve: true, riskFlags: [], reasons: ["Fits policy."] },
      metrics: { utilBps: 6500, ratio: 0.25, neg: -0 },
      label: "Botball – prime time ✓",
    };
    expect(rationaleHash(r).canonical).toBe(
      '{"agent":"sentinel","label":"Botball – prime time ✓","metrics":{"neg":0,"ratio":0.25,"utilBps":6500},"mode":"play","move":{"action":"set_seed_size","amount":"0","params":{"seedPerSide":"37500000"}},"review":{"approve":true,"reasons":["Fits policy."],"riskFlags":[]},"slot":123456,"v":1}',
    );
    // Any change to this hash means on-chain rationale hashes would no longer reproduce.
    expect(rationaleHash(r).hex).toBe("7f2dfaaed8090f4a10de5566091f02bf9020a90f9e17c259623d6fea433f14b3");
    expect(rationaleHash(structuredClone(r)).hex).toBe(rationaleHash(r).hex);
  });

  it("changes when anything in the rationale changes", () => {
    const base = { v: 1, move: { amount: "100" }, review: { approve: true } };
    const h = rationaleHash(base).hex;
    expect(rationaleHash({ ...base, move: { amount: "101" } }).hex).not.toBe(h);
    expect(rationaleHash({ ...base, review: { approve: false } }).hex).not.toBe(h);
    expect(rationaleHash({ ...base, extra: null }).hex).not.toBe(h);
  });

  it("drops undefined keys and sorts by UTF-16 code units", () => {
    expect(canonicalJson({ a: undefined, b: 2 })).toBe('{"b":2}');
    expect(canonicalJson({ "é": 1, z: 2, Z: 3 })).toBe('{"Z":3,"z":2,"é":1}');
  });

  it("rejects values with no stable encoding", () => {
    expect(() => canonicalJson({ x: NaN })).toThrow();
    expect(() => canonicalJson({ x: Infinity })).toThrow();
    expect(() => canonicalJson([1, undefined])).toThrow();
    expect(() => canonicalJson({ f: () => 1 })).toThrow();
  });
});

describe("agent keys and signed intents", () => {
  it("signs and verifies like a Solana Ed25519 keypair", () => {
    const k = AgentKey.generate();
    const msg = new TextEncoder().encode("hello");
    const sig = k.sign(msg);
    expect(sig).toHaveLength(64);
    expect(verifySignature(k.publicKey, msg, sig)).toBe(true);
    expect(verifySignature(k.publicKey, new TextEncoder().encode("hellO"), sig)).toBe(false);
    expect(base58.decode(k.address)).toEqual(k.publicKey);
  });

  it("loads a 64-byte Solana keypair and rejects a mismatched one", () => {
    // RFC 8032 test vector 1: seed -> public key.
    const seed = Buffer.from("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60", "hex");
    const pub = Buffer.from("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "hex");
    const k = AgentKey.fromSolanaKeypair([...seed, ...pub]);
    expect(Buffer.from(k.publicKey).toString("hex")).toBe(pub.toString("hex"));
    const bad = [...seed, ...Buffer.alloc(32)];
    expect(() => AgentKey.fromSolanaKeypair(bad)).toThrow(/does not match/);
    expect(() => AgentKey.fromSolanaKeypair([1, 2, 3])).toThrow(/64 bytes/);
    expect(JSON.stringify(k)).not.toContain(seed.toString("hex"));
  });

  it("binds an intent to its action and exact args", () => {
    const k = AgentKey.generate();
    const args = { vault: "oracle", mode: "play", proposalId: "p1", rationaleHash: "ab".repeat(32) };
    const intent = signIntent(k, "approveMove", args);
    expect(verifyIntent(intent, "approveMove", args)).toBe(true);
    expect(verifyIntent(intent, "proposeMove", args)).toBe(false);
    expect(verifyIntent(intent, "approveMove", { ...args, rationaleHash: "cd".repeat(32) })).toBe(false);
    const other = AgentKey.generate();
    expect(verifyIntent({ ...intent, signer: other.address }, "approveMove", args)).toBe(false);
  });
});
