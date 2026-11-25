/** P6-19: vault share value, wrapped SOL readout, wallet disconnect revokes the session key. */
import { describe, expect, it, vi } from "vitest";
import { generateKeyPairSigner } from "@solana/kit";
import { services as mock } from "../mock";
import type { Mode } from "../types";
import { Indexer, type Catalog } from "./indexer";
import type { ChainPort, TxResult } from "./port";
import { createSolanaServices } from "./services";
import { solanaConfig } from "./config";
import { WalletManager } from "./wallet";

const T0 = 1_800_000_000;
const OWNER = "Owner1111111111111111111111111111111111111";
const tx = (): TxResult => ({ signature: "sig", events: [] });
const catalog: Catalog = { streams: [], markets: [], perps: [], coins: [], vaults: [{ id: "steady", kind: 0 }] };

function build(extra: Record<string, unknown> = {}) {
  const port = {
    owner: () => OWNER, onOwner: () => () => {}, connect: async () => OWNER, nowSecs: () => T0,
    balances: async () => ({ play: 0n, real: 0n }), appBalances: async () => ({ play: 0n, real: 0n }), eligible: async () => true,
    onAccount: () => () => {}, canSignSilently: () => true, endSession: async () => undefined, withdraw: async () => ({ ...tx(), amount: 0n }),
    vaultShares: async () => 10_000_000n,
    vaultRequests: async () => [{ address: "Req1", kind: 0, mode: "play" as Mode, shares: 5_000_000n, readyAt: T0 + 100 }],
    vaultNav: async () => ({ assets: 80_000_000n, shares: 40_000_000n }),
    wrappedSol: async () => 250_000_000n,
    ...extra,
  } as unknown as ChainPort;
  return createSolanaServices({ port, indexer: new Indexer(undefined), catalog: Promise.resolve(catalog), base: mock, proofUrl: "http://worker", now: () => (T0 + 2) * 1000, pollMs: 60_000, mode: { get: () => "play" as Mode, subscribe: () => () => {} } });
}

describe("P6-19 vault share value", () => {
  it("values held and queued shares from the vault's NAV over the share supply", async () => {
    const api = build();
    const m = await api.vaults.mine!("steady", "play");
    expect(m.shares).toBeCloseTo(10, 3);
    expect(m.value).toBeCloseTo(20, 2); // 10M of 40M shares of an 80M vault
    expect(m.requests[0]).toMatchObject({ shares: expect.closeTo(5, 3), value: expect.closeTo(10, 2) });
  });
  it("leaves the value out when the NAV cannot be read", async () => {
    const api = build({ vaultNav: async () => { throw new Error("rpc down"); } });
    const m = await api.vaults.mine!("steady", "play");
    expect(m.value).toBeUndefined();
    expect(m.shares).toBeCloseTo(10, 3);
  });
});

describe("P6-19 wrapped SOL readout", () => {
  it("the wallet state carries the wSOL waiting in the owner's account", async () => {
    const api = build();
    await api.wallet.connect?.();
    await new Promise((r) => setTimeout(r, 50));
    expect(api.wallet.get().wrappedSol).toBeCloseTo(0.25, 6);
  });
});

describe("P6-19 disconnect revokes the session key", () => {
  it("runs the revoke while the wallet is still connected, then drops it; a failed revoke does not keep the wallet connected", async () => {
    const wallet = new WalletManager(solanaConfig({ rpcUrl: "http://127.0.0.1:1", wsUrl: "ws://127.0.0.1:2", cluster: "localnet", sessionKeys: true }), () => []);
    wallet.signer = await generateKeyPairSigner(); wallet.kind = "standard";
    wallet.session = { key: await generateKeyPairSigner(), expiresAt: 9e9, cap: 1n, spent: 0n } as never;
    const seen: (string | undefined)[] = [];
    wallet.beforeDisconnect = vi.fn(async () => { seen.push(wallet.owner); });
    await wallet.disconnect();
    expect(seen[0]).toBeTruthy();
    expect(wallet.owner).toBeUndefined();
    wallet.signer = await generateKeyPairSigner();
    wallet.session = { key: await generateKeyPairSigner(), expiresAt: 9e9, cap: 1n, spent: 0n } as never;
    wallet.beforeDisconnect = async () => { throw new Error("rpc down"); };
    await wallet.disconnect();
    expect(wallet.owner).toBeUndefined();
  });
});
