import { describe, expect, it } from "vitest";
import { widenTo } from "./LiveChart";

describe("widenTo", () => {
  it("widens a flat range to the minimum span around its middle, and leaves wide ranges alone", () => {
    expect(widenTo({ priceRange: { minValue: 49.9999, maxValue: 50 } }, 2)).toEqual({ priceRange: { minValue: 48.99995, maxValue: 50.99995 } });
    expect(widenTo({ priceRange: { minValue: 40, maxValue: 60 } }, 2)).toEqual({ priceRange: { minValue: 40, maxValue: 60 } });
    expect(widenTo(null, 2)).toBeNull();
  });
});
