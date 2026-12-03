import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ play: 0, connect: vi.fn(async () => "owner"), free: undefined as undefined | (() => Promise<unknown>) }));
vi.mock("@/data", () => ({
  api: { wallet: { get: () => ({ balance: { play: h.play } }), connect: () => h.connect(), get freePoints() { return h.free; } } },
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

  describe("with the wallet's own status", () => {
    it("says once a day only when the program said already claimed", async () => {
      h.free = async () => ({ sol: "ok", points: "already" });
      const notify = vi.fn(); await getFreePoints(notify);
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringMatching(/already took today/), tone: "neutral" }));
    });
    it("says a faucet that failed as that, never as once a day", async () => {
      h.free = async () => ({ sol: "failed", points: "skipped", error: "The fee faucet did not answer in 15 seconds" });
      const notify = vi.fn(); await getFreePoints(notify);
      expect(notify).toHaveBeenCalledWith({ title: "Couldn't get fee SOL", body: "The fee faucet did not answer in 15 seconds", tone: "no" });
    });
    it("stays quiet when the points were claimed", async () => {
      h.free = async () => ({ sol: "ok", points: "claimed" });
      const notify = vi.fn(); await getFreePoints(notify);
      expect(notify).not.toHaveBeenCalled();
      h.free = undefined;
    });
  });
});
