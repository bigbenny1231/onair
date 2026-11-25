/**
 * Where a graduated coin lives on Meteora DAMM v2, derived from DBC state, so the keeper binds the right vault without guessing
 * (fin-chain; verified by tests/litesvm/tests/fin_damm.rs, which migrates a real DBC pool into the real DAMM v2 program).
 *
 * DBC's `migration_damm_v2` creates the DAMM v2 pool with the DBC base mint as token A and the quote mint as token B, under the DAMM
 * `Config` passed as the first remaining account; that config is the DBC SDK's fixed one for the pool config's `migration_fee_option`:
 *
 *   dammConfig    = DAMM_V2_MIGRATION_FEE_CONFIGS[poolConfig.migrationFeeOption]
 *   dammPool      = PDA(["pool", dammConfig, max(baseMint, quoteMint), min(baseMint, quoteMint)], DAMM)   (the mints sorted by their bytes)
 *   tokenAVault   = PDA(["token_vault", baseMint, dammPool], DAMM)    <- what `bind_damm_vault` takes
 *   tokenBVault   = PDA(["token_vault", quoteMint, dammPool], DAMM)
 *
 * The table is `DAMM_V2_MIGRATION_FEE_ADDRESS` of @meteora-ag/dynamic-bonding-curve-sdk 2.0.0. The DBC program itself validates the
 * config by content only, so a cluster can use its own: pass `extraConfigs` (or `dammConfig`) and the first candidate whose derived pool
 * exists and names these mints and vault is taken. Nothing here is trusted blindly: `resolveMigratedDamm` reads the DAMM pool account and
 * checks its owner, mints and vault against the derivation before it names a vault.
 */
import { getAddressDecoder, getAddressEncoder, type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import { pda } from "./pda";
import { DAMM_V2_PROGRAM, bindDammVaultIx, bindDammVaultFromPoolIx } from "./actions/coins";
import type { Reader } from "./accounts";

export { DAMM_V2_PROGRAM };

/** DBC `MigrationFeeOption` (the pool config's `migrationFeeOption` byte). */
export const MIGRATION_FEE_OPTION = { FixedBps25: 0, FixedBps30: 1, FixedBps100: 2, FixedBps200: 3, FixedBps400: 4, FixedBps600: 5, Customizable: 6 } as const;

/** DBC SDK `DAMM_V2_MIGRATION_FEE_ADDRESS`, indexed by migration fee option. Onair's configs use option 2 (FixedBps100). */
export const DAMM_V2_MIGRATION_FEE_CONFIGS: readonly Address[] = [
  "7F6dnUcRuyM2TwR8myT1dYypFXpPSxqwKNSFNkxyNESd", // FixedBps25
  "2nHK1kju6XjphBLbNxpM5XRGFj7p9U8vvNzyZiha1z6k", // FixedBps30
  "Hv8Lmzmnju6m7kcokVKvwqz7QPmdX9XfKjJsXz8RXcjp", // FixedBps100
  "2c4cYd4reUYVRAB9kUUkrq55VPyy2FNQ3FDL4o12JXmq", // FixedBps200
  "AkmQWebAwFvWk55wBoCr5D62C6VVDTzi84NJuD9H7cFD", // FixedBps400
  "DbCRBj8McvPYHJG1ukj8RE15h2dCNUdTAESG49XpQ44u", // FixedBps600
  "A8gMrEPJkacWkcb3DGwtJwTe16HktSEfvwtuDh2MCtck", // Customizable
] as Address[];

/** The DAMM v2 config the DBC SDK uses for a migration fee option (undefined for an unknown option). */
export const dammMigrationConfig = (migrationFeeOption: number): Address | undefined => DAMM_V2_MIGRATION_FEE_CONFIGS[migrationFeeOption];

const enc = getAddressEncoder();
const cmp = (a: Address, b: Address): number => {
  const x = enc.encode(a), y = enc.encode(b);
  for (let i = 0; i < 32; i++) if (x[i]! !== y[i]!) return x[i]! < y[i]! ? -1 : 1;
  return 0;
};

/** DAMM v2 pool PDA for a config and two mints (the program sorts the mints by their bytes, so the order passed does not matter). */
export const dammPoolAddress = (config: Address, mintX: Address, mintY: Address): Promise<Address> => {
  const [lo, hi] = cmp(mintX, mintY) <= 0 ? [mintX, mintY] : [mintY, mintX];
  return pda(DAMM_V2_PROGRAM, ["pool", config, hi, lo]);
};
/** DAMM v2 token vault PDA of a pool for one of its mints. */
export const dammTokenVault = (pool: Address, mint: Address): Promise<Address> => pda(DAMM_V2_PROGRAM, ["token_vault", mint, pool]);

export interface MigratedDamm {
  config: Address;
  pool: Address;
  /** token A: the coin's base token (what `bind_damm_vault` takes) */
  baseVault: Address;
  /** token B: the quote token */
  quoteVault: Address;
}

/** Derives the migrated pool and vaults of a DBC pool for one DAMM config (see the file header). No chain reads. */
export async function dammMigrated(i: { baseMint: Address; quoteMint: Address; migrationFeeOption?: number; dammConfig?: Address }): Promise<MigratedDamm> {
  const config = i.dammConfig ?? (i.migrationFeeOption !== undefined ? dammMigrationConfig(i.migrationFeeOption) : undefined);
  if (!config) throw new Error(`no DAMM v2 config for migration fee option ${i.migrationFeeOption}: pass dammConfig`);
  const pool = await dammPoolAddress(config, i.baseMint, i.quoteMint);
  return { config, pool, baseVault: await dammTokenVault(pool, i.baseMint), quoteVault: await dammTokenVault(pool, i.quoteMint) };
}

/** cp_amm `Pool` account (zero copy): 8 byte discriminator, pool_fees (160 bytes), then the two mints and the two vaults. */
export const DAMM_POOL_LAYOUT = { discriminator: 8, poolFees: 160 } as const;
const addrDec = getAddressDecoder();
const keyAt = (d: Uint8Array, off: number): Address => addrDec.decode(d.slice(off, off + 32));

/** Reads the four keys a DAMM v2 pool names (null when the data is too short to be one). */
export function readDammPool(data: Uint8Array): { tokenAMint: Address; tokenBMint: Address; tokenAVault: Address; tokenBVault: Address } | null {
  const o = DAMM_POOL_LAYOUT.discriminator + DAMM_POOL_LAYOUT.poolFees;
  if (data.length < o + 128) return null;
  return { tokenAMint: keyAt(data, o), tokenBMint: keyAt(data, o + 32), tokenAVault: keyAt(data, o + 64), tokenBVault: keyAt(data, o + 96) };
}

export type MigratedDammResolution =
  | { status: "bound"; vault: Address }
  | { status: "not-migrated" }
  | { status: "not-found"; tried: Address[] }
  | { status: "ok"; migrated: MigratedDamm };

/**
 * For a coin: where its DAMM pool is, verified on chain. `not-migrated` while its DBC pool has not migrated, `bound` when the coin already
 * has its DAMM vault bound, `not-found` when none of the candidate configs (the DBC SDK's for the pool config's migration fee option, then
 * `extraConfigs`) has a DAMM pool that names the coin's mints and the derived vault, `ok` with the derivation otherwise.
 */
export async function resolveMigratedDamm(read: Pick<Reader, "coin" | "virtualPool" | "poolConfig" | "raw">, i: { coin: Address; extraConfigs?: Address[] }): Promise<MigratedDammResolution> {
  const coin = await read.coin(i.coin);
  if (!coin) throw new Error("coin not found");
  if (coin.dammBaseVault !== ("11111111111111111111111111111111" as Address)) return { status: "bound", vault: coin.dammBaseVault };
  const [pool, cfg] = await Promise.all([read.virtualPool(coin.pool), read.poolConfig(coin.dbcConfig)]);
  if (!pool || !cfg || pool.poolState.isMigrated === 0) return { status: "not-migrated" };
  const candidates = [dammMigrationConfig(cfg.migrationFeeOption), ...(i.extraConfigs ?? [])].filter((c): c is Address => !!c);
  for (const config of candidates) {
    const migrated = await dammMigrated({ baseMint: coin.baseMint, quoteMint: coin.quoteMint, dammConfig: config });
    const acct = await read.raw(migrated.pool);
    if (!acct || acct.owner !== DAMM_V2_PROGRAM) continue;
    const p = readDammPool(acct.data);
    if (p && p.tokenAMint === coin.baseMint && p.tokenBMint === coin.quoteMint && p.tokenAVault === migrated.baseVault && p.tokenBVault === migrated.quoteVault) return { status: "ok", migrated };
  }
  return { status: "not-found", tried: candidates };
}

/** Keeper step: the bind_damm_vault instruction for a graduated coin, or why there is none yet. Permissionless: any signer (R3-6). */
export async function bindMigratedDammVaultIx(read: Pick<Reader, "coin" | "virtualPool" | "poolConfig" | "raw">, i: { signer: TransactionSigner; coin: Address; extraConfigs?: Address[] }):
  Promise<{ ix: Instruction; migrated: MigratedDamm } | { ix?: undefined; status: Exclude<MigratedDammResolution["status"], "ok"> }> {
  const r = await resolveMigratedDamm(read, i);
  if (r.status !== "ok") return { status: r.status };
  // R4 (NF-C): a pool migrated under a config that is not the program's table entry for the coin's fee option binds through the verified
  // pool path (the program checks the config's creator authority and the pool's own mints and vault) instead of the table
  const cfg = await read.poolConfig((await read.coin(i.coin))!.dbcConfig);
  const tabled = cfg ? dammMigrationConfig(cfg.migrationFeeOption) : undefined;
  if (tabled !== r.migrated.config) {
    return { ix: await bindDammVaultFromPoolIx({ signer: i.signer, coin: i.coin, dammConfig: r.migrated.config, dammPool: r.migrated.pool, dammVault: r.migrated.baseVault }), migrated: r.migrated };
  }
  return { ix: await bindDammVaultIx(read, { signer: i.signer, coin: i.coin, dammVault: r.migrated.baseVault }), migrated: r.migrated };
}
