/** Zero-residual round, package P1: SDK pieces for the new / changed onair_calls, onair_proof and ER instructions. No validator. */
import { sha256 } from "@noble/hashes/sha2.js";
import { AccountRole, address, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { actions, admin, pda, PROGRAM_IDS, settle, type Reader } from "../src";
import * as er from "../src/actions/er";

const A = address("7xQeVVnZ8b4Gy9JLmMxnSRpFkV6Nt1Y3k8p2uZcN9Dm1");
const B = address("FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM");
const ae = getAddressEncoder();
const signer = (a: typeof A) => ({ address: a, signTransactions: async () => [] }) as never;
const keysOf = (ix: { accounts?: readonly { address: string }[] }) => ix.accounts!.map((a) => a.address);
function fakeReader(accounts: Record<string, { owner?: string; [k: string]: unknown }>): Reader {
  const get = async (a: string) => (accounts[a] as never) ?? null;
  return new Proxy({}, { get: (_t, k) => (k === "ownerOf" ? async (a: string) => (accounts[a]?.owner as never) ?? null : get) }) as Reader;
}

describe("P1-01 / P1-09 pool and floor PDAs", () => {
  it("the Real pool has its own registry, resolver and stake vault; mode picks the pool", async () => {
    const seed = async (s: Parameters<typeof getProgramDerivedAddress>[0]["seeds"]) => (await getProgramDerivedAddress({ programAddress: PROGRAM_IDS.proof, seeds: s }))[0];
    expect(await pda.proof.registryReal()).toBe(await seed(["resolvers_real"]));
    expect(await pda.proof.resolverReal(A)).toBe(await seed(["resolver_real", ae.encode(A)]));
    expect(await pda.proof.stakeVaultReal()).toBe(await seed(["stake_vault_real"]));
    expect(await pda.proof.registryOf(0)).toBe(await pda.proof.registry());
    expect(await pda.proof.registryOf(1)).toBe(await pda.proof.registryReal());
    expect(await pda.proof.resolverOf(1, A)).not.toBe(await pda.proof.resolverOf(0, A));
  });
  it("the dispute floor is 16 shards chosen by the subject's first byte", async () => {
    const floors = await pda.proof.floors();
    expect(new Set(floors).size).toBe(16);
    const idx = pda.floorIndex(A);
    expect(idx).toBe(ae.encode(A)[0] % 16);
    expect(await pda.proof.floorFor(A)).toBe(floors[idx]);
  });
  it("unstake_resolver carries all 16 shards after its accounts", async () => {
    const ix = await actions.proof.unstakeResolverIx(signer(A), 1);
    const keys = keysOf(ix);
    expect(keys.slice(-16)).toEqual(await pda.proof.floors());
    expect(ix.accounts!.slice(-16).every((m) => m.role === AccountRole.READONLY)).toBe(true);
    expect(keys).toContain(await pda.proof.stakeVaultReal());
  });
});

describe("P1-14 settle message", () => {
  it("is 155 bytes and ends with the 32-byte cluster tag", () => {
    const tag = new Uint8Array(32).fill(9);
    const m = settle.settleMessage({ grade: 0, mode: 0, subject: A, outcome: 1, evidenceRoot: new Uint8Array(32), drandRound: 0n, clusterTag: tag });
    expect(m.length).toBe(155);
    expect(Array.from(m.slice(123))).toEqual(Array.from(tag));
    expect(() => settle.settleMessage({ grade: 0, mode: 0, subject: A, outcome: 1, evidenceRoot: new Uint8Array(32), drandRound: 0n, clusterTag: new Uint8Array(31) })).toThrow(/32 bytes/);
  });
});

describe("P1-03 / P1-16 stream and house accounts", () => {
  it("create_stream carries the label", async () => {
    const { ix } = await admin.createStreamIx({ authority: signer(A), id: 1n, mode: 0, label: "pixelmarrow-lichess" });
    const tail = Array.from((ix.data as Uint8Array).slice(-19));
    expect(new TextDecoder().decode(Uint8Array.from(tail))).toBe("pixelmarrow-lichess");
  });
  it("house calls pass the onair_core exposure accounts (open, settle)", async () => {
    const stream = await pda.calls.stream(A, 1n);
    const read = fakeReader({ [stream]: { mode: 0, nextCall: 0n, isHouse: true, creator: B, activeRide: A } });
    const { ix } = await admin.openCallIx(read, { signer: signer(A), stream, questionHash: new Uint8Array(32) });
    expect(keysOf(ix)).toContain(PROGRAM_IDS.core);
    expect(keysOf(ix)).toContain(await pda.calls.callerAuth());
  });
});

describe("P1-04 / P1-05 / P1-11 new calls and proof builders", () => {
  const call = address("SysvarRent111111111111111111111111111111111");
  const stream = address("SysvarC1ock11111111111111111111111111111111");
  const rd = () => fakeReader({ [call]: { stream, ride: A }, [stream]: { mode: 0, creator: B, isHouse: true } });
  it("penalize_house_void slashes through core: bond vault and dispute pool", async () => {
    const keys = keysOf(await actions.calls.penalizeHouseVoidIx(rd(), call));
    expect(keys).toContain(await pda.core.bondVault(0));
    expect(keys).toContain(await pda.core.disputePool(0));
    expect(keys).toContain(B);
  });
  it("claim_void_penalty and the sweep use the position / dispute accounts", async () => {
    const k = keysOf(await actions.calls.claimVoidPenaltyIx(rd(), { call, owner: A }));
    expect(k).toContain(await pda.calls.position(call, A));
    const verdict = await pda.proof.verdict(B, call);
    const sweep = await actions.calls.sweepDisputeRemainderIx(rd(), call);
    expect(keysOf(sweep)).toContain(verdict);
  });
  it("close_panel / close_dispute / close_verdict take the payer recorded on the account", async () => {
    const verdict = await pda.proof.verdict(B, call);
    const panel = await pda.proof.panel(verdict, 1);
    const read = fakeReader({ [panel]: { rentPayer: A }, [await pda.proof.dispute(verdict)]: { disputer: B }, [verdict]: { rentPayer: B, subject: call } });
    expect(keysOf(await actions.proof.closePanelIx(read, { verdict, kind: 1 }))).toEqual([panel, A, verdict]);
    expect(keysOf(await actions.proof.closeDisputeIx(read, verdict))[1]).toBe(B);
    expect(keysOf(await actions.proof.closeVerdictIx(read, verdict)).slice(0, 3)).toEqual([verdict, B, call]);
  });
});

describe("P1-13 ER builders", () => {
  it("discriminators are sha256('global:<name>')[..8]", () => {
    const d = (n: string) => Array.from(sha256(new TextEncoder().encode(`global:${n}`)).slice(0, 8));
    expect(Array.from(er.ER_DISCRIMINATORS.delegateState)).toEqual(d("delegate_state"));
    expect(Array.from(er.ER_DISCRIMINATORS.commitState)).toEqual(d("commit_state"));
    expect(Array.from(er.ER_DISCRIMINATORS.undelegateState)).toEqual(d("undelegate_state"));
    expect(Array.from(er.ER_DISCRIMINATORS.undelegateStaleCall)).toEqual(d("undelegate_stale_call"));
  });
  it("delegate_state lays out signer, config, stream, pda, buffer, record, metadata, session, programs", async () => {
    const stream = await pda.calls.stream(A, 1n);
    const call = await pda.calls.call(stream, 0n);
    const ix = await er.delegateStateIx({ signer: signer(A), stream, pda: call, kind: er.DELEGATE_KIND.CALL });
    const k = keysOf(ix);
    expect(k[0]).toBe(A);
    expect(k.slice(1, 4)).toEqual([await pda.calls.config(), stream, call]);
    expect(k[4]).toBe(await pda.pda(PROGRAM_IDS.calls, ["buffer", call]));
    expect(k[5]).toBe(await pda.pda(er.DELEGATION_PROGRAM, ["delegation", call]));
    expect(k[6]).toBe(await pda.pda(er.DELEGATION_PROGRAM, ["delegation-metadata", call]));
    expect(k[7]).toBe(PROGRAM_IDS.calls); // no session
    expect(k.slice(8)).toEqual([PROGRAM_IDS.calls, er.DELEGATION_PROGRAM, "11111111111111111111111111111111"]);
    expect(Array.from(ix.data!)).toEqual([...er.ER_DISCRIMINATORS.delegateState, 1]);
    const withSession = await er.delegateStateIx({ signer: signer(A), stream, pda: call, kind: er.DELEGATE_KIND.POSITION, session: B });
    expect(keysOf(withSession)[7]).toBe(B);
  });
  it("undelegate_stale_call: signer, call, magic program, magic context", async () => {
    const ix = await er.undelegateStaleCallIx({ signer: signer(A), call: B });
    expect(keysOf(ix)).toEqual([A, B, er.MAGIC_PROGRAM, er.MAGIC_CONTEXT]);
    expect(ix.accounts![3]!.role).toBe(AccountRole.WRITABLE);
  });
});
