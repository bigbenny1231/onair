/** The creator path on a fake port: indexer meta, coin shown at once, coin cache, plain wording, stream key handling. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { coins, creators, streams } from "../fixtures";
import { canonicalJson, createSolanaStudio, CREATOR_META_DOMAIN, isAlreadyInUse } from "./studio";
import type { StudioPort } from "./studioPort";
import type { ProfileStorage } from "./profileStore";
import { sha256Hex } from "./packVault";

const OWNER = "67vHA8qZGCJKw1UNGUJZME4MwEWDRGWzp7MGvsut43A8";
const STREAM = "3aDoXVVpFcmS5ApSEPZNnai4Q3d6RuRKxSghs78Q8Pn7";
const CREATOR_PDA = "2cUwSdGWqHMJH7pr5y8fLEoegVTsgFNJ5Efbuci2hWsA";
const STATIC = "7nYxq3Pm9kLrT2wVbZc8HdFs4QeUj6GaXoRi1BuK5MtE";
const mem = (): ProfileStorage => { const m = new Map<string, string>(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, v); } }; };
const acct = (bond = 0n) => ({ authority: OWNER, feedKey: STATIC, bond: { play: bond, real: 0n }, exposure: { play: 0n, real: 0n }, slashed: { play: 0n, real: 0n }, lastExposureAt: 0, disputesOpen: 0 });

function rig(o: { meta?: (b: any) => { status: number; body?: unknown }; register?: () => Promise<unknown>; worker?: Record<string, { status?: number; body: unknown }>; storage?: ProfileStorage; indexer?: (url: string) => { status: number; body?: unknown } | undefined; sleep?: (ms: number) => Promise<void> } = {}) {
  const posted: any[] = [];
  const signed: string[] = [];
  let creator: ReturnType<typeof acct> | undefined = acct(1000n);
  const coinOf = vi.fn(async () => undefined as { mint: string; symbol?: string; coin?: string } | undefined);
  const registerCoin = vi.fn(o.register ?? (async () => ({ signature: "reg", events: [], coin: "CoinAcct1111111111111111111111111111111111", pool: "P" })));
  const port = {
    owner: () => OWNER, onOwner: () => () => undefined, connect: async () => OWNER, nowSecs: () => 1_800_000_000,
    signMessage: async (m: Uint8Array) => { signed.push(new TextDecoder().decode(m)); return new Uint8Array(64).fill(7); },
    coreParams: async () => undefined, creator: async () => creator, creatorAddress: async () => CREATOR_PDA,
    stream: async () => ({ address: STREAM, id: 0, mode: "play", nextCall: 0 }), createStream: vi.fn(async () => ({ signature: "s", events: [], stream: STREAM })),
    registerCreator: vi.fn(async () => { creator = acct(); return { signature: "r", events: [] }; }), postBond: vi.fn(async () => ({ signature: "b", events: [] })),
    coinOf, registerCoin, newMint: async () => ({ address: "FqUwnBMN1shpeqKVm7W5fN73tvrjVr19TQFFgkoFFzhq", signer: {} }), signWithMint: async () => new Uint8Array(64).fill(9),
  };
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const u = String(url);
    if (u.endsWith("/v1/creator-meta")) { posted.push(body); const r = o.meta?.(body) ?? { status: 200 }; return new Response(JSON.stringify(r.body ?? {}), { status: r.status }); }
    const ix = o.indexer?.(u);
    if (ix) return new Response(JSON.stringify(ix.body ?? {}), { status: ix.status });
    if (u.includes("/studio/config")) return new Response(JSON.stringify({ feedKeys: [STATIC], ingest: "rtmp", payer: "Payer", callFeeLamports: 10, minBondLamports: 0 }), { status: 200 });
    for (const [k, v] of Object.entries(o.worker ?? {})) if (u.includes(k)) return new Response(JSON.stringify(v.body), { status: v.status ?? 200 });
    if (u.endsWith("/studio/streams")) return new Response(JSON.stringify({ streamKey: "KEY12345678", ingestUrl: "rtmp://x", kind: "rtmp" }), { status: 200 });
    if (u.endsWith("/studio/screen-coin")) return new Response(JSON.stringify({ status: "passed", checks: [], signer: "Screen1111", tx: "att", contentHash: "ab".repeat(32) }), { status: 200 });
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  const { studio, shows } = createSolanaStudio({ port: port as unknown as StudioPort, mode: { get: () => "play", subscribe: () => () => undefined }, proofUrl: "https://proof.test", indexerUrl: "https://ix.test", agentsUrl: "https://agents.test", fetch: f, storage: o.storage ?? mem(), requireProfile: true, sleep: o.sleep ?? (async () => undefined), now: () => 1_800_000_000_000,
    coinLookup: (sym) => coins.find((c) => c.sym === sym) });
  return { studio, shows, port, posted, signed, coinOf, registerCoin, f };
}

afterEach(() => {
  for (const l of [creators, streams]) for (let i = l.length - 1; i >= 0; i--) if (l[i]!.id.startsWith("me-")) l.splice(i, 1);
  for (let i = coins.length - 1; i >= 0; i--) if (["KETTLE", "NEWC"].includes(coins[i]!.sym)) coins.splice(i, 1);
});

const profile = { name: "Night Market", handle: "nightmkt", kind: "IRL" as const };

describe("creator meta (POST /v1/creator-meta)", () => {
  it("signs the exact contract string over the canonical meta and sends it after the profile is saved", async () => {
    const r = rig();
    await r.studio.saveProfile(profile);
    const body = r.posted.find((b) => b.kind === "creator")!;
    expect(body).toMatchObject({ kind: "creator", address: CREATOR_PDA, authority: OWNER, meta: { name: "Night Market", handle: "nightmkt" }, ts: 1_800_000_000 });
    const digest = await sha256Hex(new TextEncoder().encode(canonicalJson(body.meta)));
    expect(r.signed).toContain(`${CREATOR_META_DOMAIN}\ncreator\n${CREATOR_PDA}\n${digest}\n1800000000`);
    expect(typeof body.sig).toBe("string");
  });
  it("canonicalJson sorts keys at every level with no whitespace", () => {
    expect(canonicalJson({ b: 1, a: { d: "x", c: [2, { z: 1, y: 2 }] } })).toBe('{"a":{"c":[2,{"y":2,"z":1}],"d":"x"},"b":1}');
  });
  it("a taken handle (409) stops the profile save in plain words", async () => {
    const r = rig({ meta: () => ({ status: 409 }) });
    await expect(r.studio.saveProfile(profile)).rejects.toThrow(/is taken/);
    expect(r.studio.profile()).toBeUndefined();
  });
  it("a new creator (no Creator account yet, 404) can still save a profile, and the row is sent again once registered", async () => {
    let registered = false;
    const r = rig({ meta: (b) => (b.kind === "creator" && !registered ? { status: 404, body: { error: "creator profile not found" } } : { status: 200 }) });
    const p = await r.studio.saveProfile(profile);
    expect(p.handle).toBe("nightmkt");
    expect(r.studio.profile()?.handle).toBe("nightmkt");
    registered = true;
    const before = r.posted.filter((b) => b.kind === "creator").length;
    await r.studio.goLive();
    expect(r.posted.filter((b) => b.kind === "creator").length).toBeGreaterThan(before);
  });
  it("words the list refuses (400) are shown as they are, not as a taken handle", async () => {
    const r = rig({ meta: () => ({ status: 400, body: { error: "that handle is reserved" } }) });
    await expect(r.studio.saveProfile(profile)).rejects.toThrow(/refused the words: that handle is reserved/);
  });
  it("publishes the stream (slug me-handle) and the creator once the stream exists", async () => {
    const r = rig();
    await r.studio.saveProfile(profile);
    await r.studio.goLive();
    const s = r.posted.find((b) => b.kind === "stream")!;
    expect(s).toMatchObject({ address: STREAM, meta: { slug: "me-nightmkt", title: "Night Market live", category: "IRL" } });
  });
  it("a network error is retried once", async () => {
    let n = 0;
    const r = rig();
    const orig = r.f as unknown as ReturnType<typeof vi.fn>;
    const wrapped = vi.fn(async (url: string, init?: RequestInit) => { if (String(url).endsWith("/creator-meta") && n++ === 0) throw new TypeError("network"); return (orig as unknown as typeof fetch)(url, init); });
    const { studio } = createSolanaStudio({ port: r.port as unknown as StudioPort, mode: { get: () => "play", subscribe: () => () => undefined }, proofUrl: "https://proof.test", indexerUrl: "https://ix.test", fetch: wrapped as unknown as typeof fetch, storage: mem(), sleep: async () => undefined, now: () => 1_800_000_000_000 });
    await studio.saveProfile(profile);
    expect(r.posted.filter((b) => b.kind === "creator")).toHaveLength(1);
  });
  it("brings the profile back from the indexer when this browser has none", async () => {
    const r = rig({ indexer: (u) => (u.endsWith(`/v1/creators/${CREATOR_PDA}`) ? { status: 200, body: { authority: OWNER, name: "Night Market", handle: "@nightmkt" } } : u.includes("/v1/streams/") ? { status: 200, body: { category: "Game Shows" } } : undefined) });
    r.studio.subscribe(() => undefined);
    await new Promise((x) => setTimeout(x, 30));
    expect(r.studio.profile()).toMatchObject({ handle: "nightmkt", name: "Night Market", kind: "Game show" });
  });
});

describe("launching a coin", () => {
  const launch = async (r: ReturnType<typeof rig>) => { const it = r.studio.launchCoin({ sym: "KETTLE", name: "Kettle Club", pitch: "Vote on the next stall.", mode: "play" }); const steps: { step: string; ok: boolean }[] = []; for (;;) { const x = await it.next(); if (x.done) break; steps.push(x.value); } return steps; };
  it("puts the coin into the creator's own view at once and publishes its meta", async () => {
    const r = rig();
    await r.studio.saveProfile(profile);
    await launch(r);
    expect(r.studio.own()?.coin?.sym).toBe("KETTLE");
    expect(r.posted.find((b) => b.kind === "coin")).toMatchObject({ address: "CoinAcct1111111111111111111111111111111111", meta: { sym: "KETTLE", name: "Kettle Club", pitch: "Vote on the next stall." } });
    expect(typeof r.posted.find((b) => b.kind === "coin").meta.hue).toBe("number");
  });
  it("retries register_coin when the attestation has not landed yet", async () => {
    let n = 0;
    const r = rig({ register: async () => { if (n++ < 2) throw new Error("custom program error: AccountNotInitialized"); return { signature: "reg", events: [], coin: "CoinAcct1111111111111111111111111111111111", pool: "P" }; } });
    await r.studio.saveProfile(profile);
    await launch(r);
    expect(r.registerCoin).toHaveBeenCalledTimes(3);
  });
  it("does not retry other register errors", async () => {
    const r = rig({ register: async () => { throw new Error("custom program error: SymbolTaken"); } });
    await r.studio.saveProfile(profile);
    await expect(launch(r)).rejects.toThrow(/SymbolTaken/);
    expect(r.registerCoin).toHaveBeenCalledTimes(1);
  });
  it("a taken ticker in the list is said in plain words, the launch still finishes", async () => {
    const r = rig({ meta: (b) => (b.kind === "coin" ? { status: 409 } : { status: 200 }) });
    await r.studio.saveProfile(profile);
    const steps = await launch(r);
    expect(steps.at(-1)).toMatchObject({ ok: false });
    expect(steps.at(-1)!.step).toMatch(/That ticker is taken/);
  });
  it("a busy network on the one-per-creator check is plain words", async () => {
    const r = rig();
    r.coinOf.mockRejectedValue(new Error("HTTP error (429): Too Many Requests"));
    await expect(launch(r)).rejects.toThrow(/busy right now/i);
  });
  it("asks the chain for the coin at most every 30 s while there is none, and never again once found", async () => {
    const r = rig();
    await r.studio.saveProfile(profile);
    const tick = async () => { r.studio.subscribe(() => undefined); await new Promise((x) => setTimeout(x, 5)); };
    await tick(); await tick();
    expect(r.coinOf).toHaveBeenCalledTimes(1);
  });
  it("keeps a found coin for good (and shows it after a reload from what the browser remembers)", async () => {
    const r = rig();
    r.coinOf.mockResolvedValue({ mint: "M", symbol: "NEWC", coin: "C" });
    await r.studio.saveProfile(profile);
    r.studio.subscribe(() => undefined); await new Promise((x) => setTimeout(x, 5));
    r.studio.subscribe(() => undefined); await new Promise((x) => setTimeout(x, 5));
    expect(r.coinOf).toHaveBeenCalledTimes(1);
    expect(r.studio.own()?.coin?.sym).toBe("NEWC");
  });
});

describe("services in plain words, and the stream key", () => {
  it("a 502 or a dropped connection from the worker says busy, not a URL", async () => {
    const r = rig({ worker: { "/studio/streams": { status: 502, body: {} } } });
    await r.studio.saveProfile(profile);
    await expect(r.studio.goLive()).rejects.toThrow(/Busy right now, try again in a few seconds/);
  });
  it("ending a stream the worker no longer knows is not an error", async () => {
    const r = rig({ worker: { "/studio/streams/stop": { status: 400, body: { error: "unknown stream key for this wallet" } }, "/studio/streams": { body: { streamKey: "KEY12345678", ingestUrl: "rtmp://x", kind: "rtmp" } } } });
    await r.studio.saveProfile(profile);
    await r.studio.goLive();
    await expect(r.studio.endLive()).resolves.toBeUndefined();
    expect(r.studio.state().streamKey).toBeUndefined();
  });
  it("hides the frame-fee prepay when the worker covers everyone", async () => {
    const r = rig();
    await r.studio.saveProfile(profile);
    await r.studio.goLive().catch(() => undefined);
    expect(r.shows.frameFees?.()).toBeUndefined();
  });
});

describe("isAlreadyInUse", () => {
  it.each([
    "Program 11111111111111111111111111111111 failed: custom program error: 0x0",
    "Program 11111111111111111111111111111111 failed: invalid instruction data",
    "Allocate: account Address already in use",
  ])("recognises %s", (m) => expect(isAlreadyInUse(new Error(m))).toBe(true));
  it("does not match other failures", () => expect(isAlreadyInUse(new Error("Program Other failed: invalid instruction data"))).toBe(false));
});

describe("creator meta sent again in the background (the indexer lags behind the chain)", () => {
  it("a row the indexer does not know yet (404) is sent again with the same signature until it lands, with no second prompt", async () => {
    let n = 0;
    const r = rig({ meta: (b) => (b.kind === "creator" && n++ < 3 ? { status: 404 } : { status: 200 }) });
    await r.studio.saveProfile(profile);
    await new Promise((x) => setTimeout(x, 20));
    const sent = r.posted.filter((b) => b.kind === "creator");
    expect(sent.length).toBe(4);
    expect(new Set(sent.map((b) => b.sig)).size).toBe(1);
    expect(r.signed.filter((m) => m.includes("\ncreator\n"))).toHaveLength(1);
  });
  it("posting the bond seconds after the profile sends the creator row again (forced past the 20 s pause)", async () => {
    let accept = false;
    const r = rig({ meta: (b) => (b.kind === "creator" && !accept ? { status: 404 } : { status: 200 }) });
    await r.studio.saveProfile(profile);
    await new Promise((x) => setTimeout(x, 20)); // the background resends give up (the fake clock never moves, so they stop on their count)
    accept = true;
    const before = r.posted.filter((b) => b.kind === "creator").length;
    await r.studio.postBond({ amount: 1000, mode: "play" });
    await new Promise((x) => setTimeout(x, 20));
    expect(r.posted.filter((b) => b.kind === "creator").length).toBeGreaterThan(before);
  });
  it("a refusal (400) is not sent again", async () => {
    const r = rig({ meta: () => ({ status: 400, body: { error: "nope" } }) });
    await expect(r.studio.saveProfile(profile)).rejects.toThrow();
    await new Promise((x) => setTimeout(x, 20));
    expect(r.posted.filter((b) => b.kind === "creator")).toHaveLength(1);
  });
});

describe("an older resend never lands after newer words", () => {
  it("saving new words stops the resend of the old ones", async () => {
    let release: () => void = () => undefined;
    const gate = () => new Promise<void>((r) => { release = r; });
    let accept = false;
    const r = rig({ sleep: (ms) => (ms === 6000 ? gate() : Promise.resolve()), meta: (b) => (b.kind === "creator" && !accept ? { status: 404 } : { status: 200 }) });
    await r.studio.saveProfile(profile); // "Night Market": 404, a resend waits on the gate
    accept = true;
    await r.studio.saveProfile({ ...profile, name: "Night Market Two" }); // newer words, accepted at once
    const n = r.posted.filter((b) => b.kind === "creator").length;
    release();
    await new Promise((x) => setTimeout(x, 20));
    const after = r.posted.filter((b) => b.kind === "creator");
    expect(after.length).toBe(n); // the old resend did not go out
    expect(after[after.length - 1].meta.name).toBe("Night Market Two");
  });
  it("a stream refused for good (403, not the profile-first one) is not sent again", async () => {
    const r = rig({ meta: (b) => (b.kind === "stream" ? { status: 403, body: { error: "house channels are named by the operator" } } : { status: 200 }) });
    await r.studio.saveProfile(profile);
    await r.studio.goLive();
    await new Promise((x) => setTimeout(x, 20));
    expect(r.posted.filter((b) => b.kind === "stream")).toHaveLength(1);
  });
});
