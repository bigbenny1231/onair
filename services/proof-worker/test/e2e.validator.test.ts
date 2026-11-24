/**
 * End to end against a real solana-test-validator (Agave 3.1.10 in the pinned Docker image) with
 * onair_core.so and onair_proof.so loaded. Run with `npm run test:e2e` after building both:
 *   scripts/chain/docker.sh './scripts/chain/build.sh onair_core onair_proof'
 * A registered Creator (feed key = the worker's test key) and a funded payer are preloaded with
 * --account, so commit_frames runs exactly as on devnet. Keys are generated in memory per run.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { address, createSolanaRpc, generateKeyPairSigner, getAddressEncoder, type KeyPairSigner } from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PermanentChainError } from "../src/chain/adapter.js";
import { CREATOR_DISCRIMINATOR, creatorPda, ONAIR_CORE_PROGRAM_ID, ONAIR_PROOF_PROGRAM_ID } from "../src/chain/codec.js";
import { SolanaChainAdapter } from "../src/chain/solana.js";
import { loadConfig } from "../src/config.js";
import { sourceFactory } from "../src/main.js";
import { merkleRoot, fromHex, toHex } from "../src/merkle.js";
import { CallStore, LocalDiskBlobStore } from "../src/store.js";
import { ProofWorker } from "../src/worker.js";
import { subject, testVideo, tmp, until } from "./helpers.js";

const ENABLED = process.env.PROOF_WORKER_E2E === "1";
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const WORK = join(REPO, "target", "proof-worker-e2e");
const NAME = `onair-pw-e2e-${process.pid}`;
const RPC_PORT = 18899;
const RPC = `http://127.0.0.1:${RPC_PORT}`;
const SOL = 1_000_000_000n;

function creatorData(authority: string, feed: string): Buffer {
  const enc = getAddressEncoder();
  const b = Buffer.alloc(8 + 32 + 32 + 1 + 16 * 3 + 4 + 1 + 8 + 2);
  b.set(CREATOR_DISCRIMINATOR, 0);
  b.set(enc.encode(address(authority)), 8);
  b.set(enc.encode(address(feed)), 40);
  b[b.length - 11] = 255; // bump (then last_exposure_at i64 = 0, disputes_open u16 = 0)
  return b;
}

function accountFile(name: string, pubkey: string, lamports: bigint, owner: string, data: Buffer) {
  const path = join(WORK, `${name}.json`);
  writeFileSync(
    path,
    JSON.stringify({
      pubkey,
      account: { lamports: Number(lamports), data: [data.toString("base64"), "base64"], owner, executable: false, rentEpoch: 0, space: data.length },
    }),
  );
  return `target/proof-worker-e2e/${name}.json`;
}

describe.skipIf(!ENABLED)("solana-test-validator: commit_frames through the Solana adapter", () => {
  let feed: KeyPairSigner, payer: KeyPairSigner, stranger: KeyPairSigner;
  let creator: string, foreignCreator: string;
  let chain: SolanaChainAdapter;

  beforeAll(async () => {
    for (const so of ["onair_core.so", "onair_proof.so"]) {
      if (!existsSync(join(REPO, "target/deploy", so))) throw new Error(`build first: target/deploy/${so} missing`);
    }
    mkdirSync(WORK, { recursive: true });
    [feed, payer, stranger] = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner()]);
    const [authA, authB] = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner()]);
    creator = await creatorPda(authA.address);
    foreignCreator = await creatorPda(authB.address);
    const accounts = [
      accountFile("payer", payer.address, 100n * SOL, "11111111111111111111111111111111", Buffer.alloc(0)),
      accountFile("creator", creator, 10_000_000n, ONAIR_CORE_PROGRAM_ID, creatorData(authA.address, feed.address)),
      accountFile("foreign", foreignCreator, 10_000_000n, ONAIR_CORE_PROGRAM_ID, creatorData(authB.address, stranger.address)),
    ];
    const pubkeys = [payer.address, creator, foreignCreator];
    const args = [
      "solana-test-validator", "--reset", "--quiet", "--ledger", `/tmp/${NAME}`,
      "--rpc-port", String(RPC_PORT), "--faucet-port", "19900", "--gossip-port", "18010", "--dynamic-port-range", "18020-18120",
      "--bpf-program", ONAIR_CORE_PROGRAM_ID, "target/deploy/onair_core.so",
      "--bpf-program", ONAIR_PROOF_PROGRAM_ID, "target/deploy/onair_proof.so",
      ...pubkeys.flatMap((k, i) => ["--account", k, accounts[i]!]),
    ];
    // Agave's accounts-db asserts io_uring support, which Docker's default seccomp profile blocks.
    execFileSync("docker", ["run", "-d", "--rm", "--name", NAME, "--security-opt", "seccomp=unconfined", "--network", "host", "-v", `${REPO}:/w`, "-w", "/w", "solanafoundation/anchor:v1.0.2", "bash", "-lc", args.join(" ")]);
    const rpc = createSolanaRpc(RPC);
    await until(async () => {
      try {
        return (await rpc.getHealth().send()) === "ok" && (await rpc.getBlockHeight().send()) > 2n;
      } catch {
        return false;
      }
    }, 120_000, 500);
    chain = new SolanaChainAdapter({ rpcUrl: RPC, feedSigners: [feed], payer, defaultCreator: creator, pollMs: 200 });
  }, 180_000);

  afterAll(() => {
    if (ENABLED) spawnSync("docker", ["rm", "-f", NAME]);
  });

  it("posts a root, reads it back, answers 'already' on repost and refuses a different root", async () => {
    const s = await subject(`e2e-${Date.now()}`);
    const root = "5a".repeat(32);
    const args = { subject: s, root, frameCount: 21, firstTs: 1_795_521_600, lastTs: 1_795_521_640 };
    const r = await chain.commitFrames(args);
    expect(r.status).toBe("posted");
    expect(r.signature).toBeTruthy();
    const fr = (await chain.readFrameRoot(creator, s))!;
    expect(fr).toMatchObject({ subject: s, creator, root, frameCount: 21, firstTs: 1_795_521_600n, lastTs: 1_795_521_640n });
    expect(fr.committedAt).toBeGreaterThan(0n);
    expect((await chain.commitFrames(args)).status).toBe("already");
    await expect(chain.commitFrames({ ...args, root: "6b".repeat(32) })).rejects.toBeInstanceOf(PermanentChainError);
  });

  it("refuses to sign for a creator whose feed key it does not hold", async () => {
    const s = await subject(`foreign-${Date.now()}`);
    await expect(chain.commitFrames({ subject: s, root: "7c".repeat(32), frameCount: 1, firstTs: 1, lastTs: 1, creator: foreignCreator })).rejects.toThrow(/does not hold/);
  });

  it("the program's own check refuses a feed key that is not the creator's (custom error, permanent)", async () => {
    // Hold the stranger key and point a commit at our creator with a codec-level account swap.
    const sneaky = new SolanaChainAdapter({ rpcUrl: RPC, feedSigners: [stranger, feed], payer, pollMs: 200 });
    const orig = sneaky.feedSignerFor.bind(sneaky);
    sneaky.feedSignerFor = async (c) => (c === creator ? stranger : orig(c));
    const s = await subject(`notfeed-${Date.now()}`);
    await expect(sneaky.commitFrames({ subject: s, root: "8d".repeat(32), frameCount: 1, firstTs: 1, lastTs: 1, creator })).rejects.toThrow(/custom error/);
    expect(await chain.readFrameRoot(creator, s)).toBeNull();
  });

  it("full worker: synthetic stream -> call window -> root on chain equals the worker's root", async () => {
    const dir = tmp();
    const store = new LocalDiskBlobStore(dir);
    const cfg = loadConfig({ PROOF_DATA_DIR: dir });
    const worker = new ProofWorker({ store, calls: new CallStore(dir), chain, dataDir: dir, makeSource: sourceFactory(cfg), closeGraceMs: 0 });
    const callId = await subject(`e2e-call-${Date.now()}`);
    worker.openCall({ callId, streamId: "e2e", openAt: Date.now() - 100 });
    worker.startStream({ streamId: "e2e", creator, source: { kind: "url", url: testVideo(16) } });
    await worker.streamEnded("e2e");
    const rec = await worker.closeCall(callId);
    expect(rec.status).toBe("posted");
    expect(rec.root).toBe(toHex(merkleRoot(rec.frames.map((f) => fromHex(f.hash)))));
    const fr = (await chain.readFrameRoot(creator, callId))!;
    expect(fr.root).toBe(rec.root);
    expect(fr.frameCount).toBe(rec.frames.length);
    expect(Number(fr.firstTs)).toBe(rec.firstTs);
    expect(Number(fr.lastTs)).toBe(rec.lastTs);
    expect(rec.clip?.seconds).toBeGreaterThanOrEqual(12);
    await worker.shutdown();
  });
});
