import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { AccountRole, address, getAddressEncoder } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { PermanentChainError, type ChainAdapter, type CommitFramesArgs } from "../src/chain/adapter.js";
import {
  COMMIT_FRAMES_DISCRIMINATOR,
  CREATOR_DISCRIMINATOR,
  creatorFeedKey,
  FRAME_ROOT_DISCRIMINATOR,
  FRAME_ROOT_SIZE,
  framesPda,
  HandCodec,
  SYSTEM_PROGRAM_ID,
} from "../src/chain/codec.js";
import { LoggingChainAdapter } from "../src/chain/logging.js";
import { backoffMs, DEFAULT_RETRY, postWithRetry } from "../src/poster.js";
import { subject } from "./helpers.js";

const root = "ab".repeat(32);

describe("commit_frames hand codec", () => {
  it("uses Anchor's discriminators", () => {
    const d = (s: string) => createHash("sha256").update(s).digest().subarray(0, 8).toString("hex");
    expect(Buffer.from(COMMIT_FRAMES_DISCRIMINATOR).toString("hex")).toBe(d("global:commit_frames"));
    expect(Buffer.from(FRAME_ROOT_DISCRIMINATOR).toString("hex")).toBe(d("account:FrameRoot"));
    expect(Buffer.from(CREATOR_DISCRIMINATOR).toString("hex")).toBe(d("account:Creator"));
  });

  it("encodes Borsh args in order: subject, root, frame_count u32, first_ts i64, last_ts i64", async () => {
    const s = await subject("codec");
    const data = Buffer.from(HandCodec.instructionData({ subject: s, root, frameCount: 21, firstTs: 1_795_521_600, lastTs: -5 + 1_795_521_645 }));
    expect(data.length).toBe(92);
    expect(data.subarray(8, 40).equals(Buffer.from(getAddressEncoder().encode(address(s))))).toBe(true);
    expect(data.subarray(40, 72).toString("hex")).toBe(root);
    expect(data.readUInt32LE(72)).toBe(21);
    expect(data.readBigInt64LE(76)).toBe(1_795_521_600n);
    expect(data.readBigInt64LE(84)).toBe(1_795_521_640n);
  });

  it("refuses what the program would refuse", async () => {
    const s = await subject("codec-bad");
    const ok: CommitFramesArgs = { subject: s, root, frameCount: 1, firstTs: 10, lastTs: 10 };
    expect(() => HandCodec.instructionData({ ...ok, frameCount: 0 })).toThrow(PermanentChainError);
    expect(() => HandCodec.instructionData({ ...ok, lastTs: 9 })).toThrow(/lastTs/);
    expect(() => HandCodec.instructionData({ ...ok, root: "zz" })).toThrow(/root/);
    expect(() => HandCodec.instructionData({ ...ok, frameCount: 2 ** 32 })).toThrow(/u32/);
  });

  it("lists the CommitFrames accounts in Rust order with the right roles", async () => {
    const [payer, feed, creator, frames, verdict] = await Promise.all(["p", "f", "c", "x", "v"].map(subject));
    const metas = HandCodec.accountMetas({ payer: address(payer!), feed: address(feed!), creator: address(creator!), frames: address(frames!), verdict: address(verdict!) });
    expect(metas.map((m) => m.role)).toEqual([AccountRole.WRITABLE_SIGNER, AccountRole.READONLY_SIGNER, AccountRole.READONLY, AccountRole.WRITABLE, AccountRole.READONLY, AccountRole.READONLY]);
    expect(metas[4]!.address).toBe(address(verdict!));
    expect(metas[5]!.address).toBe(SYSTEM_PROGRAM_ID);
  });

  it("decodes a FrameRoot and a Creator's feed key", async () => {
    const [s, c, feed, auth] = await Promise.all(["s", "c", "feed", "auth"].map(subject));
    const enc = getAddressEncoder();
    const buf = Buffer.alloc(FRAME_ROOT_SIZE);
    buf.set(FRAME_ROOT_DISCRIMINATOR, 0);
    buf.set(enc.encode(address(s!)), 8);
    buf.set(enc.encode(address(c!)), 40);
    buf.write(root, 72, "hex");
    buf.writeUInt32LE(21, 104);
    buf.writeBigInt64LE(100n, 108);
    buf.writeBigInt64LE(140n, 116);
    buf.writeBigInt64LE(141n, 124);
    buf[132] = 254;
    buf.writeUInt16LE(3, 133);
    expect(HandCodec.decodeFrameRoot(buf)).toEqual({ subject: s, creator: c, root, frameCount: 21, firstTs: 100n, lastTs: 140n, committedAt: 141n, bump: 254, revision: 3 });
    expect(() => HandCodec.decodeFrameRoot(new Uint8Array(FRAME_ROOT_SIZE))).toThrow(/not a FrameRoot/);
    const cr = Buffer.alloc(8 + 64 + 60);
    cr.set(CREATOR_DISCRIMINATOR, 0);
    cr.set(enc.encode(address(auth!)), 8);
    cr.set(enc.encode(address(feed!)), 40);
    expect(creatorFeedKey(cr)).toBe(feed);
  });

  it("derives the FrameRoot PDA from [b\"frames\", creator, subject]", async () => {
    // Same value the Rust helper p::frames derives (checked in frame_merkle.rs through the vectors).
    const v = (await import("../test/vectors/frame_merkle.json", { with: { type: "json" } })).default as { commitFrames: { creator: string; args: { subject: string }; framesPda: string } };
    expect(await framesPda(v.commitFrames.creator, v.commitFrames.args.subject)).toBe(v.commitFrames.framesPda);
  });
});

describe("logging chain adapter", () => {
  it("posts once, answers 'already' for the same root, refuses a different root", async () => {
    const chain = new LoggingChainAdapter();
    const s = await subject("log");
    const args = { subject: s, root, frameCount: 3, firstTs: 1, lastTs: 5 };
    expect((await chain.commitFrames(args)).status).toBe("posted");
    expect((await chain.commitFrames(args)).status).toBe("already");
    await expect(chain.commitFrames({ ...args, root: "cd".repeat(32) })).rejects.toBeInstanceOf(PermanentChainError);
  });
});

describe("postWithRetry", () => {
  const args = { subject: "11111111111111111111111111111112", root, frameCount: 1, firstTs: 1, lastTs: 1 };
  const noSleep = { sleep: async () => {} };

  it("retries transient failures then succeeds", async () => {
    let n = 0;
    const chain: ChainAdapter = { kind: "flaky", commitFrames: async () => (++n < 3 ? Promise.reject(new Error("rpc down")) : { status: "posted", signature: "sig" }) };
    const out = await postWithRetry(chain, args, noSleep);
    expect(out).toMatchObject({ ok: true, attempts: 3, result: { status: "posted" } });
  });

  it("stops at once on a permanent error", async () => {
    let n = 0;
    const chain: ChainAdapter = { kind: "x", commitFrames: async () => { n++; throw new PermanentChainError("different root"); } };
    const out = await postWithRetry(chain, args, noSleep);
    expect(out).toMatchObject({ ok: false, attempts: 1, permanent: true });
    expect(n).toBe(1);
  });

  it("gives up after maxAttempts", async () => {
    const chain: ChainAdapter = { kind: "x", commitFrames: async () => { throw new Error("timeout"); } };
    const out = await postWithRetry(chain, args, { ...noSleep, policy: { ...DEFAULT_RETRY, maxAttempts: 4 } });
    expect(out).toMatchObject({ ok: false, attempts: 4, error: "timeout" });
  });

  it("backs off exponentially with a cap and bounded jitter", () => {
    const p = { maxAttempts: 10, baseMs: 500, maxMs: 30_000, jitter: 0.2 };
    expect(backoffMs(1, p, () => 1)).toBe(500);
    expect(backoffMs(2, p, () => 1)).toBe(1000);
    expect(backoffMs(4, p, () => 1)).toBe(4000);
    expect(backoffMs(20, p, () => 1)).toBe(30_000);
    expect(backoffMs(2, p, () => 0)).toBe(800);
  });
});

describe("hand codec vs the Anchor IDL (idls/onair_proof.json, once it lands on this branch)", () => {
  const idlPath = new URL("../../../idls/onair_proof.json", import.meta.url);
  const has = existsSync(idlPath);
  it.skipIf(!has)("discriminators, account order and flags, and arg order and types match", () => {
    const idl = JSON.parse(readFileSync(idlPath, "utf8"));
    const ix = idl.instructions.find((i: { name: string }) => i.name === "commit_frames");
    expect(Buffer.from(ix.discriminator).equals(Buffer.from(COMMIT_FRAMES_DISCRIMINATOR))).toBe(true);
    expect(ix.accounts.map((a: { name: string; writable?: boolean; signer?: boolean }) => [a.name, !!a.writable, !!a.signer])).toEqual([
      ["payer", true, true],
      ["feed", false, true],
      ["creator", false, false],
      ["frames", true, false],
      ["verdict", false, false],
      ["system_program", false, false],
    ]);
    expect(ix.args).toEqual([
      { name: "subject", type: "pubkey" },
      { name: "root", type: { array: ["u8", 32] } },
      { name: "frame_count", type: "u32" },
      { name: "first_ts", type: "i64" },
      { name: "last_ts", type: "i64" },
    ]);
    const acc = idl.accounts.find((a: { name: string }) => a.name === "FrameRoot");
    expect(Buffer.from(acc.discriminator).equals(Buffer.from(FRAME_ROOT_DISCRIMINATOR))).toBe(true);
  });
});
