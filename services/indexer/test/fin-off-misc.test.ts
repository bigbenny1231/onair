// Final round, small items.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { realPoolCostSol } from "../src/devnet/bootstrap-devnet.ts";

describe("--real-pool cost", () => {
  it("is 8.1 SOL with the defaults (10 x (0.5 + 0.1) + 2 + 0.1), and follows the options", () => {
    expect(realPoolCostSol()).toBe(8.1);
    expect(realPoolCostSol({ resolvers: 12, stakeSol: 1, houseBondSol: 3 })).toBeCloseTo(16.3, 6);
  });
  it("the devnet README states the same number", () => {
    const readme = readFileSync(new URL("../../../devnet/README.md", import.meta.url), "utf8");
    expect(readme).toMatch(/about 8\.1 SOL/);
    expect(readme).not.toMatch(/7\.2 SOL/);
  });
});
