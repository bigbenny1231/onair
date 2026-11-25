import { beforeEach, describe, expect, it } from "vitest";
import { services } from "./index";
import { coins as registry, streams } from "../fixtures";
import { momentsFor, levelOf } from "../../components/coins/model";
import { HolderFlair } from "../../components/coins";

const { studio, shows } = services;

beforeEach(() => { studio.resetDemo?.(); });

describe("viewer room for a freshly launched Show Coin", () => {
  it("never reads past the 3 launched levels (chat flair asks for idx up to 3)", async () => {
    await studio.saveProfile({ name: "Demo Kitchen", handle: "demo_kitchen", kind: "IRL" });
    await studio.postBond({ amount: 1000, mode: "play" });
    await studio.goLive();
    await shows.launch!({ template: "call", question: "Does it land?", dur: "30s", exposure: 1, mode: "play" });
    for await (const _ of studio.launchCoin({ sym: "DMKTCHN", name: "Demo Kitchen Coin", pitch: "Pick the next dish", mode: "play" })) void _;
    const c = registry.find((x) => x.sym === "DMKTCHN")!;
    expect(c.perks).toHaveLength(3);
    expect(streams.find((s) => s.id === "me-demo_kitchen")?.coin).toBe("DMKTCHN");
    expect(() => momentsFor(c, "me-demo_kitchen")).not.toThrow();
    expect(() => levelOf(c, 0)).not.toThrow();
    for (let idx = -1; idx <= 4; idx++) expect(() => HolderFlair({ sym: "DMKTCHN", idx })).not.toThrow();
  });
});
