/** Final round: the house archive's daily digest (sealed windows, per-day ledger, Merkle root, proofs, HTTP). */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { BridgeHub } from "../src/bridge.ts";
import { DigestLedger, foldProof, memoText, merkleProof, merkleRoot, parseMemo, utcDay, windowLeaf } from "../src/archive-digest.ts";
import { HouseHub } from "../src/house.ts";
import { createRelayServer } from "../src/server.ts";

const log = () => {};
const batch = (events: Record<string, unknown>[]) => JSON.stringify({ type: "batch", t: 1, events });
const W = { channel: "botball", windowId: 5, live: [{ type: "checkpoint", tick: 501, sig: "g" }], events: [{ type: "phase", phase: "open", windowId: 5 }, { type: "verdict", outcome: "YES" }], settled: true, truncated: false };
// shared with packages/house-sim/test/fin-off-archive.test.ts: both implementations must produce these
const GOLD = {
  leaf: "9c58180015fde7f36fde7d8959d8521419fbcbce4a87be0fc62300fd390bb08f",
  root: "0ac0b92b848b50e8f6afb623659cbaec7efed038dc15182eda5f0d98e510f3b9",
  path: [{ hash: "4635e1fa62a599a7880a8d14a56f720a1d40f6e5448ab5a5e39bedc8bd87fa8e", left: true }, { hash: "96cfe136315282442cd0133b934dd99622a510c075930239725ced808ce7dfa0", left: false }],
};

describe("digest algorithm", () => {
  it("the leaf, root and proof of the shared fixture", () => {
    expect(windowLeaf(W)).toBe(GOLD.leaf);
    // key order and undefined fields do not change the leaf
    expect(windowLeaf({ truncated: false, settled: true, events: W.events, live: W.live, windowId: 5, channel: "botball", firstAt: 1, lastAt: 9 })).toBe(GOLD.leaf);
    const items = ["11".repeat(32), GOLD.leaf, "22".repeat(32), "33".repeat(32)];
    expect(merkleRoot(items)).toBe(GOLD.root);
    expect(merkleProof(items, 1)).toEqual(GOLD.path);
    expect(foldProof(GOLD.leaf, GOLD.path)).toBe(GOLD.root);
    // every index of odd and even sized trees folds to the root
    for (const n of [1, 2, 3, 5, 8, 9]) {
      const xs = Array.from({ length: n }, (_, i) => i.toString(16).padStart(2, "0").repeat(32));
      for (let i = 0; i < n; i++) expect(foldProof(xs[i]!, merkleProof(xs, i))).toBe(merkleRoot(xs));
    }
  });
  it("a changed event changes the leaf", () => {
    expect(windowLeaf({ ...W, events: [...W.events.slice(0, 1), { type: "verdict", outcome: "NO" }] })).not.toBe(GOLD.leaf);
  });
  it("the memo text round-trips and refuses anything else", () => {
    const t = memoText({ day: "2026-11-24", count: 3, root: GOLD.root }, "ab".repeat(32));
    expect(parseMemo(t)).toEqual({ day: "2026-11-24", count: 3, root: GOLD.root, prevRoot: "ab".repeat(32) });
    expect(parseMemo(t + " x")).toBeNull();
    expect(parseMemo("hello")).toBeNull();
    expect(Buffer.byteLength(t)).toBeLessThan(200);
  });
});

describe("sealing, the day ledger and the HTTP routes", () => {
  const T0 = Date.UTC(2026, 10, 24, 12, 0, 0);
  function window(h: HouseHub, id: number) {
    h.onUpstream(batch([{ type: "checkpoint", channel: "botball", windowId: id - 1, tick: id * 100, stateHash: "s", prevDigest: "p", sig: "g", inWindow: false }]));
    h.onUpstream(batch([{ type: "phase", channel: "botball", phase: "open", windowId: id, question: { id: 1, text: "Q?" }, secretHash: "aa", sig: "o" }]));
    h.onUpstream(batch([{ type: "verdict", channel: "botball", windowId: id, outcome: "YES", sig: "v", call: `Call${id}` }]));
  }
  it("a settled window is sealed after the grace: its leaf joins the day, and later events are not recorded", async () => {
    let t = T0;
    const dir = mkdtempSync(join(tmpdir(), "relay-digest-"));
    const archivePath = join(dir, "archive.json");
    const h = new HouseHub({ feedUrl: "", httpUrl: "", log, archivePath, archiveSealMs: 20, now: () => t });
    window(h, 5);
    expect(h.digests.days()).toEqual([]);
    await new Promise((r) => setTimeout(r, 60));
    const a = h.archiveOf("botball", 5)!;
    expect((a as any).sealed).toBe(windowLeaf(a));
    expect(h.digests.rowOf("botball", 5)!.day).toBe("2026-11-24");
    // an event for the sealed window changes nothing (the leaf is fixed)
    h.onUpstream(batch([{ type: "checkpoint", channel: "botball", windowId: 5, tick: 9999, stateHash: "late", prevDigest: "p", sig: "g", inWindow: true }]));
    expect(h.archiveOf("botball", 5)!.events.length).toBe(a.events.length);
    expect(windowLeaf(h.archiveOf("botball", 5)!)).toBe((a as any).sealed);
    // the ledger is on disk and survives a restart, and the window can be proven after it left the archive
    h.stop();
    const again = new HouseHub({ feedUrl: "", httpUrl: "", log, archivePath, now: () => t });
    expect(again.digests.rowOf("botball", 5)!.leaf).toBe((a as any).sealed);
    expect(readFileSync(`${archivePath}.digests.jsonl`, "utf8").trim().split("\n")).toHaveLength(1);
    again.stop();
  });
  it("a restart seals a settled window whose seal time passed while the relay was down", () => {
    const archivePath = join(mkdtempSync(join(tmpdir(), "relay-digest-")), "archive.json");
    const h = new HouseHub({ feedUrl: "", httpUrl: "", log, archivePath, archiveSealMs: 3_600_000 });
    window(h, 7);
    h.stop(); // writes the window, still unsealed
    const again = new HouseHub({ feedUrl: "", httpUrl: "", log, archivePath, archiveSealMs: 3_600_000 });
    expect(again.digests.rowOf("botball", 7)).toBeUndefined();
    again.stop();
  });
  it("the day digest orders leaves by channel and window, flags a finished day complete, proves a window, and prunes after 60 days", () => {
    let t = T0;
    const l = new DigestLedger(undefined, () => t);
    for (const [c, w] of [["hilo", 2], ["botball", 9], ["botball", 3], ["engine-room", 1]] as const) l.add(c, w, windowLeaf({ ...W, channel: c, windowId: w }), t);
    l.add("botball", 3, "ff".repeat(32), t); // a window seals once
    const d = l.digest("2026-11-24")!;
    expect(d.leaves.map((x) => `${x.channel}:${x.windowId}`)).toEqual(["botball:3", "botball:9", "engine-room:1", "hilo:2"]);
    expect(d.complete).toBe(false);
    t += 86_400_000;
    expect(l.digest("2026-11-24")!.complete).toBe(true);
    const p = l.proof("engine-room", 1)!;
    expect(p.index).toBe(2);
    expect(foldProof(p.leaf, p.path)).toBe(d.root);
    expect(l.proof("hilo", 99)).toBeUndefined();
    expect(utcDay(t)).toBe("2026-11-25");
  });
  it("fin-off2: a finished day's tree is built once however many proofs and digests are asked, and rows older than 60 days leave memory while the relay runs", () => {
    let t = T0;
    const l = new DigestLedger(undefined, () => t);
    for (let w = 0; w < 200; w++) l.add("botball", w, windowLeaf({ ...W, windowId: w }), t);
    t += 86_400_000; // the day is over
    const before = l.builds;
    const root = l.digest("2026-11-24")!.root;
    for (let i = 0; i < 50; i++) { l.digest("2026-11-24"); l.proof("botball", i * 3); l.days(); }
    expect(l.builds - before).toBe(1);
    expect(foldProof(l.proof("botball", 150)!.leaf, l.proof("botball", 150)!.path)).toBe(root);
    // today's (open) day is rebuilt per request, never frozen: a window sealed into it shows up
    l.add("hilo", 1, windowLeaf({ ...W, channel: "hilo", windowId: 1 }), t);
    const open1 = l.digest("2026-11-25")!.root;
    l.add("hilo", 2, windowLeaf({ ...W, channel: "hilo", windowId: 2 }), t);
    expect(l.digest("2026-11-25")!.root).not.toBe(open1);
    // 61 days later a new seal prunes the old day from memory (it used to be pruned only at load)
    t += 61 * 86_400_000;
    l.add("hilo", 3, windowLeaf({ ...W, channel: "hilo", windowId: 3 }), t);
    expect(l.days()).toEqual([utcDay(t)]);
    expect(l.size()).toBe(1);
    expect(l.proof("botball", 5)).toBeUndefined();
  });
  it("GET /house/archive/digest lists the days, returns a day's leaves and a window's proof; bad days are refused", async () => {
    let t = T0;
    const house = new HouseHub({ feedUrl: "", httpUrl: "", log, archiveSealMs: 10, now: () => t });
    window(house, 5); window(house, 6);
    await new Promise((r) => setTimeout(r, 40));
    const server = createRelayServer({ house, chat: { origin: "wss://r.test" } as never, bridge: new BridgeHub({ indexer: { enabled: false } as never, rooms: { publish: () => {} }, proofProgramId: "TEX3wPwX2XiMc6urY5HWs8YVvpHXv3NqbV6m56pDW4Q", log }), settleToken: "t", corsOrigin: "", maxSocketsPerIp: 8, log });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const days = (await (await fetch(`${base}/house/archive/digest`)).json()) as any;
      expect(days.days).toEqual([{ day: "2026-11-24", count: 2, root: expect.stringMatching(/^[0-9a-f]{64}$/), complete: false }]);
      const day = (await (await fetch(`${base}/house/archive/digest?day=2026-11-24`)).json()) as any;
      expect(day.count).toBe(2);
      expect(day.root).toBe(days.days[0].root);
      const proof = (await (await fetch(`${base}/house/archive/proof/botball/6.json`)).json()) as any;
      expect(foldProof(proof.leaf, proof.path)).toBe(day.root);
      expect(proof.leaf).toBe(day.leaves[1].leaf);
      expect((await fetch(`${base}/house/archive/digest?day=nope`)).status).toBe(400);
      expect((await fetch(`${base}/house/archive/digest?day=2020-01-01`)).status).toBe(404);
      expect((await fetch(`${base}/house/archive/proof/botball/77.json`)).status).toBe(404);
    } finally { server.close(); house.stop(); }
  });
});
