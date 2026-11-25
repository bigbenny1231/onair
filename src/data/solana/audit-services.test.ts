/**
 * Audit (verify-sdk-proof): services-level UI numbers in solana mode. Assert correct behaviour; fail on audited code.
 *   OFFSDK-8   segment-market odds follow the pm-AMM price (Phi), not the raw reserve ratio
 *   OFFSDK-9   Show Coin quotes come from the pool, not the mock bonding curve
 *   OFFSDK-12  resolver requirements reflect the program (10,000 PTS stake)
 *   OFFSDK-16  call status follows the chain clock when the local clock is skewed
 */
import { describe, expect, it } from "vitest";
import { questions } from "../fixtures";
import { services as mock } from "../mock";
import type { Mode } from "../types";
import { Indexer, type Catalog } from "./indexer";
import type { CallView, ChainPort } from "./port";
import { createSolanaServices } from "./services";

const T0 = 1_800_000_000;
const flush = () => new Promise((r) => setTimeout(r, 30));
const sha = async (s: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))), (x) => x.toString(16).padStart(2, "0")).join("");
const catalog: Catalog = { streams: [{ id: "botball", play: "SBot" }], markets: [{ id: "s8", play: "Link8" }], perps: [], coins: [{ sym: "NOVA", play: "MintNova" }], vaults: [] };

function build(over: Partial<ChainPort> = {}, nowMs = T0 * 1000) {
  const calls = new Map<string, CallView>();
  const port = new Proxy({
    owner: () => undefined, onOwner: () => () => undefined, connect: async () => "Owner1111111111111111111111111111111111111", nowSecs: () => T0,
    stream: async (a: string) => (a === "SBot" ? { address: a, mode: "play", isHouse: true, nextCall: 1, activeRide: undefined, creator: "C" } : undefined),
    call: async (a: string) => calls.get(a), callAt: async (s: string, i: number) => { const address = `${s}:call:${i}`; return { address, view: calls.get(address) }; },
    balances: async () => ({ play: 0n, real: 0n }), tokenBalance: async () => 0n, onAccount: () => () => undefined,
    ...over,
  } as unknown as ChainPort, { get: (t, k) => (k in t ? (t as never)[k] : async () => undefined) });
  const api = createSolanaServices({
    port, indexer: new Indexer(undefined), catalog: Promise.resolve(catalog), base: mock, proofUrl: "http://worker", now: () => nowMs, pollMs: 60_000,
    mode: { get: () => "play" as Mode, subscribe: () => () => undefined },
  });
  return { api, calls, port };
}

describe("OFFSDK-8: segment market odds", () => {
  it("shows the pm-AMM price Phi((y-x)/(L0*sqrt(T-t))) (~50%), not the reserve ratio (55%)", async () => {
    const S = 1n << 48n; // reserves and l_zero are raw I80F48 bit patterns
    const { api } = build({
      market: async (link: string) => ({ link, mode: "play", reserveYes: 900n * S, reserveNo: 1100n * S, lZero: 1000n * S, resolved: false, outcome: 0, status: 0, endTs: T0 + 600, voidAt: 0 }) as never,
      nowSecs: () => T0,
    });
    const [m] = await api.markets.list("botball");
    // z = (1100-900)/1000/sqrt(600) = 0.0082 -> Phi = 50.3%
    expect(m!.yes).toBeGreaterThanOrEqual(49);
    expect(m!.yes).toBeLessThanOrEqual(51);
  });
});

describe("OFFSDK-9: Show Coin quote", () => {
  it("is not the mock bonding curve fed by fixture supply", async () => {
    const { api } = build();
    expect(api.coins.quote("NOVA", 1)).not.toEqual(mock.coins.quote("NOVA", 1));
  });
});

describe("OFFSDK-12: resolver requirements", () => {
  it("Play shows the program's 10,000 PTS stake, not 100; Real shows its own wrapped-SOL stake (P1-01)", () => {
    const { api } = build();
    expect(api.resolvers.requirements("play").stake).toBe(10_000);
    expect(api.resolvers.requirements("real").stake).toBe(0.5);
  });
});

describe("OFFSDK-16: call status uses the chain clock", () => {
  it("a call past its lock on chain does not show as open on a device whose clock lags 30 s", async () => {
    const q = questions.botball![0]!;
    const c: CallView = { address: "SBot:call:0", stream: "SBot", index: 0, mode: "play", phase: 0, outcome: 0, questionHash: await sha(q), openedAt: T0, lockAt: T0 + 12, watchStartsAt: T0 + 15, watchEndsAt: T0 + 45, drandRound: 0, yesPool: 1n, noPool: 1n, surviveSide: 0, riderPool: 0n };
    const { api, calls } = build({ nowSecs: () => T0 + 30 }, T0 * 1000); // chain: T0+30, device: T0
    calls.set(c.address, c);
    let last: { status: string } | undefined;
    const off = api.streams.subscribeCall("botball", (x) => { last = x; });
    await flush(); off();
    expect(last).toBeDefined();
    expect(last!.status).not.toBe("open");
  });
});
