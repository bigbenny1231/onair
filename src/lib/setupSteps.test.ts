import { describe, expect, it } from "vitest";
import { nextSetupStep, setupSteps, type SetupInput } from "./setupSteps";

const empty: SetupInput = { hasProfile: false, bond: 0, live: false, markets: 0 };

describe("setupSteps", () => {
  it("lists the five steps in creator order with their labels and links", () => {
    const steps = setupSteps(empty, "real");
    expect(steps.map((s) => s.id)).toEqual(["profile", "bond", "live", "market", "coin"]);
    expect(steps.map((s) => s.label)).toEqual([
      "Create your profile",
      "Post your fair-play bond",
      "Go live",
      "Put a call on air",
      "Launch your Show Coin",
    ]);
    expect(steps.map((s) => s.to)).toEqual(["/studio/start", "/studio/bond", "/studio/live", "/studio/launch", "/studio/coin"]);
  });

  it("marks nothing done for a brand-new creator", () => {
    expect(setupSteps(empty, "real").every((s) => !s.done)).toBe(true);
  });

  it("marks each step done from its own input", () => {
    const steps = setupSteps({ hasProfile: true, bond: 2, live: true, markets: 1, coin: "NOVA" }, "real");
    expect(steps.every((s) => s.done)).toBe(true);
  });

  it("counts a real bond as posted once any SOL is in it", () => {
    expect(setupSteps({ ...empty, bond: 0.5 }, "real")[1]!.done).toBe(true);
    expect(setupSteps({ ...empty, bond: 0 }, "real")[1]!.done).toBe(false);
  });

  it("needs 1000 points (10 SOL-equivalent) of bond in Play mode", () => {
    expect(setupSteps({ ...empty, bond: 9.9 }, "play")[1]!.done).toBe(false);
    expect(setupSteps({ ...empty, bond: 10 }, "play")[1]!.done).toBe(true);
  });

  it("treats the market step as done only with an open market", () => {
    expect(setupSteps({ ...empty, markets: 0 }, "real")[3]!.done).toBe(false);
    expect(setupSteps({ ...empty, markets: 2 }, "real")[3]!.done).toBe(true);
  });

  it("ticks once a call has been put on air, even with no exposure or market left", () => {
    expect(setupSteps({ ...empty, markets: 0, callsAired: 1 }, "real")[3]!.done).toBe(true);
    expect(setupSteps({ ...empty, markets: 0, callsAired: 0 }, "real")[3]!.done).toBe(false);
  });

  it("treats an empty coin ticker as not launched", () => {
    expect(setupSteps({ ...empty, coin: "" }, "real")[4]!.done).toBe(false);
  });
});

describe("nextSetupStep", () => {
  it("is the first step not yet done", () => {
    const steps = setupSteps({ hasProfile: true, bond: 0, live: false, markets: 0 }, "real");
    expect(nextSetupStep(steps)?.id).toBe("bond");
  });

  it("is the profile step for a new creator", () => {
    expect(nextSetupStep(setupSteps(empty, "real"))?.to).toBe("/studio/start");
  });

  it("skips a later step that is already done even when an earlier one is not", () => {
    const steps = setupSteps({ hasProfile: true, bond: 0, live: false, markets: 0, coin: "NOVA" }, "real");
    expect(nextSetupStep(steps)?.id).toBe("bond");
  });

  it("is undefined once every step is done", () => {
    const steps = setupSteps({ hasProfile: true, bond: 2, live: true, markets: 1, coin: "NOVA" }, "real");
    expect(nextSetupStep(steps)).toBeUndefined();
  });
});
