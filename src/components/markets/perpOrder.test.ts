import { describe, expect, it } from "vitest";
import { BASE_PRESETS, collateralPresets, defaultCollateral, DEFAULT_LEVERAGE, perpStopped, tradingStopsAt } from "./perpOrder";

const NOW = 1_800_000_000_000;

describe("perp order sizes", () => {
  it("a live perp with ~12 pts of room per side gets presets and a default that fit", () => {
    const presets = collateralPresets(12, "play");
    expect(presets).toEqual([1, 2, 5, 10]);
    // at the default 2x, 5 pts (10 notional) is the largest that fits 12
    const col = defaultCollateral(presets, 12, DEFAULT_LEVERAGE, "play");
    expect(col).toBe(5);
    expect(col * DEFAULT_LEVERAGE).toBeLessThanOrEqual(12);
  });
  it("Real mode scales the same way in SOL", () => {
    expect(collateralPresets(0.12, "real")).toEqual([0.01, 0.02, 0.05, 0.1]);
    expect(defaultCollateral([0.01, 0.02, 0.05, 0.1], 0.12, 2, "real")).toBe(0.05);
  });
  it("a large or unknown room keeps the usual presets and default", () => {
    expect(collateralPresets(undefined, "play")).toEqual(BASE_PRESETS.play);
    expect(collateralPresets(50_000, "play")).toEqual(BASE_PRESETS.play);
    expect(defaultCollateral(BASE_PRESETS.play, undefined, 2, "play")).toBe(250);
    expect(defaultCollateral(BASE_PRESETS.play, 50_000, 2, "play")).toBe(250);
    expect(defaultCollateral(BASE_PRESETS.real, undefined, 2, "real")).toBe(0.5);
  });
  it("a full side still offers the smallest size (the panel then says the side is full)", () => {
    expect(defaultCollateral([1, 2, 5, 10], 0, 2, "play")).toBe(1);
    expect(collateralPresets(0.4, "play")).toEqual([1]);
  });
});

describe("perp trading window", () => {
  it("opens stop at the close-only start, else at the cut; a settled perp is stopped", () => {
    expect(tradingStopsAt({ cutAt: NOW + 120_000, closeOnlyAt: NOW + 60_000 })).toBe(NOW + 60_000);
    expect(tradingStopsAt({ cutAt: NOW + 120_000, closeOnlyAt: null })).toBe(NOW + 120_000);
    expect(tradingStopsAt({})).toBeUndefined();
    expect(perpStopped({ cutAt: NOW + 120_000, closeOnlyAt: NOW + 60_000 }, NOW)).toBe(false);
    expect(perpStopped({ cutAt: NOW + 120_000, closeOnlyAt: NOW - 1 }, NOW)).toBe(true);
    expect(perpStopped({ settled: true }, NOW)).toBe(true);
    expect(perpStopped({}, NOW)).toBe(false);
  });
});
