import { describe, expect, it } from "vitest";
import { generateKeyPairSigner } from "@solana/kit";
import { endSessionIxs } from "../src/session";

describe("endSessionIxs sweeps the whole key balance", () => {
  const amountOf = (ix: unknown) => { const d = (ix as { data: Uint8Array }).data; return new DataView(d.buffer, d.byteOffset).getBigUint64(4, true); };
  it("transfers the full leftover (never leaves a rent-failing remainder)", async () => {
    const owner = await generateKeyPairSigner(); const session = await generateKeyPairSigner();
    const ixs = await endSessionIxs({ owner, session, leftoverLamports: 80_000_000n });
    expect(ixs.length).toBe(2);
    expect(amountOf(ixs[1]!)).toBe(80_000_000n);
  });
  it("sweeps even a tiny balance (1 lamport) rather than stranding it", async () => {
    const owner = await generateKeyPairSigner(); const session = await generateKeyPairSigner();
    const ixs = await endSessionIxs({ owner, session, leftoverLamports: 1n });
    expect(amountOf(ixs[1]!)).toBe(1n);
  });
  it("an empty key adds no transfer; revoke:false sweeps only", async () => {
    const owner = await generateKeyPairSigner(); const session = await generateKeyPairSigner();
    expect((await endSessionIxs({ owner, session, leftoverLamports: 0n })).length).toBe(1);
    expect((await endSessionIxs({ owner, session })).length).toBe(1);
    expect((await endSessionIxs({ owner, session, leftoverLamports: 9n, revoke: false })).length).toBe(1);
  });
});
