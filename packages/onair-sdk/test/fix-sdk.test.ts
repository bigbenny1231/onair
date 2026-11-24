/** Builders and client helpers added with the web / SDK fixes: vault exit queue, simulate. */
import { address, generateKeyPairSigner, createNoopSigner } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { admin, OnairClient, pda, type Reader } from "../src";

const B = address("FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM");

describe("requestWithdrawIx", () => {
  it("queues at the vault's queue tail: the request PDA is [withdraw, vault, tail]", async () => {
    const vault = await pda.vaults.vault(0, 1);
    const read = { vault: async (a: string) => (a === vault ? { queueTail: 7n } : null) } as unknown as Reader;
    const ix = await admin.requestWithdrawIx(read, { owner: createNoopSigner(B), kind: 0, mode: 1, shares: 123n });
    const keys = ix.accounts!.map((a) => a.address);
    expect(keys).toContain(await pda.vaults.withdraw(vault, 7n));
    expect(keys).toContain(await pda.vaults.escrow(vault));
    expect(keys).toContain(await pda.ata(B, await pda.vaults.shares(vault)));
  });
  it("refuses a vault that does not exist", async () => {
    const read = { vault: async () => null } as unknown as Reader;
    await expect(admin.requestWithdrawIx(read, { owner: createNoopSigner(B), kind: 0, mode: 0, shares: 1n })).rejects.toThrow(/vault/);
  });
});

describe("OnairClient.simulate", () => {
  it("dry-runs unsigned and hands back the watched accounts' raw data", async () => {
    const c = new OnairClient({ rpcUrl: "http://127.0.0.1:1" });
    let sent: { wire: string; opts: Record<string, unknown> } | undefined;
    const data = new Uint8Array(165); new DataView(data.buffer).setBigUint64(64, 42n, true);
    (c as unknown as { rpc: unknown }).rpc = {
      getLatestBlockhash: () => ({ send: async () => ({ value: { blockhash: "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM", lastValidBlockHeight: 10n } }) }),
      simulateTransaction: (wire: string, opts: Record<string, unknown>) => ({ send: async () => { sent = { wire, opts }; return { value: { err: null, logs: ["Program log: ok"], accounts: [{ data: [Buffer.from(data).toString("base64"), "base64"] }, null] } }; } }),
    };
    const payer = await generateKeyPairSigner();
    const r = await c.simulate([], payer, { computeUnits: 200_000, accounts: [B, payer.address] });
    expect(sent!.opts).toMatchObject({ sigVerify: false, replaceRecentBlockhash: true, encoding: "base64" });
    expect(r.err).toBeNull();
    expect(new DataView(r.accounts[0]!.buffer, r.accounts[0]!.byteOffset).getBigUint64(64, true)).toBe(42n);
    expect(r.accounts[1]).toBeNull();
  });
});

describe("tokenBalance with a Solana error", () => {
  it("reads a missing account as 0 when only context.__serverMessage says so (the message itself is a bare error number)", async () => {
    const c = new OnairClient({ rpcUrl: "http://127.0.0.1:1" });
    const err = Object.assign(new Error("Solana error #-32602; Decode this error by running `npx @solana/errors decode`"), { context: { __code: -32602, __serverMessage: "Invalid param: could not find account" } });
    (c as unknown as { rpc: unknown }).rpc = { getTokenAccountBalance: () => ({ send: async () => { throw err; } }) };
    expect(await c.tokenBalance(B)).toBe(0n);
  });
  it("still rethrows a Solana error that is not about a missing account", async () => {
    const c = new OnairClient({ rpcUrl: "http://127.0.0.1:1" });
    const err = Object.assign(new Error("Solana error #-32005"), { context: { __serverMessage: "Node is behind by 100 slots" } });
    (c as unknown as { rpc: unknown }).rpc = { getTokenAccountBalance: () => ({ send: async () => { throw err; } }) };
    await expect(c.tokenBalance(B)).rejects.toThrow(/32005/);
  });
});
