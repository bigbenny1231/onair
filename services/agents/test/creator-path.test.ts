import { describe, expect, it } from "vitest";
import { LoggingChainAdapter } from "../src/chain/logging.js";
import { defaultPolicies } from "../src/policies.js";
import { loadKeys, Runner } from "../src/runner.js";
import { DailyCap } from "../src/studio.js";
import { FakeGateway } from "./helpers.js";

const coin = (mint: string, creator: string, symbol = "KETTLE") => ({ mint, name: "Kettle Club", symbol, description: "Fan coin.", creator, creatorBonded: true, creatorExcluded: false });
const passed = { output: { pass: true, reasons: [], riskFlags: [] } };
const mk = () => new Runner({ gateway: new FakeGateway({ coin_screening: passed }), chain: new LoggingChainAdapter(), keys: loadKeys(undefined, true), policies: defaultPolicies() });
const MINT_A = "Mint1111111111111111111111111111111111111111";
const MINT_B = "Mint2222222222222222222222222222222222222222";

describe("a failed registration after a pass", () => {
  it("does not lock the ticker for the same creator trying again with a new mint", async () => {
    const r = mk();
    const first = (await r.handle({ type: "coin_created", coin: coin(MINT_A, "CreatorA") })) as { status: string };
    expect(first.status).toBe("passed");
    const again = (await r.handle({ type: "coin_created", coin: coin(MINT_B, "CreatorA") })) as { status: string };
    expect(again.status).toBe("passed");
  });
  it("still keeps the ticker from another creator while it is reserved", async () => {
    const r = mk();
    await r.handle({ type: "coin_created", coin: coin(MINT_A, "CreatorA") });
    const other = (await r.handle({ type: "coin_created", coin: coin(MINT_B, "CreatorB") })) as { status: string; checks: { id: string; pass: boolean }[] };
    expect(other.status).toBe("failed");
    expect(other.checks.find((c) => c.id === "symbol_unique")?.pass).toBe(false);
  });
  it("a registered ticker stays taken even for its own creator", async () => {
    const r = mk();
    await r.handle({ type: "coin_registered", symbol: "KETTLE", mint: MINT_A });
    const again = (await r.handle({ type: "coin_created", coin: coin(MINT_B, "CreatorA") })) as { status: string };
    expect(again.status).toBe("failed");
  });
});

describe("DailyCap.refund", () => {
  it("gives a take back, never below zero", () => {
    const d = new DailyCap(2);
    expect(d.take("w", 1_800_000_000_000)).toBe(true);
    expect(d.take("w", 1_800_000_000_000)).toBe(true);
    expect(d.take("w", 1_800_000_000_000)).toBe(false);
    d.refund("w", 1_800_000_000_000);
    expect(d.take("w", 1_800_000_000_000)).toBe(true);
    d.refund("x", 1_800_000_000_000);
    expect(d.take("x", 1_800_000_000_000)).toBe(true);
  });
});

describe("DailyCap.refund limit", () => {
  it("refunds at most 3 per key per day, then held results count normally", () => {
    const t = 1_800_000_000_000;
    const d = new DailyCap(20);
    const results: boolean[] = [];
    for (let i = 0; i < 5; i++) { d.take("w", t); results.push(d.refund("w", t)); }
    expect(results).toEqual([true, true, true, false, false]);
    // 5 takes, 3 refunded: 2 used, so 18 left
    let left = 0; while (d.take("w", t)) left++;
    expect(left).toBe(18);
  });
});
