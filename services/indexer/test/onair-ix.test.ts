/** Wave 1f client rules in the shared instruction builders: Real opens carry the registry, verdicts wait for the subject. */
import { generateKeyPairSigner } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { ChainError, OnairClient } from "../src/chain/onair-client.ts";
import { latestCut, oiRoom, OnairIx, REAL_MIN_RESOLVERS } from "../src/chain/onair-ix.ts";
import { pubkeyBytes } from "../src/chain/idl-codec.ts";

/** An OnairClient whose chain reads come from a map (no RPC), with a settable clock. */
type S = Awaited<ReturnType<typeof generateKeyPairSigner>>;
function fakeChain(accounts: Record<string, { owner: string; data: Uint8Array }>, clock: { t: number }) {
  const client = new OnairClient({ rpcUrl: "http://127.0.0.1:1" });
  client.fetchRaw = async (a: string) => (accounts[a] ? { ...accounts[a]!, lamports: 1n } : null);
  client.now = async () => clock.t;
  return { client, ixs: new OnairIx(client) };
}

function account(client: OnairClient, program: "onair_calls" | "onair_markets", name: string, fields: Record<string, bigint>, size = 600) {
  const codec = client.codec(program);
  const data = new Uint8Array(size);
  data.set(codec.accountDiscriminator(name), 0);
  const dv = new DataView(data.buffer);
  for (const [f, v] of Object.entries(fields)) dv.setBigInt64(codec.fieldOffset(name, f), v, true);
  return data;
}

describe("wave 1f: shared instruction builders", () => {
  it("reads the subject's ready time at the offsets onair_proof uses (Call lock_at 89, MarketLink end_ts 248)", async () => {
    const { client } = fakeChain({}, { t: 0 });
    expect(client.codec("onair_calls").fieldOffset("Call", "lock_at")).toBe(89);
    expect(client.codec("onair_markets").fieldOffset("MarketLink", "end_ts")).toBe(248);
    expect(client.codec("onair_proof").errorFor(6047)?.name).toBe("SubjectNotReady");
    expect(client.codec("onair_calls").errorFor(6044)?.name).toBe("TooFewResolvers");
    expect(client.codec("onair_markets").errorFor(6019)?.name).toBe("TooFewResolvers");
  });

  it("waits for a call to lock and a market to end, refuses a missing subject, and leaves other subjects alone", async () => {
    const clock = { t: 1_000 };
    const base = fakeChain({}, clock);
    const [call, link, other] = (await Promise.all([generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner()])).map((k) => k.address as string) as [string, string, string];
    const accounts = {
      [call]: { owner: base.client.ids.onair_calls, data: account(base.client, "onair_calls", "Call", { lock_at: 1_002n }) },
      [link]: { owner: base.client.ids.onair_markets, data: account(base.client, "onair_markets", "MarketLink", { end_ts: 5_000n }) },
      [other]: { owner: base.client.ids.onair_core, data: new Uint8Array(64) },
    };
    const { client, ixs } = fakeChain(accounts, clock);
    void client;
    expect(await ixs.subjectNotBefore(call)).toBe(1_002);
    expect(await ixs.subjectNotBefore(link)).toBe(5_000);
    expect(await ixs.subjectNotBefore(other)).toBeNull();
    const ghost = (await generateKeyPairSigner()).address;
    await expect(ixs.subjectNotBefore(ghost)).rejects.toMatchObject({ errorName: "WrongSubject", permanent: true });
    // Not ready and no time to wait: a retryable SubjectNotReady.
    const early = await ixs.whenSubjectReady(link, 0).catch((e: unknown) => e);
    expect(early).toBeInstanceOf(ChainError);
    expect(early).toMatchObject({ errorName: "SubjectNotReady", permanent: false });
    // Ready once the chain clock reaches lock_at.
    setTimeout(() => (clock.t = 1_002), 150);
    await ixs.whenSubjectReady(call, 5_000, 50);
    await ixs.whenSubjectReady(other, 0);
  });

  it("wave 1g: a creator call's verdict waits for watch_ends_at (is_house false), a house call's for lock_at", async () => {
    const clock = { t: 1_000 };
    const base = fakeChain({}, clock);
    const [house, creator, hcall, ccall] = (await Promise.all([1, 2, 3, 4].map(() => generateKeyPairSigner()))).map((k) => k.address as string) as [string, string, string, string];
    const codec = base.client.codec("onair_calls");
    const stream = (isHouse: boolean) => {
      const d = new Uint8Array(400);
      d.set(codec.accountDiscriminator("Stream"), 0);
      d[codec.fieldOffset("Stream", "is_house")] = isHouse ? 1 : 0;
      return d;
    };
    const call = (s: string) => {
      const d = account(base.client, "onair_calls", "Call", { lock_at: 1_002n, watch_ends_at: 1_040n });
      d.set(pubkeyBytes(s), 8);
      return d;
    };
    expect(codec.fieldOffset("Call", "watch_ends_at")).toBe(105);
    expect(codec.fieldOffset("Stream", "is_house")).toBe(113);
    const { ixs } = fakeChain({
      [house]: { owner: base.client.ids.onair_calls, data: stream(true) },
      [creator]: { owner: base.client.ids.onair_calls, data: stream(false) },
      [hcall]: { owner: base.client.ids.onair_calls, data: call(house) },
      [ccall]: { owner: base.client.ids.onair_calls, data: call(creator) },
    }, clock);
    expect(await ixs.subjectNotBefore(hcall)).toBe(1_002);
    expect(await ixs.subjectNotBefore(ccall)).toBe(1_040);
  });

  it("wave 1g: poke_mark, resolve and void_stale builders", async () => {
    const { client, ixs } = fakeChain({}, { t: 0 });
    const [cranker, perp, pm, link, auth, wallet] = (await Promise.all([1, 2, 3, 4, 5, 6].map(() => generateKeyPairSigner()))) as [S, S, S, S, S, S];
    const poke = await ixs.pokeMark(perp.address, pm.address);
    expect(poke.accounts!.map((a) => a.address)).toEqual([perp.address, pm.address]);
    const market = { pm_market: pm.address, authority: auth.address, creator: wallet.address } as never;
    const verdict = await client.pdas.proof.verdict(await client.pdas.core.creator(wallet.address), link.address);
    const stale = await ixs.voidStale({ cranker, link: link.address, market });
    expect(stale.accounts!.map((a) => a.address)).toEqual([cranker.address, link.address, verdict]);
    const res = await ixs.resolveMarket({ cranker, link: link.address, market });
    expect(res.accounts![4]!.address).toBe(verdict);
    expect(res.accounts![3]!.address).toBe(pm.address);
  });

  it("P1 round 2: a house call's settle/void accounts carry the core bond vault, dispute pool and vault authority; a creator call's do not", async () => {
    const { client } = fakeChain({}, { t: 0 });
    const [stream, call, creator] = (await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()))) as S[] as [S, S, S];
    for (const isHouse of [true, false]) {
      client.account = (async (_p: string, a: string, name: string) => {
        if (name === "Call") return { stream: stream.address, seed_each: 0n, ride: "11111111111111111111111111111111" };
        if (name === "Stream") return { mode: 1, is_house: isHouse, creator: creator.address };
        throw new Error(`unexpected ${a}`);
      }) as never;
      const acc = await client.callFollowupAccounts(call.address);
      if (isHouse) {
        expect(acc.core_vault_auth).toBe(await client.pdas.core.vaultAuth());
        expect(acc.bond_vault).toBe(await client.pdas.core.bondVault(1));
        expect(acc.dispute_pool).toBe(await client.pdas.core.disputePool(1));
        expect(acc.token_program).toBeTruthy();
      } else {
        expect([acc.core_vault_auth, acc.bond_vault, acc.dispute_pool, acc.token_program]).toEqual([null, null, null, null]);
      }
    }
  });

  it("collect_liquidity: the Oracle vault's accounts, the collateral of the mode, the pm-AMM PDAs", async () => {
    const { client, ixs } = fakeChain({}, { t: 0 });
    const [cranker, link, pm, auth, wallet, treasury] = (await Promise.all([1, 2, 3, 4, 5, 6].map(() => generateKeyPairSigner()))) as S[] as [S, S, S, S, S, S];
    client.account = (async (_p: string, a: string, name: string) => {
      if (name === "Vault") return { treasury: treasury.address };
      throw new Error(`unexpected ${a}`);
    }) as never;
    const market = { pm_market: pm.address, authority: auth.address, creator: wallet.address, mode: 1 } as never;
    const ix = await ixs.collectLiquidity({ cranker, link: link.address, market });
    const by = Object.fromEntries(ix.accounts!.map((a, i) => [i, a.address]));
    expect(by[0]).toBe(cranker.address);
    expect(by[1]).toBe(link.address);
    expect(by[4]).toBe("So11111111111111111111111111111111111111112");
    expect(by[9]).toBe(await client.pda("onair_markets", ["lp_yes", pubkeyBytes(link.address)]));
    expect(by[13]).toBe(await client.pdas.vaults.vault(1, 1));
    expect(by[15]).toBe(treasury.address);
    expect(ix.accounts!.length).toBe(25);
  });

  it("wave 1h: latest cut, open interest room, and settle_outcome with no verdict account passes none", async () => {
    expect(latestCut(1_000, 1_600)).toBe(1_300);
    expect(latestCut(0, 4_000)).toBe(3_000);
    expect(oiRoom({ oi_cap: 1_000n, oi_long: 400n, oi_short: 0n }, 250_000n)).toEqual({ long: { cap: 500n, room: 100n }, short: { cap: 1_500n, room: 1_500n } });
    const [signer, owner, subject, link, escrow, mint, tempo, treasury] = (await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(() => generateKeyPairSigner()))) as S[] as [S, S, S, S, S, S, S, S];
    const { client, ixs } = fakeChain({}, { t: 0 });
    const perp = (await generateKeyPairSigner()).address;
    client.account = (async (_p: string, a: string, name?: string) => {
      if (name === "PerpMarket") return { mode: 0, mint: mint.address, escrow: escrow.address, tempo_vault: tempo.address, subject: subject.address, market_link: link.address };
      if (name === "Vault") return { treasury: treasury.address };
      throw new Error(`unexpected ${a}`);
    }) as never;
    client.subjectCreator = async () => owner.address;
    const ix = await ixs.perpExit("settle_outcome", { signer, market: perp, position: owner.address, owner: owner.address });
    // settle_outcome's accounts end with the optional verdict, then the market link
    const tail = ix.accounts!.slice(-2).map((a) => a.address);
    expect(tail).toEqual([client.ids.onair_perps, link.address]); // the absent verdict is the program id
  });

  it("appends the Real resolver registry to Real open_call only", async () => {
    const { client, ixs } = fakeChain({}, { t: 0 });
    const signer = await generateKeyPairSigner();
    const [stream, call] = (await Promise.all([generateKeyPairSigner(), generateKeyPairSigner()])).map((k) => k.address as string) as [string, string];
    const registry = await client.pdas.proof.registryReal(); // P1-01: Real opens read the wSOL pool
    const args = { signer, stream, call, questionHash: new Uint8Array(32), secretHash: new Uint8Array(32) };
    const real = await ixs.openCall({ ...args, mode: 1 });
    expect(real.accounts!.at(-1)!.address).toBe(registry);
    const play = await ixs.openCall({ ...args, mode: 0 });
    expect(play.accounts!.length).toBe(real.accounts!.length - 1);
    expect(play.accounts!.some((a) => a.address === registry)).toBe(false);
    expect(REAL_MIN_RESOLVERS).toBe(6);
  });
});
