// P4-01 / P4-02 / P4-03 / P4-04 / P4-06 (zero-residual round): gateway-attested LLM moves, the open anchor, the derived Hilo pack,
// the pinned gateway fingerprint and the replay bound derived from the committed open timeout.
import { afterAll, describe, expect, it } from "vitest";
import { bytesToHex, concatBytes, hexToBytes, sha256, utf8ToBytes } from "../src/bytes.ts";
import type { ReplayBundle } from "../src/bundle.ts";
import { lockRound } from "../src/drand.ts";
import { encodeOpen, openAnchorCommitment, digest, encodeCheckpoint, encodeInput } from "../src/feed.ts";
import { ATTEST_DECLINE, attestationMsg, encodeAttest, positionHashOf } from "../src/attest.ts";
import { verify, type VerifyOptions } from "../src/verify.ts";
import { houseConfigRoot } from "../src/config.ts";
import { ATTEST_KEY_HEX, partsFor, attestParts, beacon, closeEngine, clockFor, engine, engineAttestedBundle, hiloBundle, LOCK_AT, PACK_SEED_ROUND, rootFor, seed, signer, botballBundle } from "./helpers.ts";

afterAll(() => closeEngine());

const CALL = seed("zr-p4 call address");
const commit = (secret: string) => bytesToHex(sha256(concatBytes(utf8ToBytes("ONAIR_WINDOW_V1\0"), CALL, hexToBytes(secret))));
const failed = (r: { checks: { name: string; ok: boolean }[] }) => r.checks.filter((c) => !c.ok).map((c) => c.name);
const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const pinOpts = (b: ReplayBundle, extra = attestParts(), openTimeoutMs = 22_000): VerifyOptions => ({
  chains: [beacon.chain],
  engine: engine(),
  expectedFeedKey: bytesToHex(signer.publicKey),
  expectedConfigRoot: bytesToHex(rootFor(b.channel, JSON.parse(JSON.stringify(b.configParts.find((p) => p.key.startsWith("clock."))!)) && clockFor(b.channel, b.startTick), b.channel === "engine-room" ? extra : [], openTimeoutMs)),
  expectedLockAtMs: LOCK_AT,
  expectedDrandRound: lockRound(beacon.chain, LOCK_AT),
  expectedQuestionHash: b.open.questionHash,
  call: { pubkey: CALL, secretHash: commit(b.secret) },
});

describe("P4-01 gateway-attested LLM headline moves", () => {
  it("an honest attested window verifies, is pinned and is labelled gateway-attested", async () => {
    const b = await engineAttestedBundle();
    expect(b.attestations!.length).toBeGreaterThan(8);
    // a key only the operator named proves nothing against the operator: operator-trusted, not pinned
    const solo = await verify(b, pinOpts(b));
    expect(failed(solo)).toEqual([]);
    expect(solo.trust).toBe("operator-trusted");
    expect(solo.attestCheck).toBeNull();
    expect(solo.pinned).toBe(false);
    // the key from an independent source, and the chain's open anchor
    const r = await verify(b, { ...pinOpts(b), expectedAttestKey: ATTEST_KEY_HEX, expectedOpenAnchor: solo.openAnchor! });
    expect(failed(r)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.trust).toBe("gateway-attested");
    expect(r.attestCheck).toBe("expected-key");
    expect(r.pinned).toBe(true);
    // another key supplied independently: fails closed
    const other = await verify(b, { ...pinOpts(b), expectedAttestKey: "00".repeat(32) });
    expect(other.ok).toBe(false);
    expect(failed(other)).toContain("config's gateway attestation key is the independently pinned one");
  }, 300_000);

  it("a tampered move, a foreign key, a second attestation for one ply or a missing one fails verify", async () => {
    const b = await engineAttestedBundle();
    const o = pinOpts(b);
    // tampered move: another legal-looking move under the same signature
    const t1 = clone(b);
    t1.attestations![0]!.move = t1.attestations![0]!.move === "a2a3" ? "a2a4" : "a2a3";
    expect(failed(await verify(t1, o))[0]).toMatch(/attestation @\d+ signed by the pinned gateway key/);
    // signed by the operator's feed key instead of the gateway's
    const t2 = clone(b);
    const a = t2.attestations![1]!;
    const { sig: _s, ...rest } = a;
    t2.attestations![1] = { ...rest, sig: bytesToHex(signer.sign(attestationMsg(hexToBytes(b.configRoot), rest))) };
    expect(failed(await verify(t2, o))[0]).toMatch(/signed by the pinned gateway key/);
    // a second attestation for the same ply (operator re-rolled and kept both)
    const t3 = clone(b);
    t3.attestations!.push({ ...t3.attestations![2]! });
    expect(failed(await verify(t3, o))[0]).toMatch(/one attestation per ply/);
    // a missing attestation: the move has no gateway behind it
    const t4 = clone(b);
    t4.attestations!.splice(3, 1);
    const r4 = await verify(t4, o);
    expect(r4.ok).toBe(false);
    expect(r4.checks.at(-1)!.detail).toMatch(/no gateway attestation/);
    // an attestation for another window
    const t5 = clone(b);
    t5.attestations![0]!.windowId += 1;
    expect(failed(await verify(t5, o))[0]).toMatch(/signed by the pinned gateway key/);
  }, 600_000);

  it("the gateway key is the one the config root commits to: a config without it is operator-trusted and never pinned", async () => {
    const b = await engineAttestedBundle({ pinKey: false });
    const r = await verify(b, pinOpts(b, []));
    // attestations are refused without a pinned key, and the bound world cannot be replayed
    expect(r.ok).toBe(false);
    expect(failed(r)[0]).toMatch(/attestations only come with a pinned gateway key/);
    const { attestations: _a, ...none } = b;
    const r2 = await verify(none as ReplayBundle, pinOpts(b, []));
    expect(r2.trust).toBe("operator-trusted");
    expect(r2.pinned).toBe(false);
  }, 300_000);

  it("a decline attests the deterministic engine fallback, which verify recomputes", async () => {
    const b = await engineAttestedBundle({ decline: true });
    expect(b.attestations!.some((x) => x.move === ATTEST_DECLINE)).toBe(true);
    const r = await verify(b, { ...pinOpts(b), expectedAttestKey: ATTEST_KEY_HEX });
    expect(failed(r)).toEqual([]);
    expect(r.trust).toBe("gateway-attested");
    // the operator plays another move than the fallback after a decline: the signed input differs from what verify recomputes
    const t = clone(b);
    const inp = t.inputs.find((i) => i.offset === t.attestations!.find((x) => x.move === ATTEST_DECLINE)!.ply - t.startTick)!;
    inp.payload = "move:a2a3 ill:1";
    inp.sig = bytesToHex(signer.sign(encodeInput({ channel: "engine-room", windowId: t.windowId, offset: inp.offset, actor: inp.actor, payload: inp.payload })));
    const r2 = await verify(t, pinOpts(t));
    expect(r2.ok).toBe(false);
    expect(r2.checks.at(-1)!.detail).toMatch(/signed input/);
  }, 600_000);

  it("the signed message layout is fixed (test vector shared with the gateway)", () => {
    const m = encodeAttest({ configRoot: new Uint8Array(32).fill(1), windowId: 7, ply: 12, positionHash: new Uint8Array(32).fill(2), historyHash: new Uint8Array(32).fill(3), mode: "local", log: { seq: 9, prev: new Uint8Array(32).fill(4), h: new Uint8Array(32).fill(5) }, illegal: 1, modelId: "m", move: "e2e4" });
    expect(bytesToHex(sha256(m))).toBe(ATTEST_VECTOR);
    expect(bytesToHex(positionHashOf("fen"))).toBe(bytesToHex(sha256(utf8ToBytes("fen"))));
  });
});

const ATTEST_VECTOR = "1ad9a0f77a8c62b5bca2e7317e75c171a3b35750ae7b01d51f5998093bc99d70";
const allDetails = (r: { checks: { ok: boolean; detail?: string }[] }): string => r.checks.filter((c) => !c.ok).map((c) => c.detail ?? "").join(" | ");

describe("P4-02 open anchor: the open message and the bound world are public", () => {
  it("the anchor recomputes from the bundle; a re-signed open or a fictitious bind world fails verify", async () => {
    const b = await botballBundle({ windowId: 7, worldSeed: "world A" });
    const o: VerifyOptions = { chains: [beacon.chain], expectedFeedKey: bytesToHex(signer.publicKey), expectedConfigRoot: bytesToHex(rootFor("botball", clockFor("botball", 600))), expectedLockAtMs: LOCK_AT, expectedDrandRound: lockRound(beacon.chain, LOCK_AT), call: { pubkey: CALL, secretHash: commit(b.secret) } };
    const first = await verify(b, o);
    expect(failed(first)).toEqual([]);
    expect(first.openAnchor).toMatch(/^[0-9a-f]{64}$/);
    // what the runner posts on chain at open
    const posted = first.openAnchor!;
    expect((await verify(b, { ...o, expectedOpenAnchor: posted })).pinned).toBe(true);
    // the operator re-signs the open message with another lock time: the commitment no longer matches
    const re = clone(b);
    re.open.openAtMs += 1;
    re.open.sig = bytesToHex(signer.sign(encodeOpen({ channel: "botball", windowId: re.windowId, openAtMs: re.open.openAtMs, lockAtMs: re.open.lockAtMs, openTick: re.open.openTick, secretHash: hexToBytes(re.open.secretHash), questionId: re.open.questionId, questionHash: hexToBytes(re.open.questionHash), configRoot: hexToBytes(re.configRoot) })));
    const rr = await verify(re, { ...o, expectedOpenAnchor: posted });
    expect(rr.ok).toBe(false);
    expect(failed(rr)[0]).toBe("open message and bind checkpoint match the commitment posted on chain at open");
    // a fictitious bound world: the bind checkpoint (public) is for another state hash
    const fake = clone(b);
    fake.bind!.checkpoint!.stateHash = "11".repeat(32);
    const m = encodeCheckpoint({ channel: "botball", windowId: fake.windowId, tick: fake.bind!.checkpoint!.tick, stateHash: hexToBytes(fake.bind!.checkpoint!.stateHash), prevDigest: hexToBytes(fake.bind!.checkpoint!.prevDigest) });
    fake.bind!.checkpoint!.sig = bytesToHex(signer.sign(m));
    const rf = await verify(fake, o);
    expect(rf.ok).toBe(false);
    expect(failed(rf)).toContain("bind checkpoint is the bound state's hash (the world is the public one)");
    // a call-pinned bundle without the bind checkpoint cannot verify
    const nock = clone(b);
    delete nock.bind!.checkpoint;
    expect(failed(await verify(nock, o))[0]).toBe("bind carries the signed live checkpoint it was taken at");
    expect(bytesToHex(openAnchorCommitment(new Uint8Array(1), digest(new Uint8Array(1))))).toHaveLength(64);
  }, 600_000);
});

describe("P4-03 Higher or Lower pack derived from the committed dataset and a drand beacon", () => {
  const o = (b: ReplayBundle): VerifyOptions => ({ chains: [beacon.chain], expectedFeedKey: bytesToHex(signer.publicKey), expectedConfigRoot: bytesToHex(rootFor("hilo", clockFor("hilo", b.startTick))), expectedLockAtMs: LOCK_AT, expectedDrandRound: lockRound(beacon.chain, LOCK_AT), call: { pubkey: CALL, secretHash: commit(b.secret) } });
  it("verifies, recomputes the pack from the beacon and pins the seed round", async () => {
    const b = await hiloBundle();
    const loose = await verify(b, o(b));
    expect(failed(loose)).toEqual([]);
    expect(loose.pinned).toBe(false); // P4-03: pinned needs the chain's pack seed round
    const r = await verify(b, { ...o(b), expectedPackSeedRound: PACK_SEED_ROUND, expectedOpenAnchor: loose.openAnchor! });
    expect(failed(r)).toEqual([]);
    expect(r.packSeedRound).toBe(PACK_SEED_ROUND);
    expect(r.pinned).toBe(true);
    const wrong = await verify(b, { ...o(b), expectedPackSeedRound: PACK_SEED_ROUND + 1 });
    expect(failed(wrong)[0]).toBe("pack seed round is the one fixed on chain");
  }, 300_000);

  it("an operator-authored pack (another seed signature, a swapped entry, a dataset not in the config) fails verify", async () => {
    const b = await hiloBundle();
    const other = clone(b);
    const oq = other.question as Extract<ReplayBundle["question"], { channel: "hilo" }>;
    oq.seed = { ...oq.seed!, signature: beacon.sign(PACK_SEED_ROUND + 1) };
    expect(failed(await verify(other, o(b)))[0]).toBe("pack seed is a verified drand beacon");
    const swapped = clone(b);
    const q = swapped.question as Extract<ReplayBundle["question"], { channel: "hilo" }>;
    q.entry.question = { ...q.entry.question, text: q.entry.question.text + "?" } as never;
    expect(failed(await verify(swapped, o(b)))[0]).toMatch(/question leaf is in the committed pack|question is the derived pack/);
    const noSeed = clone(b);
    delete (noSeed.question as { seed?: unknown }).seed;
    expect(failed(await verify(noSeed, o(b)))[0]).toBe("pack seed (drand round and signature) present");
    // a seed that makes every verifier build a huge pack is refused before any derivation
    const huge = clone(b);
    (huge.question as Extract<ReplayBundle["question"], { channel: "hilo" }>).seed!.count = 1_000_000;
    expect(failed(await verify(huge, o(b)))[0]).toBe("pack seed describes a pack of a sane size");
    // a seed round that only exists after lock cannot seed the pack
    const late = clone(b);
    const lq = late.question as Extract<ReplayBundle["question"], { channel: "hilo" }>;
    lq.seed = { ...lq.seed!, round: lockRound(beacon.chain, LOCK_AT) + 5, signature: beacon.sign(lockRound(beacon.chain, LOCK_AT) + 5) };
    expect(failed(await verify(late, o(b)))[0]).toBe("pack seed round was published before this call locked");
  }, 300_000);
});

describe("P4-04 the gateway fingerprint is pinned in the config root", () => {
  it("a changed fingerprint changes the root and fails the pin", async () => {
    const fp = "ab".repeat(32);
    const withFp = [{ key: "gateway.fingerprint", value: fp }];
    expect(bytesToHex(houseConfigRoot(partsFor("hilo", clockFor("hilo", 500), withFp)))).not.toBe(bytesToHex(houseConfigRoot(partsFor("hilo", clockFor("hilo", 500), [{ key: "gateway.fingerprint", value: "cd".repeat(32) }]))));
    const b = await hiloBundle();
    const r = await verify(b, { chains: [beacon.chain], expectedGatewayFingerprint: fp });
    expect(failed(r)).toContain("config carries the pinned AI gateway fingerprint");
  }, 300_000);
});

describe("P4-06 the bind replay bound comes from the committed open timeout", () => {
  it("a 70 s open verifies when the config commits it and is refused under the default", async () => {
    const long = await hiloBundle(3, 21, { gap: 75, openTimeoutMs: 70_000 });
    const okOpts = (b: ReplayBundle, t: number): VerifyOptions => ({ chains: [beacon.chain], expectedFeedKey: bytesToHex(signer.publicKey), expectedConfigRoot: bytesToHex(rootFor("hilo", clockFor("hilo", b.startTick), [], t)) });
    expect(failed(await verify(long, okOpts(long, 70_000)))).toEqual([]);
    const tight = await hiloBundle(3, 21, { gap: 75, openTimeoutMs: 22_000 });
    expect(failed(await verify(tight, okOpts(tight, 22_000)))[0]).toBe("bind is within the committed replay bound of the start tick");
    // a config that commits an absurd timeout is not honoured (it would let a bundle make the verifier replay without limit)
    // (past the default bound of 5 opens + the beacon delay + the start grace, so the refusal is the default's)
    const huge = await hiloBundle(3, 21, { gap: 120, openTimeoutMs: 10 * 60_000 });
    expect(failed(await verify(huge, okOpts(huge, 10 * 60_000)))[0]).toBe("bind is within the committed replay bound of the start tick");
  }, 300_000);
});

describe("P4-11 the headline schedule is applied inside the sim", () => {
  const schedule = { utc: "01:00", durationMs: 3_600_000, models: ["claude-haiku-5-5", "gemini-flash"] as [string, string] };
  const clock = { epochMs: Date.UTC(2026, 11, 1, 0, 59, 0), baseTick: 0 };

  it("pairs at the first game boundary after the hour starts and returns the house engines at the first boundary after it ends (no extra LLM games)", async () => {
    const { ChessSim, makePairing } = await import("../src/index.ts");
    const e = engine();
    const sim = await ChessSim.create(e, { seed: seed("pairing") });
    sim.setPairing(makePairing(schedule, clock));
    const endGame = async (atTick: number) => {
      sim.state.result = "1-0";
      sim.state.rest = 0;
      while (sim.state.tick < atTick) await sim.step(e, async () => undefined);
      while (sim.state.tick % 2 !== 0 || (sim.state.result as string) !== "") await sim.step(e, async () => undefined);
    };
    // 00:59:00 + 30 s: before the hour: the game boundary swaps colours of the house engines, no LLM
    sim.state.tick = 28;
    await endGame(30);
    expect(sim.state.players.every((p) => p.kind === "engine")).toBe(true);
    // 01:00:40: the hour has started: the next boundary pairs the headline game
    sim.state.tick = 98;
    await endGame(100);
    expect(sim.state.players.map((p) => p.name).sort()).toEqual(["claude-haiku-5-5", "gemini-flash"]);
    expect(sim.state.players.every((p) => p.kind === "input")).toBe(true);
    // still inside the hour: the next game is the headline pair again (colours alternate), not a house game
    sim.state.tick = 998;
    await endGame(1000);
    expect(sim.state.players.every((p) => p.kind === "input")).toBe(true);
    // 02:00:40 (past the end): the first boundary returns the house engines, and the one after that is house engines again
    sim.state.tick = 3_698;
    await endGame(3_700);
    expect(sim.state.players.every((p) => p.kind === "engine")).toBe(true);
    sim.state.tick = 3_798;
    await endGame(3_800);
    expect(sim.state.players.every((p) => p.kind === "engine")).toBe(true);
  }, 120_000);

  it("the schedule value is canonical and overlaps are exact", async () => {
    const { headlineScheduleValue, parseHeadlineSchedule, headlineActiveAt, headlineOverlaps } = await import("../src/index.ts");
    const v = headlineScheduleValue(schedule);
    expect(parseHeadlineSchedule(v)).toEqual(schedule);
    expect(parseHeadlineSchedule(v.replace("01:00", "1:00"))).toBeNull();
    expect(parseHeadlineSchedule("none")).toBeNull();
    expect(headlineActiveAt(schedule, Date.UTC(2026, 11, 1, 1, 0, 0))).toBe(true);
    expect(headlineActiveAt(schedule, Date.UTC(2026, 11, 1, 2, 0, 0))).toBe(false);
    expect(headlineOverlaps(schedule, Date.UTC(2026, 11, 1, 0, 59, 0), Date.UTC(2026, 11, 1, 1, 0, 30))).toBe(true);
    expect(headlineOverlaps(schedule, Date.UTC(2026, 11, 1, 2, 0, 1), Date.UTC(2026, 11, 1, 2, 5, 0))).toBe(false);
  });
});

describe("final integration: the gateway's decision-log head is committed with the open anchor", () => {
  it("is part of the anchor, so a window with another (or no) head cannot match the anchor posted on chain", async () => {
    const b = await engineAttestedBundle();
    expect(b.bind!.attestHead).toBeDefined();
    const o = pinOpts(b);
    const honest = await verify(b, { ...o, expectedAttestKey: ATTEST_KEY_HEX });
    expect(failed(honest)).toEqual([]);
    const anchor = honest.openAnchor!;
    // the chain's anchor pins the head: the same window with the head swapped for another, or removed, does not match it
    const swapped = clone(b);
    swapped.bind!.attestHead = { seq: 40, h: "cd".repeat(32) };
    expect(failed(await verify(swapped, { ...o, expectedOpenAnchor: anchor }))).toContain("open message and bind checkpoint match the commitment posted on chain at open");
    const dropped = clone(b);
    delete dropped.bind!.attestHead;
    const r = await verify(dropped, { ...o, expectedOpenAnchor: anchor });
    expect(failed(r)).toContain("attested LLM moves need the gateway log head committed with the open anchor");
    expect(r.ok).toBe(false);
    // without a head the anchor preimage is the old one; with it, the new one differs
    const bc = b.bind!.checkpoint!;
    const msg = encodeCheckpoint({ channel: b.channel, windowId: bc.windowId, tick: bc.tick, stateHash: hexToBytes(bc.stateHash), prevDigest: hexToBytes(bc.prevDigest) });
    const open = hexToBytes(honest.openAnchor!);
    expect(bytesToHex(openAnchorCommitment(new Uint8Array(1), digest(msg), CALL))).not.toBe(bytesToHex(openAnchorCommitment(new Uint8Array(1), digest(msg), CALL, b.bind!.attestHead)));
    expect(open.length).toBe(32);
  }, 300_000);
  it("an attestation decided before the committed head, out of play order, or with no log record fails verify", async () => {
    const b = await engineAttestedBundle();
    const o = pinOpts(b);
    // a record at or below the head is a repeated position answered from the gateway's earlier decision (accepted); two plies sharing one record are not
    const cachedHit = await engineAttestedBundle({ cached: 1 });
    expect(cachedHit.attestations![0]!.log.seq).toBeLessThanOrEqual(cachedHit.bind!.attestHead!.seq);
    expect(failed(await verify(cachedHit, pinOpts(cachedHit)))).toEqual([]);
    const head = b.bind!.attestHead!.seq;
    const shared = await engineAttestedBundle({ seqs: [head + 1, head + 1, head + 2, head + 3, head + 4, head + 5, head + 6, head + 7] });
    expect(failed(await verify(shared, pinOpts(shared)))).toContain("every attestation was decided after the log head committed with the open anchor, in play order");
    const unordered = await engineAttestedBundle({ seqs: [head + 2, head + 1, head + 3, head + 4, head + 5, head + 6, head + 7, head + 8] });
    expect(failed(await verify(unordered, pinOpts(unordered)))).toContain("every attestation was decided after the log head committed with the open anchor, in play order");
    // an operator editing the record after the gateway signed it breaks the signature (the record is signed since ZR5 M2)
    const edited = clone(b);
    edited.attestations![2]!.log.seq = 3;
    expect(failed(await verify(edited, o))[0]).toMatch(/signed by the pinned gateway key/);
    const nolog = clone(b);
    delete (nolog.attestations![3] as { log?: unknown }).log;
    expect((await verify(nolog, o)).ok).toBe(false);
    // the record number of a cache hit cannot be claimed for a fresh decision: re-signed by an honest gateway, the record hash must still be the
    // hash of THIS decision, and a record whose chain does not follow the committed head is refused
    const wrongHead = await engineAttestedBundle({ tamper: (a, ctx) => a.map((x, i) => (i === 0 ? ctx.sign({ ...x, log: { ...x.log, prev: "ee".repeat(32) } }, true) : x)) });
    expect(failed(await verify(wrongHead, pinOpts(wrongHead)))).toContain("the attestation log records chain to the log head committed with the open anchor");
    const notThisDecision = await engineAttestedBundle({ tamper: (a, ctx) => a.map((x, i) => (i === a.length - 1 ? ctx.sign({ ...x, log: { ...x.log, h: "ff".repeat(32) } }) : x)) });
    const rn = await verify(notThisDecision, pinOpts(notThisDecision));
    expect(rn.ok).toBe(false);
    expect(allDetails(rn)).toMatch(/hash mismatch|signed by the pinned gateway key/);
  }, 600_000);

  it("M2: a transposed history (same FEN, a fresh roll) or another mode cannot stand for the signed decision", async () => {
    // the gateway honestly signs a decision it made for ANOTHER game that reaches the same position; the verifier recomputes the game's hash
    const t = await engineAttestedBundle({
      tamper: (a, ctx) => a.map((x, i) => (i === a.length - 1 ? ctx.sign({ ...x, historyHash: bytesToHex(sha256(utf8ToBytes("g1f3 g8f6 b1c3 b8c6"))) }, true) : x)),
    });
    const r = await verify(t, pinOpts(t));
    expect(r.ok).toBe(false);
    expect(allDetails(r)).toMatch(/another game history/);
    // a local-mode decision where the committed config asks for the cloud gateway (the operator picks the friendlier roll of the two modes)
    const m = await engineAttestedBundle({ tamper: (a, ctx) => a.map((x, i) => (i === a.length - 1 ? ctx.sign({ ...x, mode: "local" }, true) : x)) });
    const rm = await verify(m, pinOpts(m));
    expect(rm.ok).toBe(false);
    expect(allDetails(rm)).toMatch(/local decision/);
  }, 300_000);
});
