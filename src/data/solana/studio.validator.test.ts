/**
 * Creator Studio end to end on solana-test-validator, through the real sdkStudioPort, WalletManager, the
 * proof worker's Studio routes (in process, local RTMP ingest, logging chain) and the Onair Bridge's own key
 * and settle-message code:
 *   Go live (register creator with the worker's feed key, create stream, signed ingest start)
 *   -> Connect your game (Bridge keygen, paste its public key: set_feed_key)
 *   -> Post bond -> Show pack commit -> Host console opens two questions as calls, viewers take sides
 *   -> question 1 settles from a Bridge-signed Grade F event, question 2 from the creator's reveal (Grade C)
 *   -> host console settles, winners claim; bond withdrawal waits for the cooldown.
 * Run: ONAIR_E2E=1 ONAIR_SDK_RPC_PORT=39899 npx vitest run src/data/solana/studio.validator.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { address, generateKeyPairSigner, getAddressEncoder, getTransactionDecoder, getTransactionEncoder, partiallySignTransaction, signBytes, type Address, type Instruction, type KeyPairSigner } from "@solana/kit";
import type { Wallet } from "@wallet-standard/base";
import { actions, admin, CALL_PHASE, COMMIT_KIND, GRADE, INSTRUCTIONS_SYSVAR, Onair, OUTCOME, pda, PROGRAM_IDS, proofClient, settle as sdkSettle, toBase, verdictSubjectAccounts, withRemaining } from "@onair/sdk";
import { fundAdmin, funded, RPC, startValidator, stopValidator, until, waitHealthy } from "../../../packages/onair-sdk/test/validator";
import { solanaConfig } from "./config";
import { createSolanaStudio } from "./studio";
import { sdkStudioPort } from "./studioPort";
import { WalletManager } from "./wallet";

const ENABLED = process.env.ONAIR_E2E === "1";
const PTS = (n: number) => toBase("play", n);
const sha32 = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
// Loaded at run time so the app's typecheck does not walk the Bridge and worker sources.
const load = (p: string) => import(/* @vite-ignore */ new URL(p, import.meta.url).href);

interface BridgeKey { publicKey: Uint8Array; publicKeyBase58: string; sign(m: Uint8Array): Uint8Array }
interface BridgeProtocol {
  settleMessage(f: { programId: Uint8Array; grade: number; mode: number; subject: Uint8Array; outcome: 1 | 2 | 3; evidenceRoot: Uint8Array; drandRound: bigint; clusterTag?: Uint8Array }): Uint8Array;
  ed25519InstructionData(pk: Uint8Array, sig: Uint8Array, msg: Uint8Array): Uint8Array;
}

/** Wallet Standard test double: signs transactions and messages with an in-memory key. */
function testWallet(key: KeyPairSigner) {
  const enc = getTransactionEncoder(); const dec = getTransactionDecoder();
  const account = { address: key.address, publicKey: new Uint8Array(getAddressEncoder().encode(key.address)), chains: ["solana:localnet"] as const, features: ["solana:signTransaction", "solana:signMessage"] as const };
  return {
    version: "1.0.0", name: "Phantom", icon: "data:image/svg+xml;base64,AA==", chains: ["solana:localnet"], accounts: [account],
    features: {
      "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
      "solana:signTransaction": {
        version: "1.0.0", supportedTransactionVersions: [0],
        signTransaction: async (...inputs: { transaction: Uint8Array }[]) =>
          Promise.all(inputs.map(async (i) => ({ signedTransaction: new Uint8Array(enc.encode(await partiallySignTransaction([key.keyPair], dec.decode(i.transaction)))) }))),
      },
      "solana:signMessage": {
        version: "1.0.0",
        signMessage: async (...inputs: { message: Uint8Array }[]) => Promise.all(inputs.map(async (i) => ({ signedMessage: i.message, signature: new Uint8Array(await signBytes(key.keyPair.privateKey, i.message)) }))),
      },
    },
  };
}

describe.skipIf(!ENABLED)("Creator Studio on solana-test-validator", () => {
  let o: Onair; let adminK: KeyPairSigner; let keeper: KeyPairSigner;
  let clock = 0;
  let clockTimer: ReturnType<typeof setInterval> | undefined;
  // proof worker in process
  let server: { close(): void; listen(p: number, h: string, cb: () => void): void; address(): unknown } | undefined;
  let sessions: { shutdown(): Promise<void> } | undefined;
  let worker: { shutdown(): Promise<void> } | undefined;
  let proofUrl = "";
  let workerFeed: KeyPairSigner;
  const send = (ixs: Instruction[], payer: KeyPairSigner) => o.send(ixs, payer, { computeUnits: 400_000 });
  const waitClock = (ts: number | bigint) => until(async () => BigInt(await o.now()) >= BigInt(ts), 90_000, 400);

  beforeAll(async () => {
    startValidator(); await waitHealthy();
    o = new Onair({ rpcUrl: RPC, pollMs: 250 });
    [adminK, keeper] = await Promise.all([fundAdmin(100), funded(10)]);
    const rec = await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()));
    for (const b of await admin.bootstrapIxs({ admin: adminK, verdictKey: (await generateKeyPairSigner()).address, keeper: keeper.address, feeRecipients: rec.map((r) => r.address) as [Address, Address, Address] })) await send(b, adminK);
    clock = Number(await o.now());
    clockTimer = setInterval(() => void o.now().then((t) => { clock = Number(t); }).catch(() => undefined), 300);

    // The proof worker's Studio routes, as deployed with PROOF_STUDIO=on and no LiveKit (local RTMP ingest).
    const dir = (await import("node:fs")).mkdtempSync(`${(await import("node:os")).tmpdir()}/studio-e2e-`);
    const [{ ProofWorker }, { LoggingChainAdapter }, { CallStore, LocalDiskBlobStore }, { createProofServer }, { rtmpIngress, StudioSessions }, { loadConfig }, { sourceFactory }] = await Promise.all([
      load("../../../services/proof-worker/src/worker.ts"), load("../../../services/proof-worker/src/chain/logging.ts"), load("../../../services/proof-worker/src/store.ts"),
      load("../../../services/proof-worker/src/server.ts"), load("../../../services/proof-worker/src/studio.ts"), load("../../../services/proof-worker/src/config.ts"), load("../../../services/proof-worker/src/main.ts"),
    ]);
    const cfg = loadConfig({ PROOF_DATA_DIR: dir, PROOF_WORKER_TOKEN: "tok-123456", PROOF_STUDIO: "on", PROOF_STUDIO_RTMP_PORT_BASE: "19575", PROOF_STUDIO_RTMP_PORTS: "2", PROOF_STUDIO_RTMP_LISTEN: "rtmp://127.0.0.1:{port}/live/{streamKey}" });
    workerFeed = await generateKeyPairSigner();
    const store = new LocalDiskBlobStore(dir);
    worker = new ProofWorker({ store, calls: new CallStore(dir), chain: new LoggingChainAdapter(), dataDir: dir, makeSource: sourceFactory(cfg), closeGraceMs: 0 });
    sessions = new StudioSessions({ worker, ingress: rtmpIngress(cfg.studio.rtmp), feedKeys: [workerFeed.address], coreProgram: PROGRAM_IDS.core });
    const srv = createProofServer(worker, store, "tok-123456", undefined, { studio: sessions });
    server = srv;
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    proofUrl = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  }, 300_000);
  afterAll(async () => {
    if (clockTimer) clearInterval(clockTimer);
    server?.close(); await sessions?.shutdown(); await worker?.shutdown();
    if (ENABLED) stopValidator();
  });

  it("goes live, takes the Bridge key, posts bond, hosts two calls, settles from the Bridge and a reveal, and pays out", async () => {
    const creatorKey = await funded(10);
    await send([await actions.core.claimDailyIx(creatorKey)], creatorKey);
    const cfg = solanaConfig({ rpcUrl: RPC, cluster: "localnet" });
    const wm = new WalletManager(cfg, () => [testWallet(creatorKey) as unknown as Wallet]);
    const port = sdkStudioPort(cfg, wm, { onAccount: () => () => undefined, nowSecs: () => clock, connect: () => wm.connect() });
    const mem = new Map<string, string>();
    const { studio, shows } = createSolanaStudio({
      port, mode: { get: () => "play", subscribe: () => () => undefined }, proofUrl, pollMs: 60_000,
      storage: { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v) },
    });
    const creatorPda = await pda.core.creator(creatorKey.address);

    // Go live: registers the creator with the worker's feed key, creates the play stream, starts ingest.
    const live = await studio.goLive();
    expect(live.ingestUrl).toMatch(/^rtmp:\/\/127\.0\.0\.1:1957[56]\/live$/);
    let c = (await o.read.creator(creatorPda))!;
    expect(c.feedKey).toBe(workerFeed.address);
    const stream = await pda.calls.stream(creatorKey.address, 0n);
    expect((await o.read.stream(stream))?.authority).toBe(creatorKey.address);
    expect(studio.state()).toMatchObject({ registered: true, streamAddress: stream, ingest: { kind: "rtmp", frameRoots: true } });

    // Connect your game: the streamer runs `npm run bridge -- keygen` and pastes `pubkey` into Studio.
    const { keyFromSeed } = await load("../../../apps/bridge/src/keystore.ts") as { keyFromSeed(s: Uint8Array): BridgeKey };
    const bridgeProto = await load("../../../apps/bridge/src/protocol.ts") as BridgeProtocol;
    const bridge = keyFromSeed(crypto.getRandomValues(new Uint8Array(32)));
    await studio.connectGame({ game: "Lichess", key: bridge.publicKeyBase58 });
    c = (await o.read.creator(creatorPda))!;
    expect(c.feedKey).toBe(bridge.publicKeyBase58);
    expect(studio.state()).toMatchObject({ feedKey: bridge.publicKeyBase58, bridgeStatus: { state: "key-on-chain", via: "chain" }, ingest: { frameRoots: false } });

    // Post bond: 1000 pts.
    await studio.postBond({ amount: 1000, mode: "play" });
    c = (await o.read.creator(creatorPda))!;
    expect(c.bond[0]).toBe(PTS(1000));
    expect(studio.state()).toMatchObject({ bond: 10, exposureCap: 8 });

    // Show pack, then the host console opens both questions as calls on the stream.
    const pack = await shows.commitPack({ title: "Bullet gauntlet", questions: [{ q: "Does the streamer win the next game?", answer: "YES" }, { q: "Does the next game go past move 40?", answer: "NO" }] });
    const packCommit = await o.read.commitment(await pda.proof.commit(creatorPda, address(JSON.parse([...mem.values()][0]!).subject as string), COMMIT_KIND.QUESTION));
    expect(packCommit && Buffer.from(packCommit.hash).toString("hex")).toBe(pack.root);
    const q1 = await shows.open(0);
    const q2 = await shows.open(1);
    expect((await o.read.call(address(q1.callId)))?.phase).toBe(CALL_PHASE.OPEN);

    // Two viewers take opposite sides on both calls.
    const [yes, no] = await Promise.all([funded(5), funded(5)]);
    for (const [v, side] of [[yes, "YES"], [no, "NO"]] as const) {
      await send([await actions.core.claimDailyIx(v), ...(await actions.calls.depositIxs({ owner: v, mode: "play", amount: PTS(300) }))], v);
      for (const call of [q1.callId, q2.callId]) await send([await actions.calls.placeCallIx(o.read, { owner: v.address, signer: v, stream, call: address(call), side, amount: PTS(100) })], v);
    }
    const sub = shows.subscribe(() => undefined);
    await until(async () => (shows.calls!()[0]?.yes ?? 0) > 0 && (shows.calls!()[1]?.no ?? 0) > 0, 20_000, 300);
    expect(shows.calls!()[0]).toMatchObject({ status: "open", yes: 1, no: 1 });

    // Question 1: the Bridge signs the Grade F settle event with its own code; anyone relays it.
    const call1 = (await o.read.call(address(q1.callId)))!;
    await waitClock(call1.lockAt); await send([await admin.lockCallIx(o.read, address(q1.callId))], keeper);
    await waitClock(call1.watchEndsAt);
    const evidence = await sha32("lichess game 42: white wins");
    const msg = bridgeProto.settleMessage({ programId: new Uint8Array(getAddressEncoder().encode(PROGRAM_IDS.proof)), grade: GRADE.FEED, mode: 0, subject: new Uint8Array(getAddressEncoder().encode(address(q1.callId))), outcome: OUTCOME.YES as 1, evidenceRoot: evidence, drandRound: 0n, clusterTag: await sdkSettle.clusterTagOf(o.read) });
    const sig = bridge.sign(msg);
    const precompile: Instruction = { programAddress: address("Ed25519SigVerify111111111111111111111111111"), accounts: [], data: bridgeProto.ed25519InstructionData(bridge.publicKey, sig, msg) };
    // Wave 1e: the subject call and its Stream trail the IDL accounts (the program checks the verdict's mode).
    const settleFeed = withRemaining(proofClient.getSettleFeedInstruction({
      payer: keeper, proofConfig: await pda.proof.config(), creator: creatorPda, verdict: await pda.proof.verdict(creatorPda, address(q1.callId)), floorShard: await pda.proof.floorFor(address(q1.callId)), instructions: INSTRUCTIONS_SYSVAR,
      subject: address(q1.callId), grade: GRADE.FEED, mode: 0, outcome: OUTCOME.YES, evidenceRoot: evidence, drandRound: 0n,
    }, { programAddress: PROGRAM_IDS.proof }), await verdictSubjectAccounts(o.read, address(q1.callId)));
    await send([precompile, settleFeed], keeper);
    // The host console settles the call from that verdict.
    await until(async () => { await shows.settle!(0); return true; }, 20_000, 1000);
    expect((await o.read.call(address(q1.callId)))?.phase).toBe(CALL_PHASE.SETTLED);
    expect((await o.read.call(address(q1.callId)))?.outcome).toBe(OUTCOME.YES);

    // Question 2: the creator reveals the committed answer (Grade C) from the host console; it settles.
    const call2 = (await o.read.call(address(q2.callId)))!;
    await waitClock(call2.watchEndsAt);
    const r2 = await shows.reveal(1);
    expect(r2.ok).toBe(true);
    await until(async () => (await o.read.call(address(q2.callId)))?.phase === CALL_PHASE.SETTLED, 20_000, 500);
    expect((await o.read.call(address(q2.callId)))?.outcome).toBe(OUTCOME.NO);
    await until(async () => shows.calls!()[1]?.status === "settled" && shows.calls!()[1]?.verdict === "provisional", 15_000, 300);
    sub();

    // Winners claim: YES wins question 1, NO wins question 2. 100 staked + 98 of the other side's 100.
    const yesWallet = await pda.calls.wallet(yes.address, 0);
    const noWallet = await pda.calls.wallet(no.address, 0);
    const [yb, nb] = [(await o.read.wallet(yesWallet))!.balance, (await o.read.wallet(noWallet))!.balance];
    await send([await actions.calls.claimIx(o.read, { call: address(q1.callId), owner: yes.address })], yes);
    await send([await actions.calls.claimIx(o.read, { call: address(q2.callId), owner: no.address })], no);
    expect((await o.read.wallet(yesWallet))!.balance - yb).toBe(PTS(198));
    expect((await o.read.wallet(noWallet))!.balance - nb).toBe(PTS(198));

    // Bond stays put until the core cooldown after the last exposure change has passed.
    await studio.endLive();
    const params = (await o.read.coreConfig(await pda.core.config()))!;
    if (params.bondCooldown > 0n) await expect(studio.withdrawBond!({ amount: 100, mode: "play" })).rejects.toThrow(/Cooldown|still count/);
  }, 300_000);
});
