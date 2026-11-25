/**
 * fin-chain item 2 (c): the migrated DAMM v2 pool and its base vault, derived from DBC state (src/damm.ts). The fixed vector is the
 * same one tests/litesvm/tests/fin_damm.rs pins with find_program_address; damm_migrated.json is a real DBC -> DAMM v2 migration
 * recorded from LiteSVM (the pool account bytes carry the keys the derivation must reproduce).
 */
import { readFileSync } from "node:fs";
import { address, createNoopSigner, type Address } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { DAMM_V2_MIGRATION_FEE_CONFIGS, DAMM_V2_PROGRAM, MIGRATION_FEE_OPTION, bindMigratedDammVaultIx, dammMigrated, dammMigrationConfig, dammPoolAddress, dammTokenVault, readDammPool, resolveMigratedDamm } from "../src";
import { getAddressEncoder } from "@solana/kit";

const BASE = address("7xQeVVnZ8b4Gy9JLmMxnSRpFkV6Nt1Y3k8p2uZcN9Dm1");
const QUOTE = address("So11111111111111111111111111111111111111112");
const rec = JSON.parse(readFileSync(new URL("./vectors/damm_migrated.json", import.meta.url), "utf8")) as Record<string, string | number>;

describe("fin-chain: migrated DAMM v2 pool derivation", () => {
  it("matches the pinned vector the Rust test derives independently (either mint order)", async () => {
    const config = address("Hv8Lmzmnju6m7kcokVKvwqz7QPmdX9XfKjJsXz8RXcjp");
    const m = await dammMigrated({ baseMint: BASE, quoteMint: QUOTE, migrationFeeOption: MIGRATION_FEE_OPTION.FixedBps100 });
    expect(m.config).toBe(config);
    expect(m.pool).toBe("6gPppEVwg7Uh54wyfRVcPSJYioUpqeqW9vv9957SD9CY");
    expect(m.baseVault).toBe("7f3R5nuBgVGJPgF95dkNHhst5jwvs4CnqjuJpw69pFCz");
    expect(m.quoteVault).toBe("DgPSjPZU7aPhaE3fEZyT9aNNAXaMbvCSfs5FwVxi1Epv");
    expect(await dammPoolAddress(config, QUOTE, BASE)).toBe(m.pool);
  });

  it("the config table follows the DBC migration fee option and rejects unknown options", async () => {
    expect(DAMM_V2_MIGRATION_FEE_CONFIGS).toHaveLength(7);
    expect(dammMigrationConfig(2)).toBe("Hv8Lmzmnju6m7kcokVKvwqz7QPmdX9XfKjJsXz8RXcjp");
    expect(dammMigrationConfig(99)).toBeUndefined();
    await expect(dammMigrated({ baseMint: BASE, quoteMint: QUOTE, migrationFeeOption: 99 })).rejects.toThrow(/dammConfig/);
    const custom = address("2nHK1kju6XjphBLbNxpM5XRGFj7p9U8vvNzyZiha1z6k");
    expect((await dammMigrated({ baseMint: BASE, quoteMint: QUOTE, dammConfig: custom })).config).toBe(custom);
  });

  it("reproduces a real migration recorded from the real programs (both pool keys and both vaults)", async () => {
    const base = rec.baseMint as Address, quote = rec.quoteMint as Address;
    const m = await dammMigrated({ baseMint: base, quoteMint: quote, migrationFeeOption: rec.migrationFeeOption as number });
    expect(m.config).toBe(rec.dammConfig);
    expect(m.pool).toBe(rec.pool);
    expect(m.baseVault).toBe(rec.baseVault);
    expect(m.quoteVault).toBe(rec.quoteVault);
    expect(await dammTokenVault(m.pool, base)).toBe(m.baseVault);
    const p = readDammPool(new Uint8Array(Buffer.from(rec.poolData as string, "base64")))!;
    expect(p).toEqual({ tokenAMint: base, tokenBMint: quote, tokenAVault: m.baseVault, tokenBVault: m.quoteVault });
    expect(readDammPool(new Uint8Array(10))).toBeNull();
  });
});

describe("fin-chain: resolveMigratedDamm and the keeper's bind instruction", () => {
  const coinAddr = address("FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM");
  const dbcPool = address("2nHK1kju6XjphBLbNxpM5XRGFj7p9U8vvNzyZiha1z6k");
  const dbcCfg = address("7F6dnUcRuyM2TwR8myT1dYypFXpPSxqwKNSFNkxyNESd");
  const NONE = "11111111111111111111111111111111" as Address;
  const base = rec.baseMint as Address, quote = rec.quoteMint as Address;
  const poolBytes = new Uint8Array(Buffer.from(rec.poolData as string, "base64"));
  function reader(opts: { migrated?: number; bound?: Address; poolOwner?: Address; poolData?: Uint8Array | null; feeOption?: number }) {
    return {
      coin: async () => ({ baseMint: base, quoteMint: quote, pool: dbcPool, dbcConfig: dbcCfg, dammBaseVault: opts.bound ?? NONE }),
      virtualPool: async () => ({ poolState: { isMigrated: opts.migrated ?? 1 } }),
      poolConfig: async () => ({ migrationFeeOption: opts.feeOption ?? 2 }),
      raw: async (a: Address) => (a === rec.pool && opts.poolData !== null ? { owner: opts.poolOwner ?? DAMM_V2_PROGRAM, data: opts.poolData ?? poolBytes } : null),
    } as never;
  }
  it("not-migrated until DBC says so, bound when already bound, ok when the DAMM pool names the derived mints and vault", async () => {
    expect(await resolveMigratedDamm(reader({ migrated: 0 }), { coin: coinAddr })).toEqual({ status: "not-migrated" });
    expect(await resolveMigratedDamm(reader({ bound: base }), { coin: coinAddr })).toEqual({ status: "bound", vault: base });
    const ok = await resolveMigratedDamm(reader({}), { coin: coinAddr });
    expect(ok.status).toBe("ok");
    expect(ok.status === "ok" && ok.migrated.baseVault).toBe(rec.baseVault);
  });
  it("refuses a pool that is missing, not owned by DAMM, or names other keys (no guessing)", async () => {
    expect((await resolveMigratedDamm(reader({ poolData: null }), { coin: coinAddr })).status).toBe("not-found");
    expect((await resolveMigratedDamm(reader({ poolOwner: coinAddr }), { coin: coinAddr })).status).toBe("not-found");
    const tampered = poolBytes.slice();
    tampered[8 + 160 + 64] ^= 1; // token_a_vault differs
    expect((await resolveMigratedDamm(reader({ poolData: tampered }), { coin: coinAddr })).status).toBe("not-found");
    // an unknown fee option has no table entry; an extra config the cluster uses is tried as well
    expect((await resolveMigratedDamm(reader({ feeOption: 99 }), { coin: coinAddr })).status).toBe("not-found");
    expect((await resolveMigratedDamm(reader({ feeOption: 99 }), { coin: coinAddr, extraConfigs: [rec.dammConfig as Address] })).status).toBe("ok");
  });
  it("builds bind_damm_vault with the derived base vault, and nothing while the answer is not ok", async () => {
    const signer = createNoopSigner(address("7xQeVVnZ8b4Gy9JLmMxnSRpFkV6Nt1Y3k8p2uZcN9Dm1"));
    const r = await bindMigratedDammVaultIx(reader({}), { signer, coin: coinAddr });
    expect(r.ix).toBeDefined();
    expect((r.ix!.accounts ?? []).map((a) => a.address)).toContain(rec.baseVault);
    const none = await bindMigratedDammVaultIx(reader({ migrated: 0 }), { signer, coin: coinAddr });
    expect(none.ix).toBeUndefined();
    expect((none as { status: string }).status).toBe("not-migrated");
    void getAddressEncoder;
  });
});
