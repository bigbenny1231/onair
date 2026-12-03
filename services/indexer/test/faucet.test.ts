import { describe, expect, it } from "vitest";
import { FaucetBook, limitsFromEnv, DEFAULT_LIMITS } from "../src/faucet/faucet.ts";

const W = "7aEyu1PA6NpJyK2cxK3zT2tf2krn2VyEKWYddy6EVS1d";
const W2 = "85eD2wQyX5gJwrbukDS6MssHzhdxk4TkFvZeq5WkydNS";
const limits = { grant: 50n, maxBalance: 20n, perIpHour: 2, dailyTotal: 120n };

describe("FaucetBook", () => {
  it("refuses a bad address, a second grant per wallet per day, and an address past its hourly limit", () => {
    let t = Date.UTC(2026, 11, 3, 12);
    const b = new FaucetBook(limits, () => t);
    expect(b.precheck("nope", "1.1.1.1")).toMatch(/Solana address/);
    expect(b.precheck(W, "1.1.1.1")).toBeUndefined();
    b.record(W, "1.1.1.1");
    expect(b.precheck(W, "2.2.2.2")).toMatch(/already got/);
    b.record(W2, "1.1.1.1");
    expect(b.precheck("9oJzF4WCxkPLaqz5kKrLg3EcaT2CX1JqbFsk4a8LsRZc", "1.1.1.1")).toMatch(/too many/);
    t += 3_600_001;
    expect(b.precheck("9oJzF4WCxkPLaqz5kKrLg3EcaT2CX1JqbFsk4a8LsRZc", "1.1.1.1")).toMatch(/empty for today/);
  });
  it("resets the day, skips full wallets and releases a failed grant", () => {
    let t = Date.UTC(2026, 11, 3, 23, 59);
    const b = new FaucetBook(limits, () => t);
    b.record(W, "1.1.1.1"); b.record(W2, "2.2.2.2");
    expect(b.precheck("9oJzF4WCxkPLaqz5kKrLg3EcaT2CX1JqbFsk4a8LsRZc", "3.3.3.3")).toMatch(/empty/);
    b.release(W2, "2.2.2.2");
    expect(b.precheck(W2, "2.2.2.2")).toBeUndefined();
    t = Date.UTC(2026, 11, 4, 0, 1);
    expect(b.precheck(W, "4.4.4.4")).toBeUndefined();
    expect(b.balanceCheck(20n)).toMatch(/enough/);
    expect(b.balanceCheck(19n)).toBeUndefined();
  });
});

describe("limitsFromEnv", () => {
  it("keeps the defaults for unset or junk values and takes valid ones", () => {
    expect(limitsFromEnv({})).toEqual(DEFAULT_LIMITS);
    expect(limitsFromEnv({ FAUCET_PER_IP_HOUR: "x", FAUCET_DAILY_LAMPORTS: "0" })).toEqual(DEFAULT_LIMITS);
    const l = limitsFromEnv({ FAUCET_PER_IP_HOUR: "40", FAUCET_DAILY_LAMPORTS: "5000000000", FAUCET_GRANT_LAMPORTS: "50000000" });
    expect(l.perIpHour).toBe(40); expect(l.dailyTotal).toBe(5_000_000_000n); expect(l.grant).toBe(50_000_000n);
  });
});
