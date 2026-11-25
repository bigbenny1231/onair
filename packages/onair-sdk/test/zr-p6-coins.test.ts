/**
 * P6-02 / P6-03: SDK builders for the coin governance and fund instructions. The account order is checked against the IDL's
 * own account list (name by name), so a program change that moves an account fails here.
 */
import { address, createNoopSigner, getAddressEncoder, type Address, type Instruction } from "@solana/kit";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { actions, pda, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, NATIVE_MINT, type Reader } from "../src";

const idl = JSON.parse(readFileSync(new URL("../../../idls/onair_coins.json", import.meta.url), "utf8")) as { instructions: { name: string; accounts: { name: string }[] }[] };
const names = (ix: string) => idl.instructions.find((i) => i.name === ix)!.accounts.map((a) => a.name);

const W = address("FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM");
const CREATOR = address("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph");
const BASE = address("EaCa2Luz5atGdun6x7AawpwP7Z6zoMEDoYFfjKxywKJ");
const POOL = address("4szJ8jCMEZ9uLws3ioQfxgvgrsdFH5VVMaRAC26w4Jug");
const DBCCFG = address("B3kwYqZSmP5cM1ntHkJuAM1Y2J9hK6iNfnuyE6r3kKzg");

async function fixture() {
  const coin = await pda.coins.coin(BASE);
  const holderFund = await pda.coins.holderFund(coin);
  const read = {
    coin: async (a: Address) => (a === coin ? { baseMint: BASE, quoteMint: NATIVE_MINT, creator: CREATOR, holderFund, pool: POOL, dbcConfig: DBCCFG, nextVote: 3n, nextFund: 2n } : null),
    ownerOf: async (a: Address) => (a === NATIVE_MINT ? TOKEN_PROGRAM : TOKEN_2022_PROGRAM),
    // a token account whose owner wallet (bytes 32..64) is W: the payee the spend builders read
    raw: async () => { const data = new Uint8Array(165); data.set(getAddressEncoder().encode(W), 32); return { owner: TOKEN_PROGRAM, data }; },
  } as unknown as Reader;
  return { coin, holderFund, read };
}
const keys = (ix: Instruction) => ix.accounts!.map((a) => a.address);

describe("coin vote builders", () => {
  it("create_vote: the vote PDA is [vote, coin, next_vote]; accounts follow the IDL order", async () => {
    const { coin, read } = await fixture();
    const { ix, vote, id } = await actions.coins.createVoteIx(read, { proposer: createNoopSigner(CREATOR), coin, action: actions.coins.VOTE_ACTION.RELEASE_MILESTONE, target: W, param: 0n, questionHash: new Uint8Array(32), durationSecs: 86_400 });
    expect(id).toBe(3n);
    expect(vote).toBe(await pda.coins.vote(coin, 3n));
    const k = keys(ix); const n = names("create_vote");
    expect(k.length).toBe(n.length);
    expect(k[n.indexOf("vote")]).toBe(vote);
    expect(k[n.indexOf("escrow")]).toBe(await pda.coins.voteEscrow(vote));
    expect(k[n.indexOf("base_mint")]).toBe(BASE);
    expect(k[n.indexOf("proposer")]).toBe(CREATOR);
  });
  it("cast_vote / unlock / execute_vote follow the IDL order and use the lock PDA of (vote, voter)", async () => {
    const { coin, read } = await fixture();
    const vote = await pda.coins.vote(coin, 0n);
    const cast = await actions.coins.castVoteIx(read, { voter: createNoopSigner(W), coin, vote, option: 0, amount: 5n });
    const n = names("cast_vote"); const k = keys(cast);
    expect(k.length).toBe(n.length);
    expect(k[n.indexOf("lock")]).toBe(await pda.coins.lock(vote, W));
    expect(k[n.indexOf("voter_token")]).toBe(await pda.ata(W, BASE, TOKEN_2022_PROGRAM));
    const un = await actions.coins.unlockVoteIx(read, { voter: createNoopSigner(W), coin, vote });
    expect(keys(un).length).toBe(names("unlock").length);
    const ex = await actions.coins.executeVoteIx(read, { coin, vote });
    const en = names("execute_vote");
    expect(keys(ex).length).toBe(en.length);
    expect(keys(ex)[en.indexOf("vote")]).toBe(vote);
    expect(keys(ex)[en.indexOf("base_mint")]).toBe(BASE);
  });
});

describe("creator fund builders", () => {
  it("create_fund: fund PDA is [fund, coin, next_fund], vault is its fund_vault, the Real quote mint uses the classic token program", async () => {
    const { coin, read } = await fixture();
    const { ix, fund, id } = await actions.coins.createFundIx(read, { creator: createNoopSigner(CREATOR), coin, goal: 10n, deadline: 99n, milestonesBps: [10_000], titleHash: new Uint8Array(32) });
    expect(id).toBe(2n);
    const k = keys(ix); const n = names("create_fund");
    expect(k.length).toBe(n.length);
    expect(k[n.indexOf("fund")]).toBe(fund);
    expect(k[n.indexOf("vault")]).toBe(await pda.coins.fundVault(fund));
    expect(k[n.indexOf("quote_token_program")]).toBe(TOKEN_PROGRAM);
  });
  it("contribute / release_milestone / refund follow the IDL order", async () => {
    const { coin, read } = await fixture();
    const fund = await pda.coins.fund(coin, 0n); const vote = await pda.coins.vote(coin, 0n);
    const c = await actions.coins.contributeIx(read, { backer: createNoopSigner(W), fund, quoteMint: NATIVE_MINT, amount: 7n });
    const n = names("contribute"); const k = keys(c);
    expect(k.length).toBe(n.length);
    expect(k[n.indexOf("contribution")]).toBe(await pda.coins.contribution(fund, W));
    expect(k[n.indexOf("source")]).toBe(await pda.ata(W, NATIVE_MINT));
    const r = await actions.coins.releaseMilestoneIx(read, { fund, vote, creator: CREATOR, quoteMint: NATIVE_MINT });
    expect(keys(r).length).toBe(names("release_milestone").length);
    expect(keys(r)[names("release_milestone").indexOf("creator_token")]).toBe(await pda.ata(CREATOR, NATIVE_MINT));
    const rf = await actions.coins.refundFundIxs(read, { backer: createNoopSigner(W), fund, quoteMint: NATIVE_MINT });
    expect(rf.length).toBe(2);
    expect(keys(rf[1]!).length).toBe(names("refund").length);
  });
  it("claim_partner_surplus / claim_migration_fee / holder_base_spend / fund_spend follow the IDL order", async () => {
    const { coin, holderFund, read } = await fixture();
    for (const [name, make] of [["claim_partner_surplus", actions.coins.claimPartnerSurplusIx], ["claim_migration_fee", actions.coins.claimMigrationFeeIx]] as const) {
      const ix = await make(read, coin); const n = names(name); const k = keys(ix);
      expect(k.length).toBe(n.length);
      expect(k[n.indexOf("holder_fund")]).toBe(holderFund);
      expect(k[n.indexOf("quote_vault")]).toBe(await pda.dbc.quoteVault(NATIVE_MINT, POOL));
      expect(k[n.indexOf("pool")]).toBe(POOL);
    }
    const vote = await pda.coins.vote(coin, 0n);
    const hb = await actions.coins.holderBaseSpendIx(read, { coin, vote, destination: W, payer: createNoopSigner(W) });
    expect(keys(hb).length).toBe(names("holder_base_spend").length);
    expect(keys(hb)[names("holder_base_spend").indexOf("holder_base")]).toBe(await pda.coins.holderBase(coin));
    const fs = await actions.coins.fundSpendIx(read, { coin, vote, destination: W, payer: createNoopSigner(W) });
    expect(keys(hb)[names("holder_base_spend").indexOf("payee_approval")]).toBe(await pda.coins.payeeApproval(coin, W));
    expect(keys(fs).length).toBe(names("fund_spend").length);
  });
  it("veto_vote stakes into the vote escrow; release_veto, bind_damm_vault and sync_holder_base follow the IDL order (NF-2/7/8)", async () => {
    const { coin, read } = await fixture();
    const vote = await pda.coins.vote(coin, 0n);
    const vt = await actions.coins.vetoVoteIx(read, { vetoer: createNoopSigner(W), coin, vote, amount: 5n });
    const vn = names("veto_vote");
    expect(keys(vt).length).toBe(vn.length);
    expect(keys(vt)[vn.indexOf("stake")]).toBe(await pda.coins.vetoStake(vote, W));
    expect(keys(vt)[vn.indexOf("escrow")]).toBe(await pda.coins.voteEscrow(vote));
    const rv = await actions.coins.releaseVetoIx(read, { vetoer: createNoopSigner(W), coin, vote });
    expect(keys(rv).length).toBe(names("release_veto").length);
    const bd = await actions.coins.bindDammVaultIx({ signer: createNoopSigner(W), coin, baseMint: BASE, dammVault: W });
    expect(keys(bd).length).toBe(names("bind_damm_vault").length);
    const sy = await actions.coins.syncHolderBaseIx({ coin });
    expect(keys(sy)).toEqual([coin, await pda.coins.holderBase(coin)]);
  });
  it("a missing coin is refused with a plain message", async () => {
    const { read } = await fixture();
    await expect(actions.coins.executeVoteIx(read, { coin: W, vote: W })).rejects.toThrow(/coin not found/);
    await expect(actions.coins.claimMigrationFeeIx(read, W)).rejects.toThrow(/coin not found/);
  });
  it("textHash is sha256 of the UTF-8 text", async () => {
    expect(Buffer.from(await actions.coins.textHash("")).toString("hex")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  });
});
