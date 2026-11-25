/**
 * The Solana data layer end to end on solana-test-validator: the real sdkPort and WalletManager under the
 * services. A Wallet Standard wallet (a test double that signs with an in-memory key and counts approvals)
 * places two calls: the first approval tops up the internal Wallet and creates the session key, the second
 * call is signed by the session key with no approval. The verdict lands by a Grade F feed signature; the
 * services see the settled call over the websocket, mark the position and claim it. A burner (no wallet
 * installed, localnet) airdrops fees, claims daily points and calls too.
 * Run: ONAIR_E2E=1 npx vitest run src/data/solana/integration.validator.test.ts  (about 2 minutes)
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateKeyPairSigner, getTransactionDecoder, getTransactionEncoder, partiallySignTransaction, signBytes, type Address, type KeyPairSigner } from "@solana/kit";
import type { Wallet } from "@wallet-standard/base";
import { actions, admin, modeMint, Onair, OUTCOME, pda, toBase, TOKEN_PROGRAM } from "@onair/sdk";
import { fundAdmin, funded, RPC, startValidator, stopValidator, until, waitHealthy } from "../../../packages/onair-sdk/test/validator";
import { questions } from "../fixtures";
import { services as mock } from "../mock";
import type { LiveCall, Mode } from "../types";
import { solanaConfig } from "./config";
import { Indexer } from "./indexer";
import { sdkPort } from "./sdkPort";
import { createSolanaServices } from "./services";
import { WalletManager } from "./wallet";

const ENABLED = process.env.ONAIR_E2E === "1";
const PTS = (n: number) => toBase("play", n);
const sha32 = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));

/** A Wallet Standard wallet backed by a local key; counts how often the user would be asked to approve. */
function testWallet(key: KeyPairSigner) {
  const enc = getTransactionEncoder(); const dec = getTransactionDecoder();
  const account = { address: key.address, publicKey: new Uint8Array(32), chains: ["solana:localnet"] as const, features: ["solana:signTransaction"] as const };
  const w = {
    approvals: 0,
    version: "1.0.0", name: "Phantom", icon: "data:image/svg+xml;base64,AA==", chains: ["solana:localnet"], accounts: [account],
    features: {
      "standard:connect": { version: "1.0.0", connect: async () => ({ accounts: [account] }) },
      // Phantom, Solflare and Backpack sign messages (ed25519, deterministic): the session key is derived from it so a reload can find it again.
      "solana:signMessage": { version: "1.0.0", signMessage: async (...inputs: { message: Uint8Array }[]) => Promise.all(inputs.map(async (i) => ({ signedMessage: i.message, signature: new Uint8Array(await signBytes(key.keyPair.privateKey, i.message)) }))) },
      "solana:signTransaction": {
        version: "1.0.0", supportedTransactionVersions: [0],
        signTransaction: async (...inputs: { transaction: Uint8Array }[]) => {
          w.approvals++;
          return Promise.all(inputs.map(async (i) => ({ signedTransaction: new Uint8Array(enc.encode(await partiallySignTransaction([key.keyPair], dec.decode(i.transaction)))) })));
        },
      },
    },
  };
  return w;
}

describe.skipIf(!ENABLED)("solana data layer on solana-test-validator", () => {
  let o: Onair; let adminK: KeyPairSigner; let keeper: KeyPairSigner; let creator: KeyPairSigner; let feed: KeyPairSigner; let stream: Address;
  const send = (ixs: Parameters<Onair["send"]>[0], payer: KeyPairSigner) => o.send(ixs, payer, { computeUnits: 400_000 });
  const waitClock = (ts: bigint) => until(async () => BigInt(await o.now()) >= ts, 90_000, 500);

  beforeAll(async () => {
    startValidator(); await waitHealthy();
    o = new Onair({ rpcUrl: RPC, pollMs: 250 });
    [adminK, keeper, creator] = await Promise.all([fundAdmin(100), funded(10), funded(10)]);
    feed = await generateKeyPairSigner();
    const rec = await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()));
    for (const b of await admin.bootstrapIxs({ admin: adminK, verdictKey: (await generateKeyPairSigner()).address, keeper: keeper.address, feeRecipients: rec.map((r) => r.address) as [Address, Address, Address] })) await send(b, adminK);
    await send([await actions.core.claimDailyIx(creator), await actions.core.registerCreatorIx(creator, feed.address), ...(await actions.core.postBondIxs(creator, "play", PTS(1000)))], creator);
    const s = await admin.createStreamIx({ authority: creator, id: 7n, mode: 0 }); await send([s.ix], creator); stream = s.stream;
  }, 300_000);
  afterAll(() => { if (ENABLED) stopValidator(); });

  function make(wallets: readonly Wallet[]) {
    const cfg = solanaConfig({ rpcUrl: RPC, cluster: "localnet", sessionKeys: true, sessionCap: PTS(1000) });
    const wm = new WalletManager(cfg, () => wallets);
    const port = sdkPort(cfg, wm);
    const mode = { get: (): Mode => "play", subscribe: () => () => undefined };
    const api = createSolanaServices({ port, indexer: new Indexer(undefined), base: mock, proofUrl: "", mode, pollMs: 1500, catalog: Promise.resolve({ streams: [{ id: "bullet-gauntlet", play: stream }], markets: [], perps: [], coins: [], vaults: [] }) });
    return { api, wm, port };
  }

  it("places calls through a Wallet Standard wallet with one approval, then a session key; settles and claims", async () => {
    const user = await funded(5);
    await send([await actions.core.claimDailyIx(user)], user);
    const tw = testWallet(user);
    const { api, wm } = make([tw as unknown as Wallet]);

    const q = questions["bullet-gauntlet"]?.[0] ?? "What happens next?";
    const opened = await admin.openCallIx(o.read, { signer: creator, stream, questionHash: await sha32(q) });
    await send([opened.ix], creator);

    let live: LiveCall | undefined;
    const off = api.streams.subscribeCall("bullet-gauntlet", (c) => { live = c; });
    await until(async () => live?.status === "open", 20_000, 200);
    expect(live!.question).toBe(q);

    await api.wallet.connect!();
    expect(wm.name).toBe("Phantom");
    const r1 = await api.calls.place({ callId: live!.id, streamId: "bullet-gauntlet", side: "NO", amount: 100, mode: "play" });
    expect(tw.approvals).toBe(1); // top-up + create_session in one approval
    expect(wm.session).toBeDefined();
    await api.calls.place({ callId: live!.id, streamId: "bullet-gauntlet", side: "NO", amount: 50, mode: "play" });
    expect(tw.approvals).toBe(1); // signed by the session key
    const sess = (await o.read.session(await pda.calls.session(user.address, wm.session!.key.address)))!;
    expect(sess.spent).toBe(PTS(150));
    const pos = (await o.read.position(await pda.calls.position(opened.call, user.address)))!;
    expect(pos.noAmount).toBe(PTS(150));
    const walletPda = await pda.calls.wallet(user.address, 0);
    const before = (await o.read.wallet(walletPda))!.balance;
    expect(before).toBe(PTS(850)); // the approval moved the session's 1000 pts in; 150 are on the call

    // a second wallet takes the other side so there is a losing pool
    const other = await funded(5);
    await send([await actions.core.claimDailyIx(other), ...(await actions.calls.depositIxs({ owner: other, mode: "play", amount: PTS(100) }))], other);
    await send([await actions.calls.placeCallIx(o.read, { owner: other.address, signer: other, stream, call: opened.call, side: "YES", amount: PTS(100) })], other);

    const c = (await o.read.call(opened.call))!;
    await waitClock(c.lockAt); await send([await admin.lockCallIx(o.read, opened.call)], keeper);
    await waitClock(c.watchEndsAt);
    await send(await admin.settleFeedIxs({ payer: keeper, feed, creatorAuthority: creator.address, subject: opened.call, mode: 0, outcome: OUTCOME.NO, evidenceRoot: await sha32("e"), read: o.read }), keeper);
    await send([await admin.settleCallIx(o.read, opened.call)], keeper);

    await until(async () => live?.status === "resolved" && api.wallet.get().positions.find((p) => p.id === r1.position.id)?.status === "won", 30_000, 300);
    await until(async () => (await o.read.position(await pda.calls.position(opened.call, user.address)))?.claimed, 30_000, 500);
    off();
    expect(live!.outcome).toBe("NO");
    const won = api.wallet.get().positions.filter((p) => p.callId === live!.id);
    expect(won.every((p) => p.status === "won")).toBe(true);
    // 150 staked on NO against 100 on YES: 150 + 98 back, in the internal Wallet after the claim
    expect((await o.read.wallet(walletPda))!.balance - before).toBe(PTS(248));
    await until(async () => api.wallet.get().balance.play === 1098, 15_000, 300);

    // Withdraw while the session key exists: the key holds ~0.08 SOL. One transaction withdraws, revokes the token and sweeps the key to ZERO
    // (leaving 5000 lamports on a rent-exempt system account fails the whole transaction with InsufficientFundsForRent).
    const keyAddr = wm.session!.key.address;
    expect(await o.client.lamports(keyAddr)).toBeGreaterThan(0n);
    const w = await api.wallet.withdraw!({ mode: "play" });
    expect(w.amount).toBe(1098);
    expect(wm.session).toBeUndefined();
    expect(await o.client.lamports(keyAddr)).toBe(0n);
    expect(await o.read.session(await pda.calls.session(user.address, keyAddr))).toBeNull();
    expect((await o.read.wallet(walletPda))!.balance).toBe(0n);
    expect(await o.client.tokenBalance(await pda.ata(user.address, await modeMint(0), TOKEN_PROGRAM))).toBe(PTS(1098));
  }, 180_000);

  it("a reload finds the session key again (derived from a signed message): resumes it, then Withdraw closes it", async () => {
    const mem = new Map<string, string>();
    const fake = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) };
    (globalThis as { localStorage?: unknown }).localStorage = fake; (globalThis as { sessionStorage?: unknown }).sessionStorage = fake;
    try {
      const user = await funded(5);
      await send([await actions.core.claimDailyIx(user)], user);
      const tw = testWallet(user);
      const a = make([tw as unknown as Wallet]);
      const opened = await admin.openCallIx(o.read, { signer: creator, stream, questionHash: await sha32(questions["bullet-gauntlet"]![1]!) });
      await send([opened.ix], creator);
      let live: LiveCall | undefined;
      const off = a.api.streams.subscribeCall("bullet-gauntlet", (c) => { live = c; });
      await until(async () => live?.status === "open" && live.lockAt > Date.now(), 20_000, 200);
      await a.api.wallet.connect!();
      await a.api.calls.place({ callId: live!.id, streamId: "bullet-gauntlet", side: "YES", amount: 40, mode: "play" });
      const keyAddr = a.wm.session!.key.address;
      expect(await o.client.lamports(keyAddr)).toBeGreaterThan(0n);
      // "reload": a new WalletManager and port over the same wallet; the old page's memory is gone
      const b = make([tw as unknown as Wallet]);
      await b.api.wallet.connect!();
      expect(b.wm.session?.key.address).toBe(keyAddr); // resumed by connect (recoverSession)
      let liveB: LiveCall | undefined;
      const offB = b.api.streams.subscribeCall("bullet-gauntlet", (c) => { liveB = c; });
      await until(async () => liveB?.status === "open", 20_000, 200);
      const before = tw.approvals;
      await b.api.calls.place({ callId: liveB!.id, streamId: "bullet-gauntlet", side: "YES", amount: 10, mode: "play" });
      expect(tw.approvals).toBe(before); // still signed by the recovered key: no wallet approval
      await b.api.wallet.withdraw!({ mode: "play" });
      expect(await o.client.lamports(keyAddr)).toBe(0n);
      expect(await o.read.session(await pda.calls.session(user.address, keyAddr))).toBeNull();
      off(); offB();
    } finally { delete (globalThis as { localStorage?: unknown }).localStorage; delete (globalThis as { sessionStorage?: unknown }).sessionStorage; }
  }, 180_000);

  it("plays with a devnet/localnet burner when no wallet is installed (airdrop + daily points)", async () => {
    const { api, wm } = make([]);
    await api.wallet.connect!();
    expect(wm.kind).toBe("burner");
    await until(async () => api.wallet.get().balance.play >= 1000, 30_000, 300);
    const opened = await admin.openCallIx(o.read, { signer: creator, stream, questionHash: await sha32(questions["bullet-gauntlet"]![2]!) });
    await send([opened.ix], creator);
    let live: LiveCall | undefined;
    const off = api.streams.subscribeCall("bullet-gauntlet", (x) => { live = x; });
    await until(async () => live?.status === "open" && live.lockAt > Date.now(), 20_000, 200);
    const r = await api.calls.place({ callId: live!.id, streamId: "bullet-gauntlet", side: "YES", amount: 25, mode: "play" });
    off();
    expect(r.ok).toBe(true);
    const pos = (await o.read.position(await pda.calls.position(opened.call, wm.owner!)))!;
    expect(pos.yesAmount).toBe(PTS(25));
  }, 120_000);
});
