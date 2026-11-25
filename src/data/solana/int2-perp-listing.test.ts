// Final integration: the Studio's perp template lists through the creator path and refuses before any transaction when it cannot.
import { describe, expect, it } from "vitest";
import { checkPerpListing } from "./studioPort";

const ok = { creator: "CreatorPda", isHouse: false };
const i = { wallet: "Me", creatorAccount: "CreatorPda", sym: "SEASON", liquidity: 5_000_000n };

describe("checkPerpListing", () => {
  it("passes for the stream's own creator on a creator stream", () => {
    expect(() => checkPerpListing(ok, i)).not.toThrow();
  });
  it("refuses, before anything is sent, a missing stream, a house channel, another creator's stream, a bad symbol and no liquidity", () => {
    expect(() => checkPerpListing(null, i)).toThrow(/Go live first/);
    expect(() => checkPerpListing({ ...ok, isHouse: true }, i)).toThrow(/house channel.*Nothing was opened/);
    expect(() => checkPerpListing({ ...ok, creator: "Other" }, i)).toThrow(/own creator/);
    expect(() => checkPerpListing(ok, { ...i, sym: "bad sym!" })).toThrow(/1 to 10 letters/);
    expect(() => checkPerpListing(ok, { ...i, sym: "ELEVENLETTER" })).toThrow(/1 to 10 letters/);
    expect(() => checkPerpListing(ok, { ...i, liquidity: 0n })).toThrow(/fund the market itself/);
  });
});
