import { describe, expect, it } from "vitest";
import { loadOnAir, onAirStreams } from "./onAir";
import type { Stream } from "./types";

const s = (id: string, kind: "house" | "creator"): Stream => ({ id, kind, viewers: 999, markets: 22 } as unknown as Stream);
const res = (body: unknown, ok = true) => ({ ok, json: async () => body }) as unknown as Response;

describe("onAirStreams", () => {
  it("lists only the cataloged streams, with real market counts and no sample viewers", () => {
    const all = [s("botball", "house"), s("pulse-main", "creator"), s("hilo", "house")];
    const out = onAirStreams(all, { ids: new Set(["botball"]), markets: new Map([["botball", 2]]) });
    expect(out.map((x) => x.id)).toEqual(["botball"]);
    expect(out[0]).toBe(all[0]);
    expect(out[0]!.viewers).toBe(0);
    expect(out[0]!.markets).toBe(2);
  });
  it("falls back to the house streams when the catalog names none", () => {
    const out = onAirStreams([s("botball", "house"), s("pulse-main", "creator")], { ids: new Set(), markets: new Map() });
    expect(out.map((x) => x.id)).toEqual(["botball"]);
  });
});

describe("loadOnAir", () => {
  it("maps app ids to the summed market counts of their accounts", async () => {
    const f = (async (u: string) => u.endsWith("/v1/catalog")
      ? res({ streams: [{ id: "botball", play: "A" }, { id: "hilo", play: "B", real: "C" }] })
      : res([{ id: "A", markets: 1 }, { id: "B", markets: 2 }, { id: "C", markets: 3 }])) as unknown as typeof fetch;
    const o = await loadOnAir("https://x/api/", f);
    expect([...o.ids].sort()).toEqual(["botball", "hilo"]);
    expect(o.markets.get("hilo")).toBe(5);
  });
  it("gives an empty catalog on failure or with no indexer", async () => {
    expect((await loadOnAir(undefined)).ids.size).toBe(0);
    const bad = (async () => { throw new Error("down"); }) as unknown as typeof fetch;
    expect((await loadOnAir("https://x/api", bad)).ids.size).toBe(0);
  });
});
