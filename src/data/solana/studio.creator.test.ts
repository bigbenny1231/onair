/** Creator profile, bond minimum and perk storage on a fake StudioPort and in-memory storage (no RPC, no network). */
import { afterEach, describe, expect, it, vi } from "vitest";
import { creators, streams } from "../fixtures";
import type { PerkTier } from "../types";
import { createSolanaStudio } from "./studio";
import type { StudioPort } from "./studioPort";
import { checkPerkList, loadPerks, loadProfile, savePerkEdit, withSavedPerks, type ProfileStorage } from "./profileStore";

const OWNER = "67vHA8qZGCJKw1UNGUJZME4MwEWDRGWzp7MGvsut43A8";
const OTHER = "2cUwSdGWqHMJH7pr5y8fLEoegVTsgFNJ5Efbuci2hWsA";

const memStorage = (): ProfileStorage & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); } };
};

/** The port calls the studio makes before any profile work; registerCreator and postBond are spies so refusals can be shown to stop before them. */
function fakePort(owner: string) {
  let current: string | undefined = owner;
  const port = {
    owner: () => current,
    onOwner: () => () => undefined,
    connect: vi.fn(async () => { current = owner; return owner; }),
    nowSecs: () => 1_800_000_000,
    signMessage: async () => new Uint8Array(64),
    coreParams: async () => undefined,
    creator: async () => undefined,
    stream: async () => undefined,
    coinOf: async () => undefined,
    registerCreator: vi.fn(async () => ({ signature: "sig", events: [] })),
    postBond: vi.fn(async () => ({ signature: "sig", events: [] })),
  };
  return port;
}

const FEED_KEY = "7nYxq3Pm9kLrT2wVbZc8HdFs4QeUj6GaXoRi1BuK5MtE";

/** A proof worker that answers /studio/config with one feed key, and nothing else. */
const workerFetch = () => vi.fn(async (url: string) => (String(url).includes("/studio/config")
  ? new Response(JSON.stringify({ feedKeys: [FEED_KEY], ingest: "rtmp" }), { status: 200 })
  : new Response("{}", { status: 503 }))) as unknown as typeof fetch;

function makeStudio(owner: string, storage: ProfileStorage, fetchImpl?: typeof fetch) {
  const port = fakePort(owner);
  const { studio } = createSolanaStudio({
    port: port as unknown as StudioPort,
    mode: { get: () => "play", subscribe: () => () => undefined },
    proofUrl: "https://proof.test",
    fetch: fetchImpl ?? (vi.fn(async () => new Response("{}", { status: 503 })) as unknown as typeof fetch),
    storage,
    requireProfile: true,
    coinLookup: () => undefined,
  });
  return { studio, port };
}

afterEach(() => {
  // profiles install their rows into the shared catalog fixtures; take them back out between tests
  for (let i = creators.length - 1; i >= 0; i--) if (creators[i]!.id.startsWith("me-")) creators.splice(i, 1);
  for (let i = streams.length - 1; i >= 0; i--) if (streams[i]!.id.startsWith("me-")) streams.splice(i, 1);
});

describe("creator profile on Solana", () => {
  it("saveProfile rejects an invalid handle", async () => {
    const { studio } = makeStudio(OWNER, memStorage());
    await expect(studio.saveProfile({ name: "Ann Kitchen", handle: "A b", kind: "IRL" })).rejects.toThrow(/handle/);
    expect(studio.profile()).toBeUndefined();
  });

  it("saves the profile per wallet and own() uses the stream id me-<handle>", async () => {
    const storage = memStorage();
    const { studio } = makeStudio(OWNER, storage);
    const p = await studio.saveProfile({ name: "Ann Kitchen", handle: "ann_kitchen", kind: "IRL" });
    expect(p.wallet).toBe(OWNER);
    expect(studio.profile()?.handle).toBe("ann_kitchen");
    expect(studio.own()?.stream.id).toBe("me-ann_kitchen");
    expect(studio.own()?.creator.id).toBe("me-ann_kitchen");
    expect(studio.state().streamId).toBe("me-ann_kitchen");
    // the same wallet on a new page load gets the same profile back from storage
    const again = makeStudio(OWNER, storage).studio;
    expect(again.profile()?.name).toBe("Ann Kitchen");
    expect(loadProfile(OWNER, storage)?.handle).toBe("ann_kitchen");
  });

  it("a second wallet cannot take a handle another wallet holds, and a handle is freed when its owner changes it", async () => {
    const storage = memStorage();
    const first = makeStudio(OWNER, storage).studio;
    await first.saveProfile({ name: "Ann Kitchen", handle: "ann_kitchen", kind: "IRL" });
    const second = makeStudio(OTHER, storage).studio;
    await expect(second.saveProfile({ name: "Bo Stream", handle: "ann_kitchen", kind: "Game stream" })).rejects.toThrow(/taken/);
    expect(second.profile()).toBeUndefined();
    // the first wallet moves to another handle: the old one is free again
    await first.saveProfile({ name: "Ann Kitchen", handle: "ann_grill", kind: "IRL" });
    await expect(second.saveProfile({ name: "Bo Stream", handle: "ann_kitchen", kind: "Game stream" })).resolves.toMatchObject({ handle: "ann_kitchen" });
  });

  it("refuses a handle that a sample creator already has", async () => {
    const { studio } = makeStudio(OWNER, memStorage());
    await expect(studio.saveProfile({ name: "Nova Copy", handle: "novakettle", kind: "IRL" })).rejects.toThrow(/taken/);
  });

  it("postBond on a fresh wallet registers the creator with the worker's feed key, then posts the bond", async () => {
    const { studio, port } = makeStudio(OWNER, memStorage(), workerFetch());
    await expect(studio.postBond({ amount: 1000, mode: "play" })).resolves.toMatchObject({ tx: "sig" });
    expect(port.registerCreator).toHaveBeenCalledTimes(1);
    expect(port.registerCreator).toHaveBeenCalledWith(FEED_KEY);
    expect(port.postBond).toHaveBeenCalledTimes(1);
    // registration comes before the bond, so the chain has a creator account to bond against
    expect(port.registerCreator.mock.invocationCallOrder[0]!).toBeLessThan(port.postBond.mock.invocationCallOrder[0]!);
  });

  it("postBond does not register again when the wallet is already a creator", async () => {
    const { studio, port } = makeStudio(OWNER, memStorage(), workerFetch());
    const account = { feedKey: FEED_KEY, bond: { play: 0n, real: 0n }, exposure: { play: 0n, real: 0n }, slashed: { play: 0n, real: 0n }, lastExposureAt: 0, disputesOpen: 0 };
    port.creator = vi.fn(async () => account) as unknown as typeof port.creator;
    await studio.postBond({ amount: 1000, mode: "play" });
    expect(port.registerCreator).not.toHaveBeenCalled();
    expect(port.postBond).toHaveBeenCalledTimes(1);
  });

  it("postBond refuses to register from a worker the build does not trust, and posts nothing", async () => {
    // a plain-http worker that is not loopback is not a trusted channel
    const port = fakePort(OWNER);
    const plain = createSolanaStudio({
      port: port as unknown as StudioPort,
      mode: { get: () => "play", subscribe: () => () => undefined },
      proofUrl: "http://proof.test",
      fetch: workerFetch(),
      storage: memStorage(),
      requireProfile: true,
      coinLookup: () => undefined,
    }).studio;
    await expect(plain.postBond({ amount: 1000, mode: "play" })).rejects.toThrow(/trusted connection/);
    expect(port.registerCreator).not.toHaveBeenCalled();
    expect(port.postBond).not.toHaveBeenCalled();
  });

  it("postBond below the Play minimum throws before the port is called", async () => {
    const { studio, port } = makeStudio(OWNER, memStorage());
    await expect(studio.postBond({ amount: 999, mode: "play" })).rejects.toThrow(/at least 1,000 pts/);
    expect(port.postBond).not.toHaveBeenCalled();
    expect(port.connect).not.toHaveBeenCalled();
  });

  it("postBond below the Real minimum throws before the port is called", async () => {
    const { studio, port } = makeStudio(OWNER, memStorage());
    await expect(studio.postBond({ amount: 0.05, mode: "real" })).rejects.toThrow(/at least 0.1 SOL/);
    expect(port.postBond).not.toHaveBeenCalled();
  });

  it("goLive without a saved profile throws before anything is registered", async () => {
    const { studio, port } = makeStudio(OWNER, memStorage());
    await expect(studio.goLive()).rejects.toThrow("Create your creator profile first");
    expect(port.registerCreator).not.toHaveBeenCalled();
  });
});

describe("Show Coin perks on Solana", () => {
  const perk = (hold: number, name = `Level ${hold}`, desc = "A perk"): PerkTier => ({ tier: `T${hold}`, name, hold, desc, icon: "chat" });

  it("a level below the top tier is inserted in holder order, not refused", () => {
    const storage = memStorage();
    const base = [perk(1000), perk(10000), perk(100000)];
    const saved = savePerkEdit("ANN", base, { perk: perk(5000) }, storage);
    expect(saved.map((p) => p.hold)).toEqual([1000, 5000, 10000, 100000]);
    expect(loadPerks("ANN", storage)?.map((p) => p.hold)).toEqual([1000, 5000, 10000, 100000]);
  });

  it("adds, replaces and merges saved perks into the coin", () => {
    const storage = memStorage();
    const base = [perk(1000)];
    const added = savePerkEdit("ANN", base, { perk: perk(10000) }, storage);
    expect(added.map((p) => p.hold)).toEqual([1000, 10000]);
    const edited = savePerkEdit("ANN", added, { index: 1, perk: perk(20000, "Gold lounge") }, storage);
    expect(edited[1]!.name).toBe("Gold lounge");
    expect(loadPerks("ANN", storage)).toEqual(edited);
    // coins.list() shows the saved perks in place of the sample ones
    const merged = withSavedPerks({ sym: "ANN", perks: base }, storage);
    expect(merged.perks).toEqual(edited);
    expect(withSavedPerks({ sym: "OTHER", perks: base }, storage).perks).toEqual(base);
  });

  it("refuses a seventh perk, a holder level that does not rise, and bad names or descriptions", () => {
    const storage = memStorage();
    const six = [1, 2, 3, 4, 5, 6].map((h) => perk(h * 1000));
    expect(() => savePerkEdit("ANN", six, { perk: perk(7000) }, storage)).toThrow(/at most 6/);
    expect(() => savePerkEdit("ANN", [perk(1000)], { perk: perk(1000, "Twin") }, storage)).toThrow(/rise/);
    expect(() => savePerkEdit("ANN", [], { perk: perk(1000, "X") }, storage)).toThrow(/2 to 24/);
    expect(() => savePerkEdit("ANN", [], { perk: perk(1000, "Fine", "x".repeat(81)) }, storage)).toThrow(/80 characters/);
    expect(() => savePerkEdit("ANN", [perk(1000)], { index: 3, perk: perk(2000) }, storage)).toThrow(/No such perk level/);
    expect(loadPerks("ANN", storage)).toBeUndefined();
    expect(checkPerkList([perk(1000), perk(1000)])).toMatch(/rise/);
  });
});
