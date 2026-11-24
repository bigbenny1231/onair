import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { callStatus, closesIn, liveCall, payoutFor, sol } from "../src/views.ts";
import { defaultWsUrl } from "../src/config.ts";
import { REPO } from "./harness.ts";

describe("contract shapes", () => {
  it("converts base units to SOL-equivalent (Play: points / 100)", () => {
    expect(sol("100000000", 0)).toBe(1); // 100 points
    expect(sol("1500000000", 1)).toBe(1.5);
  });

  it("derives the call status from phase and clock", () => {
    const c = { phase: 0, lock_at: "100", watch_starts_at: "0", watch_ends_at: "0" };
    expect(callStatus(c, 99_000)).toBe("open");
    expect(callStatus(c, 100_000)).toBe("closed");
    const l = { phase: 1, lock_at: "100", watch_starts_at: "103", watch_ends_at: "133" };
    expect(callStatus(l, 101_000)).toBe("closed");
    expect(callStatus(l, 110_000)).toBe("watch");
    expect(callStatus(l, 140_000)).toBe("resolving");
    expect(callStatus({ phase: 2 }, 0)).toBe("resolved");
    expect(callStatus({ phase: 3 }, 0)).toBe("resolved");
  });

  it("builds a LiveCall", () => {
    const row = { address: "C1", program: "onair_calls", name: "Call", lamports: 1, slot: 1, data: { stream: "S1", index: "4", phase: 3, opened_at: "88", lock_at: "100", watch_starts_at: "103", watch_ends_at: "133", yes_pool: "200000000", no_pool: "0", drand_round: "77", outcome: 0 } };
    expect(liveCall(row, 0, "Q?", ["YES"], 0)).toEqual({ id: "C1", streamId: "S1", question: "Q?", opensAt: 88_000, closesAt: 100_000, lockAt: 100_000, watchAt: 103_000, watchEndsAt: 133_000, yesPool: 2, noPool: 0, status: "resolved", voided: true, history: ["YES"], drandRound: 77 });
  });

  it("pays winners from the losing pool after the fee", () => {
    expect(payoutFor(100, 100, 50, 1)).toBe(149);
    expect(payoutFor(10, 0, 50, 1)).toBe(10);
    expect(closesIn(10_000 + 90_000, 10_000)).toBe("2m");
    expect(closesIn(0, 5)).toBe("closed");
  });

  it("derives the websocket URL from the RPC URL", () => {
    expect(defaultWsUrl("http://127.0.0.1:8899")).toBe("ws://127.0.0.1:8900/");
    expect(defaultWsUrl("https://rpc.example.org/x")).toBe("wss://rpc.example.org/x");
  });
});

describe("shared chain files", () => {
  it("are in sync with idls/ and the canonical copies (scripts/sync-chain-codec.mjs --check)", () => {
    expect(() => execFileSync("node", [join(REPO, "scripts/sync-chain-codec.mjs"), "--check"], { stdio: "pipe" })).not.toThrow();
  });
});
