/** Per-creator feed keys: the app asks the worker for the key derived for THIS wallet, registers with it, and carries on when a repeat registration finds the account. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { creators, streams } from "../fixtures";
import { createSolanaStudio } from "./studio";
import type { StudioPort } from "./studioPort";
import type { ProfileStorage } from "./profileStore";

const A = "67vHA8qZGCJKw1UNGUJZME4MwEWDRGWzp7MGvsut43A8";
const B = "2cUwSdGWqHMJH7pr5y8fLEoegVTsgFNJ5Efbuci2hWsA";
const STATIC = "7nYxq3Pm9kLrT2wVbZc8HdFs4QeUj6GaXoRi1BuK5MtE";
const derivedFor = (o: string) => `D${o.slice(1, 43)}`;
const account = { feedKey: STATIC, bond: { play: 0n, real: 0n }, exposure: { play: 0n, real: 0n }, slashed: { play: 0n, real: 0n }, lastExposureAt: 0, disputesOpen: 0 };
const memStorage = (): ProfileStorage => { const m = new Map<string, string>(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v); } }; };

/** Answers /studio/config?authority=X with [derived(X), STATIC], like the real worker. */
const workerFetch = () => vi.fn(async (url: string) => {
  const m = /authority=([^&]+)/.exec(String(url));
  return String(url).includes("/studio/config")
    ? new Response(JSON.stringify({ feedKeys: [...(m ? [derivedFor(decodeURIComponent(m[1]!))] : []), STATIC], ingest: "rtmp" }), { status: 200 })
    : new Response("{}", { status: 503 });
}) as unknown as typeof fetch;

function make(owner: { v: string }, o: { pins?: string[]; fetch?: typeof fetch; proofUrl?: string; creator?: () => Promise<unknown>; register?: () => Promise<unknown> } = {}) {
  const port = {
    owner: () => owner.v, onOwner: () => () => undefined, connect: vi.fn(async () => owner.v), nowSecs: () => 1_800_000_000, signMessage: async () => new Uint8Array(64),
    coreParams: async () => undefined, creator: vi.fn(o.creator ?? (async () => undefined)), stream: async () => undefined, coinOf: async () => undefined,
    registerCreator: vi.fn(o.register ?? (async () => ({ signature: "sig", events: [] }))), postBond: vi.fn(async () => ({ signature: "sig", events: [] })),
  };
  const { studio } = createSolanaStudio({ port: port as unknown as StudioPort, mode: { get: () => "play", subscribe: () => () => undefined }, proofUrl: o.proofUrl ?? "https://proof.test", feedKeyPins: o.pins, fetch: o.fetch ?? workerFetch(), storage: memStorage(), requireProfile: true, coinLookup: () => undefined });
  return { studio, port };
}

afterEach(() => {
  for (let i = creators.length - 1; i >= 0; i--) if (creators[i]!.id.startsWith("me-")) creators.splice(i, 1);
  for (let i = streams.length - 1; i >= 0; i--) if (streams[i]!.id.startsWith("me-")) streams.splice(i, 1);
});

describe("per-creator feed keys in the app", () => {
  it("asks the worker for the key derived for this wallet and registers with it", async () => {
    const f = workerFetch();
    const { studio, port } = make({ v: A }, { fetch: f });
    await studio.postBond({ amount: 1000, mode: "play" });
    expect(String((f as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![0])).toContain(`/studio/config?authority=${A}`);
    expect(port.registerCreator).toHaveBeenCalledWith(derivedFor(A));
  });
  it("keeps one key list per wallet: a second wallet on the same page gets its own key", async () => {
    const owner = { v: A };
    const { studio, port } = make(owner);
    await studio.postBond({ amount: 1000, mode: "play" });
    owner.v = B;
    await studio.postBond({ amount: 1000, mode: "play" });
    expect(port.registerCreator.mock.calls.map((c: unknown[]) => c[0])).toEqual([derivedFor(A), derivedFor(B)]);
  });
  it("with pins, accepts a derived key only when the worker also lists a pinned static key over a trusted channel", async () => {
    const ok = make({ v: A }, { pins: [STATIC] });
    await ok.studio.postBond({ amount: 1000, mode: "play" });
    expect(ok.port.registerCreator).toHaveBeenCalledWith(derivedFor(A));
    const other = make({ v: A }, { pins: ["9".repeat(44)] });
    await expect(other.studio.postBond({ amount: 1000, mode: "play" })).rejects.toThrow(/not one this app trusts/);
    expect(other.port.registerCreator).not.toHaveBeenCalled();
    const plain = make({ v: A }, { pins: [STATIC], proofUrl: "http://proof.test" });
    await expect(plain.studio.postBond({ amount: 1000, mode: "play" })).rejects.toThrow(/not one this app trusts/);
    expect(plain.port.registerCreator).not.toHaveBeenCalled();
  });
});

describe("registration is idempotent", () => {
  const inUse = () => Promise.reject(new Error("Transaction failed: Program 11111111111111111111111111111111 failed: custom program error: 0x0"));
  it("carries on to the bond when the Creator account exists after an 'already in use' failure", async () => {
    let reads = 0;
    const { studio, port } = make({ v: A }, { register: inUse, creator: async () => (++reads > 1 ? account : undefined) });
    await expect(studio.postBond({ amount: 1000, mode: "play" })).resolves.toMatchObject({ tx: "sig" });
    expect(port.postBond).toHaveBeenCalledTimes(1);
  });
  it("says it in plain words when the feed key's claim belongs to someone else", async () => {
    vi.useFakeTimers();
    try {
      const { studio, port } = make({ v: A }, { register: inUse });
      const p = studio.postBond({ amount: 1000, mode: "play" });
      const assertion = expect(p).rejects.toThrow(/game key is already taken/);
      await vi.advanceTimersByTimeAsync(2000);
      await assertion;
      expect(port.postBond).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
  it("does not swallow other registration errors", async () => {
    const { studio } = make({ v: A }, { register: () => Promise.reject(new Error("insufficient funds")) });
    await expect(studio.postBond({ amount: 1000, mode: "play" })).rejects.toThrow(/insufficient funds/);
  });
});
