/**
 * SDK end to end on a real solana-test-validator: bootstrap the protocol with the SDK's admin builders, then
 * drive every user path the app uses through the SDK actions and check balances against the programs' math.
 *   Play (PTS from claim_daily): creator + bond + stream, a Ride, two wallets on opposite sides of a call
 *   (one through a session key), settle by a Grade F feed signature, claims with the 2% fee from the losing
 *   pool, Ride cash out at the stepped index, a call refused after lock.
 *   Proof (wave 1d): a Grade M verdict that goes PENDING freezes the registry into a DrawSnapshot (verdict key
 *   pays); with no resolvers draw_panel answers NotEnoughResolvers and the lapse LapseTooEarly (the accounts check
 *   out; LAPSE_SECS is 6 h of real clock); a verdict under the wrong mode is refused when written (BadMode), one
 *   without the subject's Stream WrongSubject. Wave 1f: no verdict before the call is ready (SubjectNotReady; wave 1g: a creator call at the end of its watch window) or for a
 *   call that is not open yet (WrongSubject); a dispute nobody can hear is refused (NotEnoughResolvers, no bond).
 *   Staked resolvers (wave 1f): Real opens refused below REAL_MIN_RESOLVERS (TooFewResolvers), then six resolvers
 *   stake; a Real call opens, and a dispute on the settled call opens, freezes a snapshot and its panel draws.
 *   Real (wrapped SOL): Tempo + Oracle quorum vaults, a pm-AMM market via onair_markets, a capped perp (wave 1h: a cut
 *   too close to the end is BadCut, the open interest cap is set) opened and closed, a market buy and sell; vault
 *   invariant free + reserved == treasury.
 * Run: ONAIR_SDK_E2E=1 npx vitest run test/e2e.validator.test.ts  (about 3 minutes)
 */
import { generateKeyPairSigner, type Address, type KeyPairSigner } from "@solana/kit";
import { mkdirSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Onair, actions, admin, endSessionIxs, math, pda, parseEvents, findEvent, planSession, toBase, txComputeUnits, CALL_PHASE, OUTCOME, VAULT_KIND, SIDE, NATIVE_MINT, OnairTxError, VERDICT_STATUS, PANEL_KIND, DISPUTE_STATUS, GRADE, MIN_PANEL, REAL_MIN_RESOLVERS, assertSubjectReady, drawableResolvers, realOpenReady, subjectReadyAt, bondFor, bondShortMessage, creatorBondCheck, latestCut, cutCheck, oiRoom } from "../src/index";
import { wrapSolIxs, ensureAtaIx } from "../src/mode";
import { fundAdmin, funded, RPC, startValidator, stopValidator, until, waitHealthy } from "./validator";
import { stakeResolvers, stakeResolversReal } from "./resolvers";

const ENABLED = process.env.ONAIR_SDK_E2E === "1";
const PTS = (n: number) => toBase("play", n);
const SOL = (n: number) => toBase("real", n);
const sha32 = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));

describe.skipIf(!ENABLED)("onair-sdk on solana-test-validator", () => {
  let o: Onair;
  let adminK: KeyPairSigner, keeper: KeyPairSigner, verdictKey: KeyPairSigner;
  let creator: KeyPairSigner, feed: KeyPairSigner, stream: Address;
  /** The Play call settled NO by a Grade F feed (pot recorded): the dispute subject. */
  let settledCall: Address;
  /** Refused while no resolver could hear it; disputes once resolvers stake. */
  let disputerK: KeyPairSigner;
  let realStream: Address;
  /** Compute units per transaction, keyed by the Onair events it emitted (printed after the run). */
  const cuByEvents = new Map<string, number>();
  const record = <T extends { logs: string[]; events: { name: string }[] }>(r: T) => { const k = r.events.map((e) => e.name).join("+") || "(no events)"; cuByEvents.set(k, Math.max(cuByEvents.get(k) ?? 0, txComputeUnits(r.logs))); return r; };
  const send = (ixs: Parameters<Onair["send"]>[0], payer: KeyPairSigner, cu = 400_000) => o.send(ixs, payer, { computeUnits: cu }).then(record);
  // wave 1h: open and close are refused MarkLagging while the spot is a full step from its anchor; the next pokes clear it
  const lagRetry = async <T,>(fn: () => Promise<T>, tries = 20): Promise<T> => {
    for (let i = 1; ; i++) {
      try { return await fn(); } catch (e) {
        if ((e as { code?: string }).code !== "MarkLagging" || i >= tries) throw e;
        await new Promise((r) => setTimeout(r, 4_000));
      }
    }
  };
  const waitClock = async (ts: bigint) => until(async () => BigInt(await o.now()) >= ts, 90_000, 500);

  beforeAll(async () => {
    startValidator();
    await waitHealthy();
    o = new Onair({ rpcUrl: RPC, pollMs: 250 });
    [adminK, keeper] = await Promise.all([fundAdmin(500), funded(10)]);
    verdictKey = await funded(5); // pays the DrawSnapshot of a PENDING Grade M verdict
    const recipients = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner(), generateKeyPairSigner()]);
    for (const batch of await admin.bootstrapIxs({ admin: adminK, verdictKey: verdictKey.address, keeper: keeper.address, feeRecipients: recipients.map((r) => r.address) as [Address, Address, Address] })) await send(batch, adminK);
  }, 300_000);
  afterAll(() => {
    if (!ENABLED) return;
    stopValidator();
    const table = "compute units by transaction (events emitted):\n" + [...cuByEvents].sort((a, b) => b[1] - a[1]).map(([k, v]) => `  ${String(v).padStart(7)}  ${k}`).join("\n") + "\n";
    mkdirSync(new URL("../../../target", import.meta.url), { recursive: true });
    writeFileSync(new URL("../../../target/sdk-e2e-cu.txt", import.meta.url), table);
    process.stdout.write(table);
  });

  it("bootstraps core, proof and calls with the cross-program caller PDAs", async () => {
    const cfg = (await o.read.coreConfig(await pda.core.config()))!;
    expect(cfg.ptsMint).toBe(await pda.core.ptsMint());
    expect(cfg.callsCaller).toBe(await pda.calls.callerAuth());
    expect(cfg.proofCaller).toBe(await pda.proof.callerAuth());
    for (const mode of [0, 1] as const) expect((await o.read.treasury(await pda.calls.treasury(mode)))!.escrow).toBe(await pda.calls.escrow(mode));
  });

  it("Play: claim_daily, creator registration, bond and a stream", async () => {
    creator = await funded(30); // also posts a Real bond covering 125% of its market's liquidity
    feed = await generateKeyPairSigner();
    await send([await actions.core.claimDailyIx(creator)], creator);
    expect(await o.client.tokenBalance(await pda.ata(creator.address, await pda.core.ptsMint()))).toBe(PTS(1000));
    await send([await actions.core.registerCreatorIx(creator, feed.address), ...(await actions.core.postBondIxs(creator, "play", PTS(1000)))], creator);
    const c = (await o.read.creator(await pda.core.creator(creator.address)))!;
    expect(c.bond[0]).toBe(PTS(1000));
    const s = await admin.createStreamIx({ authority: creator, id: 1n, mode: 0 });
    await send([s.ix], creator);
    stream = s.stream;
    expect((await o.read.stream(stream))!.mode).toBe(0);
  });

  it("Play: a Ride and a call, opposite sides (one via a session key), Grade F settle, claims, cash out", async () => {
    const [a, b, r] = await Promise.all([funded(5), funded(5), funded(5)]);
    for (const w of [a, b, r]) await send([await actions.core.claimDailyIx(w), ...(await actions.calls.depositIxs({ owner: w, mode: "play", amount: PTS(500) }))], w);
    expect((await o.read.wallet(await pda.calls.wallet(a.address, 0)))!.balance).toBe(PTS(500));

    // Ride: survive side NO; rider boards between rungs at index 1.0
    const ride = await admin.startRideIx(o.read, { signer: creator, stream, questionHash: await sha32("Blue concedes in the next 30 s?"), surviveSide: SIDE.NO });
    await send([ride.ix], creator);
    await send([await actions.calls.joinRideIx(o.read, { owner: r.address, signer: r, ride: ride.ride, stake: PTS(50) })], r);

    // b approves one session key; every call after that is signed locally
    const { plan, ixs } = await planSession({ owner: b, nowSecs: await o.now(), ttlSecs: 600, spendCap: PTS(200), feeLamports: 50_000_000n });
    await send(ixs, b);

    const opened = await admin.openCallIx(o.read, { signer: creator, stream, questionHash: await sha32("Does the chef plate first?"), rideRung: true });
    const ot = await send([opened.ix], creator);
    const call = opened.call;
    expect(findEvent<{ riderPool: bigint }>(ot.events, "CallOpened")!.riderPool).toBe(PTS(50));

    const ta = await send([await actions.calls.placeCallIx(o.read, { owner: a.address, signer: a, stream, call, side: "YES", amount: PTS(100) })], a);
    expect(findEvent<{ session: boolean }>(ta.events, "CallPlaced")!.session).toBe(false);
    const tb = record(await o.send([await actions.calls.placeCallIx(o.read, { owner: b.address, signer: plan.signer, stream, call, side: "NO", amount: PTS(150) })], plan.signer, { computeUnits: 400_000 }));
    expect(findEvent<{ session: boolean }>(tb.events, "CallPlaced")!.session).toBe(true);
    const sess = (await o.read.session(await pda.calls.session(b.address, plan.signer.address)))!;
    expect(sess.spent).toBe(PTS(150));
    // over the session's cap is refused by the program
    await expect(o.send([await actions.calls.placeCallIx(o.read, { owner: b.address, signer: plan.signer, stream, call, side: "NO", amount: PTS(60) })], plan.signer)).rejects.toBeInstanceOf(OnairTxError);

    let c = (await o.read.call(call))!;
    expect(c.yesPool).toBe(PTS(100));
    expect(c.noPool).toBe(PTS(200)); // 150 + riders' 50

    await waitClock(c.lockAt);
    const late = o.send([await actions.calls.placeCallIx(o.read, { owner: a.address, signer: a, stream, call, side: "YES", amount: PTS(1) })], a);
    await expect(late).rejects.toMatchObject({ code: "CallLocked" });
    await send([await admin.lockCallIx(o.read, call)], keeper);
    await waitClock(c.watchEndsAt);

    settledCall = call;
    const root = await sha32(`evidence:${call}`);
    await send(await admin.settleFeedIxs({ payer: keeper, feed, creatorAuthority: creator.address, subject: call, mode: 0, outcome: OUTCOME.NO, evidenceRoot: root, read: o.read }), keeper);
    const st = await send([await admin.settleCallIx(o.read, call)], keeper);
    expect(st.events.map((e) => e.name)).toEqual(expect.arrayContaining(["CallSettled", "RideStepped"]));
    c = (await o.read.call(call))!;
    expect(c.phase).toBe(CALL_PHASE.SETTLED);
    expect(c.feeTotal).toBe(math.feeSplit(PTS(100)).total); // 2% of the losing pool only
    expect(c.feeTotal).toBe(PTS(2));

    const before = (await o.read.wallet(await pda.calls.wallet(b.address, 0)))!.balance;
    await send([await actions.calls.claimIx(o.read, { call, owner: b.address })], keeper);
    await send([await actions.calls.claimIx(o.read, { call, owner: a.address })], keeper);
    const after = (await o.read.wallet(await pda.calls.wallet(b.address, 0)))!.balance;
    const expected = math.payout(PTS(150), PTS(200), PTS(100));
    expect(after - before).toBe(expected);
    expect(expected).toBe(PTS(150) + (PTS(150) * PTS(98)) / PTS(200)); // 150 + 73.5
    expect((await o.read.position(await pda.calls.position(call, a.address)))!.payout).toBe(0n);

    // Ride: index stepped by (S + 0.98 L) / S; cash out pays shares x index
    const rr = (await o.read.ride(ride.ride))!;
    expect(rr.index).toBe(math.applyStep(1_000_000_000n, PTS(200), PTS(100)));
    const rBefore = (await o.read.wallet(await pda.calls.wallet(r.address, 0)))!.balance;
    const co = await send([await actions.calls.cashOutIx(o.read, { owner: r.address, signer: r, ride: ride.ride })], r);
    const paid = findEvent<{ payout: bigint }>(co.events, "RideCashedOut")!.payout;
    expect(paid).toBe(math.rideValue(PTS(50), rr.index));
    expect(paid).toBeGreaterThan(PTS(50));
    expect((await o.read.wallet(await pda.calls.wallet(r.address, 0)))!.balance - rBefore).toBe(paid);
    // payouts never exceed the pool
    c = (await o.read.call(call))!;
    expect(c.paidOut + c.feeTotal).toBeLessThanOrEqual(c.yesPool + c.noPool);

    // withdraw back to the token account
    await send([await actions.calls.withdrawIx({ owner: b, mode: "play", amount: PTS(100) })], b);
  }, 240_000);

  it("Proof: PENDING Grade M freezes a DrawSnapshot; no early or ghost verdicts; unhearable dispute refused; wrong mode refused", async () => {
    const creatorPda = await pda.core.creator(creator.address);
    const slotPassed = async (s: bigint) => until(async () => (await o.rpc.getSlot({ commitment: "confirmed" }).send()) > s, 30_000, 300);

    // Two fresh calls; Grade M on the first: models disagree, so the verdict goes PENDING with a snapshot paid by the verdict key.
    const opened = await admin.openCallIx(o.read, { signer: creator, stream, questionHash: await sha32("Does the sauce split?") });
    await send([opened.ix], creator);
    const m = opened.call;
    const other = await admin.openCallIx(o.read, { signer: creator, stream, questionHash: await sha32("Does the lid come off?") });
    await send([other.ix], creator);
    const aiArgs = { verdictKey, creator: creatorPda, subject: m, mode: 0 as const, outcome: OUTCOME.YES, evidenceRoot: await sha32(`ai:${m}`), modelsAgree: false, confidenceBps: 7000 };

    // Wave 1f: no verdict before the call is ready (SubjectNotReady), none for a call address that is not open yet (WrongSubject).
    // Wave 1g: a creator's (non-house) call is ready only when its watch window ends, not at lock.
    const mc = (await o.read.call(m))!;
    expect(await subjectReadyAt(o.read, m)).toBe(Number(mc.watchEndsAt));
    await expect(assertSubjectReady(o.read, m, await o.now())).rejects.toMatchObject({ code: "SubjectNotReady" });
    await expect(o.send([(await admin.postAiVerdictIx(o.read, aiArgs)).ix], verdictKey)).rejects.toMatchObject({ code: "SubjectNotReady" });
    const ghost = await pda.calls.call(stream, (await o.read.stream(stream))!.nextCall);
    await expect(subjectReadyAt(o.read, ghost)).rejects.toMatchObject({ code: "WrongSubject" });
    const ghostFeed = await admin.settleFeedIxs({ payer: keeper, feed, creatorAuthority: creator.address, subject: ghost, mode: 0, outcome: OUTCOME.VOID, evidenceRoot: new Uint8Array(32), read: o.read });
    await expect(o.send(ghostFeed, keeper)).rejects.toMatchObject({ code: "WrongSubject" });
    expect(await o.read.verdict(await pda.proof.verdict(creatorPda, m))).toBeNull();
    await waitClock((await o.read.call(other.call))!.watchEndsAt);
    await assertSubjectReady(o.read, m, await o.now());

    const posted = await admin.postAiVerdictIx(o.read, aiArgs);
    expect(posted.pending).toBe(true);
    const ap = await send([posted.ix], verdictKey);
    expect(findEvent<{ needsPanel: boolean }>(ap.events, "AiVerdictPosted")!.needsPanel).toBe(true);
    const mv = await pda.proof.verdict(creatorPda, m);
    const v = (await o.read.verdict(mv))!;
    expect([v.grade, v.status]).toEqual([GRADE.MOMENT, VERDICT_STATUS.PENDING]);
    const snap = (await o.read.snapshot(await pda.proof.snapshot(mv)))!;
    expect(snap.payer).toBe(verdictKey.address);
    expect(snap.verdict).toBe(mv);
    expect(snap.panelSlot).toBe(v.panelSlot);
    expect(snap.barred.slice(0, 2)).toEqual([creator.address, feed.address]);
    expect(snap.entries).toEqual([]);
    // A fast-path post with a snapshot, or a pending one without, is refused either way.
    const bad = await admin.postAiVerdictIx(o.read, { verdictKey, creator: creatorPda, subject: other.call, mode: 0, outcome: OUTCOME.YES, evidenceRoot: new Uint8Array(32), modelsAgree: true, confidenceBps: 9500 });
    const withSnap = await admin.postAiVerdictIx(o.read, { verdictKey, creator: creatorPda, subject: other.call, mode: 0, outcome: OUTCOME.YES, evidenceRoot: new Uint8Array(32), modelsAgree: true, confidenceBps: 9500, minConfidenceBps: 10_001 });
    expect(bad.pending).toBe(false);
    await expect(o.send([withSnap.ix], verdictKey)).rejects.toMatchObject({ code: "BadSnapshot" });

    await slotPassed(v.panelSlot);
    await expect(o.send([await admin.drawPanelIx(o.read, { payer: keeper, verdict: mv, kind: PANEL_KIND.REVIEW })], keeper, { computeUnits: 400_000 })).rejects.toMatchObject({ code: "NotEnoughResolvers" });
    await expect(o.send([await actions.proof.lapseReviewIx(o.read, mv)], keeper)).rejects.toMatchObject({ code: "LapseTooEarly" });
    // The slot hash is still available, so a recommit is refused (after its accounts check out).
    await expect(o.send([await admin.recommitPanelSlotIx(mv)], keeper)).rejects.toMatchObject({ code: "SlotHashAvailable" });

    // Wave 1f: a dispute nobody can hear is refused and takes no bond. The builder checks the registry first; sent
    // anyway, the program refuses it the same way.
    const disputer = await funded(5);
    await send([await actions.core.claimDailyIx(disputer)], disputer);
    const fv = await pda.proof.verdict(creatorPda, settledCall);
    expect((await o.read.verdict(fv))!.pot).toBe(PTS(300));
    expect(await drawableResolvers(o.read, { creator: creatorPda, disputer: disputer.address })).toBe(0);
    const err = await actions.proof.openDisputeIxs(o.read, { disputer, subject: settledCall, claimedOutcome: OUTCOME.YES }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OnairTxError);
    expect(err).toMatchObject({ code: "NotEnoughResolvers", message: expect.stringMatching(/No bond was taken/) });
    const ptsAta = await pda.ata(disputer.address, await pda.core.ptsMint());
    const before = await o.client.tokenBalance(ptsAta);
    await expect(o.send(await actions.proof.openDisputeIxs(o.read, { disputer, subject: settledCall, claimedOutcome: OUTCOME.YES, preflight: false }), disputer)).rejects.toMatchObject({ code: "NotEnoughResolvers" });
    expect(await o.client.tokenBalance(ptsAta)).toBe(before);
    expect((await o.read.verdict(fv))!.status).toBe(VERDICT_STATUS.PROVISIONAL);
    expect(await o.exists(await pda.proof.dispute(fv))).toBe(false);
    disputerK = disputer;

    // Wave 1e: a verdict under the wrong mode is refused when written (BadMode); without the subject's Stream as a
    // trailing account the program cannot read the mode and refuses WrongSubject.
    const wrong = await admin.openCallIx(o.read, { signer: creator, stream, questionHash: await sha32("Is the plate blue?") });
    await send([wrong.ix], creator);
    const feedArgs = { payer: keeper, feed, creatorAuthority: creator.address, subject: wrong.call, outcome: OUTCOME.YES, evidenceRoot: await sha32("wrong mode") };
    await expect(o.send(await admin.settleFeedIxs({ ...feedArgs, mode: 1, read: o.read }), keeper)).rejects.toMatchObject({ code: "BadMode" });
    await expect(o.send(await admin.settleFeedIxs({ ...feedArgs, mode: 0, stream: null }), keeper)).rejects.toMatchObject({ code: "WrongSubject" });
    const wrongAi = await admin.postAiVerdictIx(o.read, { verdictKey, creator: creatorPda, subject: wrong.call, mode: 1, outcome: OUTCOME.YES, evidenceRoot: new Uint8Array(32), modelsAgree: true, confidenceBps: 9500 });
    await expect(o.send([wrongAi.ix], verdictKey)).rejects.toMatchObject({ code: "BadMode" });
    expect(await o.read.verdict(await pda.proof.verdict(creatorPda, wrong.call))).toBeNull();
  }, 240_000);

  it("Wave 1f: Real opens wait for six staked resolvers; with them a dispute opens and its panel draws", async () => {
    const creatorPda = await pda.core.creator(creator.address);
    const real = await admin.createStreamIx({ authority: creator, id: 2n, mode: 1 });
    await send([real.ix], creator);
    realStream = real.stream;
    expect(await realOpenReady(o.read)).toMatchObject({ ok: false, staked: 0, needed: REAL_MIN_RESOLVERS });
    const early = await admin.openCallIx(o.read, { signer: creator, stream: realStream, questionHash: await sha32("Real before resolvers?") });
    expect(early.ix.accounts!.at(-1)!.address).toBe(await pda.proof.registryReal());
    const refused = await o.send([early.ix], creator).catch((e: unknown) => e);
    expect(refused).toMatchObject({ code: "TooFewResolvers", message: expect.stringMatching(/at least 6 resolvers/) });

    // six resolvers satisfy the count, but the pool's wSOL stake has to cover the 5 SOL per-call pot cap too: ten at 0.5 SOL do
    await stakeResolversReal(o, adminK, REAL_MIN_RESOLVERS);
    expect(await realOpenReady(o.read)).toMatchObject({ ok: false, staked: REAL_MIN_RESOLVERS });
    await stakeResolversReal(o, adminK, 4);
    await stakeResolvers(o, adminK, REAL_MIN_RESOLVERS); // the Play pool hears the Play call disputed below
    expect(await realOpenReady(o.read)).toMatchObject({ ok: true, staked: 10, needed: REAL_MIN_RESOLVERS });
    const opened = await admin.openCallIx(o.read, { signer: creator, stream: realStream, questionHash: await sha32("Real with resolvers?") });
    await send([opened.ix], creator);
    expect((await o.read.call(opened.call))!.phase).toBe(CALL_PHASE.OPEN);
    // Play opens never carry the registry.
    const play = await admin.openCallIx(o.read, { signer: creator, stream, questionHash: await sha32("Play?") });
    const registry = await pda.proof.registryReal();
    expect(play.ix.accounts!.some((a) => a.address === registry)).toBe(false);

    // Dispute on the settled Grade F call (pot recorded by settle_call): bond 10% of the 300 pt pot.
    const disputer = disputerK;
    const fv = await pda.proof.verdict(creatorPda, settledCall);
    expect(await drawableResolvers(o.read, { creator: creatorPda, disputer: disputer.address })).toBeGreaterThanOrEqual(MIN_PANEL);
    const od = await send(await actions.proof.openDisputeIxs(o.read, { disputer, subject: settledCall, claimedOutcome: OUTCOME.YES }), disputer);
    expect(findEvent<{ bond: bigint }>(od.events, "DisputeOpened")!.bond).toBe(math.disputeBond(PTS(300), PTS(1)));
    const dv = (await o.read.verdict(fv))!;
    expect(dv.status).toBe(VERDICT_STATUS.DISPUTED);
    const ds = (await o.read.snapshot(await pda.proof.snapshot(fv)))!;
    expect(ds.payer).toBe(disputer.address);
    expect(ds.barred).toContain(disputer.address);
    expect(ds.entries.filter((e) => e.weight > 0n)).toHaveLength(REAL_MIN_RESOLVERS); // the Play call is heard by the Play pool
    expect((await o.read.dispute(await pda.proof.dispute(fv)))!.status).toBe(DISPUTE_STATUS.OPEN);
    await expect(o.send([await actions.proof.lapseDisputeIx(o.read, { verdict: fv, payer: keeper })], keeper)).rejects.toMatchObject({ code: "LapseTooEarly" });
    await until(async () => (await o.rpc.getSlot({ commitment: "confirmed" }).send()) > dv.panelSlot, 30_000, 300);
    await send([await admin.drawPanelIx(o.read, { payer: keeper, verdict: fv, kind: PANEL_KIND.DISPUTE })], keeper);
    const panel = (await o.read.panel(await pda.proof.panel(fv, PANEL_KIND.DISPUTE)))!;
    expect(panel.members.length).toBeGreaterThanOrEqual(MIN_PANEL);
    expect(await o.exists(await pda.proof.snapshot(fv))).toBe(false);
  }, 300_000);

  it("Real: quorum vaults, a pm-AMM market, a capped perp open and close, a market buy and sell", async () => {
    const mode = 1 as const;
    // Tempo (3 of 4) backs perps, Oracle (4 of 7) backs market liquidity
    await send([await admin.initVaultRegistryIx(adminK)], adminK);
    for (const kind of [VAULT_KIND.TEMPO, VAULT_KIND.ORACLE]) {
      const [t, n] = admin.VAULT_QUORUM[kind]!;
      const signers = await Promise.all(Array.from({ length: n }, () => funded(2)));
      await send([await admin.initializeVaultIx({ admin: adminK, kind, mode, signers: signers.map((s) => s.address) })], adminK);
      const vault = await pda.vaults.vault(kind, mode);
      const shares = await ensureAtaIx(adminK, adminK.address, await pda.vaults.shares(vault));
      await send([...(await wrapSolIxs(adminK, SOL(60))), shares.ix, await admin.vaultDepositIx({ owner: adminK, kind, mode, amount: SOL(60) })], adminK);
      const grantee = kind === VAULT_KIND.TEMPO ? pda.programIds().perps : pda.programIds().markets;
      // signer 0 pays; each approver signs through the signer embedded in its instruction
      for (const step of await admin.allowanceIxs(o.read, { kind, mode, signers, threshold: t, grantee, maxPerDraw: SOL(50), maxOutstanding: SOL(50) })) await send(step, signers[0]!);
    }

    const marketId = 7001n;
    const keys = await admin.marketKeys(marketId);
    const end = BigInt(await o.now()) + 3600n;
    const mkArgs = { creator, marketId, endTs: end, name: "Blue wins set 3", initialPriceBps: 5000, kind: 0, mode, stream, segment: 3 } as const;
    // audit fix: a market opens together with its Oracle funding (the deposit is the very next instruction); alone it is refused
    await expect(o.send([await admin.createMarketIx(mkArgs)], creator, { computeUnits: 600_000 })).rejects.toMatchObject({ code: "FundingMissing" });
    // wave 1g: liquidity counts against the creator's core bond (80% cap), so it needs a bond of 125% first
    const short = await creatorBondCheck(o.read, { creator: creator.address, mode, amount: SOL(10) });
    expect(short).toMatchObject({ ok: false, need: SOL(12.5) });
    expect(bondShortMessage(short)).toMatch(/12\.5 SOL/);
    await expect(admin.openFundedMarket(o.client, { ...mkArgs, admin: adminK, amount: SOL(10) })).rejects.toBeInstanceOf(OnairTxError);
    await send(await actions.core.postBondIxs(creator, "real", bondFor(SOL(10))), creator);
    expect((await creatorBondCheck(o.read, { creator: creator.address, mode, amount: SOL(10) })).ok).toBe(true);
    record(await admin.openFundedMarket(o.client, { ...mkArgs, admin: adminK, amount: SOL(10) }));
    expect((await o.read.creator(await pda.core.creator(creator.address)))!.exposure[mode]).toBe(SOL(10));
    const perp = await admin.createPerpMarketIx({ admin: adminK, marketLink: keys.link, pmMarket: keys.pmMarket, marketAuthority: keys.authority, mode, sym: "BOTS-SWEEP", kind: 0, cutTs: latestCut(await o.now(), end), keeper: keeper.address, isHouse: false, borrowBpsHour: 2 });
    // wave 1h: the cut sits at least max(300 s, a quarter of the time left) before the end; later is BadCut
    expect(cutCheck({ now: await o.now(), endTs: end, cutTs: end - 30n }).ok).toBe(false);
    const late = await admin.createPerpMarketIx({ admin: adminK, marketLink: keys.link, pmMarket: keys.pmMarket, marketAuthority: keys.authority, mode, sym: "BOTS-SWEEP", kind: 0, cutTs: end - 30n, keeper: keeper.address, isHouse: false, borrowBpsHour: 2 });
    await expect(o.send([late.ix], adminK)).rejects.toMatchObject({ code: "BadCut" });
    await send([perp.ix], adminK);
    const pm0 = (await o.read.perpMarket(perp.perpMarket))!;
    expect(pm0.oiCap).toBeGreaterThan(0n); // 1% of the pool depth at the cut
    const t0 = BigInt(await o.now());
    await send([await actions.trade.pokeMarkIx(o.read, perp.perpMarket)], keeper);
    // opens are refused until the mark covers max(twap window, 15 s)
    await expect(send([await actions.trade.pokeMarkIx(o.read, perp.perpMarket), ...(await actions.trade.openPerpIxs(o.read, { owner: keeper, perpMarket: perp.perpMarket, side: "LONG", collateral: SOL(0.1), leverage: 2, wrapLamports: SOL(0.2) })).ixs], keeper, 600_000)).rejects.toMatchObject({ code: "MarkWarmingUp" });
    // wave 1g: one sample covers at most a third of the window, so the keeper keeps poking through the warmup
    while (BigInt(await o.now()) < t0 + 17n) {
      await new Promise((r) => setTimeout(r, 3_000));
      await send([await actions.trade.pokeMarkIx(o.read, perp.perpMarket)], keeper);
    }

    const trader = await funded(20);
    // wave 1h: a side carries at most 2 x oi_cap x its price; an open past the room is refused, one inside it lands
    const room0 = oiRoom(pm0, 500_000n);
    const big = await actions.trade.openPerpIxs(o.read, { owner: trader, perpMarket: perp.perpMarket, side: "LONG", collateral: room0.long.room, leverage: 3, wrapLamports: room0.long.room + SOL(0.1) });
    await expect(o.send([await actions.trade.pokeMarkIx(o.read, perp.perpMarket), ...big.ixs], trader, { computeUnits: 600_000 })).rejects.toMatchObject({ code: "OpenInterestCap" });
    const coll = room0.long.room / 6n; // 3x leverage: half the room
    expect(coll).toBeGreaterThan(0n);
    const open = await actions.trade.openPerpIxs(o.read, { owner: trader, perpMarket: perp.perpMarket, side: "LONG", collateral: coll, leverage: 3, wrapLamports: coll + SOL(0.1) });
    const ot = await lagRetry(async () => send([await actions.trade.pokeMarkIx(o.read, perp.perpMarket), ...open.ixs], trader, 600_000));
    expect(ot.events.map((e) => e.name)).toContain("PositionOpened");
    const pos = (await o.read.perpPosition(open.position))!;
    expect(pos.collateral).toBe(coll);
    expect(pos.leverage).toBe(3);
    expect(pos.reserve).toBeGreaterThan(0n);
    const room = oiRoom((await o.read.perpMarket(perp.perpMarket))!, 500_000n);
    expect(room.long.open).toBeGreaterThan(0n);
    expect(room.long.room).toBe(room.long.cap - room.long.open);

    // a market buy then sell on the pm-AMM pool (also moves the perp mark)
    const mt = await funded(20);
    await send(await actions.trade.marketBuyIxs(o.read, { trader: mt, link: keys.link, side: "YES", amount: SOL(1), wrapLamports: SOL(1) }), mt, 1_000_000);
    const yes = await o.client.tokenBalance(await pda.ata(mt.address, keys.yesMint));
    expect(yes).toBeGreaterThan(0n);
    // an open market refunds nothing and is not stale yet
    await expect(o.send((await actions.trade.refundVoidIxs(o.read, { holder: mt, link: keys.link })).ixs, mt, { computeUnits: 600_000 })).rejects.toMatchObject({ code: "NotResolved" });
    await expect(o.send([await admin.voidStaleIx({ cranker: keeper, link: keys.link, creator: creator.address })], keeper)).rejects.toMatchObject({ code: "NotStale" });
    const collBefore = await o.client.tokenBalance(await pda.ata(mt.address, NATIVE_MINT));
    await send(await actions.trade.marketSellIxs(o.read, { trader: mt, link: keys.link, side: "YES", amount: yes }), mt, 1_000_000);
    expect(await o.client.tokenBalance(await pda.ata(mt.address, keys.yesMint))).toBe(0n);
    const back = (await o.client.tokenBalance(await pda.ata(mt.address, NATIVE_MINT))) - collBefore;
    expect(back).toBeGreaterThan(SOL(0.9)); // sold back early, minus pool fees and slippage
    expect(back).toBeLessThan(SOL(1));

    await new Promise((r) => setTimeout(r, 1500));
    const tokBefore = await o.client.tokenBalance(await pda.ata(trader.address, NATIVE_MINT));
    // the buy moved the spot; close is refused MarkLagging until pokes bring the anchor within a step
    const ct = await lagRetry(async () => send([await actions.trade.pokeMarkIx(o.read, perp.perpMarket), ...(await actions.trade.closePerpIx(o.read, { owner: trader, position: open.position }))], trader, 600_000));
    const closed = findEvent<{ payout?: bigint; pnl?: bigint }>(ct.events, "PositionClosed")!;
    expect(closed).toBeTruthy();
    const got = (await o.client.tokenBalance(await pda.ata(trader.address, NATIVE_MINT))) - tokBefore;
    expect(got).toBeGreaterThanOrEqual(0n);
    expect(got).toBeLessThanOrEqual(coll + pos.reserve); // loss floored at collateral, gain capped at the reserve
    expect(await o.exists(open.position)).toBe(false);

    // vault invariant: free + reserved == treasury balance
    for (const kind of [VAULT_KIND.TEMPO, VAULT_KIND.ORACLE]) {
      const vault = await pda.vaults.vault(kind, mode);
      const v = (await o.read.vault(vault))!;
      expect(v.free + v.reserved).toBe(await o.client.tokenBalance(await pda.vaults.treasury(vault)));
    }
    // unwrap gives the wSOL back as SOL
    const lam = await o.client.lamports(trader.address);
    await send(await (await import("../src/mode")).unwrapSolIxs(trader), trader);
    expect(await o.client.lamports(trader.address)).toBeGreaterThan(lam);
    void parseEvents;
  }, 240_000);

  it("ending a funded session empties the key (a 5000 lamport remainder on a rent-exempt system account fails the whole transaction)", async () => {
    const owner = await funded(2);
    const { plan, ixs } = await planSession({ owner, nowSecs: await o.now(), ttlSecs: 600, spendCap: PTS(10), feeLamports: 80_000_000n });
    await send(ixs, owner);
    const left = await o.client.lamports(plan.signer.address);
    expect(left).toBe(80_000_000n);
    // the old sweep: leftover - 5000 leaves 5000 lamports on the key, below rent exemption: the runtime refuses, nothing lands
    const { getTransferSolInstruction } = await import("@solana-program/system");
    await expect(send([await actions.calls.revokeSessionIx({ owner, sessionSigner: plan.signer.address }), getTransferSolInstruction({ source: plan.signer, destination: owner.address, amount: left - 5000n })], owner)).rejects.toBeTruthy();
    expect(await o.read.session(await pda.calls.session(owner.address, plan.signer.address))).not.toBeNull(); // atomic: the token is still there
    // the fix: sweep the whole balance
    await send(await endSessionIxs({ owner, session: plan.signer, leftoverLamports: left }), owner);
    expect(await o.client.lamports(plan.signer.address)).toBe(0n);
    expect(await o.read.session(await pda.calls.session(owner.address, plan.signer.address))).toBeNull();
    // sweep-only (the token is already gone) for a key that still holds lamports
    const again = await planSession({ owner, nowSecs: await o.now(), ttlSecs: 600, spendCap: PTS(10), feeLamports: 5_000_000n });
    await send(again.ixs, owner);
    await send([await actions.calls.revokeSessionIx({ owner, sessionSigner: again.plan.signer.address })], owner);
    await send(await endSessionIxs({ owner, session: again.plan.signer, leftoverLamports: 5_000_000n, revoke: false }), owner);
    expect(await o.client.lamports(again.plan.signer.address)).toBe(0n);
  }, 120_000);
});
