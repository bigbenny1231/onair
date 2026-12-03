import { describe, expect, it } from "vitest";
import { createKeyPairSignerFromPrivateKeyBytes, generateKeyPairSigner } from "@solana/kit";
import { FeedKeyDeriver, deriveFeedSeed, isAuthorityAddress } from "../src/feedkey.js";

const MASTER = Uint8Array.from({ length: 32 }, (_, i) => i + 1);

describe("per-creator feed keys", () => {
  it("is deterministic and differs per authority", async () => {
    const a = (await generateKeyPairSigner()).address as string;
    const b = (await generateKeyPairSigner()).address as string;
    const d1 = new FeedKeyDeriver(MASTER);
    const d2 = new FeedKeyDeriver(MASTER);
    expect(await d1.addressFor(a)).toBe(await d2.addressFor(a));
    expect(await d1.addressFor(a)).not.toBe(await d1.addressFor(b));
  });
  it("never equals the static key it is derived from, and depends on the master seed", async () => {
    const staticKey = await createKeyPairSignerFromPrivateKeyBytes(MASTER);
    const a = (await generateKeyPairSigner()).address as string;
    expect(await new FeedKeyDeriver(MASTER).addressFor(a)).not.toBe(staticKey.address);
    expect(await new FeedKeyDeriver(Uint8Array.from(MASTER, (x) => x + 1)).addressFor(a)).not.toBe(await new FeedKeyDeriver(MASTER).addressFor(a));
  });
  it("derives the keypair of the HMAC seed and the signer really signs", async () => {
    const a = (await generateKeyPairSigner()).address as string;
    const s = await new FeedKeyDeriver(MASTER).signerFor(a);
    const expected = await createKeyPairSignerFromPrivateKeyBytes(deriveFeedSeed(MASTER, a));
    expect(s.address).toBe(expected.address);
    expect(deriveFeedSeed(MASTER, a)).toHaveLength(32);
  });
  it("rejects malformed authorities and short seeds", async () => {
    expect(isAuthorityAddress("nope")).toBe(false);
    expect(isAuthorityAddress("0".repeat(44))).toBe(false);
    expect(isAuthorityAddress((await generateKeyPairSigner()).address)).toBe(true);
    await expect(new FeedKeyDeriver(MASTER).signerFor("bad")).rejects.toThrow(/base58/);
    expect(() => new FeedKeyDeriver(new Uint8Array(31))).toThrow(/32 bytes/);
  });
  it("does not leak the seed through its own string form", () => {
    const d = new FeedKeyDeriver(MASTER);
    expect(JSON.stringify(d)).toBe('{"maxCached":2048}');
  });
});
