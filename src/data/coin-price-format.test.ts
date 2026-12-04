/** The coin price labels in Play points: a price under 1 pt per 1K keeps two significant digits everywhere (the coin page showed "0.0"). */
import { describe, expect, it } from "vitest";
import { coinPxFmt, pxPer1K } from "./index";

describe("coin price per 1K, Play mode", () => {
  it("a price under 1 pt reads with two significant digits on the coin page and in the lists alike", () => {
    expect(coinPxFmt("play")(0.0201)).toBe("0.020");
    expect(coinPxFmt("play")(0.00098)).toBe("0.00098");
    expect(pxPer1K(0.0201 / 1e5, "play")).toBe("0.020 pts");
  });
  it("bigger prices and Real mode keep their usual format", () => {
    expect(coinPxFmt("play")(12.34)).toBe("12.3");
    expect(coinPxFmt("real")(0.5)).toBe("0.500");
    expect(coinPxFmt("play")(0)).toBe("—");
  });
});
