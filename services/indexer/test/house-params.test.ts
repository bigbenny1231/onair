import { describe, expect, it } from "vitest";
import { HOUSE_BOND_PTS, HOUSE_PARAMS, houseParamsMatch } from "../src/devnet/bootstrap-devnet.ts";

describe("bootstrap house caps", () => {
  it("allows about 20 people on one house call: call cap 100%, wallet 25%, reserve 10%, inside the program's bounds", () => {
    expect(HOUSE_PARAMS).toMatchObject({ house_call_cap_bps: 10_000, house_wallet_cap_bps: 2500, house_reserve_bps: 1000 });
    expect(HOUSE_PARAMS.house_reserve_bps).toBeLessThan(10_000); // set_house_params: reserve < 10 000, the others <= 10 000
    expect(Object.values(HOUSE_PARAMS).every((v) => Number(v) >= 0)).toBe(true);
    // three concurrent calls: 20 players x 200 PTS each, under the bond's exposure cap (80%) less the reserve
    const cap = (HOUSE_BOND_PTS * 8000n) / 10_000n;
    expect(3n * 20n * 200n).toBeLessThanOrEqual(cap - (cap * 1000n) / 10_000n);
  });
  it("re-applies only when the chain differs", () => {
    const same = { ...HOUSE_PARAMS, reveal_grace_secs: "120" };
    expect(houseParamsMatch(same)).toBe(true);
    expect(houseParamsMatch({ ...same, house_wallet_cap_bps: 500 })).toBe(false);
    expect(houseParamsMatch(null)).toBe(false);
  });
});
