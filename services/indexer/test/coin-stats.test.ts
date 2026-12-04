// Show Coin figures off the chain (src/coin-stats.ts): holders and top holders from the mint's token accounts, price samples
// from the DBC pool, the 24 h / since-launch change, and how /v1/coins serves them (0 holders is a real count, null is unknown).
import { describe, expect, it } from "vitest";
import { generateKeyPairSigner, getAddressEncoder, getProgramDerivedAddress, type Address } from "@solana/kit";
import {
  CoinStats, DAY_S, TOKEN_2022_PROGRAM_ID, addrOf, coinChange, countHolders, parseConfig, parsePool, parseTokenAccount, priceAtSqrt,
  DBC_CONFIG_SQRT_START_PRICE_OFFSET, DBC_CONFIG_TOKEN_DECIMAL_OFFSET, DBC_POOL_BASE_VAULT_OFFSET, DBC_POOL_IS_MIGRATED_OFFSET, DBC_POOL_SQRT_PRICE_OFFSET,
  type CoinChain, type RawAccount, type TokenAcct,
} from "../src/coin-stats.ts";
import { DBC_PROGRAM } from "../src/pool-fees.ts";
import { Views, coinFigures, markCadenceSecs, type CoinStatsRow } from "../src/views.ts";
import type { AccountRow, Db, Json } from "../src/db.ts";

const enc = getAddressEncoder();
const bytes = (a: string) => Uint8Array.from(enc.encode(a as Address));
const wallet = async () => (await generateKeyPairSigner()).address as string;
const pda = async (seed: string) => (await getProgramDerivedAddress({ programAddress: DBC_PROGRAM as Address, seeds: [seed] }))[0] as string;
const Q64 = 1n << 64n;

/** A token account's bytes: 165 bytes, or with Token-2022 extensions (account type at 165, then a TLV). */
function tokenBytes(mint: string, owner: string, amount: bigint, o: { ext?: boolean; state?: number; accountType?: number } = {}): Uint8Array {
  const b = Buffer.alloc(o.ext ? 170 : 165);
  b.set(bytes(mint), 0); b.set(bytes(owner), 32); b.writeBigUInt64LE(amount, 64); b[108] = o.state ?? 1;
  if (o.ext) { b[165] = o.accountType ?? 2; b.writeUInt16LE(7, 166); } // ImmutableOwner TLV
  return Uint8Array.from(b);
}
function poolBytes(config: string, baseVault: string, sqrt: bigint, migrated = false): Uint8Array {
  const b = Buffer.alloc(424);
  b.set(bytes(config), 72); b.set(bytes(baseVault), DBC_POOL_BASE_VAULT_OFFSET);
  b.writeBigUInt64LE(sqrt & ((1n << 64n) - 1n), DBC_POOL_SQRT_PRICE_OFFSET); b.writeBigUInt64LE(sqrt >> 64n, DBC_POOL_SQRT_PRICE_OFFSET + 8);
  b[DBC_POOL_IS_MIGRATED_OFFSET] = migrated ? 1 : 0;
  return Uint8Array.from(b);
}
function configBytes(decimals: number, sqrtStart: bigint): Uint8Array {
  const b = Buffer.alloc(DBC_CONFIG_SQRT_START_PRICE_OFFSET + 16 + 640);
  b[DBC_CONFIG_TOKEN_DECIMAL_OFFSET] = decimals;
  b.writeBigUInt64LE(sqrtStart & ((1n << 64n) - 1n), DBC_CONFIG_SQRT_START_PRICE_OFFSET); b.writeBigUInt64LE(sqrtStart >> 64n, DBC_CONFIG_SQRT_START_PRICE_OFFSET + 8);
  return Uint8Array.from(b);
}

describe("token accounts of a Show Coin mint", () => {
  it("parses classic and Token-2022 (with extensions) accounts of the mint and refuses the rest", async () => {
    const mint = await wallet(), other = await wallet(), owner = await wallet();
    const m = bytes(mint);
    expect(parseTokenAccount("A", tokenBytes(mint, owner, 5n), m, addrOf)).toEqual({ address: "A", owner, amount: 5n });
    expect(parseTokenAccount("B", tokenBytes(mint, owner, 7n, { ext: true }), m, addrOf)).toEqual({ address: "B", owner, amount: 7n });
    expect(parseTokenAccount("C", tokenBytes(mint, owner, 7n, { ext: true, accountType: 1 }), m, addrOf)).toBeNull(); // a mint with extensions
    expect(parseTokenAccount("D", tokenBytes(other, owner, 7n), m, addrOf)).toBeNull();
    expect(parseTokenAccount("E", tokenBytes(mint, owner, 7n, { state: 0 }), m, addrOf)).toBeNull(); // uninitialized
    expect(parseTokenAccount("F", tokenBytes(mint, owner, 7n, { state: 2 }), m, addrOf)?.amount).toBe(7n); // frozen still holds
    expect(parseTokenAccount("G", new Uint8Array(82), m, addrOf)).toBeNull(); // a classic mint
  });
});

describe("holder rule", () => {
  it("counts wallets with a positive balance once, leaves out program-owned and excluded accounts, adds back vote locks", async () => {
    const [a, b, c, voter] = await Promise.all([wallet(), wallet(), wallet(), wallet()]);
    const poolAuth = await pda("pool_authority"), escrow = await pda("vote_escrow");
    const accts: TokenAcct[] = [
      { address: "a1", owner: a, amount: 3_000_000_000_000n },  // 3M tokens at 6 decimals
      { address: "a2", owner: a, amount: 1_000_000_000_000n },  // a's second account: one holder, 4M
      { address: "b1", owner: b, amount: 2_500_000_000_000n },
      { address: "c1", owner: c, amount: 0n },                  // empty: not a holder
      { address: "vault", owner: poolAuth, amount: 700_000_000_000_000n }, // the DBC base vault (PDA owner)
      { address: "esc", owner: escrow, amount: 9_000_000_000_000n },       // a vote escrow (PDA owner)
      { address: "excl", owner: c, amount: 1n },                // excluded by address (e.g. the DAMM vault)
    ];
    const f = countHolders(accts, { exclude: ["excl"], locks: [{ wallet: voter, amount: 9_000_000_000_000n }], decimals: 6 });
    expect(f.holders).toBe(3); // a, b, voter
    expect(f.top.map((t) => [t.wallet, t.amount])).toEqual([[voter, 9], [a, 4], [b, 2.5]]);
    expect(f.top[0]!.name).toBe(`${voter.slice(0, 4)}…${voter.slice(-4)}`);
    expect(countHolders([{ address: "vault", owner: poolAuth, amount: 10n }], { decimals: 6 })).toEqual({ holders: 0, top: [] });
  });
});

describe("price and change", () => {
  it("prices like the app's coinCurve priceAtSqrt (SOL-equivalent per whole token, Play points / 100)", () => {
    // sqrt = 2^64 is one quote base unit per base unit: 1e6 per whole token at 6 decimals
    expect(priceAtSqrt(Q64, 6, 0)).toBeCloseTo(0.01, 12); // 1e6 / 1e8
    expect(priceAtSqrt(Q64, 6, 1)).toBeCloseTo(0.001, 12); // 1e6 / 1e9
    expect(priceAtSqrt(Q64 * 3n, 9, 1)).toBeCloseTo(9, 9);
    expect(priceAtSqrt(Q64, 0, 0)).toBeCloseTo(0.01, 12); // decimals 0 read as the default 6
  });

  it("measures 24 h against the sample nearest to a day ago, since launch for a young coin, and nothing it cannot back", () => {
    const now = 10 * DAY_S;
    const s = { price: 1.2, priceAt: now - 30, startPrice: 0.5, launchedAt: now - 3 * DAY_S, migrated: false };
    expect(coinChange(s, { at: now - DAY_S + 120, price: 1 }, now)).toEqual({ change: expect.closeTo(0.2, 9), basis: "24h", since: now - DAY_S + 120 });
    expect(coinChange(s, { at: now - DAY_S + 7200, price: 1 }, now)).toBeNull(); // no sample within an hour of a day ago
    expect(coinChange(s, null, now)).toBeNull();
    expect(coinChange({ ...s, launchedAt: now - 3600 }, null, now)).toEqual({ change: expect.closeTo(1.4, 9), basis: "since_launch", since: now - 3600 });
    expect(coinChange({ ...s, priceAt: now - 3600 }, { at: now - DAY_S, price: 1 }, now)).toBeNull(); // stale current price
    expect(coinChange({ ...s, migrated: true }, { at: now - DAY_S, price: 1 }, now)).toBeNull();
    expect(coinChange({ ...s, price: 1 }, { at: now - DAY_S, price: 1 }, now)).toEqual({ change: 0, basis: "24h", since: now - DAY_S }); // 0 is a real change
  });

  it("reads the pool and config fields at their idls/dbc.json offsets", async () => {
    const cfg = await wallet(), vault = await wallet();
    expect(parsePool(DBC_PROGRAM, poolBytes(cfg, vault, Q64 * 5n, true), addrOf)).toEqual({ config: cfg, baseVault: vault, sqrtPrice: Q64 * 5n, migrated: true });
    expect(parsePool("other", poolBytes(cfg, vault, 1n), addrOf)).toBeNull();
    expect(parseConfig(DBC_PROGRAM, configBytes(9, Q64 / 2n))).toEqual({ decimals: 9, sqrtStartPrice: Q64 / 2n });
  });
});

/* ---------------- the loop over a fake chain and database ---------------- */

function fakeDb(rows: AccountRow[]) {
  const stats = new Map<string, Json>();
  const samples: { mint: string; at: number; price: number }[] = [];
  const db = {
    async accountsByName(name: string, _where = "", params: unknown[] = []) {
      return rows.filter((r) => r.name === name && (
        name === "VoteLock" || name === "Vote" ? r.data.coin === params[0] : name === "VetoStake" ? (params[0] as string[]).includes(String(r.data.vote)) : true));
    },
    async account(a: string) { return rows.find((r) => r.address === a) ?? null; },
    async q(sql: string, p: unknown[] = []) {
      if (sql.includes("INSERT INTO coin_stats") && sql.includes("holders")) stats.set(p[0] as string, { ...stats.get(p[0] as string), holders: p[1], top: JSON.parse(p[2] as string), holders_at: p[3], holders_slot: p[4] });
      else if (sql.includes("INSERT INTO coin_stats")) stats.set(p[0] as string, { ...stats.get(p[0] as string), price: p[1], sqrt_price: p[2], price_at: p[3], start_price: p[4], launched_at: p[5], migrated: p[6] });
      else if (sql.includes("INSERT INTO coin_prices")) samples.push({ mint: p[0] as string, at: p[1] as number, price: p[2] as number });
      else if (sql.includes("max(at)")) return [{ at: Math.max(0, ...samples.filter((s) => s.mint === p[0]).map((s) => s.at)) || null }];
      return [];
    },
  } as unknown as Db;
  return { db, stats, samples };
}

async function world() {
  const mint = await wallet(), pool = await wallet(), config = await wallet(), coin = await wallet(), vote = await wallet();
  const [alice, bob, voter, vetoer] = await Promise.all([wallet(), wallet(), wallet(), wallet()]);
  const baseVault = await pda("base_vault"), escrow = await pda("escrow"), vaultAcct = await wallet();
  const T0 = 2_000_000_000;
  const rows: AccountRow[] = [
    { address: coin, program: "onair_coins", name: "Coin", lamports: 1, slot: 1, data: { base_mint: mint, pool, mode: 0, created_at: String(T0 - 3 * DAY_S), damm_base_vault: "11111111111111111111111111111111" } },
    { address: vote, program: "onair_coins", name: "Vote", lamports: 1, slot: 1, data: { coin } },
    { address: "lock1", program: "onair_coins", name: "VoteLock", lamports: 1, slot: 1, data: { coin, vote, voter, amount: "2000000000000" } },
    { address: "veto1", program: "onair_coins", name: "VetoStake", lamports: 1, slot: 1, data: { vote, vetoer, amount: "500000000000" } },
  ];
  const state = { sqrt: Q64, migrated: false, fail: 0, reads: 0, tokens: [] as TokenAcct[] };
  state.tokens = [
    { address: "ta", owner: alice, amount: 1_000_000_000_000n },
    { address: "tb", owner: bob, amount: 3_000_000_000_000n },
    { address: vaultAcct, owner: baseVault, amount: 800_000_000_000_000n },
    { address: "esc", owner: escrow, amount: 2_500_000_000_000n },
  ];
  const chain: CoinChain = {
    async accounts(addrs) {
      const m = new Map<string, RawAccount>();
      for (const a of addrs) {
        if (a === pool) m.set(a, { owner: DBC_PROGRAM, data: poolBytes(config, vaultAcct, state.sqrt, state.migrated) });
        if (a === config) m.set(a, { owner: DBC_PROGRAM, data: configBytes(6, Q64 / 2n) });
        if (a === mint) m.set(a, { owner: TOKEN_2022_PROGRAM_ID, data: new Uint8Array(234) });
      }
      return m;
    },
    async tokenAccounts(mn, program) {
      expect(mn).toBe(mint); expect(program).toBe(TOKEN_2022_PROGRAM_ID);
      state.reads++;
      if (state.fail > 0) { state.fail--; throw new Error("429 Too Many Requests"); }
      return { slot: 77, accounts: state.tokens };
    },
  };
  return { mint, coin, vote, alice, bob, voter, vetoer, rows, chain, state, T0 };
}

describe("coin stats loop", () => {
  it("stores holders (vote locks and veto stakes added back, PDAs left out), the price and a sample per interval", async () => {
    const w = await world();
    const f = fakeDb(w.rows);
    let now = w.T0;
    const s = new CoinStats({ db: f.db, chain: w.chain, now: () => now, everyMs: 60_000, sampleEverySecs: 300, holdersMaxAgeS: 300 });
    await s.tick();
    const st = f.stats.get(w.mint)!;
    expect(st.holders).toBe(4); // alice, bob, the voter, the vetoer
    expect((st.top as { wallet: string; amount: number }[]).map((t) => [t.wallet, t.amount])).toEqual([[w.bob, 3], [w.voter, 2], [w.alice, 1], [w.vetoer, 0.5]]);
    expect(st).toMatchObject({ holders_slot: 77, price: expect.closeTo(0.01, 12), start_price: expect.closeTo(0.0025, 12), launched_at: w.T0 - 3 * DAY_S, migrated: false });
    expect(f.samples).toHaveLength(1);

    // a minute later, nothing moved: no new holder read, no new sample (5 min interval)
    now += 60; await s.tick();
    expect(w.state.reads).toBe(1); expect(f.samples).toHaveLength(1);
    // a swap moved the pool's price: holders are read again; the sample waits for its interval
    w.state.sqrt = Q64 * 2n; w.state.tokens = [...w.state.tokens, { address: "tc", owner: await wallet(), amount: 10n }];
    now += 60; await s.tick();
    expect(w.state.reads).toBe(2); expect(f.stats.get(w.mint)!.holders).toBe(5); expect(f.samples).toHaveLength(1);
    expect(f.stats.get(w.mint)!.price).toBeCloseTo(0.04, 12);
    now += 300; await s.tick();
    expect(f.samples).toHaveLength(2);
    // nothing moved for holdersMaxAgeS: read again anyway
    now += 300; await s.tick();
    expect(w.state.reads).toBe(4);
  });

  it("backs off a failing mint and retries later; a vote event makes it read sooner", async () => {
    const w = await world();
    const f = fakeDb(w.rows);
    let now = w.T0;
    const logs: string[] = [];
    const s = new CoinStats({ db: f.db, chain: w.chain, now: () => now, everyMs: 60_000, holdersMaxAgeS: 300, log: (m) => logs.push(m) });
    w.state.fail = 2;
    await s.tick(); // fails: next try in 60 s
    expect(f.stats.get(w.mint)?.holders).toBeUndefined();
    expect(f.stats.get(w.mint)?.price).toBeCloseTo(0.01, 12); // the price still updates
    now += 30; await s.tick(); expect(w.state.reads).toBe(1); // backing off
    now += 31; await s.tick(); expect(w.state.reads).toBe(2); // fails again: 120 s
    now += 100; await s.tick(); expect(w.state.reads).toBe(2);
    now += 21; await s.tick(); expect(w.state.reads).toBe(3); expect(f.stats.get(w.mint)!.holders).toBe(4);
    expect(logs.filter((l) => l === "coin stats read failed")).toHaveLength(2);
    // nothing due; a CoinVoteCast on this coin's vote marks it for the next pass
    now += 10; await s.tick(); expect(w.state.reads).toBe(3);
    s.noteEvent({ program: "onair_coins", name: "CoinVoteCast", data: { vote: w.vote, voter: w.voter } });
    s.noteEvent({ program: "onair_perps", name: "MarkPoked", data: { coin: w.coin } }); // not a coin event
    now += 10; await s.tick(); expect(w.state.reads).toBe(4);
  });

  it("does not sample a migrated pool", async () => {
    const w = await world();
    w.state.migrated = true;
    const f = fakeDb(w.rows);
    await new CoinStats({ db: f.db, chain: w.chain, now: () => w.T0 }).tick();
    expect(f.samples).toHaveLength(0);
    expect(f.stats.get(w.mint)).toMatchObject({ migrated: true, holders: 4 });
  });
});

describe("/v1/coins rows", () => {
  const base: CoinStatsRow = { mint: "M", holders: 0, top: [], holders_at: 100, price: 0.012, price_at: 10 * DAY_S - 20, start_price: 0.01, launched_at: 5 * DAY_S, migrated: false, now: 10 * DAY_S };
  it("serves a chain count of 0 as 0, an unread coin as null, and the meta numbers only as a fallback", () => {
    expect(coinFigures(base, { holders: 999 })).toMatchObject({ holders: 0, holdersSource: "chain", topHolders: [], holdersAt: 100_000 });
    expect(coinFigures(undefined, undefined)).toMatchObject({ holders: null, change24h: null, topHolders: [] });
    expect(coinFigures(undefined, undefined).holdersSource).toBeUndefined();
    expect(coinFigures(undefined, { holders: 12, topHolders: [{ name: "x", amount: 1 }] })).toMatchObject({ holders: 12, holdersSource: "meta", topHolders: [{ name: "x", amount: 1 }] });
  });
  it("labels the change with its basis: 24 h against a day-old sample, since launch for a young coin", () => {
    expect(coinFigures({ ...base, ref: { at: 9 * DAY_S, price: 0.01 } }, undefined)).toMatchObject({ change24h: 20, changeBasis: "24h", changeSince: 9 * DAY_S * 1000, price: 0.012 });
    expect(coinFigures({ ...base, launched_at: 10 * DAY_S - 600 }, undefined)).toMatchObject({ change24h: 20, changeBasis: "since_launch", changeSince: (10 * DAY_S - 600) * 1000 });
    expect(coinFigures(base, undefined)).toMatchObject({ change24h: null });
  });
  it("Views.coins reads coin_stats and the reference sample", async () => {
    const now = 10 * DAY_S;
    const rows: AccountRow[] = [{ address: "C", program: "onair_coins", name: "Coin", lamports: 1, slot: 1, data: { base_mint: "M", mode: 0, creator: "Cr" } }];
    const seen: unknown[][] = [];
    const db = {
      async accountsByName(name: string) { return rows.filter((r) => r.name === name); },
      async meta() { return new Map(); },
      async q(sql: string, p: unknown[]) {
        seen.push(p);
        if (sql.includes("FROM coin_stats")) return [{ ...base, holders: 3, top: [{ wallet: "W", name: "W…W", amount: 1 }] }];
        if (sql.includes("FROM coin_prices")) return [{ mint: "M", at: now - DAY_S + 60, price: 0.015 }];
        return [];
      },
    } as unknown as Db;
    const [c] = await new Views(db).coins(now * 1000);
    expect(c).toMatchObject({ mint: "M", holders: 3, holdersSource: "chain", topHolders: [{ wallet: "W", amount: 1 }], change24h: -20, changeBasis: "24h" });
    expect(seen[1]).toEqual([["M"], now - DAY_S - 3600, now - DAY_S + 3600, now - DAY_S]);
  });
});

describe("perp mark cadence", () => {
  it("is the median gap between the last mark samples, null with too few", () => {
    expect(markCadenceSecs([])).toBeNull();
    expect(markCadenceSecs([{ time: 1 }, { time: 6 }])).toBeNull();
    expect(markCadenceSecs([{ time: 0 }, { time: 5 }, { time: 10 }, { time: 16 }, { time: 21 }, { time: 80 }])).toBe(5);
    expect(markCadenceSecs([{ time: 0 }, { time: 4 }, { time: 10 }])).toBe(5);
  });
  it("is served on /v1/perps rows with the TWAP window and the last mark time", async () => {
    const rows: AccountRow[] = [{ address: "P", program: "onair_perps", name: "PerpMarket", lamports: 1, slot: 1, data: { sym: Buffer.from("X").toString("hex"), mode: 0, last_mark: "500000", last_mark_ts: "1000", twap_window_secs: 15, kind: 0 } }];
    const marks = [990, 985, 980, 975].map((ts, i) => ({ signature: `s${i}`, seq: 0, ix_index: 0, slot: 10 - i, block_time: ts, program: "onair_perps", name: "MarkPoked", status: "confirmed", data: { perp: "P", ts: String(ts), mark: "500000" } }));
    const db = {
      async accountsByName(name: string) { return rows.filter((r) => r.name === name); },
      async meta() { return new Map(); },
      async events() { return [...marks]; },
      async account() { return null; },
    } as unknown as Db;
    const [p] = await new Views(db).perps(1_000_000);
    expect(p).toMatchObject({ twapSecs: 15, markEverySecs: 5, lastMarkAt: 1_000_000 });
    rows[0]!.data = { ...rows[0]!.data, twap_window_secs: 0, last_mark_ts: "0" };
    expect((await new Views(db).perps(1_000_000))[0]).toMatchObject({ twapSecs: null, lastMarkAt: null });
  });
});
