/**
 * NF-7: once a coin graduates (its DBC pool migrates to a DAMM v2 pool), the keeper binds the migrated pool's base-token vault to the Coin
 * (onair_coins bind_damm_vault) so vote floors stop counting that liquidity as circulating supply.
 *
 * The program only checks that the vault is a token account of the coin's base mint owned by the DAMM v2 pool authority, which ANY DAMM
 * pool for that mint satisfies (anyone can create one). So the keeper binds only the vault of THE migrated pool, found two ways that must agree:
 *
 *  1. Derivation, the SAME one onair_coins enforces (R3-6) and packages/onair-sdk/src/damm.ts resolveMigratedDamm uses: the DAMM v2 config is
 *     DAMM_V2_MIGRATION_CONFIGS[DBC config's migration_fee_option], the pool is the cp-amm PDA ["pool", config, max(mintA, mintB), min(mintA, mintB)]
 *     and its base vault the PDA ["token_vault", baseMint, pool]. Both can only be created by cp-amm; the pool account must exist and be owned
 *     by cp-amm. The program refuses any other vault, so no deployment setting can change this table.
 *  2. The migration itself: the successful DBC `migration_damm_v2` transaction for the coin's virtual pool names the created `pool` and its
 *     token vaults in its accounts. The DBC program only runs that instruction for the virtual pool in account 0, so it cannot be spoofed.
 *
 * With both available they must name the same vault; a mismatch binds nothing. Either alone is enough. In every case the vault is read from
 * chain before binding: token-program owned, mint = the coin's base mint, owner = the cp-amm pool authority, and its address must be the
 * ["token_vault", baseMint, pool] PDA of a pool account owned by cp-amm.
 */
import { address } from "@solana/kit";
import { base58Decode, base58Encode, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, type OnairClient } from "../chain/onair-client.ts";
import { DBC_PROGRAM } from "../pool-fees.ts";

export const DAMM_V2_PROGRAM = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG";
/**
 * programs/onair_coins DAMM_V2_MIGRATION_CONFIGS = the DBC SDK's DAMM_V2_MIGRATION_FEE_ADDRESS, indexed by the DBC config's migration_fee_option.
 * A test pins this table to the program source and to the SDK's copy. scripts/chain/devnet-preflight.mjs checks these accounts exist on a cluster.
 */
export const DAMM_V2_MIGRATION_CONFIGS: readonly string[] = [
  "7F6dnUcRuyM2TwR8myT1dYypFXpPSxqwKNSFNkxyNESd",
  "2nHK1kju6XjphBLbNxpM5XRGFj7p9U8vvNzyZiha1z6k",
  "Hv8Lmzmnju6m7kcokVKvwqz7QPmdX9XfKjJsXz8RXcjp",
  "2c4cYd4reUYVRAB9kUUkrq55VPyy2FNQ3FDL4o12JXmq",
  "AkmQWebAwFvWk55wBoCr5D62C6VVDTzi84NJuD9H7cFD",
  "DbCRBj8McvPYHJG1ukj8RE15h2dCNUdTAESG49XpQ44u",
  "A8gMrEPJkacWkcb3DGwtJwTe16HktSEfvwtuDh2MCtck",
];
/** idls/dbc.json: migration_damm_v2 discriminator and the positions of its accounts. */
export const DBC_MIGRATION_DAMM_V2_DISCRIMINATOR = Uint8Array.from([156, 169, 230, 103, 53, 228, 80, 64]);
export const MIGRATION_ACCOUNT_INDEX = { virtual_pool: 0, pool: 4, base_mint: 13, quote_mint: 14, token_a_vault: 15, token_b_vault: 16 } as const;
/** idls/dbc.json byte offsets (8-byte discriminator included): VirtualPool.pool_state.{config, base_mint, is_migrated}; PoolConfig.{migration_option, migration_fee_option}. */
export const DBC_POOL_CONFIG_OFFSET = 72;
export const DBC_POOL_BASE_MINT_OFFSET = 136;
export const DBC_POOL_IS_MIGRATED_OFFSET = 305;
export const DBC_CONFIG_MIGRATION_OPTION_OFFSET = 233;
export const DBC_CONFIG_MIGRATION_FEE_OPTION_OFFSET = 243;
/** DBC PoolConfig.migration_option: 0 = DAMM v1, 1 = DAMM v2. Only DAMM v2 pools are bound (the program checks the v2 pool authority). */
export const MIGRATION_OPTION_DAMM_V2 = 1;

const ZERO = "11111111111111111111111111111111";

/** The two history reads the migration-transaction lookup needs (injectable for tests). */
export interface DammHistory {
  /** Signatures of successful transactions touching `addr`, newest first. */
  signaturesFor(addr: string, limit: number, before?: string): Promise<string[]>;
  /** A confirmed transaction in `encoding: "json"` shape, or null. */
  transactionJson(signature: string): Promise<Record<string, any> | null>;
}

export const rpcHistory = (client: OnairClient): DammHistory => ({
  async signaturesFor(addr, limit, before) {
    const rows = (await client.rpc.getSignaturesForAddress(address(addr), { limit, ...(before ? { before: before as never } : {}), commitment: client.commitment === "processed" ? "confirmed" : client.commitment }).send()) as unknown as { signature: string; err: unknown }[];
    return rows.filter((r) => !r.err).map((r) => String(r.signature));
  },
  async transactionJson(signature) {
    return (await client.rpc.getTransaction(signature as never, { commitment: client.commitment === "processed" ? "confirmed" : client.commitment, maxSupportedTransactionVersion: 0, encoding: "json" }).send()) as unknown as Record<string, any> | null;
  },
});
const cmp = (a: Uint8Array, b: Uint8Array) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** The cp-amm pool PDA of (config, mintA, mintB): seeds ["pool", config, max(mintA, mintB), min(mintA, mintB)]. */
export async function dammPoolPda(client: OnairClient, config: string, mintA: string, mintB: string): Promise<string> {
  const a = base58Decode(mintA), b = base58Decode(mintB);
  const [hi, lo] = cmp(a, b) > 0 ? [a, b] : [b, a];
  return client.pda(DAMM_V2_PROGRAM as never, ["pool", base58Decode(config), hi, lo]);
}

/** The cp-amm token vault PDA of (mint, pool): seeds ["token_vault", mint, pool]. */
export async function dammTokenVaultPda(client: OnairClient, mint: string, pool: string): Promise<string> {
  return client.pda(DAMM_V2_PROGRAM as never, ["token_vault", base58Decode(mint), base58Decode(pool)]);
}

export interface BindCoin { base_mint: string; quote_mint: string; dbc_config: string; pool: string; damm_base_vault: string }
export type DammResolution =
  | { ok: true; vault: string; pool: string; via: ("derivation" | "migration_tx")[]; /** R4 (NF-C): set when the pool was NOT created under the program's table config; bind it with bind_damm_vault_from_pool and this DAMM config */ fromPoolConfig?: string }
  /** `final`: this coin will never be bound (not DAMM v2); otherwise try again later. */
  | { ok: false; reason: string; final?: boolean };

/** Reads the coin's DBC pool and config: migrated? to DAMM v2? with which fee option? Throws on RPC trouble. */
export async function dbcMigrationState(client: OnairClient, coin: BindCoin): Promise<{ migrated: boolean; option: number; feeOption: number } | { reason: string; final?: boolean }> {
  if (!coin.pool || coin.pool === ZERO) return { reason: "coin has no DBC pool" };
  const pool = await client.fetchRaw(coin.pool);
  if (!pool || pool.owner !== DBC_PROGRAM || pool.data.length < DBC_POOL_IS_MIGRATED_OFFSET + 1) return { reason: "DBC pool account not readable" };
  const b = Buffer.from(pool.data);
  if (base58Encode(b.subarray(DBC_POOL_CONFIG_OFFSET, DBC_POOL_CONFIG_OFFSET + 32)) !== coin.dbc_config) return { reason: "DBC pool does not belong to the coin's DBC config", final: true };
  if (base58Encode(b.subarray(DBC_POOL_BASE_MINT_OFFSET, DBC_POOL_BASE_MINT_OFFSET + 32)) !== coin.base_mint) return { reason: "DBC pool is not for the coin's base mint", final: true };
  if (b[DBC_POOL_IS_MIGRATED_OFFSET] !== 1) return { reason: "not migrated yet" };
  const cfg = await client.fetchRaw(coin.dbc_config);
  if (!cfg || cfg.owner !== DBC_PROGRAM || cfg.data.length < DBC_CONFIG_MIGRATION_FEE_OPTION_OFFSET + 1) return { reason: "DBC config account not readable" };
  return { migrated: true, option: cfg.data[DBC_CONFIG_MIGRATION_OPTION_OFFSET]!, feeOption: cfg.data[DBC_CONFIG_MIGRATION_FEE_OPTION_OFFSET]! };
}

/** True when `vault` is a token account of `mint` owned by `authority`, under the token program or Token-2022. */
async function vaultOk(client: OnairClient, vault: string, mint: string, authority: string): Promise<boolean> {
  const raw = await client.fetchRaw(vault);
  if (!raw || (raw.owner !== TOKEN_PROGRAM && raw.owner !== TOKEN_2022_PROGRAM) || raw.data.length < 165) return false;
  return base58Encode(raw.data.subarray(0, 32)) === mint && base58Encode(raw.data.subarray(32, 64)) === authority;
}

/** The accounts the DBC migration_damm_v2 transaction for `virtualPool` used (pool and both vaults), or null when none is found in the pool's recent history. */
export async function migrationFromHistory(history: DammHistory, virtualPool: string, maxPages = 3, pageSize = 200): Promise<{ pool: string; vaults: string[]; baseMint: string; quoteMint: string; keys: string[] } | null> {
  let before: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const sigs = await history.signaturesFor(virtualPool, pageSize, before);
    if (!sigs.length) return null;
    for (const sig of sigs) {
      const tx = await history.transactionJson(sig);
      if (!tx || tx.meta?.err) continue;
      const msg = tx.transaction?.message;
      if (!msg) continue;
      const keys: string[] = [...(msg.accountKeys ?? []), ...(tx.meta?.loadedAddresses?.writable ?? []), ...(tx.meta?.loadedAddresses?.readonly ?? [])].map(String);
      const ixs: { programIdIndex: number; accounts: number[]; data: string }[] = [...(msg.instructions ?? []), ...(tx.meta?.innerInstructions ?? []).flatMap((i: { instructions: unknown[] }) => i.instructions as never[])];
      for (const ix of ixs) {
        if (keys[ix.programIdIndex] !== DBC_PROGRAM) continue;
        let data: Uint8Array;
        try { data = base58Decode(ix.data); } catch { continue; }
        if (data.length < 8 || cmp(data.subarray(0, 8), DBC_MIGRATION_DAMM_V2_DISCRIMINATOR) !== 0) continue;
        const at = (i: number) => keys[ix.accounts[i] ?? -1];
        if (at(MIGRATION_ACCOUNT_INDEX.virtual_pool) !== virtualPool) continue;
        const pool = at(MIGRATION_ACCOUNT_INDEX.pool), a = at(MIGRATION_ACCOUNT_INDEX.token_a_vault), b = at(MIGRATION_ACCOUNT_INDEX.token_b_vault);
        const baseMint = at(MIGRATION_ACCOUNT_INDEX.base_mint), quoteMint = at(MIGRATION_ACCOUNT_INDEX.quote_mint);
        if (pool && a && b && baseMint && quoteMint) return { pool, vaults: [a, b], baseMint, quoteMint, keys };
      }
    }
    before = sigs[sigs.length - 1];
    if (sigs.length < pageSize) return null;
  }
  return null;
}

/**
 * The migrated DAMM v2 pool's base-token vault for a graduated coin, verified on chain; see the file header. Never throws for a coin that
 * is simply not ready; RPC errors propagate (the keeper retries later).
 */
export async function resolveDammVault(client: OnairClient, coin: BindCoin, opt: { historyPages?: number; history?: DammHistory; configTable?: readonly string[] } = {}): Promise<DammResolution> {
  const st = await dbcMigrationState(client, coin);
  if (!("migrated" in st)) return { ok: false, ...st };
  if (st.option !== MIGRATION_OPTION_DAMM_V2) return { ok: false, reason: `DBC migration option ${st.option} is not DAMM v2`, final: true };
  const authority = await client.pda(DAMM_V2_PROGRAM as never, ["pool_authority"]);
  const via: ("derivation" | "migration_tx")[] = [];
  const found = new Map<string, string>(); // vault -> pool

  // 1. derivation: the DAMM v2 config of this fee option (the program's table), then pool and vault from it
  const config = (opt.configTable ?? DAMM_V2_MIGRATION_CONFIGS)[st.feeOption];
  if (!config) return { ok: false, reason: `DBC migration fee option ${st.feeOption} has no DAMM v2 config in the table`, final: true };
  {
    const pool = await dammPoolPda(client, config, coin.base_mint, coin.quote_mint);
    const acc = await client.fetchRaw(pool);
    if (acc && acc.owner === DAMM_V2_PROGRAM) {
      found.set(await dammTokenVaultPda(client, coin.base_mint, pool), pool);
      via.push("derivation");
    }
  }

  // 2. the migration transaction
  const mig = await migrationFromHistory(opt.history ?? rpcHistory(client), coin.pool, opt.historyPages ?? 3);
  if (mig && mig.baseMint === coin.base_mint && mig.quoteMint === coin.quote_mint) {
    const poolAcc = await client.fetchRaw(mig.pool);
    if (poolAcc && poolAcc.owner === DAMM_V2_PROGRAM) {
      const vault = await dammTokenVaultPda(client, coin.base_mint, mig.pool);
      if (mig.vaults.includes(vault)) {
        found.set(vault, mig.pool);
        via.push("migration_tx");
      }
    }
  }
  // R4 (NF-C): DBC migrated the coin under a DAMM v2 config that is not the program's table entry: the table derivation finds nothing but the
  // migration transaction names the pool. The config is whichever account of that transaction derives exactly that pool; bind_damm_vault_from_pool
  // makes the program itself verify it (config owned by DAMM v2 with DBC's pool authority as creator, the pool's own mints and vault).
  let fromPoolConfig: string | undefined;
  if (found.size === 1 && !via.includes("derivation") && mig) {
    for (const k of new Set(mig.keys)) {
      if (k === coin.base_mint || k === coin.quote_mint || k === mig.pool) continue;
      if ((await dammPoolPda(client, k, coin.base_mint, coin.quote_mint)) === mig.pool) { fromPoolConfig = k; break; }
    }
    if (!fromPoolConfig) return { ok: false, reason: "the migrated DAMM v2 pool is not under the program's config table and its config is not named in the migration transaction; nothing bound" };
  }
  if (found.size === 0) return { ok: false, reason: "migrated DAMM v2 pool not found (the table config's pool does not exist yet)" };
  if (found.size > 1) return { ok: false, reason: `the derivation and the migration transaction name different pools (${[...found.values()].join(", ")}); nothing bound` };
  const [vault, pool] = [...found.entries()][0]!;
  if (!(await vaultOk(client, vault, coin.base_mint, authority))) return { ok: false, reason: "derived vault is not a base-mint token account owned by the DAMM v2 pool authority (yet)" };
  return { ok: true, vault, pool, via, ...(fromPoolConfig ? { fromPoolConfig } : {}) };
}
