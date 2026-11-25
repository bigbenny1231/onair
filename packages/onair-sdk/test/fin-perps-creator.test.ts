/** fin-chain item 1 (SDK side): the creator-signed perp listing builder and the listability check. */
import { address, createNoopSigner } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { admin, creatorPerpListable, ERROR_COPY, pda } from "../src";
import { getCreateMarketInstructionDataDecoder } from "../src/generated/perps/instructions/createMarket";

const A = address("7xQeVVnZ8b4Gy9JLmMxnSRpFkV6Nt1Y3k8p2uZcN9Dm1");
const B = address("FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM");
const C = address("2nHK1kju6XjphBLbNxpM5XRGFj7p9U8vvNzyZiha1z6k");

describe("createCreatorPerpMarketIx", () => {
  it("is create_market signed by the creator with the standard terms (not house, default borrow fee, creator as keeper)", async () => {
    const creator = createNoopSigner(A);
    const { ix, perpMarket } = await admin.createCreatorPerpMarketIx({ creator, marketLink: B, pmMarket: C, marketAuthority: B, mode: 0, sym: "BOTS", kind: 0, cutTs: 1_800_000_000n });
    expect(perpMarket).toBe(await pda.perps.market(B));
    expect(ix.accounts![0]!.address).toBe(A); // the `admin` slot carries the creator
    const d = getCreateMarketInstructionDataDecoder().decode(ix.data!);
    expect(d.isHouse).toBe(false);
    expect(d.borrowBpsHour).toBe(admin.CREATOR_PERP_BORROW_BPS_HOUR);
    expect(d.keeper).toBe(A);
    expect(d.cutTs).toBe(1_800_000_000n);
  });
});

describe("creatorPerpListable", () => {
  const link = { creator: A, creatorDeposits: 1, lpDeposited: 1_000n, status: 0 };
  it("lists only for the creator, on a creator-funded open market", () => {
    expect(creatorPerpListable(link, A)).toBeUndefined();
    expect(creatorPerpListable(link, B)).toBe("not-creator");
    expect(creatorPerpListable({ ...link, creatorDeposits: 0 }, A)).toBe("not-creator-funded");
    expect(creatorPerpListable({ ...link, lpDeposited: 0n }, A)).toBe("not-creator-funded");
    expect(creatorPerpListable({ ...link, status: 1 }, A)).toBe("not-open");
  });
  it("the three new program errors have plain copy", () => {
    for (const k of ["CreatorNotFunded", "CreatorPerpTerms", "MarketNotOpen"]) expect(ERROR_COPY[k]).toBeTruthy();
  });
});
