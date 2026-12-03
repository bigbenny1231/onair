import { describe, expect, it } from "vitest";
import { address, generateKeyPairSigner, getAddressEncoder } from "@solana/kit";
import { SolanaChainAdapter } from "../src/chain/solana.js";
import { CREATOR_DISCRIMINATOR } from "../src/chain/codec.js";
import { FeedKeyDeriver } from "../src/feedkey.js";
import { createProofServer } from "../src/server.js";
import { StudioSessions } from "../src/studio.js";
import { rtmpIngress } from "../src/studio.js";
import type { AddressInfo } from "node:net";

const MASTER = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);
const enc = getAddressEncoder();

function creatorAccount(authority: string, feedKey: string) {
  const d = new Uint8Array(8 + 64 + 40);
  d.set(CREATOR_DISCRIMINATOR, 0);
  d.set(enc.encode(address(authority)), 8);
  d.set(enc.encode(address(feedKey)), 40);
  return d;
}
function adapterWith(data: Uint8Array | null, over: Partial<ConstructorParameters<typeof SolanaChainAdapter>[0]>) {
  const a = new SolanaChainAdapter({ rpcUrl: "http://127.0.0.1:1", ...over } as ConstructorParameters<typeof SolanaChainAdapter>[0]);
  (a as unknown as { rpc: unknown }).rpc = {
    getAccountInfo: () => ({ send: async () => ({ value: data ? { data: [Buffer.from(data).toString("base64"), "base64"], executable: false, lamports: 1n, owner: "11111111111111111111111111111111", space: BigInt(data.length) } : null }) }),
  };
  return a;
}

describe("feedSignerFor with derived keys", () => {
  it("uses a static key when the creator holds one, the derived key when it holds that, and refuses anything else", async () => {
    const staticKey = await generateKeyPairSigner();
    const auth = (await generateKeyPairSigner()).address as string;
    const deriver = new FeedKeyDeriver(MASTER);
    const derived = await deriver.signerFor(auth);
    const creator = (await generateKeyPairSigner()).address as string;

    expect((await adapterWith(creatorAccount(auth, staticKey.address), { feedSigners: [staticKey], feedDeriver: deriver }).feedSignerFor(creator)).address).toBe(staticKey.address);
    expect((await adapterWith(creatorAccount(auth, derived.address), { feedSigners: [staticKey], feedDeriver: deriver }).feedSignerFor(creator)).address).toBe(derived.address);
    // derived for a different authority is not accepted
    const other = (await generateKeyPairSigner()).address as string;
    await expect(adapterWith(creatorAccount(other, derived.address), { feedSigners: [staticKey], feedDeriver: deriver }).feedSignerFor(creator)).rejects.toThrow(/does not hold/);
    // without a deriver the derived key is unknown
    await expect(adapterWith(creatorAccount(auth, derived.address), { feedSigners: [staticKey] }).feedSignerFor(creator)).rejects.toThrow(/does not hold/);
  });
});

describe("GET /studio/config?authority=", () => {
  it("returns the derived key first and the static keys after; without the param it is unchanged", async () => {
    const deriver = new FeedKeyDeriver(MASTER);
    const sessions = new StudioSessions({
      worker: {} as never, ingress: rtmpIngress({ listenUrl: "rtmp://127.0.0.1:{port}/live/{streamKey}", publicUrl: "rtmp://x:{port}/live", portBase: 40000, ports: 1 }),
      feedKeys: ["StaticKey1111111111111111111111111111111111"], feedDeriver: deriver, coreProgram: address("7bGjfPuWL5GWKnGEDg4e25b1NZ4SgoPcZZCNXrCbSr79"),
    });
    const server = createProofServer({} as never, {} as never, "tok-123456", undefined, { studio: sessions });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const who = (await generateKeyPairSigner()).address as string;
      const withParam = await (await fetch(`${base}/studio/config?authority=${who}`)).json() as { feedKeys: string[] };
      expect(withParam.feedKeys).toEqual([await deriver.addressFor(who), "StaticKey1111111111111111111111111111111111"]);
      expect(await (await fetch(`${base}/studio/config`)).json()).toMatchObject({ feedKeys: ["StaticKey1111111111111111111111111111111111"] });
      expect((await fetch(`${base}/studio/config?authority=not-an-address`)).status).toBe(400);
    } finally { server.close(); }
  });
});
