import { describe, expect, it } from "vitest";
import { getAddressDecoder } from "@solana/kit";
import { CALL_DISCRIMINATOR, decodeCall, decodeStream, STREAM_DISCRIMINATOR } from "../src/chain/calls.js";

const A = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));

describe("account layouts (offsets of packages/onair-sdk generated call.ts / stream.ts)", () => {
  it("decodes a Call", () => {
    const b = Buffer.alloc(292);
    b.set(CALL_DISCRIMINATOR, 0); b.fill(1, 8, 40);
    b.writeBigInt64LE(1111n, 81); b.writeBigInt64LE(2222n, 89); b.writeBigInt64LE(3333n, 97); b.writeBigInt64LE(4444n, 105); b[242] = 2;
    expect(decodeCall(b)).toEqual({ stream: A(1), openedAt: 1111, lockAt: 2222, watchStartsAt: 3333, watchEndsAt: 4444, outcome: 2 });
    expect(() => decodeCall(Buffer.alloc(292))).toThrow();
  });
  it("decodes a Stream", () => {
    const b = Buffer.alloc(229);
    b.set(STREAM_DISCRIMINATOR, 0); b.fill(3, 8, 40); b.fill(4, 40, 72); b.fill(5, 72, 104); b[112] = 1; b[113] = 1;
    expect(decodeStream(b)).toEqual({ authority: A(3), creator: A(4), operator: A(5), mode: 1, isHouse: true });
  });
});
