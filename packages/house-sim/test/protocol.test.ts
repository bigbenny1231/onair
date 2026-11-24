import { describe, expect, it } from "vitest";
import { bytesToHex, hexToBytes, sha256, utf8ToBytes } from "../src/bytes.ts";
import { lockRound, QUICKNET, roundAt, roundTimeMs, verifyBeacon, beaconRandomness } from "../src/drand.ts";
import {
  encodeCheckpoint,
  encodeInput,
  encodeOpen,
  encodeVerdict,
  merkleProof,
  merkleRoot,
  secretHash,
  verifyMerkleProof,
  verifySig,
  windowEntropy,
  ZERO32,
} from "../src/feed.ts";
import { houseConfigRoot } from "../src/config.ts";
import { BEACON_MAX_DELAY_MS, BEACON_MIN_DELAY_MS, checkpointOffsets, OPEN_MS, VERDICT_MS, WATCH_MS, WATCH_TICKS } from "../src/timing.ts";
import { packYesRate, verifyPackEntry, packProof, hiloOutcome } from "../src/hilo/pack.ts";
import { BOTBALL_QUESTIONS, ENGINE_QUESTIONS, pickQuestionIndex, tableHash } from "../src/questions.ts";
import { CALIBRATION } from "../src/calibration.ts";
import { scriptedPick } from "../src/coach.ts";
import { beacon, seed, signer, testPack } from "./helpers.ts";

describe("drand", () => {
  // Real quicknet beacon, round 123 (https://api.drand.sh/52db9ba7.../public/123, also the test vector in noislabs/drand-verify).
  const SIG_123 = "b75c69d0b72a5d906e854e808ba7e2accb1542ac355ae486d591aa9d43765482e26cd02df835d3546d23c4b13e0dfc92";

  it("verifies a real quicknet round and rejects the wrong round or a flipped bit", () => {
    expect(verifyBeacon(QUICKNET, 123, SIG_123)).toBe(true);
    expect(verifyBeacon(QUICKNET, 124, SIG_123)).toBe(false);
    expect(verifyBeacon(QUICKNET, 123, SIG_123.replace(/.$/, "3"))).toBe(false);
    expect(verifyBeacon(QUICKNET, 123, "00")).toBe(false);
    expect(beaconRandomness(SIG_123)).toHaveLength(32);
  });

  it("local test beacon uses the same scheme and never verifies against quicknet", () => {
    const sig = beacon.sign(5000);
    expect(verifyBeacon(beacon.chain, 5000, sig)).toBe(true);
    expect(verifyBeacon(QUICKNET, 5000, sig)).toBe(false);
  });

  it("the round fixed at lock lands 2 to 5 s after lock", () => {
    for (let i = 0; i < 2000; i++) {
      const lock = 1_764_000_000_000 + i * 137;
      const r = lockRound(QUICKNET, lock);
      const t = roundTimeMs(QUICKNET, r);
      expect(t - lock).toBeGreaterThanOrEqual(BEACON_MIN_DELAY_MS);
      expect(t - lock).toBeLessThan(BEACON_MAX_DELAY_MS);
      expect(roundAt(QUICKNET, t)).toBe(r);
      expect(roundAt(QUICKNET, t - 1)).toBe(r - 1);
    }
  });
});

describe("window timing", () => {
  it("open 12 s, watch 30 s, verdict 4 s; 16 checkpoints every 2 s", () => {
    expect(OPEN_MS).toBe(12_000);
    expect(WATCH_MS).toBe(30_000);
    expect(VERDICT_MS).toBe(4_000);
    expect(WATCH_TICKS.botball).toBe(1800);
    expect(WATCH_TICKS["engine-room"]).toBe(30);
    expect(checkpointOffsets("botball")).toEqual(Array.from({ length: 16 }, (_, i) => i * 120));
    expect(checkpointOffsets("engine-room")).toEqual(Array.from({ length: 16 }, (_, i) => i * 2));
    // Full cycle with the beacon wait: 48 to 51 s.
    expect(OPEN_MS + BEACON_MIN_DELAY_MS + WATCH_MS + VERDICT_MS).toBe(48_000);
    expect(OPEN_MS + BEACON_MAX_DELAY_MS + WATCH_MS + VERDICT_MS).toBe(51_000);
  });
});

describe("secret commit and reveal", () => {
  it("seals with a domain-separated hash; entropy mixes the beacon and the secret", () => {
    const secret = seed("s");
    const h = secretHash(secret);
    expect(bytesToHex(h)).toBe(bytesToHex(sha256(utf8ToBytes("ONAIR/HOUSE/SECRET/v1"), secret)));
    expect(bytesToHex(secretHash(seed("t")))).not.toBe(bytesToHex(h));
    const sig = hexToBytes(beacon.sign(77));
    const e = windowEntropy(sig, secret);
    expect(bytesToHex(e)).toBe(bytesToHex(sha256(new Uint8Array([...sig, ...secret]))));
    expect(bytesToHex(windowEntropy(hexToBytes(beacon.sign(78)), secret))).not.toBe(bytesToHex(e));
    expect(() => secretHash(new Uint8Array(31))).toThrow();
  });
});

describe("canonical messages", () => {
  const sh = seed("a");
  it("have the documented byte lengths and layouts (docs/build/HOUSE_FEED.md)", () => {
    const open = encodeOpen({ channel: "botball", windowId: 9, openAtMs: 1000, lockAtMs: 13000, openTick: 300, secretHash: sh, questionId: 101, questionHash: sh, configRoot: sh });
    expect(open.length).toBe(19 + 1 + 8 + 8 + 8 + 8 + 32 + 2 + 32 + 32);
    expect(new TextDecoder().decode(open.subarray(0, 19))).toBe("ONAIR/HOUSE/OPEN/v1");
    expect(open[19]).toBe(0);
    expect(new DataView(open.buffer).getBigUint64(20, true)).toBe(9n);
    const inp = encodeInput({ channel: "engine-room", windowId: 1, offset: 4, actor: 1, payload: "move:e2e4" });
    expect(inp.length).toBe(20 + 1 + 8 + 4 + 1 + 2 + 9);
    const ck = encodeCheckpoint({ channel: "hilo", windowId: 1, tick: 2, stateHash: sh, prevDigest: ZERO32 });
    expect(ck.length).toBe(19 + 1 + 8 + 8 + 32 + 32);
    const v = encodeVerdict({ channel: "botball", windowId: 1, drandRound: 5, drandSignature: new Uint8Array(48), secret: sh, initialStateHash: sh, finalStateHash: sh, checkpointRoot: sh, outcome: 1, questionId: 101 });
    expect(v.length).toBe(22 + 1 + 8 + 8 + 48 + 32 * 4 + 1 + 2);
  });

  it("golden vector: the open message bytes and their Ed25519 signature are stable", () => {
    const open = encodeOpen({ channel: "botball", windowId: 1, openAtMs: 1_764_000_000_000, lockAtMs: 1_764_000_012_000, openTick: 300, secretHash: sh, questionId: 101, questionHash: sh, configRoot: sh });
    expect(bytesToHex(sha256(open))).toMatchInlineSnapshot(`"b8994913733e58b7b198689058a020bf3e5d77692dd300c4500ccbce6bbbf1de"`);
    const sig = signer.sign(open);
    expect(verifySig(signer.publicKey, open, sig)).toBe(true);
    open[30] = open[30]! ^ 1;
    expect(verifySig(signer.publicKey, open, sig)).toBe(false);
  });

  it("Merkle proofs verify for every leaf count up to 17", () => {
    for (let n = 1; n <= 17; n++) {
      const items = Array.from({ length: n }, (_, i) => seed(`leaf ${i}`));
      const root = merkleRoot(items);
      for (let i = 0; i < n; i++) {
        expect(verifyMerkleProof(items[i]!, merkleProof(items, i), root)).toBe(true);
        expect(verifyMerkleProof(seed("nope"), merkleProof(items, i), root)).toBe(false);
      }
    }
  });

  it("config root is order independent and changes with any part", () => {
    const a = houseConfigRoot([{ key: "x", value: "1" }, { key: "y", value: "2" }]);
    const b = houseConfigRoot([{ key: "y", value: "2" }, { key: "x", value: "1" }]);
    expect(bytesToHex(a)).toBe(bytesToHex(b));
    expect(bytesToHex(houseConfigRoot([{ key: "x", value: "1" }, { key: "y", value: "3" }]))).not.toBe(bytesToHex(a));
  });
});

describe("question tables", () => {
  it("every committed question has a measured base rate between 30% and 60%", () => {
    for (const q of [...BOTBALL_QUESTIONS, ...ENGINE_QUESTIONS]) {
      const c = CALIBRATION[q.id];
      expect(c, `calibration for ${q.id}`).toBeDefined();
      expect(c!.rate, `${q.id} ${q.text}`).toBeGreaterThanOrEqual(0.3);
      expect(c!.rate, `${q.id} ${q.text}`).toBeLessThanOrEqual(0.6);
      expect(c!.samples).toBeGreaterThanOrEqual(100);
    }
  });

  it("question draw is a public function of window id and previous entropy, and covers the table", () => {
    const seen = new Set<number>();
    for (let w = 0; w < 400; w++) seen.add(pickQuestionIndex(BOTBALL_QUESTIONS.length, w, seed(`e${w}`)));
    expect(seen.size).toBe(BOTBALL_QUESTIONS.length);
    expect(pickQuestionIndex(8, 5, seed("x"))).toBe(pickQuestionIndex(8, 5, seed("x")));
    expect(tableHash(BOTBALL_QUESTIONS)).toHaveLength(32);
  });

  it("scripted coach is deterministic and plays every card over a match", () => {
    const stats = { goals: [0, 0], shots: [0, 0], kicks: [0, 0], possession: [0, 0], half: [0, 0] } as never;
    const cards = new Set<string>();
    for (let w = 0; w < 200; w++)
      for (const team of [0, 1] as const)
        for (const score of [[0, 0], [1, 0], [0, 1], [3, 0], [0, 3]] as [number, number][]) {
          const ctx = { team, windowId: w, score, cards: ["press", "press"] as never, stats, matchSeconds: 0 };
          const p = scriptedPick(ctx);
          expect(scriptedPick(ctx)).toEqual(p);
          cards.add(p.card);
        }
    expect(cards.size).toBe(6);
  });
});

describe("Higher or Lower packs", () => {
  it("pack base rate sits between 30% and 60% and every entry proves into the root", () => {
    const { pack, secrets } = testPack();
    const rate = packYesRate(pack, secrets);
    expect(rate).toBeGreaterThanOrEqual(0.3);
    expect(rate).toBeLessThanOrEqual(0.6);
    pack.entries.forEach((e, i) => expect(verifyPackEntry(pack.root, e, packProof(pack, i))).toBe(true));
    expect(verifyPackEntry(pack.root, { ...pack.entries[0]!, commitment: pack.entries[1]!.commitment }, packProof(pack, 0))).toBe(false);
  });

  it("evaluates higher and chain questions", () => {
    const ref = { name: "Denver", value: 715522, unit: "people" };
    expect(hiloOutcome({ index: 0, kind: "higher", text: "", setId: "x", item: "Seattle", reference: ref }, "737015")).toBe("YES");
    expect(hiloOutcome({ index: 0, kind: "higher", text: "", setId: "x", item: "Boston", reference: ref }, "675647")).toBe("NO");
    const chain = { index: 1, kind: "chain" as const, text: "", setId: "x", items: ["a", "b", "c"], start: { name: "s", value: 10, unit: "" }, need: 2 };
    expect(hiloOutcome(chain, "11,12,1")).toBe("YES");
    expect(hiloOutcome(chain, "11,9,30")).toBe("NO");
    expect(() => hiloOutcome(chain, "11,12")).toThrow();
  });
});
