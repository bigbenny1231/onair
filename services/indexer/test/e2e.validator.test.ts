/**
 * End to end against solana-test-validator (Docker, --network host) and a real Postgres:
 *  - the house runner's Solana adapter opens, locks and settles a house call with the Ed25519
 *    feed signature, and the program accepts it (grade R verdict, call settled);
 *  - the agents' Solana adapter posts an AI verdict on a creator call;
 *  - the keeper settles that call, is a no-op when run again (and when two run at once), and
 *    finalizes both verdicts once the dispute window passes;
 *  - the indexer picks up every event and the REST and WebSocket API answer in the contract shapes;
 *  - wave 1d panels: the agents adapter's review request posts a PENDING verdict with a DrawSnapshot once the call
 *    has locked (wave 1f: no verdict before lock_at; with no time to wait it refuses SubjectNotReady); with no
 *    resolvers a dispute on the settled call is refused (wave 1f: NotEnoughResolvers, no bond taken), the keeper's
 *    review draw fails NotEnoughResolvers, it lapses only once LAPSE_SECS have passed (the program's clock refuses
 *    LapseTooEarly), and the indexer stores the snapshot and serves no dispute.
 * Run: npm run test:e2e (INDEXER_E2E=1). Takes about two minutes.
 */
import { createHash, createPrivateKey, randomBytes, sign as edSign } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { generateKeyPairSigner, type KeyPairSigner, type Signature, type TransactionSigner } from "@solana/kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createApi } from "../src/api.ts";
import { pubkeyBytes, toHex } from "../src/chain/idl-codec.ts";
import { CALL_PHASE, GRADE, LAPSE_SECS, OnairClient, VERDICT_STATUS, type CallAccount, type DrawSnapshotAccount } from "../src/chain/onair-client.ts";
import { OnairIx } from "../src/chain/onair-ix.ts";
import { Db } from "../src/db.ts";
import { airdrop, bootstrapLocalChain, claimDaily, depositPlay, PTS, type LocalChain } from "../src/dev/bootstrap.ts";
import { Ingestor } from "../src/ingest.ts";
import { Keeper } from "../src/keeper/keeper.ts";
import { startPostgres, startValidator, TEST_ADMIN, until, type Pg, type Validator } from "./harness.ts";
// The two services' adapters, exercised as they run in production.
// P5-13: loaded inside the gated suite (dynamic import), so this file imports and skips cleanly when the other services'
// dependencies are not installed or Docker is absent; type-only here so nothing is evaluated at import time.
import type { SolanaHouseChain } from "../../house-runner/src/solana-chain.ts";
type AgentsMods = { SolanaChainAdapter: typeof import("../../agents/src/chain/solana.ts").SolanaChainAdapter; AgentKey: typeof import("../../agents/src/keys.ts").AgentKey };
const loadAgents = async (): Promise<AgentsMods> => ({ ...(await import("../../agents/src/chain/solana.ts")), ...(await import("../../agents/src/keys.ts")) });

const E2E = process.env.INDEXER_E2E === "1";
const FIXTURES = join(import.meta.dirname, "fixtures");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha = (b: Uint8Array) => new Uint8Array(createHash("sha256").update(b).digest());

async function seedOf(k: KeyPairSigner): Promise<Uint8Array> {
  const jwk = await crypto.subtle.exportKey("jwk", k.keyPair.privateKey);
  return new Uint8Array(Buffer.from(jwk.d!, "base64url"));
}
/** Synchronous Ed25519 signer (the house runner's FeedSigner shape) over a generated test key. */
function feedSigner(seed: Uint8Array, publicKey: Uint8Array) {
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
  return { publicKey, sign: (m: Uint8Array) => new Uint8Array(edSign(null, m, key)) };
}
/** House VERDICT message (HOUSE_FEED.md layout; only the fields the adapter reads are meaningful). */
function verdictMessage(o: { channel: number; windowId: number; drandRound: bigint; secret: Uint8Array; root: Uint8Array; outcome: number }): Uint8Array {
  const m = new Uint8Array(218);
  m.set(new TextEncoder().encode("ONAIR/HOUSE/VERDICT/v1"), 0);
  const dv = new DataView(m.buffer);
  m[22] = o.channel;
  dv.setBigUint64(23, BigInt(o.windowId), true);
  dv.setBigUint64(31, o.drandRound, true);
  m.set(randomBytes(48), 39); // drand signature: the program stores it, the browser verifies it
  m.set(o.secret, 87);
  m.set(o.root, 183);
  m[215] = o.outcome;
  return m;
}

describe.skipIf(!E2E)("e2e: adapters, keeper and indexer on a local validator", () => {
  let val: Validator;
  let pg: Pg;
  let client: OnairClient;
  let ixs: OnairIx;
  let chain: LocalChain;
  let db: Db;
  let ingestor: Ingestor;
  let api: ReturnType<typeof createApi>;
  let base: string;
  let user: KeyPairSigner;
  let ws: WebSocket;
  const pushed: { topic: string; data: Record<string, unknown> }[] = [];
  let houseCall = "";
  let creatorCall = "";
  let house: SolanaHouseChain;
  const houseSecret = new Uint8Array(randomBytes(32));
  const checkpointRoot = sha(new TextEncoder().encode("checkpoints"));

  const get = async (path: string) => {
    const r = await fetch(`${base}${path}`);
    expect(r.status, path).toBe(200);
    return r.json() as Promise<any>;
  };

  beforeAll(async () => {
    [val, pg] = await Promise.all([startValidator(18_900), startPostgres(15_433)]);
    client = new OnairClient({ rpcUrl: val.rpcUrl, commitment: "confirmed", pollMs: 200 });
    ixs = new OnairIx(client);
    chain = await bootstrapLocalChain(client, { admin: TEST_ADMIN });
    // Short dispute window so the keeper's finalize can run inside the test.
    const cfg = (await client.account<Record<string, unknown>>("onair_proof", await client.pdas.proof.config(), "ProofConfig"))!;
    await client.send([
      await client.ix("onair_proof", "update_params", { verdict_key: chain.verdictKey.address, dispute_unit: cfg.dispute_unit, vote_window: cfg.vote_window, dispute_window: 6n, min_confidence_bps: cfg.min_confidence_bps }, { admin: chain.admin }),
    ]);
    user = await generateKeyPairSigner();
    await airdrop(client, user.address);
    await claimDaily(client, user);
    await depositPlay(client, user, 500n * PTS);

    db = new Db(pg.url);
    await until(async () => db.migrate().then(() => true, () => false), 30_000, 500);
    ingestor = new Ingestor({ db, client, wsUrl: val.wsUrl, finalityMs: 1500 });
    await ingestor.start();
    api = createApi({ db, ingestor, adminToken: "test-admin-token" });
    await new Promise<void>((r) => api.server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
    ws = new WebSocket(`${base.replace("http", "ws")}/v1/ws`);
    await new Promise((r) => ws.once("open", r));
    ws.on("message", (m) => {
      const x = JSON.parse(String(m));
      if (x.topic) pushed.push(x);
    });
    ws.send(JSON.stringify({ subscribe: ["events", `call:${chain.houseStreams.botball}`] }));
    await sleep(200);
  }, 300_000);

  afterAll(async () => {
    ws?.close();
    await ingestor?.stop();
    api?.server.close();
    await db?.close();
    val?.stop();
    pg?.stop();
  });

  async function place(call: string, stream: string, side: number, amount: bigint, signer: TransactionSigner) {
    const s = await ixs.stream(stream);
    await client.send([
      await client.ix("onair_calls", "place_call", { side, amount }, {
        signer, config: await client.pdas.calls.config(), stream, call, wallet: await client.pdas.calls.wallet(signer.address, 0),
        core_config: await client.pdas.core.config(), creator: s.creator, caller_auth: await client.pdas.calls.callerAuth(),
      }),
    ]);
  }

  it("house adapter opens a window call and a creator call opens alongside it", async () => {
    const seed = await seedOf(chain.houseFeed);
    house = new (await import("../../house-runner/src/solana-chain.ts")).SolanaHouseChain({
      rpcUrl: val.rpcUrl, keeper: chain.keeper, feed: feedSigner(seed, pubkeyBytes(chain.houseFeed.address)), houseAuthority: chain.house.address,
      streams: chain.houseStreams, pollMs: 200, log: () => undefined,
    });
    await house.openCall({ channel: "botball", windowId: 1, questionId: 0, question: "Red scores in this window?", secretHash: "", openAtMs: Date.now(), lockAtMs: Date.now() + 12_000, secret: houseSecret });
    // Creator call (Grade M via the AI verdict) opened by the stream authority.
    const s = await ixs.stream(chain.creatorStream);
    creatorCall = await client.pdas.calls.call(chain.creatorStream, s.next_call);
    await client.send([await ixs.openCall({ signer: chain.creatorAuth, stream: chain.creatorStream, call: creatorCall, questionHash: sha(new TextEncoder().encode("Does the jump land?")), secretHash: new Uint8Array(32) })]);
    await house.drain();
    expect(house.failures).toEqual([]);
    houseCall = house.callFor("botball", 1)!;
    expect(houseCall).toBeTruthy();
    // Question text for the API (off-chain metadata).
    const meta = await fetch(`${base}/v1/admin/meta`, {
      method: "POST", headers: { authorization: "Bearer test-admin-token", "content-type": "application/json" },
      body: JSON.stringify({ items: [
        { kind: "question", id: toHex(sha(new TextEncoder().encode("Does the jump land?"))), data: { text: "Does the jump land?" } },
        { kind: "stream", id: chain.houseStreams.botball, data: { title: "Botball", renderer: "botball", category: "Gaming" } },
      ] }),
    });
    expect(meta.status).toBe(200);
    expect((await fetch(`${base}/v1/admin/meta`, { method: "POST", body: "{}" })).status).toBe(401);

    await place(houseCall, chain.houseStreams.botball, 1, 100n * PTS, user);
    await place(creatorCall, chain.creatorStream, 2, 50n * PTS, user);
  }, 120_000);

  it("house adapter locks and posts the feed settlement in the same transaction as the Ed25519 check, and the program accepts it", async () => {
    await house.lockCall({ channel: "botball", windowId: 1, drandRound: 0, lockAtMs: Date.now() });
    await house.drain();
    const c = (await client.account<CallAccount>("onair_calls", houseCall, "Call"))!;
    expect(c.phase).toBe(CALL_PHASE.LOCKED);
    expect(c.drand_round > 0n).toBe(true);
    // The verdict can only be signed once the window has played.
    await until(async () => (await client.now()) >= Number(c.watch_ends_at), 90_000, 1000);
    const msg = verdictMessage({ channel: 0, windowId: 1, drandRound: c.drand_round, secret: houseSecret, root: checkpointRoot, outcome: 1 });
    await house.settle({ channel: "botball", windowId: 1, outcome: "YES", drandRound: Number(c.drand_round), verdictMsg: msg, verdictSig: new Uint8Array(64), checkpointRoot: toHex(checkpointRoot), bundleUrl: "" });
    await house.drain();
    expect(house.failures).toEqual([]);
    const v = (await ixs.verdict(houseCall))!;
    expect(v.grade).toBe(GRADE.R);
    expect(v.status).toBe(VERDICT_STATUS.PROVISIONAL);
    expect(toHex(v.evidence_root)).toBe(toHex(checkpointRoot));
    expect((await client.account<CallAccount>("onair_calls", houseCall, "Call"))!.phase).toBe(CALL_PHASE.SETTLED);
    // Verdict and settlement landed in one transaction.
    await until(async () => (await db.events("name = 'CallSettled' AND data->>'call' = $1", [houseCall], 1)).length > 0, 20_000);
    const [vs] = await db.events("name = 'VerdictSettled' AND data->>'verdict_subject' = $1", [houseCall], 1);
    const [cs] = await db.events("name = 'CallSettled' AND data->>'call' = $1", [houseCall], 1);
    expect(cs!.signature).toBe(vs!.signature);
  }, 150_000);

  it("agents adapter posts an AI verdict signed by the verdict key", async () => {
    const seed = await seedOf(chain.verdictKey);
    const { AgentKey, SolanaChainAdapter } = await loadAgents();
    const key = AgentKey.fromSolanaKeypair([...seed, ...pubkeyBytes(chain.verdictKey.address)]);
    const agents = new SolanaChainAdapter({ rpcUrl: val.rpcUrl, keys: [key] });
    const args = { subject: creatorCall, grade: "M" as const, outcome: "no" as const, evidenceRoot: toHex(sha(new Uint8Array([1, 2, 3]))), rationaleHash: toHex(sha(new Uint8Array([4]))), confidenceBps: 9600 };
    const r = await agents.postAiVerdict(args, { signer: key.address, message: "", signature: "" });
    expect(r.signature).toMatch(/^[1-9A-HJ-NP-Za-km-z]{60,90}$/);
    const v = (await ixs.verdict(creatorCall))!;
    expect(v.grade).toBe(GRADE.M);
    expect(v.status).toBe(VERDICT_STATUS.PROVISIONAL);
    expect(v.outcome).toBe(2);
    expect(v.confidence_bps).toBe(9600);
    // A repeat is answered from chain state without a second write.
    expect((await agents.postAiVerdict(args, { signer: key.address, message: "", signature: "" })).signature).toBe("");
    await expect(agents.seedCall({ mode: "play", callId: creatorCall, streamId: chain.creatorStream, amountPerSide: "1" }, { signer: key.address, message: "", signature: "" })).rejects.toThrow(/open_call/);
  }, 60_000);

  it("keeper settles the call once the watch ends, is idempotent, and finalizes after the dispute window", async () => {
    const keeper = new Keeper({ client, signer: chain.keeper });
    const c = (await client.account<CallAccount>("onair_calls", creatorCall, "Call"))!;
    await until(async () => (await client.now()) >= Number(c.watch_ends_at), 90_000, 1000);
    const first = await keeper.calls(await client.now());
    expect(first.filter((a) => a.action === "settle_call" && a.ok).map((a) => a.target)).toEqual([creatorCall]);
    expect((await client.account<CallAccount>("onair_calls", creatorCall, "Call"))!.phase).toBe(CALL_PHASE.SETTLED);
    // Second pass: nothing left to settle.
    expect((await keeper.calls(await client.now())).filter((a) => a.action.startsWith("settle_call"))).toEqual([]);
    // Two keepers at once after the dispute window: each verdict is finalized exactly once.
    const endsAt = Math.max(...(await Promise.all([houseCall, creatorCall].map(async (s) => Number((await ixs.verdict(s))!.dispute_ends_at)))));
    await until(async () => (await client.now()) >= endsAt, 30_000, 1000);
    const [a, b] = await Promise.all([keeper.verdicts(await client.now()), new Keeper({ client, signer: chain.keeper }).verdicts(await client.now())]);
    // Same keeper key, same instruction, same blockhash: the two keepers send the same transaction
    // (one signature, executed once); otherwise the second is refused. Either way each lands once.
    const oks = [...a, ...b].filter((x) => x.ok);
    // Targets are the verdict PDAs, seeded [b"verdict", stream.creator, call].
    const verdictAddrs = await Promise.all([houseCall, creatorCall].map(async (c) => client.pdas.proof.verdict((await ixs.callOwner(c)).stream.creator, c)));
    expect([...new Set(oks.map((x) => x.target))].sort()).toEqual(verdictAddrs.sort());
    expect(new Set(oks.map((x) => x.signature)).size).toBe(2);
    for (const s of [houseCall, creatorCall]) expect((await ixs.verdict(s))!.status).toBe(VERDICT_STATUS.FINAL);
    expect((await keeper.verdicts(await client.now())).length).toBe(0);
  }, 150_000);

  it("indexer picks up every event and the API answers in the contract shapes", async () => {
    const want = ["CallOpened", "CommitmentPosted", "CallPlaced", "CallLocked", "WindowRevealed", "VerdictSettled", "AiVerdictPosted", "CallSettled", "VerdictFinalized", "StreamCreated", "CreatorRegistered", "DailyClaimed", "WalletDeposited"];
    await until(async () => {
      const rows = await db.q<{ name: string }>("SELECT DISTINCT name FROM events");
      const have = new Set(rows.map((r) => r.name));
      return want.every((w) => have.has(w));
    }, 30_000, 500);
    const counts = Object.fromEntries((await db.q<{ name: string; c: number }>("SELECT name, count(*)::int AS c FROM events GROUP BY 1")).map((r) => [r.name, r.c]));
    expect(counts.CallOpened).toBe(2);
    expect(counts.CallPlaced).toBe(2);
    expect(counts.CallSettled).toBe(2);
    expect(counts.VerdictFinalized).toBe(2);
    expect(counts.StreamCreated).toBe(4);
    // Every Onair transaction the chain has is in the database (compare with getSignaturesForAddress).
    for (const [, id] of ingestor.programs) {
      const sigs = await client.rpc.getSignaturesForAddress(id as never, { limit: 1000 }).send();
      for (const s of sigs.filter((x) => !x.err)) expect(await db.hasTx(s.signature), `${s.signature}`).toBe(true);
    }

    const streams = await get("/v1/streams");
    expect(streams).toHaveLength(4);
    const botball = streams.find((s: any) => s.id === chain.houseStreams.botball);
    expect(botball).toMatchObject({ title: "Botball", kind: "house", renderer: "botball", grade: "R", creatorId: chain.houseCreator, category: "Gaming" });
    for (const k of ["id", "title", "creatorId", "category", "kind", "renderer", "video", "poster", "viewers", "tagline", "markets", "segment", "grade"]) expect(botball).toHaveProperty(k);

    const live = await get(`/v1/streams/${chain.houseStreams.botball}/call`);
    expect(live).toMatchObject({ id: houseCall, streamId: chain.houseStreams.botball, status: "resolved", outcome: "YES", yesPool: 1, noPool: 0, history: ["YES"] });
    expect(live.drandRound).toBeGreaterThan(0);
    expect(live.closesAt).toBe(live.lockAt);
    expect(live.watchEndsAt - live.watchAt).toBe(30_000);
    const cc = await get(`/v1/calls/${creatorCall}`);
    expect(cc).toMatchObject({ question: "Does the jump land?", status: "resolved", outcome: "NO", noPool: 0.5 });
    expect(await get(`/v1/streams/${chain.creatorStream}/calls`)).toHaveLength(1);

    const proof = await get(`/v1/proofs/${houseCall}`);
    expect(proof).toMatchObject({ callId: houseCall, grade: "R", outcome: "YES", status: "final", root: { kind: "checkpoint", hash: toHex(checkpointRoot) }, feedKey: chain.houseFeed.address });
    expect(proof.feedSig).toMatch(/^[1-9A-HJ-NP-Za-km-z]{80,90}$/);
    expect(proof.steps.map((s: any) => s.state)).toEqual(["done", "done", "done", "done", "done"]);
    const mproof = await get(`/v1/proofs/${creatorCall}`);
    expect(mproof).toMatchObject({ grade: "M", outcome: "NO", confidence: 0.96, root: { kind: "frame" } });

    const w = await get(`/v1/wallets/${user.address}`);
    expect(w.address).toBe(user.address);
    expect(w.balance.play).toBeCloseTo(3.5, 6); // 5 deposited, 1 + 0.5 staked
    const won = w.positions.find((p: any) => p.callId === houseCall);
    const lost = w.positions.find((p: any) => p.callId === creatorCall);
    expect(won).toMatchObject({ kind: "call", side: "YES", size: 1, status: "won", payout: 1, mode: "play" });
    expect(lost).toMatchObject({ kind: "call", side: "NO", size: 0.5, status: "won" });
    const lb = await get("/v1/leaderboard?mode=play");
    expect(lb[0]).toMatchObject({ rank: 1, wallet: user.address, calls: 2, wins: 2 });

    const creators = await get("/v1/creators");
    expect(creators.find((c: any) => c.id === chain.houseCreator)).toMatchObject({ house: true, verified: true });
    expect(creators.find((c: any) => c.id === chain.creator)).toMatchObject({ bond: 10, exposureCap: 8 });
    for (const p of ["/v1/vaults", "/v1/vaults/log", "/v1/disputes", "/v1/resolvers", "/v1/perps", "/v1/coins", "/v1/markets", "/v1/rides"]) expect(Array.isArray(await get(p))).toBe(true);
    expect((await fetch(`${base}/v1/calls/not-an-address`)).status).toBe(400);
    expect((await fetch(`${base}/v1/calls/${chain.creator}`)).status).toBe(404);
    const evs = await get("/v1/events?name=CallSettled");
    expect(evs).toHaveLength(2);

    // WebSocket push: events and the subscribed call.
    expect(pushed.some((p) => p.topic === "events" && p.data.name === "CallSettled")).toBe(true);
    expect(pushed.some((p) => p.topic === `call:${chain.houseStreams.botball}` && (p.data as any).id === houseCall)).toBe(true);

    // Finality: everything ends up finalized.
    await until(async () => (await db.q("SELECT 1 FROM txs WHERE status = 'confirmed'")).length === 0, 60_000, 1000);

    // Record the settle and AI verdict transactions as decoder fixtures.
    if (process.env.RECORD_FIXTURES === "1") {
      mkdirSync(FIXTURES, { recursive: true });
      const save = async (name: string, signature: string) => {
        const tx = await client.rpc.getTransaction(signature as Signature, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" }).send();
        writeFileSync(join(FIXTURES, `${name}.json`), JSON.stringify({ programIds: client.ids, tx }, (_k, v) => (typeof v === "bigint" ? Number(v) : v), 2));
      };
      const sigOf = async (name: string, field: string, value: string) => (await db.events(`name = $1 AND data->>'${field}' = $2`, [name, value], 1))[0]!.signature;
      await save("house-settle", await sigOf("VerdictSettled", "verdict_subject", houseCall));
      await save("ai-verdict", await sigOf("AiVerdictPosted", "subject", creatorCall));
      await save("call-placed", await sigOf("CallPlaced", "call", houseCall));
    }
  }, 120_000);
  it("wave 1d/1f panels: PENDING review after lock freezes a DrawSnapshot; an unhearable dispute is refused; the keeper draws, then lapses only after LAPSE_SECS", async () => {
    // A normal dispute window again, so the dispute below can open.
    const cfg = (await client.account<Record<string, unknown>>("onair_proof", await client.pdas.proof.config(), "ProofConfig"))!;
    await client.send([
      await client.ix("onair_proof", "update_params", { verdict_key: chain.verdictKey.address, dispute_unit: cfg.dispute_unit, vote_window: cfg.vote_window, dispute_window: 600n, min_confidence_bps: cfg.min_confidence_bps }, { admin: chain.admin }),
    ]);
    const openCreatorCall = async (q: string) => {
      const s = await ixs.stream(chain.creatorStream);
      const call = await client.pdas.calls.call(chain.creatorStream, s.next_call);
      await client.send([await ixs.openCall({ signer: chain.creatorAuth, stream: chain.creatorStream, call, questionHash: sha(new TextEncoder().encode(q)), secretHash: new Uint8Array(32) })]);
      return call;
    };
    const reviewCall = await openCreatorCall("Does the crowd stand?");
    const disputeCall = await openCreatorCall("Does the timer hit zero?");
    await place(disputeCall, chain.creatorStream, 1, 50n * PTS, user);

    // Review: the agents adapter records "no call" (PENDING grade M, snapshot paid by the verdict key) and tries to draw.
    const seed = await seedOf(chain.verdictKey);
    const { AgentKey, SolanaChainAdapter } = await loadAgents();
    const key = AgentKey.fromSolanaKeypair([...seed, ...pubkeyBytes(chain.verdictKey.address)]);
    const agents = new SolanaChainAdapter({ rpcUrl: val.rpcUrl, keys: [key], panelWaitMs: 20_000, subjectWaitMs: 120_000 });
    const intent = { signer: key.address, message: "", signature: "" };
    const panelArgs = { subject: reviewCall, grade: "M" as const, reason: "models disagree", evidenceRoot: toHex(sha(new Uint8Array([9]))), rationaleHash: toHex(sha(new Uint8Array([8]))) };
    // Wave 1f: before the call locks no verdict can be written; an adapter with no time to wait refuses, and writes nothing.
    const impatient = new SolanaChainAdapter({ rpcUrl: val.rpcUrl, keys: [key], subjectWaitMs: 0 });
    await expect(impatient.requestPanel(panelArgs, intent)).rejects.toMatchObject({ errorName: "SubjectNotReady", permanent: false });
    expect(await ixs.verdict(reviewCall)).toBeNull();
    // This adapter waits for the subject (wave 1g: a creator call's watch_ends_at, past the default 20 s), then posts.
    await expect(agents.requestPanel({ subject: reviewCall, grade: "M", reason: "models disagree", evidenceRoot: toHex(sha(new Uint8Array([9]))), rationaleHash: toHex(sha(new Uint8Array([8]))) }, intent)).rejects.toMatchObject({ errorName: "NotEnoughResolvers" });
    const rv = (await ixs.verdict(reviewCall))!;
    expect([rv.grade, rv.status]).toEqual([GRADE.M, VERDICT_STATUS.PENDING]);
    const reviewVerdict = await client.pdas.proof.verdict(rv.creator, reviewCall);
    const rsnap = (await client.account<DrawSnapshotAccount>("onair_proof", await client.pdas.proof.snapshot(reviewVerdict), "DrawSnapshot"))!;
    expect(rsnap.payer).toBe(chain.verdictKey.address);
    expect(rsnap.panel_slot).toBe(rv.panel_slot);
    expect(rsnap.barred).toContain(chain.creatorAuth.address);

    // Dispute: an AI verdict on the second call (fast path, no snapshot), settled by the keeper (pot recorded), then disputed.
    const c = (await client.account<CallAccount>("onair_calls", disputeCall, "Call"))!;
    await until(async () => (await client.now()) >= Number(c.watch_ends_at), 120_000, 1000);
    const keeper = new Keeper({ client, signer: chain.keeper });
    await keeper.calls(await client.now()); // locks it
    await agents.postAiVerdict({ subject: disputeCall, grade: "M", outcome: "no", evidenceRoot: toHex(sha(new Uint8Array([7]))), rationaleHash: toHex(sha(new Uint8Array([6]))), confidenceBps: 9800 }, intent);
    expect(await client.fetchRaw(await client.pdas.proof.snapshot(await client.pdas.proof.verdict(rv.creator, disputeCall)))).toBeNull();
    const settled = await keeper.calls(await client.now());
    expect(settled.filter((a) => a.ok).map((a) => a.action)).toContain("settle_call");
    const disputeVerdict = await client.pdas.proof.verdict(rv.creator, disputeCall);
    expect((await ixs.verdict(disputeCall))!.pot).toBe(50n * PTS);
    // Wave 1f: with no resolvers nobody could hear a dispute, so open_dispute is refused and takes no bond.
    const userPts = await client.ata(user.address, await client.pdas.core.ptsMint());
    const ptsOf = async () => new DataView((await client.fetchRaw(userPts))!.data.buffer).getBigUint64(64, true);
    const before = await ptsOf();
    await expect(client.send([await ixs.openDispute({ disputer: user, subject: disputeCall, claimedOutcome: 1 })], { payer: user })).rejects.toMatchObject({ errorName: "NotEnoughResolvers" });
    expect(await ptsOf()).toBe(before);
    expect((await ixs.verdict(disputeCall))!.status).toBe(VERDICT_STATUS.PROVISIONAL);
    expect(await client.fetchRaw(await client.pdas.proof.dispute(disputeVerdict))).toBeNull();
    expect(await client.fetchRaw(await client.pdas.proof.snapshot(disputeVerdict))).toBeNull();

    // Keeper: the review's panel slot passes, its draw fails (no resolvers); no lapse yet; nothing on the dispute call.
    await until(async () => BigInt(await client.rpc.getSlot({ commitment: "confirmed" }).send()) > rv.panel_slot, 30_000, 300);
    const now = await client.now();
    const pass1 = await keeper.verdicts(now);
    expect(pass1.map((a) => [a.action, a.target, a.error])).toEqual(expect.arrayContaining([["draw_panel(review)", reviewVerdict, "NotEnoughResolvers"]]));
    expect(pass1.some((a) => a.target === disputeVerdict && a.action.startsWith("draw"))).toBe(false);
    expect(pass1.some((a) => a.action.startsWith("lapse"))).toBe(false);
    // With the keeper's clock LAPSE_SECS ahead it cranks the lapse; the program's own clock refuses it, which
    // also shows every account (snapshot, payer, panel, registry) checked out.
    const pass2 = await keeper.verdicts(now + LAPSE_SECS + 1);
    expect(pass2.filter((a) => a.action.startsWith("lapse")).map((a) => [a.action, a.target, a.error])).toEqual([["lapse_review", reviewVerdict, "LapseTooEarly"]]);

    // Indexer: the review's snapshot stored, its AI post flagged as needing a panel, no dispute served.
    await until(async () => (await db.accountsByName("DrawSnapshot")).length === 1, 20_000, 500);
    const snaps = await db.accountsByName("DrawSnapshot");
    expect(snaps.map((r) => r.data.payer)).toEqual([chain.verdictKey.address]);
    await until(async () => (await db.events("name = 'AiVerdictPosted' AND data->>'subject' = $1", [reviewCall], 1)).length === 1, 20_000, 500);
    expect((await db.events("name = 'AiVerdictPosted' AND data->>'subject' = $1", [reviewCall], 1))[0]!.data.needs_panel).toBe(true);
    expect(await get(`/v1/proofs/${reviewCall}`)).toMatchObject({ grade: "M", status: "pending" });
    expect((await get("/v1/disputes")).some((d: any) => d.callId === disputeCall)).toBe(false);
    expect(await get(`/v1/proofs/${disputeCall}`)).toMatchObject({ grade: "M", outcome: "NO" });
  }, 240_000);
});

// Keeps the suite visible (and skipped) when INDEXER_E2E is not set.
describe.skipIf(E2E)("e2e (skipped)", () => {
  it("set INDEXER_E2E=1 to run against solana-test-validator", () => undefined);
});
