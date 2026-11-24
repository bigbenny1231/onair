import { describe, expect, it } from "vitest";
import { HiloHost, templateLines } from "../src/host/hilo-host.js";
import { FakeGateway } from "./helpers.js";

const pack = {
  packId: "pack-1",
  root: "ab".repeat(32),
  questions: [
    { id: "q1", prompt: "Is the Eiffel Tower taller than 300 m?" },
    { id: "q2", prompt: "Did the robot run faster than 2 m/s?", higherLabel: "Faster!" },
  ],
};
const lines = (i: any) => ({ output: { intro: `Intro ${i.questionId}`, higher: `Up ${i.questionId}`, lower: `Down ${i.questionId}` } });

describe("Higher or Lower host", () => {
  it("writes both outcomes for every question as soon as the pack is committed", async () => {
    const gw = new FakeGateway({ host_lines: lines });
    const host = new HiloHost(gw);
    expect(await host.onPackCommitted(pack)).toEqual({ generated: 2, templated: 0 });
    expect(gw.calls.map((c) => c.input.questionId)).toEqual(["q1", "q2"]);
    expect(gw.calls[0]!.input).not.toHaveProperty("answer");
    expect(host.lineFor("pack-1", "q1", "higher")).toEqual({ text: "Up q1", source: "model" });
    expect(host.lineFor("pack-1", "q2", "lower")).toEqual({ text: "Down q2", source: "model" });
    expect(host.introFor("pack-1", "q2")).toEqual({ text: "Intro q2", source: "model" });
  });

  it("is idempotent per pack", async () => {
    const gw = new FakeGateway({ host_lines: lines });
    const host = new HiloHost(gw);
    await Promise.all([host.onPackCommitted(pack), host.onPackCommitted(pack)]);
    expect(gw.calls).toHaveLength(2);
  });

  it("answers at once with a template while generation is still running", async () => {
    const host = new HiloHost(new FakeGateway({ host_lines: { never: true } }));
    void host.onPackCommitted(pack);
    const t0 = Date.now();
    const l = host.lineFor("pack-1", "q2", "higher");
    expect(Date.now() - t0).toBeLessThan(20);
    expect(l).toEqual({ text: templateLines(pack.questions[1]!).higher, source: "template" });
    expect(l.text).toContain("Faster!");
    expect(host.lineFor("unknown", "zz", "lower").source).toBe("template");
  });

  it("falls back to the gateway's template at the cap, or its own when the gateway is down", async () => {
    const capped = new HiloHost(new FakeGateway({ host_lines: { status: "template", output: { intro: "I", higher: "H", lower: "L" } } }));
    expect(await capped.onPackCommitted(pack)).toEqual({ generated: 0, templated: 2 });
    expect(capped.lineFor("pack-1", "q1", "higher")).toEqual({ text: "H", source: "template" });
    const down = new HiloHost(new FakeGateway({}));
    await down.onPackCommitted(pack);
    expect(down.lineFor("pack-1", "q1", "lower")).toEqual({ text: templateLines(pack.questions[0]!).lower, source: "template" });
  });

  it("runs generations in parallel up to the concurrency limit", async () => {
    const gw = new FakeGateway({ host_lines: (i) => ({ ...lines(i), delayMs: 40 }) });
    const host = new HiloHost(gw, { concurrency: 2 });
    const t0 = Date.now();
    await host.onPackCommitted(pack);
    expect(Date.now() - t0).toBeLessThan(75);
  });
});
