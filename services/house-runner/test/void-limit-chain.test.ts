// The Solana adapter's open_call failure: the chain's error is kept for the channel (decoded to HouseVoidRate), and the lanes report idle.
import { describe, expect, it } from "vitest";
import { generateKeyPairSigner } from "@solana/kit";
import { signerFromSeed, sha256, utf8ToBytes } from "@onair/house-sim";
import { IDLS } from "../src/chain/idls.ts";
import { base58Encode } from "../src/chain/idl-codec.ts";
import { SolanaHouseChain } from "../src/solana-chain.ts";
import { chainErrorName } from "../src/rpc-stats.ts";

const feed = signerFromSeed(sha256(utf8ToBytes("void-limit feed")));
const feedAddr = base58Encode(feed.publicKey);
const args = { channel: "botball" as const, windowId: 1, questionId: 101, question: "q", secretHash: "00", openAtMs: 1, lockAtMs: 2, secret: new Uint8Array(32).fill(7) };

describe("solana adapter: a refused open_call keeps the chain's error", () => {
  it("records the decoded refusal for the channel and leaves no lane work pending", async () => {
    const keeper = await generateKeyPairSigner();
    const authority = (await generateKeyPairSigner()).address;
    const stream = (await generateKeyPairSigner()).address;
    const chain = new SolanaHouseChain({ rpcUrl: "http://127.0.0.1:1", keeper, feed, houseAuthority: authority, streams: { botball: stream } as never, log: () => undefined, pollMs: 1 });
    const creator = await (chain as any).client.pdas.core.creator(authority);
    const c: any = chain.client;
    c.fetchRaw = async () => null;
    c.now = async () => 1_000;
    c.account = async (_p: string, _addr: string, name?: string) => {
      if (name === "Creator") return { feed_key: feedAddr, is_house: true };
      if (name === "Stream") return { creator, mode: 0, is_house: true, next_call: 1n, void_bits: 0b111, last_void_at: 1_764_000_010n };
      return null;
    };
    const program = IDLS.onair_calls.address;
    c.send = async () => {
      throw new Error(`Solana error #-32002; Transaction simulation failed. Program ${program} failed: custom program error: 0x17a2`);
    };
    (chain as any).checkBond = async () => [];
    (chain as any).ixs = new Proxy((chain as any).ixs, { get: (t, k) => (k === "openCall" || k === "commitQuestions" ? async () => ({ kind: String(k) }) : t[k]) });

    expect(await chain.openCall(args)).toBeUndefined();
    expect(chain.callFor("botball", 1)).toBeUndefined();
    const err = chain.openError("botball", 1);
    expect(err).toMatch(/custom program error: 0x17a2/);
    expect(chainErrorName(err!)).toBe("HouseVoidRate");
    expect(chain.openError("botball", 2)).toBeUndefined();
    expect(await chain.voidRecord("botball")).toEqual({ voidBits: 0b111, lastVoidAt: 1_764_000_010 });
    expect(chain.queuesIdle()).toBe(true);
  });
});
