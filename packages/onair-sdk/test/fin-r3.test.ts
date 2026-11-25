/** Final round 3: SDK pieces for the new / changed onair_proof and onair_coins instructions. No validator. */
import { address } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { actions, pda } from "../src";

const A = address("7xQeVVnZ8b4Gy9JLmMxnSRpFkV6Nt1Y3k8p2uZcN9Dm1");
const B = address("FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM");
const signer = (a: typeof A) => ({ address: a, signTransactions: async () => [] }) as never;

describe("R3-9 market verdict bound", () => {
  it("set_market_verdict_secs is admin + proof config + core config and carries the seconds", async () => {
    const ix = await actions.proof.setMarketVerdictSecsIx({ admin: signer(A), secs: 14_400n });
    const keys = ix.accounts!.map((a) => a.address);
    expect(keys).toEqual([A, await pda.proof.config(), await pda.core.config()]);
    expect(ix.data!.length).toBe(8 + 8);
    expect(Buffer.from(ix.data!.slice(8)).readBigInt64LE(0)).toBe(14_400n);
  });
});

describe("R3-6 bind_damm_vault", () => {
  it("passes the coin's DBC config and no admin config; the vault is the derived DAMM pool vault chosen by the caller", async () => {
    const read = { coin: async () => ({ dbcConfig: B, baseMint: A, quoteMint: B, pool: A }) } as never;
    const ix = await actions.coins.bindDammVaultIx(read, { signer: signer(A), coin: B, dammVault: A });
    const keys = ix.accounts!.map((a) => a.address);
    expect(keys[0]).toBe(B); // coin
    expect(keys[1]).toBe(B); // the coin's dbc config
    expect(keys[2]).toBe(A); // damm vault
    expect(keys.length).toBe(5); // coin, dbc_config, damm_vault, damm_pool_authority, signer
  });
});
