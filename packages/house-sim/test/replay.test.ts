import { afterAll, describe, expect, it } from "vitest";
import { bytesToHex } from "../src/bytes.ts";
import type { ReplayBundle } from "../src/bundle.ts";
import { encodeInput, signerFromSeed } from "../src/feed.ts";
import { QUICKNET } from "../src/drand.ts";
import { verify } from "../src/verify.ts";
import { beacon, botballBundle, closeEngine, engine, engineBundle, hiloBundle, seed, signer } from "./helpers.ts";

const opts = () => ({ chains: [beacon.chain], expectedFeedKey: bytesToHex(signer.publicKey) });
const clone = (b: ReplayBundle): ReplayBundle => structuredClone(b);
const failed = (r: { checks: { name: string; ok: boolean }[] }) => r.checks.filter((c) => !c.ok).map((c) => c.name);

afterAll(() => closeEngine());

describe("Botball replay", () => {
  let bundle: ReplayBundle;

  it("verifies a real recorded window", async () => {
    bundle = await botballBundle();
    const r = await verify(bundle, opts());
    expect(failed(r)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.outcome).toBe(bundle.verdict.outcome);
    expect(r.finalStateHash).toBe(bundle.verdict.finalStateHash);
    expect(bundle.checkpoints).toHaveLength(16);
  });

  it("survives a JSON round trip (as served over HTTP)", async () => {
    const r = await verify(JSON.parse(JSON.stringify(bundle)), opts());
    expect(r.ok).toBe(true);
  });

  it("fails on a tampered input payload (signature no longer matches)", async () => {
    const b = clone(bundle);
    b.inputs[0]!.payload = b.inputs[0]!.payload === "card:press" ? "card:park_the_bus" : "card:press";
    const r = await verify(b, opts());
    expect(r.ok).toBe(false);
    expect(failed(r)[0]).toMatch(/input @0 actor 0 signed/);
  });

  it("fails when a different, validly signed input is swapped in (state diverges from the signed checkpoints)", async () => {
    const b = clone(bundle);
    const payload = "card:park_the_bus";
    b.inputs[0]!.payload = payload;
    b.inputs[0]!.sig = bytesToHex(signer.sign(encodeInput({ channel: "botball", windowId: b.windowId, offset: 0, actor: 0, payload })));
    const r = await verify(b, opts());
    expect(r.ok).toBe(false);
    expect(failed(r)[0]).toMatch(/checkpoint \d+ state hash re-computes/);
  });

  it("fails on a wrong secret, a wrong drand round, a forged feed key and a tampered verdict", async () => {
    const b1 = clone(bundle);
    b1.secret = bytesToHex(seed("other secret"));
    expect(failed(await verify(b1, opts()))[0]).toBe("secret matches the hash sealed at open");

    const b2 = clone(bundle);
    b2.drand.round += 1;
    b2.drand.signature = beacon.sign(b2.drand.round);
    expect(failed(await verify(b2, opts()))[0]).toMatch(/first round 2 s or more after lock/);

    const b3 = clone(bundle);
    b3.drand.signature = beacon.sign(b3.drand.round + 1);
    expect(failed(await verify(b3, opts()))[0]).toBe("drand BLS signature verifies");

    const forger = signerFromSeed(seed("attacker"));
    const b4 = clone(bundle);
    b4.feedKey = bytesToHex(forger.publicKey);
    expect(failed(await verify(b4, opts()))[0]).toBe("feed key is the pinned house key");

    const b5 = clone(bundle);
    b5.verdict.outcome = b5.verdict.outcome === "YES" ? "NO" : "YES";
    expect(failed(await verify(b5, opts()))[0]).toBe("outcome re-computes");

    const b6 = clone(bundle);
    b6.checkpoints[5]!.stateHash = b6.checkpoints[5]!.stateHash.replace(/^./, (c) => (c === "0" ? "1" : "0"));
    expect((await verify(b6, opts())).ok).toBe(false);
  });

  it("rejects a test-chain beacon when only quicknet is accepted", async () => {
    const r = await verify(bundle, { chains: [QUICKNET] });
    expect(r.ok).toBe(false);
    expect(failed(r)[0]).toBe("drand chain is an accepted chain");
  });
});

describe("Engine Room replay", () => {
  it("verifies a real recorded window with engine players, and fails on a tampered checkpoint", async () => {
    const bundle = await engineBundle();
    const r = await verify(bundle, { ...opts(), engine: engine() });
    expect(failed(r)).toEqual([]);
    expect(r.ok).toBe(true);
    const b = clone(bundle);
    b.initial.channel === "engine-room" && (b.initial.state.evalCp += 1);
    expect((await verify(b, { ...opts(), engine: engine() })).ok).toBe(false);
  });

  it("verifies a headline window with signed LLM moves, and fails on a swapped move", async () => {
    const bundle = await engineBundle({ inputPlayers: true, windowId: 12 });
    expect(bundle.inputs.length).toBe(15);
    const r = await verify(bundle, { ...opts(), engine: engine() });
    expect(failed(r)).toEqual([]);
    const b = clone(bundle);
    const legalAlt = b.inputs[0]!.payload.startsWith("move:a") ? "move:h2h3" : "move:a2a3";
    b.inputs[0]!.payload = legalAlt;
    b.inputs[0]!.sig = bytesToHex(signer.sign(encodeInput({ channel: "engine-room", windowId: b.windowId, offset: b.inputs[0]!.offset, actor: b.inputs[0]!.actor, payload: legalAlt })));
    expect((await verify(b, { ...opts(), engine: engine() })).ok).toBe(false);
  });
});

describe("Higher or Lower replay", () => {
  it("verifies a committed question and fails on a changed answer or salt", async () => {
    const bundle = await hiloBundle();
    const r = await verify(bundle, { ...opts(), expectedPackRoot: bundle.question.channel === "hilo" ? bundle.question.packRoot : "" });
    expect(failed(r)).toEqual([]);
    const b = clone(bundle);
    b.reveal!.answer = String(Number(b.reveal!.answer.split(",")[0]) + 1);
    expect(failed(await verify(b, opts()))[0]).toBe("revealed answer and salt match the commitment");
    const b2 = clone(bundle);
    b2.reveal!.salt = bytesToHex(seed("x"));
    expect((await verify(b2, opts())).ok).toBe(false);
    const b3 = clone(bundle);
    if (b3.question.channel === "hilo") b3.question.text = b3.question.text + " ";
    expect((await verify(b3, opts())).ok).toBe(false);
  });
});
