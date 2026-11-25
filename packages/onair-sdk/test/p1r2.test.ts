/** Round 2, package P1: SDK builders for the new / changed onair_calls accounts (N2 slash accounts, N6 join_ride creator, set_house_params). No validator. */
import { address } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { actions, admin, pda, type Reader } from "../src";

const A = address("7xQeVVnZ8b4Gy9JLmMxnSRpFkV6Nt1Y3k8p2uZcN9Dm1");
const B = address("FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM");
const signer = (a: typeof A) => ({ address: a, signTransactions: async () => [] }) as never;
const keysOf = (ix: { accounts?: readonly { address: string }[] }) => ix.accounts!.map((a) => a.address);
function fakeReader(accounts: Record<string, { owner?: string; [k: string]: unknown }>): Reader {
  const get = async (a: string) => (accounts[a] as never) ?? null;
  return new Proxy({}, { get: (_t, k) => (k === "ownerOf" ? async (a: string) => (accounts[a]?.owner as never) ?? null : get) }) as Reader;
}
const call = address("SysvarRent111111111111111111111111111111111");
const stream = address("SysvarC1ock11111111111111111111111111111111");

describe("N2 settle_call carries the slash accounts of a house call", () => {
  it("a house stream passes the core vault owner, bond vault and dispute pool; a creator stream does not", async () => {
    const house = fakeReader({ [call]: { stream, ride: "11111111111111111111111111111111" }, [stream]: { mode: 0, creator: B, isHouse: true } });
    const k = keysOf(await admin.settleCallIx(house, call));
    expect(k).toContain(await pda.core.bondVault(0));
    expect(k).toContain(await pda.core.disputePool(0));
    expect(k).toContain(await pda.core.vaultAuth());
    const creator = fakeReader({ [call]: { stream, ride: "11111111111111111111111111111111" }, [stream]: { mode: 0, creator: B, isHouse: false } });
    expect(keysOf(await admin.settleCallIx(creator, call))).not.toContain(await pda.core.bondVault(0));
  });
});

describe("N6 join_ride always passes the stream's creator", () => {
  it("between rungs too", async () => {
    const ride = address("SysvarEpochSchedu1e111111111111111111111111");
    const read = fakeReader({ [ride]: { stream, rungCall: "11111111111111111111111111111111", status: 0 }, [stream]: { mode: 0, creator: B, isHouse: true } });
    const k = keysOf(await actions.calls.joinRideIx(read, { owner: A, signer: signer(A), ride, stake: 1_000_000n }));
    expect(k).toContain(B);
    expect(k).toContain(await pda.core.config());
  });
});

describe("N3 / N4 / N8 set_house_params", () => {
  it("is admin-signed over the config and carries the five parameters", async () => {
    const ix = await actions.calls.setHouseParamsIx({ admin: signer(A), houseCallCapBps: 2500, houseWalletCapBps: 500, houseReserveBps: 1000, realWalletCapBps: 2500, revealGraceSecs: 120n });
    expect(keysOf(ix)).toEqual([A, await pda.calls.config()]);
    expect((ix.data as Uint8Array).length).toBe(8 + 2 + 2 + 2 + 2 + 8);
  });
});
