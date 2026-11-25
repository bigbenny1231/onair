/** Zero-residual round, P2: the builders for close_with_limit (P2-03), the creator-signed funded market (P2-09) and the skew fee (P2-08). */
import { address, createNoopSigner, type Instruction } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { actions, admin, DEFAULT_EXIT_HAIRCUT_BPS, MAX_CREATOR_SEED, MIN_SEED, PROGRAM_IDS, pda, skewFee, type Reader } from "../src";

const A = address("7xQeVVnZ8b4Gy9JLmMxnSRpFkV6Nt1Y3k8p2uZcN9Dm1");
const B = address("FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM");
function fakeReader(accounts: Record<string, Record<string, unknown>>): Reader {
  const get = async (a: string) => (accounts[a] as never) ?? null;
  return new Proxy({}, { get: (_t, k) => (k === "ownerOf" ? async (a: string) => (accounts[a]?.owner as never) ?? null : get) }) as Reader;
}
const keysOf = (ix: Instruction) => (ix.accounts ?? []).map((a) => a.address as string);

describe("P2-03 closePerpIx with a payout floor", () => {
  it("uses close_with_limit when minPayout is given and plain close otherwise", async () => {
    const market = await pda.perps.market(A);
    const position = await pda.perps.position(market, B, 0n);
    const read = fakeReader({ [position]: { market, owner: B }, [market]: { mint: A, escrow: A, mode: 1, pmMarket: A } });
    const plain = (await actions.trade.closePerpIx(read, { owner: createNoopSigner(B), position })).at(-1)!;
    const limited = (await actions.trade.closePerpIx(read, { owner: createNoopSigner(B), position, minPayout: 12_345n })).at(-1)!;
    expect(plain.programAddress).toBe(PROGRAM_IDS.perps);
    expect(limited.programAddress).toBe(PROGRAM_IDS.perps);
    expect(keysOf(limited)).toEqual(keysOf(plain));
    // the limited instruction carries 8 more bytes (min_payout) and a different discriminator
    expect(limited.data!.length).toBe(plain.data!.length + 8);
    expect(Array.from(limited.data!.slice(0, 8))).not.toEqual(Array.from(plain.data!.slice(0, 8)));
    expect(new DataView(limited.data!.buffer, limited.data!.byteOffset).getBigUint64(8, true)).toBe(12_345n);
  });
});

describe("P2-09 / P2-08 creator-funded market", () => {
  it("createFundedMarketIxs needs no admin: the creator signs both instructions", async () => {
    const creator = createNoopSigner(B);
    const ixs = await admin.createFundedMarketIxs({ creator, marketId: 7n, endTs: 2_000_000_000n, name: "x", initialPriceBps: 5000, kind: 0, mode: 0, stream: A, segment: 1, amount: 1_000_000n });
    expect(ixs).toHaveLength(2);
    const dep = ixs[1]!;
    expect(dep.accounts![0]!.address).toBe(B);
    expect(dep.accounts![0]!.role).toBeGreaterThanOrEqual(2); // signer
  });
  it("constants and the skew fee mirror the program", () => {
    expect(MIN_SEED[0]).toBe(1_000_000n);
    expect(MAX_CREATOR_SEED[0]).toBe(10_000_000_000n);
    expect(DEFAULT_EXIT_HAIRCUT_BPS).toBe(1_000);
    expect(skewFee(1_000_000_000n, 5000)).toBe(0n);
    expect(skewFee(1_000_000_000n, 5500)).toBe(7_000_000n);
    expect(skewFee(1_000_000_000n, 4500)).toBe(7_000_000n);
  });
});
