import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ play: 0, connect: vi.fn(async () => "owner") }));
vi.mock("@/data", () => ({
  api: { wallet: { get: () => ({ balance: { play: h.play } }), connect: () => h.connect() } },
}));

import { getFreePoints } from "./freePoints";

describe("getFreePoints", () => {
  it("connects once and stays quiet when the points arrive", async () => {
    h.play = 0; h.connect.mockImplementationOnce(async () => { h.play = 1000; return "owner"; });
    const notify = vi.fn();
    await getFreePoints(notify);
    expect(h.connect).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
  });

  it("says the refill comes once a day when the balance did not move", async () => {
    h.play = 1000;
    const notify = vi.fn();
    await getFreePoints(notify);
    expect(notify).toHaveBeenCalledWith({ title: "No new points yet: the free 1,000 refill comes once a day.", tone: "neutral" });
  });

  it("shows the error message when connecting fails", async () => {
    h.connect.mockImplementationOnce(async () => { throw new Error("faucet unreachable"); });
    const notify = vi.fn();
    await getFreePoints(notify);
    expect(notify).toHaveBeenCalledWith({ title: "Couldn't get points", body: "faucet unreachable", tone: "no" });
  });
});
