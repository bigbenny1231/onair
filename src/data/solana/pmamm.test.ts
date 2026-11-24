import { describe, expect, it } from "vitest";
import { normalCdfPpm, pmAmmPricePpm } from "./pmamm";

describe("pm-AMM price port (matches crates/onair_math perps.rs)", () => {
  it("normal cdf knots", () => {
    expect(normalCdfPpm(0n)).toBe(500_000n);
    expect(normalCdfPpm(1_000_000n)).toBe(841_345n);
    expect(normalCdfPpm(-1_000_000n)).toBe(158_655n);
    expect(normalCdfPpm(9_000_000n)).toBe(1_000_000n);
  });
  it("even reserves are 50%, more NO reserve than YES prices YES above 50%", () => {
    const S = 1n << 48n;
    expect(pmAmmPricePpm(1000n * S, 1000n * S, 1000n * S, 600)).toBe(500_000);
    const p = pmAmmPricePpm(900n * S, 1100n * S, 1000n * S, 600)!;
    expect(p).toBeGreaterThan(500_000); expect(p).toBeLessThan(510_000); // z = 0.2/sqrt(600) = 0.0082
  });
  it("undefined when the price cannot be formed", () => {
    expect(pmAmmPricePpm(1n, 1n, 0n, 600)).toBeUndefined();
    expect(pmAmmPricePpm(1n, 1n, 1n, 0)).toBeUndefined();
  });
});
