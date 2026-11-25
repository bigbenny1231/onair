// Final off-chain round: the keeper binds a graduated coin's migrated DAMM v2 base vault (NF-7), derived and verified on chain.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { generateKeyPairSigner, getProgramDerivedAddress, type Instruction } from "@solana/kit";
import { base58Decode, base58Encode, OnairClient, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "../src/chain/onair-client.ts";
import {
  DAMM_V2_PROGRAM, DBC_CONFIG_MIGRATION_FEE_OPTION_OFFSET, DBC_CONFIG_MIGRATION_OPTION_OFFSET, DBC_MIGRATION_DAMM_V2_DISCRIMINATOR, DBC_POOL_BASE_MINT_OFFSET, DBC_POOL_CONFIG_OFFSET,
  DBC_POOL_IS_MIGRATED_OFFSET, DAMM_V2_MIGRATION_CONFIGS, dammPoolPda, dammTokenVaultPda, MIGRATION_ACCOUNT_INDEX, resolveDammVault,
} from "../src/keeper/damm.ts";
import { Keeper } from "../src/keeper/keeper.ts";
import { DBC_PROGRAM } from "../src/pool-fees.ts";

const NOW = 2_000_000_000;
const ZERO = "11111111111111111111111111111111";
const key = async () => (await generateKeyPairSigner()).address as string;
const enc = (s: string) => new TextEncoder().encode(s);

async function pdaOf(program: string, seeds: Uint8Array[]): Promise<string> {
  return (await getProgramDerivedAddress({ programAddress: program as never, seeds }))[0];
}
const raw = (owner: string, data: Uint8Array) => ({ owner, data, lamports: 1n });
const token = (mint: string, owner: string, program = TOKEN_PROGRAM as string) => raw(program, (() => { const d = new Uint8Array(165); d.set(base58Decode(mint), 0); d.set(base58Decode(owner), 32); return d; })());
const dbcPool = (config: string, baseMint: string, migrated: boolean) => { const d = new Uint8Array(424); d.set(base58Decode(config), DBC_POOL_CONFIG_OFFSET); d.set(base58Decode(baseMint), DBC_POOL_BASE_MINT_OFFSET); d[DBC_POOL_IS_MIGRATED_OFFSET] = migrated ? 1 : 0; return raw(DBC_PROGRAM, d); };
const dbcConfig = (option: number, feeOption: number) => { const d = new Uint8Array(1048); d[DBC_CONFIG_MIGRATION_OPTION_OFFSET] = option; d[DBC_CONFIG_MIGRATION_FEE_OPTION_OFFSET] = feeOption; return raw(DBC_PROGRAM, d); };

class Mock extends OnairClient {
  raws = new Map<string, any>();
  coins = new Map<string, any>();
  history = new Map<string, string[]>();
  txs = new Map<string, any>();
  sent: { names: string[]; accounts: Record<string, string> }[] = [];
  calls = { sigs: 0, tx: 0 };
  constructor() { super({ rpcUrl: "http://127.0.0.1:1" }); }
  async fetchRaw(addr: string) { return this.raws.get(addr) ?? null; }
  async addresses(_p: any, name: string) { return name === "Coin" ? [...this.coins.keys()].sort() : []; }
  async accounts() { return []; }
  async account(_p: any, addr: string) { return this.coins.get(addr) ?? null; }
  get hist() { return { signaturesFor: async (addr: string) => { this.calls.sigs++; return this.history.get(addr) ?? []; }, transactionJson: async (sig: string) => { this.calls.tx++; return this.txs.get(sig) ?? null; } }; }
  async ix(_p: any, name: string, _a: any, given: any): Promise<Instruction> {
    return { programAddress: ZERO, accounts: [], data: new Uint8Array(), name, given: Object.fromEntries(Object.entries(given).map(([k, v]: any) => [k, v?.address ?? String(v)])) } as any;
  }
  async send(ixs: Instruction[]) { this.sent.push({ names: ixs.map((i: any) => i.name), accounts: (ixs[0] as any).given }); return { signature: "sig", slot: 1, events: [], logs: [] }; }
}

async function world(o: { option?: number; feeOption?: number; migrated?: boolean; withConfig?: boolean; withTx?: boolean; v0?: boolean } = {}) {
  const c = new Mock();
  const signer = await generateKeyPairSigner();
  const baseMint = await key(), quoteMint = await key(), dbcCfg = await key(), dbcPoolAddr = await key(), dammConfig = await key(), coin = await key();
  const authority = await pdaOf(DAMM_V2_PROGRAM, [enc("pool_authority")]);
  const [hi, lo] = Buffer.compare(Buffer.from(base58Decode(baseMint)), Buffer.from(base58Decode(quoteMint))) > 0 ? [baseMint, quoteMint] : [quoteMint, baseMint];
  const pool = await pdaOf(DAMM_V2_PROGRAM, [enc("pool"), base58Decode(dammConfig), base58Decode(hi), base58Decode(lo)]);
  const baseVault = await pdaOf(DAMM_V2_PROGRAM, [enc("token_vault"), base58Decode(baseMint), base58Decode(pool)]);
  const quoteVault = await pdaOf(DAMM_V2_PROGRAM, [enc("token_vault"), base58Decode(quoteMint), base58Decode(pool)]);
  c.coins.set(coin, { base_mint: baseMint, quote_mint: quoteMint, dbc_config: dbcCfg, pool: dbcPoolAddr, damm_base_vault: ZERO });
  c.raws.set(dbcPoolAddr, dbcPool(dbcCfg, baseMint, o.migrated ?? true));
  c.raws.set(dbcCfg, dbcConfig(o.option ?? 1, o.feeOption ?? 2));
  c.raws.set(pool, raw(DAMM_V2_PROGRAM, new Uint8Array(1112)));
  c.raws.set(baseVault, token(baseMint, authority));
  c.raws.set(quoteVault, token(quoteMint, authority));
  if (o.withTx !== false) {
    // the DBC migration_damm_v2 transaction: 25 accounts per idls/dbc.json
    const accountsAt: Record<number, string> = { [MIGRATION_ACCOUNT_INDEX.virtual_pool]: dbcPoolAddr, [MIGRATION_ACCOUNT_INDEX.pool]: pool, [MIGRATION_ACCOUNT_INDEX.base_mint]: baseMint, [MIGRATION_ACCOUNT_INDEX.quote_mint]: quoteMint, [MIGRATION_ACCOUNT_INDEX.token_a_vault]: baseVault, [MIGRATION_ACCOUNT_INDEX.token_b_vault]: quoteVault };
    const idxs = Object.keys(accountsAt).map(Number).sort((a, b) => a - b);
    const keys = [await key(), DBC_PROGRAM, ...idxs.map((i) => accountsAt[i]!), dammConfig]; // the DAMM config rides the cp-amm CPI of the migration
    const ixAccounts = new Array(25).fill(0);
    idxs.forEach((i, n) => (ixAccounts[i] = 2 + n));
    const data = base58Encode(Uint8Array.from([...DBC_MIGRATION_DAMM_V2_DISCRIMINATOR, 0, 0]));
    const split = o.v0 ? 3 : keys.length;
    c.history.set(dbcPoolAddr, ["swap1", "migrate"]);
    c.txs.set("swap1", { transaction: { message: { accountKeys: [keys[0]!, keys[1]!], instructions: [{ programIdIndex: 1, accounts: [], data: base58Encode(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8])) }] } }, meta: { err: null } });
    c.txs.set("migrate", { transaction: { message: { accountKeys: keys.slice(0, split), instructions: [{ programIdIndex: 1, accounts: ixAccounts, data }] } }, meta: { err: null, loadedAddresses: { writable: keys.slice(split), readonly: [] } } });
  }
  const table = o.withConfig === false ? tableAt(-1, ZERO) : tableAt(o.feeOption ?? 2, dammConfig);
  const keeper = new Keeper({ client: c, signer, now: async () => NOW, closeEveryPasses: 1, dammHistory: c.hist, dammConfigTable: table });
  return { c, keeper, table, signer, coin, baseMint, quoteMint, dbcCfg, dbcPoolAddr, dammConfig, pool, baseVault, authority };
}
const tableAt = (i: number, cfg: string) => Array.from({ length: 7 }, (_, n) => (n === i ? cfg : ZERO));
const NO_TABLE = tableAt(-1, ZERO);
const bindActs = (acts: { action: string }[]) => acts.filter((a) => a.action === "bind_damm_vault");

describe("DAMM v2 seeds and DBC layout", () => {
  it("derives the cp-amm pool and token vault PDAs with the documented seeds, whatever the mint order", async () => {
    const w = await world();
    expect(await dammPoolPda(w.c, w.dammConfig, w.baseMint, w.quoteMint)).toBe(w.pool);
    expect(await dammPoolPda(w.c, w.dammConfig, w.quoteMint, w.baseMint)).toBe(w.pool);
    expect(await dammTokenVaultPda(w.c, w.baseMint, w.pool)).toBe(w.baseVault);
    expect(await dammPoolPda(w.c, await key(), w.baseMint, w.quoteMint)).not.toBe(w.pool);
  });
  it("the discriminator, account positions and byte offsets are the ones in idls/dbc.json", () => {
    const idl = JSON.parse(readFileSync(new URL("../../../idls/dbc.json", import.meta.url), "utf8"));
    const ix = idl.instructions.find((i: any) => i.name === "migration_damm_v2");
    expect([...DBC_MIGRATION_DAMM_V2_DISCRIMINATOR]).toEqual(ix.discriminator);
    const names: string[] = ix.accounts.map((a: any) => a.name);
    for (const [n, i] of Object.entries(MIGRATION_ACCOUNT_INDEX)) expect(names[i], n).toBe(n);
    const T = Object.fromEntries(idl.types.map((t: any) => [t.name, t]));
    const size = (ty: any): number => (typeof ty === "string" ? ({ u8: 1, bool: 1, u16: 2, u32: 4, u64: 8, i64: 8, u128: 16, pubkey: 32 } as Record<string, number>)[ty]! : ty.array ? size(ty.array[0]) * ty.array[1] : T[ty.defined.name].type.fields.reduce((n: number, f: any) => n + size(f.type), 0));
    const offsets = (t: any, base = 8) => { let off = base; const at: Record<string, number> = {}; for (const f of t.type.fields) { at[f.name] = off; off += size(f.type); } return at; };
    const ps = offsets(T.PoolState);
    expect(ps.config).toBe(DBC_POOL_CONFIG_OFFSET);
    expect(ps.base_mint).toBe(DBC_POOL_BASE_MINT_OFFSET);
    expect(ps.is_migrated).toBe(DBC_POOL_IS_MIGRATED_OFFSET);
    const pc = offsets(T.PoolConfig);
    expect(pc.migration_option).toBe(DBC_CONFIG_MIGRATION_OPTION_OFFSET);
    expect(pc.migration_fee_option).toBe(DBC_CONFIG_MIGRATION_FEE_OPTION_OFFSET);
  });
  it("the config table is the program's DAMM_V2_MIGRATION_CONFIGS and the SDK's, and the keeper derives what the SDK derives (R3-6)", async () => {
    const src = readFileSync(new URL("../../../programs/onair_coins/src/lib.rs", import.meta.url), "utf8");
    const block = /DAMM_V2_MIGRATION_CONFIGS: \[Pubkey; 7\] = \[([\s\S]*?)\];/.exec(src)![1]!;
    expect([...block.matchAll(/pubkey!\("([A-Za-z0-9]+)"\)/g)].map((m) => m[1])).toEqual([...DAMM_V2_MIGRATION_CONFIGS]);
    const sdkSrc = readFileSync(new URL("../../../packages/onair-sdk/src/damm.ts", import.meta.url), "utf8");
    const sdkBlock = /DAMM_V2_MIGRATION_FEE_CONFIGS: readonly Address\[\] = \[([\s\S]*?)\] as Address\[\]/.exec(sdkSrc)![1]!;
    expect([...sdkBlock.matchAll(/"([1-9A-HJ-NP-Za-km-z]{32,44})"/g)].map((m) => m[1])).toEqual([...DAMM_V2_MIGRATION_CONFIGS]);
    // the vector packages/onair-sdk/test/fin-damm.test.ts pins (and tests/litesvm/tests/fin_damm.rs derives independently): fee option 2
    const c = new Mock();
    const base = "7xQeVVnZ8b4Gy9JLmMxnSRpFkV6Nt1Y3k8p2uZcN9Dm1", quote = "So11111111111111111111111111111111111111112";
    for (const [a, b] of [[base, quote], [quote, base]] as const) {
      const pool = await dammPoolPda(c, DAMM_V2_MIGRATION_CONFIGS[2]!, a, b);
      expect(pool).toBe("6gPppEVwg7Uh54wyfRVcPSJYioUpqeqW9vv9957SD9CY");
    }
    expect(await dammTokenVaultPda(c, base, "6gPppEVwg7Uh54wyfRVcPSJYioUpqeqW9vv9957SD9CY")).toBe("7f3R5nuBgVGJPgF95dkNHhst5jwvs4CnqjuJpw69pFCz");
  });
});

describe("resolveDammVault", () => {
  it("the derivation and the migration transaction agree: the vault is the pool's base vault", async () => {
    const w = await world();
    const r = await resolveDammVault(w.c, w.c.coins.get(w.coin), { history: w.c.hist, configTable: w.table });
    expect(r).toEqual({ ok: true, vault: w.baseVault, pool: w.pool, via: ["derivation", "migration_tx"] });
  });
  it("works from the derivation alone and from the migration transaction alone (also with a v0 transaction's loaded addresses)", async () => {
    const a = await world({ withTx: false });
    expect(await resolveDammVault(a.c, a.c.coins.get(a.coin), { history: a.c.hist, configTable: a.table })).toMatchObject({ ok: true, vault: a.baseVault, via: ["derivation"] });
    const b = await world({ v0: true });
    expect(await resolveDammVault(b.c, b.c.coins.get(b.coin), { history: b.c.hist, configTable: NO_TABLE })).toMatchObject({ ok: true, vault: b.baseVault, via: ["migration_tx"], fromPoolConfig: b.dammConfig });
  });
  it("a config for another fee option is not used; a wrong config finds no pool", async () => {
    const w = await world({ withTx: false });
    expect(await resolveDammVault(w.c, w.c.coins.get(w.coin), { history: w.c.hist, configTable: tableAt(3, w.dammConfig) })).toMatchObject({ ok: false });
    expect(await resolveDammVault(w.c, w.c.coins.get(w.coin), { history: w.c.hist, configTable: tableAt(2, await key()) })).toMatchObject({ ok: false });
  });
  it("a derivation and a migration transaction that name different pools bind nothing", async () => {
    const w = await world();
    const otherConfig = await key();
    const [hi, lo] = Buffer.compare(Buffer.from(base58Decode(w.baseMint)), Buffer.from(base58Decode(w.quoteMint))) > 0 ? [w.baseMint, w.quoteMint] : [w.quoteMint, w.baseMint];
    const otherPool = await pdaOf(DAMM_V2_PROGRAM, [enc("pool"), base58Decode(otherConfig), base58Decode(hi), base58Decode(lo)]);
    w.c.raws.set(otherPool, raw(DAMM_V2_PROGRAM, new Uint8Array(1112)));
    const r = await resolveDammVault(w.c, w.c.coins.get(w.coin), { history: w.c.hist, configTable: tableAt(2, otherConfig) });
    expect(r.ok).toBe(false);
    expect((r as any).reason).toMatch(/different pools/);
  });
  it("refuses a vault with the wrong owner or mint, a pool not owned by cp-amm, and an unmigrated or DAMM v1 pool", async () => {
    const wrongOwner = await world();
    wrongOwner.c.raws.set(wrongOwner.baseVault, token(wrongOwner.baseMint, await key()));
    expect((await resolveDammVault(wrongOwner.c, wrongOwner.c.coins.get(wrongOwner.coin), { history: wrongOwner.c.hist, configTable: NO_TABLE })).ok).toBe(false);
    const wrongMint = await world();
    wrongMint.c.raws.set(wrongMint.baseVault, token(await key(), wrongMint.authority));
    expect((await resolveDammVault(wrongMint.c, wrongMint.c.coins.get(wrongMint.coin), { history: wrongMint.c.hist, configTable: NO_TABLE })).ok).toBe(false);
    const fakePool = await world();
    fakePool.c.raws.set(fakePool.pool, raw(ZERO, new Uint8Array(1112)));
    expect((await resolveDammVault(fakePool.c, fakePool.c.coins.get(fakePool.coin), { history: fakePool.c.hist, configTable: fakePool.table })).ok).toBe(false);
    const early = await world({ migrated: false });
    expect(await resolveDammVault(early.c, early.c.coins.get(early.coin), { history: early.c.hist, configTable: NO_TABLE })).toMatchObject({ ok: false, reason: "not migrated yet" });
    const v1 = await world({ option: 0 });
    expect(await resolveDammVault(v1.c, v1.c.coins.get(v1.coin), { history: v1.c.hist, configTable: NO_TABLE })).toMatchObject({ ok: false, final: true });
    const t22 = await world();
    t22.c.raws.set(t22.baseVault, token(t22.baseMint, t22.authority, TOKEN_2022_PROGRAM));
    expect((await resolveDammVault(t22.c, t22.c.coins.get(t22.coin), { history: t22.c.hist, configTable: NO_TABLE })).ok).toBe(true);
  });
});

describe("keeper: bind_damm_vault", () => {
  it("R4 (NF-C): a pool migrated under a config outside the program's table binds through bind_damm_vault_from_pool with that config", async () => {
    const w = await world({ withConfig: false });
    const acts = await w.keeper.closeouts(NOW);
    expect(bindActs(acts)[0]).toMatchObject({ ok: true, target: w.coin });
    expect(w.c.sent[0]!.names).toEqual(["bind_damm_vault_from_pool"]);
    expect(w.c.sent[0]!.accounts).toEqual({ coin: w.coin, damm_config: w.dammConfig, damm_pool: w.pool, damm_vault: w.baseVault, signer: w.signer.address });
  });
  it("R4: when the migration transaction does not name the config, nothing is bound outside the table", async () => {
    const w = await world({ withConfig: false });
    const tx: any = w.c.txs.get("migrate");
    tx.transaction.message.accountKeys = tx.transaction.message.accountKeys.filter((k: string) => k !== w.dammConfig);
    tx.meta.loadedAddresses.writable = tx.meta.loadedAddresses.writable.filter((k: string) => k !== w.dammConfig);
    expect(bindActs(await w.keeper.closeouts(NOW))).toHaveLength(0);
    expect(w.c.sent).toHaveLength(0);
  });
  it("binds the verified vault once, signed by the keeper, with the coin and vault accounts", async () => {
    const w = await world();
    const acts = await w.keeper.closeouts(NOW);
    expect(bindActs(acts)).toHaveLength(1);
    expect(bindActs(acts)[0]).toMatchObject({ ok: true, target: w.coin });
    expect(w.c.sent).toHaveLength(1);
    expect(w.c.sent[0]!.names).toEqual(["bind_damm_vault"]);
    expect(w.c.sent[0]!.accounts).toEqual({ coin: w.coin, dbc_config: w.dbcCfg, damm_vault: w.baseVault, signer: w.signer.address });
    expect(bindActs(await w.keeper.closeouts(NOW + 10))).toHaveLength(0); // done: never again in this process
  });
  it("waits for graduation: nothing is sent while the DBC pool has not migrated, and the pool is not re-read for 10 minutes", async () => {
    const w = await world({ migrated: false });
    expect(bindActs(await w.keeper.closeouts(NOW))).toHaveLength(0);
    // migrates now
    w.c.raws.set(w.dbcPoolAddr, dbcPool(w.dbcCfg, w.baseMint, true));
    expect(bindActs(await w.keeper.closeouts(NOW + 60))).toHaveLength(0);
    expect(bindActs(await w.keeper.closeouts(NOW + 601))).toHaveLength(1);
  });
  it("skips a coin that already has a vault bound and a coin migrated to DAMM v1", async () => {
    const bound = await world();
    bound.c.coins.get(bound.coin).damm_base_vault = await key();
    expect(await bound.keeper.closeouts(NOW)).toEqual([]);
    const v1 = await world({ option: 0 });
    expect(await v1.keeper.closeouts(NOW)).toEqual([]);
    expect(await v1.keeper.closeouts(NOW + 5000)).toEqual([]);
    expect(v1.c.sent).toHaveLength(0);
  });
  it("an attacker's own DAMM pool for the same mint is never bound (only the migrated pool's vault)", async () => {
    const w = await world();
    const evilConfig = await key();
    const [hi, lo] = Buffer.compare(Buffer.from(base58Decode(w.baseMint)), Buffer.from(base58Decode(w.quoteMint))) > 0 ? [w.baseMint, w.quoteMint] : [w.quoteMint, w.baseMint];
    const evilPool = await pdaOf(DAMM_V2_PROGRAM, [enc("pool"), base58Decode(evilConfig), base58Decode(hi), base58Decode(lo)]);
    const evilVault = await pdaOf(DAMM_V2_PROGRAM, [enc("token_vault"), base58Decode(w.baseMint), base58Decode(evilPool)]);
    w.c.raws.set(evilPool, raw(DAMM_V2_PROGRAM, new Uint8Array(1112)));
    w.c.raws.set(evilVault, token(w.baseMint, w.authority));
    await w.keeper.closeouts(NOW);
    expect(w.c.sent[0]!.accounts.damm_vault).toBe(w.baseVault);
    expect(w.c.sent[0]!.accounts.damm_vault).not.toBe(evilVault);
  });
  it("a refused bind (the keeper key is not the config keeper) is logged and retried later, not marked done", async () => {
    const w = await world();
    let refuse = true;
    const origSend = w.c.send.bind(w.c);
    (w.c as any).send = async (ixs: any) => { if (refuse) { refuse = false; throw new Error("NotAdminOrKeeper"); } return origSend(ixs); };
    const first = await w.keeper.closeouts(NOW);
    expect(bindActs(first)[0]).toMatchObject({ ok: false });
    expect(bindActs(await w.keeper.closeouts(NOW + 30))).toHaveLength(0);
    expect(bindActs(await w.keeper.closeouts(NOW + 700))[0]).toMatchObject({ ok: true });
  });
});
