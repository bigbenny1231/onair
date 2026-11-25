/** Final round: the house runner posts the relay's finished-day archive digests on chain as memos, in order, once each. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { archiveMerkleRoot, parseArchiveMemo } from "@onair/house-sim";
import { ArchiveDigestPoster, memoOf } from "../src/archive-digest.ts";
import { MEMO_PROGRAM, SolanaHouseChain } from "../src/solana-chain.ts";

const leaf = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
function relay(days: Record<string, { leaves: string[]; complete: boolean; lie?: boolean }>) {
  return (async (url: string) => {
    const u = new URL(url);
    const day = u.searchParams.get("day");
    const body = !day
      ? { v: 1, days: Object.entries(days).map(([d, x]) => ({ day: d, count: x.leaves.length, root: archiveMerkleRoot(x.leaves), complete: x.complete })) }
      : days[day] ? { v: 1, day, count: days[day]!.leaves.length, root: days[day]!.lie ? "ab".repeat(32) : archiveMerkleRoot(days[day]!.leaves), complete: days[day]!.complete, leaves: days[day]!.leaves.map((l, i) => ({ channel: "botball", windowId: i, leaf: l })) } : null;
    return { ok: body !== null, status: body ? 200 : 404, json: async () => body } as Response;
  }) as unknown as typeof fetch;
}

describe("archive digest poster", () => {
  it("posts each finished day once, oldest first, chained by the previous root; never an unfinished day; survives a restart", async () => {
    const memos: string[] = [];
    const stateFile = join(mkdtempSync(join(tmpdir(), "digest-")), "state.json");
    const days = { "2026-11-22": { leaves: [leaf(1), leaf(2), leaf(3)], complete: true }, "2026-11-23": { leaves: [leaf(4)], complete: true }, "2026-11-24": { leaves: [leaf(5)], complete: false } };
    const mk = () => new ArchiveDigestPoster({ relayUrl: "http://relay", fetch: relay(days), postMemo: async (t) => (memos.push(t), `sig${memos.length}`), stateFile });
    const p = mk();
    expect(await p.tick()).toEqual(["2026-11-22", "2026-11-23"]);
    const [m1, m2] = memos.map((m) => parseArchiveMemo(m)!);
    expect(m1).toEqual({ day: "2026-11-22", count: 3, root: archiveMerkleRoot([leaf(1), leaf(2), leaf(3)]), prevRoot: "0".repeat(64) });
    expect(m2!.prevRoot).toBe(m1!.root);
    expect(await p.tick()).toEqual([]); // 2026-11-24 is not over
    days["2026-11-24"]!.complete = true;
    expect(await mk().tick()).toEqual(["2026-11-24"]); // a new process reads its state: nothing is posted twice
    expect(memos).toHaveLength(3);
    expect(parseArchiveMemo(memos[2]!)!.prevRoot).toBe(m2!.root);
    expect(mk().status().last).toMatchObject({ day: "2026-11-24", signature: "sig3" });
  });
  it("does not take the relay's root on trust: a digest that does not match its leaves posts nothing", async () => {
    const memos: string[] = [];
    const p = new ArchiveDigestPoster({ relayUrl: "http://relay", fetch: relay({ "2026-11-22": { leaves: [leaf(1)], complete: true, lie: true } }), postMemo: async (t) => (memos.push(t), "s") });
    await expect(p.tick()).rejects.toThrow(/does not match its own leaves/);
    expect(memos).toEqual([]);
  });
  it("a failed post is retried on the next tick and the day is not skipped", async () => {
    let fail = true;
    const memos: string[] = [];
    const p = new ArchiveDigestPoster({ relayUrl: "http://relay", fetch: relay({ "2026-11-22": { leaves: [leaf(1)], complete: true }, "2026-11-23": { leaves: [leaf(2)], complete: true } }), postMemo: async (t) => { if (fail) { fail = false; throw new Error("rpc down"); } memos.push(t); return `s${memos.length}`; } });
    await expect(p.tick()).rejects.toThrow(/rpc down/);
    expect(await p.tick()).toEqual(["2026-11-22", "2026-11-23"]);
    expect(parseArchiveMemo(memos[0]!)!.day).toBe("2026-11-22");
  });
  it("ZR5 L2: a post that threw but landed is found on chain and not posted again; one that did not land is retried with the same text", async () => {
    const days = { "2026-11-22": { leaves: [leaf(1)], complete: true } };
    const landed: string[] = [];
    let attempts = 0;
    const stateFile = join(mkdtempSync(join(tmpdir(), "digest-")), "state.json");
    const mk = (findMemo?: (t: string) => Promise<string | null>) => new ArchiveDigestPoster({
      relayUrl: "http://relay", fetch: relay(days), stateFile, findMemo,
      postMemo: async (t) => { attempts += 1; landed.push(t); throw new Error("timeout waiting for confirmation"); },
    });
    await expect(mk().tick()).rejects.toThrow(/timeout/); // it landed all the same
    expect(attempts).toBe(1);
    // restart (the pending text is on disk): the chain has it, so nothing is posted again
    const p2 = mk(async (t) => (landed.includes(t) ? "SIG_LANDED" : null));
    expect(await p2.tick()).toEqual(["2026-11-22"]);
    expect(attempts).toBe(1);
    expect(p2.status().last).toMatchObject({ day: "2026-11-22", signature: "SIG_LANDED" });
    // a post that did not land is retried, with the identical text
    const days2 = { "2026-11-23": { leaves: [leaf(2)], complete: true } };
    const texts: string[] = [];
    const p3 = new ArchiveDigestPoster({ relayUrl: "http://relay", fetch: relay(days2), findMemo: async () => null, postMemo: async (t) => { texts.push(t); if (texts.length === 1) throw new Error("rpc down"); return "S"; } });
    await expect(p3.tick()).rejects.toThrow(/rpc down/);
    expect(await p3.tick()).toEqual(["2026-11-23"]);
    expect(texts[0]).toBe(texts[1]);
  });
  it("memo text is the format house-sim parses, and a relay that is down or empty posts nothing", async () => {
    expect(parseArchiveMemo(memoOf({ day: "2026-11-22", count: 2, root: "cd".repeat(32) }, "ef".repeat(32)))).toMatchObject({ count: 2 });
    const none = new ArchiveDigestPoster({ relayUrl: "http://relay", fetch: (async () => ({ ok: true, status: 200, json: async () => ({ days: [] }) })) as never, postMemo: async () => { throw new Error("never"); } });
    expect(await none.tick()).toEqual([]);
  });
});

describe("SolanaHouseChain.postMemo builds a memo transaction signed by the keeper", () => {
  it("one SPL Memo instruction, the keeper as its signer and the fee payer", async () => {
    const sent: any[] = [];
    const chain = Object.create(SolanaHouseChain.prototype) as any;
    const keeper = { address: "Keeper1111111111111111111111111111111111111" };
    chain.ready = async () => ({ keeper, creator: "C" });
    chain.client = { send: async (ixs: any[], o: any) => (sent.push({ ixs, o }), { signature: "SIG" }) };
    const sig = await chain.postMemo("onair-archive-v1 2026-11-22 1 " + "ab".repeat(32) + " " + "0".repeat(64));
    expect(sig).toBe("SIG");
    expect(sent[0].ixs).toHaveLength(1);
    expect(sent[0].ixs[0].programAddress).toBe(MEMO_PROGRAM);
    expect(sent[0].ixs[0].accounts[0].address).toBe(keeper.address);
    expect(sent[0].ixs[0].accounts[0].signer).toBe(keeper);
    expect(new TextDecoder().decode(sent[0].ixs[0].data)).toMatch(/^onair-archive-v1 2026-11-22 1 /);
    expect(sent[0].o.payer).toBe(keeper);
    await expect(chain.postMemo("x".repeat(600))).rejects.toThrow(/too long/);
  });
});
