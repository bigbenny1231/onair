/** SDK unit tests that need no validator: PDAs, event round trips, unit conversion, math, the settle message, frames. */
import { readFileSync } from "node:fs";
import { AccountRole, address, createNoopSigner, generateKeyPairSigner, getAddressEncoder, getBase64Decoder, getProgramDerivedAddress, getU64Encoder } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { actions, admin, callsClient, eventTypeCount, findEvent, frameLeaf, frameMerkleRoot, fromBase, math, parseEvents, pda, proofClient, PROGRAM_IDS, settle, toBase, toHex, toSolEq, txComputeUnits, verifyFrameProof, DISPUTE_STATUS, LAPSE_SECS, VOID_REASON, verdictSubjectAccounts, type FrameProof, type Reader, ERROR_COPY, friendlyError, MIN_PANEL, REAL_MIN_RESOLVERS, subjectReadyAt, assertSubjectReady, drawableResolvers, realOpenReady, marketsClient, OnairTxError, bondCheck, bondFor, bondShortMessage, creatorBondCheck, MARKET_STATUS, VOID_REFUND_SECS, MARKET_STALE_SECS, findEvent as findEv, coreClient, latestCut, cutCheck, oiRoom, sideCap, perpsClient, coinsClient } from "../src";

const A = address("7xQeVVnZ8b4Gy9JLmMxnSRpFkV6Nt1Y3k8p2uZcN9Dm1");
const B = address("FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM");
const ae = getAddressEncoder();

describe("pda", () => {
  it("matches the raw seed derivation for wallet, call and position", async () => {
    const [w] = await getProgramDerivedAddress({ programAddress: PROGRAM_IDS.calls, seeds: ["wallet", ae.encode(A), new Uint8Array([1])] });
    expect(await pda.calls.wallet(A, 1)).toBe(w);
    const stream = await pda.calls.stream(A, 7n);
    const [c] = await getProgramDerivedAddress({ programAddress: PROGRAM_IDS.calls, seeds: ["call", ae.encode(stream), getU64Encoder().encode(3n)] });
    expect(await pda.calls.call(stream, 3)).toBe(c);
    expect(await pda.calls.position(c, A)).not.toBe(await pda.calls.position(c, B));
  });
  it("derives the perp position from market, owner and the next position id", async () => {
    const market = await pda.perps.market(A);
    const [p] = await getProgramDerivedAddress({ programAddress: PROGRAM_IDS.perps, seeds: ["position", ae.encode(market), ae.encode(B), getU64Encoder().encode(5n)] });
    expect(await pda.perps.position(market, B, 5n)).toBe(p);
  });
  it("per-mode PDAs differ by mode", async () => {
    expect(await pda.core.bondVault(0)).not.toBe(await pda.core.bondVault(1));
  });
  it("seeds proof accounts by the subject owner's Creator PDA and the subject", async () => {
    const raw = async (seeds: Parameters<typeof getProgramDerivedAddress>[0]["seeds"]) => (await getProgramDerivedAddress({ programAddress: PROGRAM_IDS.proof, seeds }))[0];
    expect(await pda.proof.verdict(B, A)).toBe(await raw(["verdict", ae.encode(B), ae.encode(A)]));
    expect(await pda.proof.frames(B, A)).toBe(await raw(["frames", ae.encode(B), ae.encode(A)]));
    expect(await pda.proof.commit(B, A, 2)).toBe(await raw(["commit", ae.encode(B), ae.encode(A), new Uint8Array([2])]));
    expect(await pda.proof.verdict(A, B)).not.toBe(await pda.proof.verdict(B, A));
    const v = await pda.proof.verdict(B, A);
    expect(await pda.proof.snapshot(v)).toBe(await raw(["snapshot", ae.encode(v)]));
  });
});

describe("events", () => {
  it("knows events from all seven programs", () => expect(eventTypeCount()).toBeGreaterThan(40));
  it("round-trips CallPlaced through a Program data log line", () => {
    const bytes = callsClient.getCallPlacedEventEncoder().encode({ call: A, owner: B, side: 2, amount: 100_000_000n, yesPool: 1n, noPool: 100_000_000n, session: true, balance: 900_000_000n });
    const logs = ["Program F8AU invoke [1]", `Program data: ${getBase64Decoder().decode(bytes)}`, "Program log: noise", "Program F8AU success"];
    const evs = parseEvents(logs);
    expect(evs).toHaveLength(1);
    const e = findEvent<{ owner: string; amount: bigint; session: boolean }>(evs, "CallPlaced")!;
    expect(evs[0]!.program).toBe("calls");
    expect(e.owner).toBe(B);
    expect(e.amount).toBe(100_000_000n);
    expect(e.session).toBe(true);
  });
  it("ignores unknown data", () => expect(parseEvents(["Program data: AAAAAAAAAAAAAAAA"])).toEqual([]));
  it("decodes VerdictLapsed (wave 1d) and knows the new constants", () => {
    const bytes = proofClient.getVerdictLapsedEventEncoder().encode({ verdict: A, kind: 1, outcome: 2 });
    const e = parseEvents([`Program data: ${getBase64Decoder().decode(bytes)}`])[0]!;
    expect(e).toMatchObject({ program: "proof", name: "VerdictLapsed", data: { verdict: A, kind: 1, outcome: 2 } });
    expect(DISPUTE_STATUS.LAPSED).toBe(3);
    expect(LAPSE_SECS).toBe(6 * 3600);
    expect(VOID_REASON.BAD_VERDICT).toBe(6);
  });
});

/** In-memory Reader: only the accounts a test sets exist. */
function fakeReader(accounts: Record<string, { owner?: string; [k: string]: unknown }>): Reader {
  const get = async (a: string) => (accounts[a] as never) ?? null;
  return new Proxy({}, { get: (_t, k) => (k === "ownerOf" ? async (a: string) => (accounts[a]?.owner as never) ?? null : get) }) as Reader;
}
const keysOf = (ix: { accounts?: readonly { address: string }[] }) => ix.accounts!.map((a) => a.address);
const signer = (a: typeof A) => ({ address: a, signTransactions: async () => [] }) as never;

describe("wave 1d builders", () => {
  it("post_ai_verdict passes the DrawSnapshot only when the verdict goes PENDING", async () => {
    const base = { verdictKey: signer(A), creator: B, subject: A, mode: 0 as const, outcome: 1, evidenceRoot: new Uint8Array(32), minConfidenceBps: 9000, stream: B };
    const verdict = await pda.proof.verdict(B, A);
    const fast = await settle.postAiVerdictIx(null, { ...base, modelsAgree: true, confidenceBps: 9500 });
    expect(fast.pending).toBe(false);
    expect(keysOf(fast.ix).slice(-2)).toEqual([A, B]); // wave 1e: subject and its stream trail the IDL accounts
    expect(keysOf(fast.ix).at(-3)).toBe(PROGRAM_IDS.proof); // optional snapshot absent
    expect(keysOf(fast.ix).at(-4)).toBe(await pda.proof.registry());
    expect(fast.ix.accounts!.at(-4)!.role).toBe(AccountRole.WRITABLE); // registry writable since wave 1e
    const slow = await settle.postAiVerdictIx(null, { ...base, modelsAgree: true, confidenceBps: 8999 });
    expect(slow.pending).toBe(true);
    expect(keysOf(slow.ix).at(-3)).toBe(await pda.proof.snapshot(verdict));
    await expect(settle.postAiVerdictIx(null, { ...base, stream: undefined, modelsAgree: true, confidenceBps: 9500 })).rejects.toThrow(/stream/);
    const disagree = await settle.postAiVerdictIx(fakeReader({ [await pda.proof.config()]: { minConfidenceBps: 9000 } }), { ...base, minConfidenceBps: undefined, stream: undefined, modelsAgree: false, confidenceBps: 10_000 });
    expect(disagree.pending).toBe(true);
    expect(keysOf(disagree.ix).at(-1)).toBe(A); // not a call on chain: the subject alone
  });

  it("verdict writers find a call's stream from its account (wave 1e trailing accounts)", async () => {
    const stream = await pda.calls.stream(B, 2n);
    const call = await pda.calls.call(stream, 0n);
    const data = new Uint8Array(48); data.set(callsClient.CALL_DISCRIMINATOR, 0); data.set(ae.encode(stream), 8);
    const read = fakeReader({ [call]: { owner: PROGRAM_IDS.calls, data } });
    expect(await verdictSubjectAccounts(read, call)).toEqual([call, stream]);
    expect(await verdictSubjectAccounts(read, A)).toEqual([A]);
    expect(await verdictSubjectAccounts(null, A, null)).toEqual([A]);
    const feed = await generateKeyPairSigner();
    const [, sf] = await settle.settleFeedIxs({ payer: signer(A), feed, creatorAuthority: B, subject: call, mode: 0, outcome: 1, evidenceRoot: new Uint8Array(32), read });
    expect(keysOf(sf!).slice(-2)).toEqual([call, stream]);
    expect(sf!.accounts!.at(-1)!.role).toBe(AccountRole.READONLY);
    const rv = await actions.proof.revealIx({ payer: signer(A), signer: signer(A), creatorAuthority: B, subject: call, mode: 0, questionHash: new Uint8Array(32), answer: 1, salt: new Uint8Array(32), stream });
    expect(keysOf(rv).slice(-2)).toEqual([call, stream]);
  });

  it("open_dispute carries the registry and the dispute's snapshot", async () => {
    const verdict = await pda.proof.verdict(B, A);
    const read = fakeReader({ [verdict]: { mode: 0, creator: B, subject: A } });
    const [ix] = await actions.proof.openDisputeIxs(read, { disputer: signer(A), subject: A, claimedOutcome: 2, creator: B, preflight: false });
    const keys = keysOf(ix!);
    // (+ the optional disputer Profile of P1-10: absent in Play mode, the program id stands in for it)
    expect(keys.slice(-4, -1)).toEqual([await pda.proof.registry(), await pda.proof.snapshot(verdict), await pda.proof.disputerLock(A)]);
    expect(keys.at(-1)).toBe(PROGRAM_IDS.proof);
  });

  it("draw_panel and the lapses close the snapshot to its payer; lapse_dispute refunds the disputer's ATA", async () => {
    const verdict = await pda.proof.verdict(B, A);
    const snapshot = await pda.proof.snapshot(verdict);
    const dispute = await pda.proof.dispute(verdict);
    const payer = address("SysvarRent111111111111111111111111111111111");
    const read = fakeReader({ [verdict]: { mode: 0, creator: B, subject: A }, [snapshot]: { payer }, [dispute]: { owner: PROGRAM_IDS.proof, disputer: A, mode: 0 } });
    const draw = keysOf(await settle.drawPanelIx(read, { payer: signer(A), verdict, kind: 1 }));
    expect(draw.slice(-2)).toEqual([snapshot, payer]);
    expect(draw).toContain(dispute);
    expect(draw).toContain(await pda.proof.panel(verdict, 1));
    expect(keysOf(await actions.proof.lapseReviewIx(read, verdict))).toEqual([verdict, await pda.proof.panel(verdict, 0), snapshot, payer, await pda.proof.registry()]);
    const ld = keysOf(await actions.proof.lapseDisputeIx(read, { verdict, payer: signer(A) }));
    expect(ld.at(-1)).toBe(await pda.proof.disputerLock(A));
    expect(ld.at(-2)).toBe(await pda.proof.registry());
    expect(ld.slice(0, 6)).toEqual([await pda.proof.config(), verdict, dispute, await pda.proof.panel(verdict, 1), snapshot, payer]);
    expect(ld[11]).toBe(await pda.ata(A, await pda.core.ptsMint()));
    expect(keysOf(await settle.recommitPanelSlotIx(verdict)).slice(-2)).toEqual([await pda.proof.registry(), snapshot]);
    await expect(settle.drawPanelIx(fakeReader({ [verdict]: { creator: B } }), { payer: signer(A), verdict, kind: 0 })).rejects.toThrow(/snapshot/);
  });

  it("settle_call on a house stream always passes the window PDA, even when no commitment exists", async () => {
    const stream = await pda.calls.stream(A, 1n);
    const call = await pda.calls.call(stream, 0n);
    const DEFAULT = "11111111111111111111111111111111";
    const house = fakeReader({ [call]: { stream, ride: DEFAULT }, [stream]: { isHouse: true, creator: B } });
    const keys = keysOf(await admin.settleCallIx(house, call));
    expect(keys[3]).toBe(await pda.proof.commit(B, call, 2));
    const creatorStream = fakeReader({ [call]: { stream, ride: DEFAULT }, [stream]: { isHouse: false, creator: B } });
    expect(keysOf(await admin.settleCallIx(creatorStream, call))[3]).toBe(PROGRAM_IDS.calls);
  });
});

describe("wave 1f clients", () => {
  const entries = (n: number, w = 1n) => Promise.all(Array.from({ length: n }, async (_, i) => ({ wallet: await pda.calls.stream(B, BigInt(100 + i)), weight: w, openSeats: 0 })));

  it("Real open_call and create_market append the resolver registry; Play passes nothing", async () => {
    const registry = await pda.proof.registryReal(); // P1-01: Real opens read the wSOL-staked Real registry
    const stream = await pda.calls.stream(A, 1n);
    for (const mode of [0, 1]) {
      const read = fakeReader({ [stream]: { mode, nextCall: 3n, isHouse: false, creator: B } });
      const { ix, call } = await admin.openCallIx(read, { signer: signer(A), stream, questionHash: new Uint8Array(32) });
      expect(call).toBe(await pda.calls.call(stream, 3n));
      expect(keysOf(ix).at(-1) === registry).toBe(mode === 1);
      if (mode === 1) expect(ix.accounts!.at(-1)!.role).toBe(AccountRole.READONLY);
      const mk = await admin.createMarketIx({ creator: signer(A), marketId: 9n, endTs: 100n, name: "m", initialPriceBps: 5000, kind: 0, mode: mode as 0 | 1, stream, segment: 0 });
      expect(keysOf(mk).at(-1) === registry).toBe(mode === 1);
    }
    expect(await admin.realOpenAccounts(1)).toEqual([registry]);
    expect(await admin.realOpenAccounts(0)).toEqual([]);
  });

  it("counts staked and drawable resolvers like the programs do (Real opens read the Real pool and its stake)", async () => {
    const registry = await pda.proof.registry();
    const real = await pda.proof.registryReal();
    const list = await entries(7);
    list[6]!.weight = 0n;
    const read = fakeReader({ [registry]: { entries: list }, [real]: { entries: list, totalStake: 5_000_000_000n }, [B]: { authority: list[0]!.wallet, feedKey: list[1]!.wallet } });
    expect(await realOpenReady(read)).toMatchObject({ ok: true, staked: 6, needed: REAL_MIN_RESOLVERS, stake: 5_000_000_000n });
    expect(await realOpenReady(fakeReader({ [real]: { entries: await entries(5), totalStake: 5_000_000_000n } }))).toMatchObject({ ok: false, staked: 5 });
    // six resolvers is not enough when the wSOL behind them does not cover the 5 SOL per-call pot cap (RealStakeTooLow on chain)
    expect(await realOpenReady(fakeReader({ [real]: { entries: list, totalStake: 3_000_000_000n } }))).toMatchObject({ ok: false, staked: 6, stake: 3_000_000_000n, stakeNeeded: 5_000_000_000n });
    // the Play registry does not count for a Real open
    expect(await realOpenReady(fakeReader({ [registry]: { entries: list } }))).toMatchObject({ ok: false, staked: 0 });
    // creator authority, feed key and the disputer are barred from the snapshot; the verdict's mode picks the pool
    expect(await drawableResolvers(read, { creator: B, disputer: list[2]!.wallet })).toBe(3);
    expect(await drawableResolvers(read, { creator: B, disputer: list[2]!.wallet, mode: 1 })).toBe(3);
    expect(await drawableResolvers(fakeReader({ [registry]: { entries: list }, [B]: { authority: list[0]!.wallet, feedKey: list[1]!.wallet } }), { creator: B, disputer: list[2]!.wallet, mode: 1 })).toBe(0);
    expect(MIN_PANEL).toBe(3);
  });

  it("open_dispute refuses up front when no panel could be drawn (NotEnoughResolvers, no bond)", async () => {
    const verdict = await pda.proof.verdict(B, A);
    const registry = await pda.proof.registry();
    const list = await entries(4);
    const thin = fakeReader({ [verdict]: { mode: 0, creator: B, subject: A }, [registry]: { entries: list }, [B]: { authority: list[0]!.wallet, feedKey: list[1]!.wallet } });
    const err = await actions.proof.openDisputeIxs(thin, { disputer: signer(A), subject: A, claimedOutcome: 2, creator: B }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OnairTxError);
    expect(err).toMatchObject({ code: "NotEnoughResolvers", message: ERROR_COPY.NotEnoughResolvers });
    const ok = fakeReader({ [verdict]: { mode: 0, creator: B, subject: A }, [registry]: { entries: await entries(5) }, [B]: { authority: A, feedKey: A } });
    expect(await actions.proof.openDisputeIxs(ok, { disputer: signer(A), subject: A, claimedOutcome: 2, creator: B })).toHaveLength(1);
  });

  it("knows when a subject is ready for a verdict (call lock_at at raw 89, market end_ts at raw 248)", async () => {
    const call = new Uint8Array(callsClient.getCallSize()); call.set(callsClient.CALL_DISCRIMINATOR, 0);
    new DataView(call.buffer).setBigInt64(89, 1_700_000_012n, true);
    const link = new Uint8Array(marketsClient.getMarketLinkSize()); link.set(marketsClient.MARKET_LINK_DISCRIMINATOR, 0);
    new DataView(link.buffer).setBigInt64(248, 1_700_003_600n, true);
    const other = address("SysvarC1ock11111111111111111111111111111111");
    const read = fakeReader({ [A]: { owner: PROGRAM_IDS.calls, data: call }, [B]: { owner: PROGRAM_IDS.markets, data: link }, [other]: { owner: PROGRAM_IDS.core, data: new Uint8Array(40) } });
    expect(await subjectReadyAt(read, A)).toBe(1_700_000_012);
    expect(await subjectReadyAt(read, B)).toBe(1_700_003_600);
    expect(await subjectReadyAt(read, other)).toBeNull();
    const ghost = address("SysvarRent111111111111111111111111111111111");
    await expect(subjectReadyAt(read, ghost)).rejects.toMatchObject({ code: "WrongSubject" });
    await expect(assertSubjectReady(read, A, 1_700_000_011)).rejects.toMatchObject({ code: "SubjectNotReady", message: ERROR_COPY.SubjectNotReady });
    await assertSubjectReady(read, A, 1_700_000_012);
    await assertSubjectReady(read, other, 0);
  });

  it("has plain copy for the wave 1f errors, in the generated clients too", () => {
    for (const code of ["TooFewResolvers", "SubjectNotReady", "NotEnoughResolvers"]) expect(friendlyError(code)).toBeTruthy();
    expect(friendlyError("NoSuchError")).toBeUndefined();
    for (const t of Object.values(ERROR_COPY)) expect(t).not.toMatch(/\b(invest|profit|guaranteed|returns|yield|earn|earnings|launchpad)\b/i);
    expect(proofClient.ONAIR_PROOF_ERROR__SUBJECT_NOT_READY).toBe(6047);
    expect(callsClient.ONAIR_CALLS_ERROR__TOO_FEW_RESOLVERS).toBe(6044);
    expect(marketsClient.ONAIR_MARKETS_ERROR__TOO_FEW_RESOLVERS).toBe(6019);
  });
});

describe("wave 1g clients", () => {
  it("deposit_liquidity and collect_liquidity carry the creator's Creator PDA, the markets caller auth and onair_core", async () => {
    const k = await admin.marketKeys(42n);
    const creator = await pda.core.creator(B);
    const callerAuth = await pda.markets.callerAuth();
    expect(callerAuth).toBe((await getProgramDerivedAddress({ programAddress: PROGRAM_IDS.markets, seeds: ["onair_caller"] }))[0]);
    const dep = await admin.depositLiquidityIx({ admin: signer(A), marketId: 42n, mode: 0, amount: 5n, creator: B });
    // the last account is the optional payer_token (P2-08): the program id when absent
    expect(keysOf(dep).slice(-4, -1)).toEqual([creator, callerAuth, PROGRAM_IDS.core]);
    expect(keysOf(dep).at(-1)).toBe(PROGRAM_IDS.markets);
    expect(dep.accounts!.at(-4)!.role).toBe(AccountRole.WRITABLE);
    const fee = await admin.depositLiquidityIx({ admin: signer(A), marketId: 42n, mode: 0, amount: 5n, creator: B, payerToken: A });
    expect(keysOf(fee).at(-1)).toBe(A);
    const col = await admin.collectLiquidityIx({ cranker: signer(A), marketId: 42n, mode: 0, creator: B });
    expect(keysOf(col).slice(-4)).toEqual([await pda.core.config(), creator, callerAuth, PROGRAM_IDS.core]);
    expect(keysOf(col)).toContain(await pda.markets.lpYes(k.link));
    const stale = await admin.voidStaleIx({ cranker: signer(A), link: k.link, creator: B });
    expect(keysOf(stale)).toEqual([A, k.link, await pda.proof.verdict(creator, k.link)]);
    const res = await admin.resolveMarketIx({ cranker: signer(A), marketId: 42n, creator: B });
    expect(keysOf(res)[4]).toBe(await pda.proof.verdict(creator, k.link));
  });

  it("refund_void passes holder YES / NO only for the side handed in and pays half of each", async () => {
    const k = await admin.marketKeys(43n);
    const pmMint = address("11111111111111111111111111111112");
    const yesAta = await pda.ata(A, k.yesMint), noAta = await pda.ata(A, k.noMint);
    const read = fakeReader({
      [k.link]: { pmMarket: k.pmMarket, authority: k.authority, stage: k.stage },
      [k.pmMarket]: { collateralMint: pmMint, yesMint: k.yesMint, noMint: k.noMint, vault: k.pmVault },
      [yesAta]: 7n as never, [noAta]: 0n as never,
    });
    const r = await actions.trade.refundVoidIxs(read, { holder: signer(A), link: k.link });
    expect([r.yes, r.no, r.payout]).toEqual([7n, 0n, 3n]);
    const ix = r.ixs[1]!;
    const keys = keysOf(ix);
    expect(keys[12]).toBe(yesAta); // holder_yes
    expect(keys[13]).toBe(PROGRAM_IDS.markets); // holder_no left out (Anchor's none)
    expect(keys[14]).toBe(await pda.ata(A, pmMint)); // holder_collateral
    const both = await actions.trade.refundVoidIxs(read, { holder: signer(A), link: k.link, yes: 4n, no: 6n });
    expect(both.payout).toBe(5n);
    expect(keysOf(both.ixs[1]!)[13]).toBe(noAta);
    const st = actions.trade.voidRefundState({ status: MARKET_STATUS.VOID, endTs: 100n, voidAt: 500n });
    expect(st).toEqual({ void: true, refundEndsAt: 500 + VOID_REFUND_SECS });
    expect(MARKET_STALE_SECS).toBe(2 * 86_400);
  });

  it("market liquidity needs a creator bond of 125% at the 80% cap", async () => {
    expect(bondFor(100n)).toBe(125n);
    expect(bondFor(101n)).toBe(127n); // ceil: 126.25 -> 127 covers 101 at 80% (101.6)
    const ok = bondCheck({ bond: [1250n, 0n], exposure: [0n, 0n] }, 0, 1000n);
    expect(ok).toMatchObject({ ok: true, room: 1000n, short: 0n, need: 1250n });
    const short = bondCheck({ bond: [1000n, 0n], exposure: [500n, 0n] }, "play", 1000n);
    expect(short).toMatchObject({ ok: false, room: 300n, need: 1875n, short: 875n });
    expect(bondShortMessage(short, "The house")).toMatch(/^The house's bond covers .* Post .* more bond first\.$/);
    expect(bondShortMessage(ok)).toBe("");
    expect(bondShortMessage(bondCheck(null, 0, 1n))).toMatch(/not a registered creator/);
    const read = fakeReader({ [await pda.core.config()]: { exposureCapBps: 5000 }, [await pda.core.creator(A)]: { bond: [200n, 0n], exposure: [0n, 0n] } });
    expect(await creatorBondCheck(read, { creator: A, mode: 0, amount: 100n })).toMatchObject({ ok: true, capBps: 5000, room: 100n });
    void coreClient;
  });

  it("a creator call's verdict waits for watch_ends_at (raw 105); a house call's for lock_at", async () => {
    const stream = address("SysvarS1otHashes111111111111111111111111111");
    const call = new Uint8Array(callsClient.getCallSize()); call.set(callsClient.CALL_DISCRIMINATOR, 0);
    call.set(ae.encode(stream), 8);
    new DataView(call.buffer).setBigInt64(89, 1_700_000_012n, true);
    new DataView(call.buffer).setBigInt64(105, 1_700_000_050n, true);
    const sdata = (house: boolean) => { const d = new Uint8Array(callsClient.getStreamSize()); d.set(callsClient.STREAM_DISCRIMINATOR, 0); d[113] = house ? 1 : 0; return d; };
    expect(callsClient.getStreamDecoder().decode(sdata(true)).isHouse).toBe(true);
    for (const house of [true, false]) {
      const read = fakeReader({ [A]: { owner: PROGRAM_IDS.calls, data: call }, [stream]: { owner: PROGRAM_IDS.calls, data: sdata(house) } });
      expect(await subjectReadyAt(read, A)).toBe(house ? 1_700_000_012 : 1_700_000_050);
    }
  });

  it("decodes MarketLink.void_at and VoidRefunded, and has copy for the new errors", () => {
    const link = new Uint8Array(marketsClient.getMarketLinkSize()); link.set(marketsClient.MARKET_LINK_DISCRIMINATOR, 0);
    // void_at is followed by the P2-08 seed price (u16) and the P2-06 counted void tokens (two u64) and the NF-1 creator deposit count (u8) and the R4 is_house flag (bool)
    new DataView(link.buffer).setBigInt64(link.length - 8 - 16 - 2 - 1 - 1, 1_700_009_999n, true);
    expect(marketsClient.getMarketLinkDecoder().decode(link).voidAt).toBe(1_700_009_999n);
    const ev = marketsClient.getVoidRefundedEventEncoder().encode({ link: A, holder: B, yes: 10n, no: 4n, payout: 7n });
    const line = `Program data: ${getBase64Decoder().decode(ev)}`;
    expect(findEv<{ payout: bigint }>(parseEvents([line]), "VoidRefunded")?.payout).toBe(7n);
    for (const code of ["RefundNotReady", "RefundWindowOpen", "NotStale", "VerdictInFlight", "ExposureCapExceeded"]) expect(friendlyError(code)).toBeTruthy();
    expect(friendlyError("ExposureCapExceeded")).toMatch(/125%/);
    expect(marketsClient.ONAIR_MARKETS_ERROR__REFUND_NOT_READY).toBe(6020);
    expect(marketsClient.ONAIR_MARKETS_ERROR__VERDICT_IN_FLIGHT).toBe(6023);
  });
});

describe("mode units", () => {
  it("converts Play points (6 dp) and Real SOL (9 dp) exactly", () => {
    expect(toBase("play", 100)).toBe(100_000_000n);
    expect(toBase("real", 0.1)).toBe(100_000_000n);
    expect(toBase("real", 12.46)).toBe(12_460_000_000n);
    expect(fromBase("play", 1_500_000n)).toBe(1.5);
    expect(fromBase(1, 2_500_000_000n)).toBe(2.5);
  });
  it("shows Play in SOL-equivalent at 100 pts per SOL", () => {
    expect(toSolEq("play", toBase("play", 250))).toBe(2.5);
    expect(toSolEq("real", toBase("real", 2.5))).toBe(2.5);
  });
});

describe("math", () => {
  it("takes the 2% fee from the losing pool only", () => {
    expect(math.feeSplit(100_000_000n).total).toBe(2_000_000n);
    expect(math.payout(100n, 100n, 100n)).toBe(198n);
    expect(math.payout(50n, 200n, 1000n)).toBe(50n + (50n * 980n) / 200n);
  });
  it("multiplier is never below 1 and is 1 on an empty winning side", () => {
    expect(math.multiplier(0n, 100n, "YES")).toBe(1);
    expect(math.multiplier(100n, 0n, "YES")).toBe(1);
    expect(math.multiplier(100n, 100n, "NO")).toBeCloseTo(1.98);
  });
  it("ride index steps by (S + 0.98 L) / S", () => {
    const i1 = math.applyStep(math.INDEX_SCALE, 100n, 100n);
    expect(math.indexToNumber(i1)).toBeCloseTo(1.98);
    expect(math.rideValue(math.rideShares(1000n, math.INDEX_SCALE), i1)).toBe(1980n);
  });
  it("dispute bond clamps to 5..50 units", () => {
    expect(math.disputeBond(10n, 1n)).toBe(5n);
    expect(math.disputeBond(200n, 1n)).toBe(20n);
    expect(math.disputeBond(10_000n, 1n)).toBe(50n);
  });
});

describe("settle message", () => {
  it("is 155 bytes with the domain, program id, fields and the cluster tag at fixed offsets", () => {
    const root = new Uint8Array(32).fill(7);
    const tag = new Uint8Array(32).fill(0xab);
    const m = settle.settleMessage({ grade: 0, mode: 1, subject: A, outcome: 2, evidenceRoot: root, drandRound: 258n, clusterTag: tag });
    expect(m.length).toBe(155);
    expect(m.slice(123, 155).every((x) => x === 0xab)).toBe(true);
    // no tag given: zero (the default ProofConfig.cluster_tag)
    expect(settle.settleMessage({ grade: 0, mode: 1, subject: A, outcome: 2, evidenceRoot: root, drandRound: 258n }).slice(123).every((x) => x === 0)).toBe(true);
    expect(new TextDecoder().decode(m.slice(0, 15))).toBe("ONAIR_SETTLE_V1");
    expect(m[15]).toBe(0);
    expect(toHex(m.slice(16, 48))).toBe(toHex(new Uint8Array(ae.encode(PROGRAM_IDS.proof))));
    expect([m[48], m[49], m[82]]).toEqual([0, 1, 2]);
    expect(toHex(m.slice(50, 82))).toBe(toHex(new Uint8Array(ae.encode(A))));
    expect(m.slice(83, 115).every((x) => x === 7)).toBe(true);
    expect(new DataView(m.buffer).getBigUint64(115, true)).toBe(258n);
  });
  it("ed25519 precompile data points inside its own instruction", () => {
    const ix = settle.ed25519Ix(new Uint8Array(32), new Uint8Array(64), new Uint8Array(123));
    expect(ix.data!.length).toBe(112 + 123);
    expect(ix.data![0]).toBe(1);
  });
});

describe("frames (proof worker vectors)", () => {
  const v = JSON.parse(readFileSync(new URL("./vectors/frame_merkle.json", import.meta.url), "utf8")) as { trees: { frames: string[]; leaves: string[]; root: string; proofs: FrameProof[] }[] };
  const bytes = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));
  it("recomputes every leaf, root and proof", () => {
    expect(v.trees.length).toBeGreaterThan(3);
    for (const t of v.trees) {
      const leaves = t.frames.map((f) => frameLeaf(bytes(f)));
      expect(leaves.map(toHex)).toEqual(t.leaves);
      expect(toHex(frameMerkleRoot(leaves))).toBe(t.root);
      for (const p of t.proofs) expect(verifyFrameProof(p, t.root)).toBe(true);
    }
  });
  it("rejects a proof moved to another index or a wrong root", () => {
    const t = v.trees.find((x) => x.proofs.length > 2)!;
    const p = t.proofs[1]!;
    expect(verifyFrameProof({ ...p, index: p.index + 1 }, t.root)).toBe(false);
    expect(verifyFrameProof(p, t.root.replace(/^./, (c) => (c === "0" ? "1" : "0")))).toBe(false);
  });
});

describe("txComputeUnits", () => {
  it("sums top-level consumption when a CPI into a native program logs no consumed line", () => {
    const logs = [
      "Program ComputeBudget111111111111111111111111111111 invoke [1]", "Program ComputeBudget111111111111111111111111111111 success",
      "Program Prog1111111111111111111111111111111111111 invoke [1]",
      "Program 11111111111111111111111111111111 invoke [2]", "Program 11111111111111111111111111111111 success",
      "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA invoke [2]", "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA consumed 4500 of 390000 compute units", "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA success",
      "Program Prog1111111111111111111111111111111111111 consumed 20000 of 400000 compute units", "Program Prog1111111111111111111111111111111111111 success",
      "Program Prog2222222222222222222222222222222222222 invoke [1]", "Program Prog2222222222222222222222222222222222222 consumed 3000 of 380000 compute units", "Program Prog2222222222222222222222222222222222222 success",
    ];
    expect(txComputeUnits(logs)).toBe(23000);
  });
});

describe("studio helpers (show packs, coin meta hash, DBC pool)", () => {
  const { createHash } = require("node:crypto") as typeof import("node:crypto");
  const sha = (...p: ArrayLike<number>[]) => new Uint8Array(createHash("sha256").update(Buffer.concat(p.map((x) => Buffer.from(x)))).digest());
  it("question commitment matches onair_proof messages::question_commitment", async () => {
    const { proof } = (await import("../src")).actions;
    const q = await proof.questionHash("Is the line over 20 people?");
    expect(q).toEqual(sha(new TextEncoder().encode("Is the line over 20 people?")));
    const salt = new Uint8Array(32).fill(9);
    const want = sha(new TextEncoder().encode("ONAIR_COMMIT_Q1\0"), ae.encode(A), q, new Uint8Array([1]), salt);
    expect(await proof.questionCommitment(A, q, 1, salt)).toEqual(want);
    expect(await proof.questionCommitment(A, q, 2, salt)).not.toEqual(want);
  });
  it("pack subject is per creator and pack id", async () => {
    const { proof } = (await import("../src")).actions;
    const s = await proof.packSubject(A, "abc");
    expect(s).toBe(await proof.packSubject(A, "abc"));
    expect(s).not.toBe(await proof.packSubject(B, "abc"));
    expect(s).not.toBe(await proof.packSubject(A, "abd"));
  });
  it("meta hash matches onair_coins and the pool PDA orders mints by bytes", async () => {
    const { coins } = (await import("../src")).actions;
    const want = sha(Buffer.from("Kettle Club\0KETTLE\0https://m.test/K"));
    expect(await coins.metaHash("Kettle Club", "KETTLE", "https://m.test/K")).toEqual(want);
    const cfg = address("11111111111111111111111111111112");
    expect(await coins.dbcPool(cfg, A, B)).toBe(await coins.dbcPool(cfg, A, B));
    expect(typeof (await coins.dbcPool(cfg, B, A))).toBe("string");
  });
});

describe("wave 1h clients", () => {
  it("latestCut is the end minus max(300 s, a quarter of the time left)", () => {
    expect(latestCut(1_000, 1_600)).toBe(1_300n); // 600 s left: the 300 s floor
    expect(latestCut(0, 4_000)).toBe(3_000n); // a quarter of 4,000 s
    expect(cutCheck({ now: 0, endTs: 4_000, cutTs: 3_000 })).toEqual({ ok: true, latest: 3_000n });
    expect(cutCheck({ now: 0, endTs: 4_000, cutTs: 3_001 }).ok).toBe(false);
  });
  it("oiRoom caps each side at 2 x oi_cap x that side's price", () => {
    expect(sideCap(1_000n, "LONG", 500_000n)).toBe(1_000n);
    expect(sideCap(1_000n, "LONG", 250_000n)).toBe(500n);
    expect(sideCap(1_000n, "SHORT", 250_000n)).toBe(1_500n);
    const r = oiRoom({ oiCap: 1_000n, oiLong: 400n, oiShort: 2_000n }, 500_000n);
    expect(r.long).toEqual({ cap: 1_000n, open: 400n, room: 600n });
    expect(r.short).toEqual({ cap: 1_000n, open: 2_000n, room: 0n });
  });
  it("errors and accounts: MarkLagging, OpenInterestCap, oi_cap, optional settle_outcome verdict, Dispute.market_subject", () => {
    expect(friendlyError("MarkLagging")).toMatch(/catching up/);
    expect(friendlyError("OpenInterestCap")).toMatch(/side of the perp is full/);
    expect(friendlyError("BadCut")).toMatch(/5 minutes/);
    // a fresh market's warm-up refusal reads as plain words, not the program's "poke again later"
    expect(friendlyError("MarkWarmingUp")).toBe("This market's price is still settling. Try again in a minute.");
    // the trading window's refusals read as plain words too (a live market past its end said "dry run failed")
    expect(friendlyError("PastCut")).toBe("Trading has stopped on this perp. It settles at the market's result.");
    expect(friendlyError("CloseOnly")).toMatch(/close-only/);
    expect(friendlyError("MarketExpired")).toMatch(/Trading on this market has ended/);
    expect(perpsClient.ONAIR_PERPS_ERROR__MARK_LAGGING).toBe(6031);
    expect(perpsClient.ONAIR_PERPS_ERROR__OPEN_INTEREST_CAP).toBe(6032);
    const pm = perpsClient.getPerpMarketDecoder();
    expect(pm.decode(perpsClient.getPerpMarketEncoder().encode({ ...pm.decode(new Uint8Array(perpsClient.getPerpMarketSize())), oiCap: 77n })).oiCap).toBe(77n);
    const so = perpsClient.getSettleOutcomeInstruction({ signer: createNoopSigner(B), perpMarket: B, position: B, owner: B, ownerToken: B, escrow: B, tempoVault: B, tempoTreasury: B, marketLink: B } as never);
    expect(so.accounts.some((a) => a.address === PROGRAM_IDS.perps)).toBe(true); // the absent verdict is the program id
    const d = proofClient.getDisputeDecoder();
    expect(d.decode(proofClient.getDisputeEncoder().encode({ ...d.decode(new Uint8Array(proofClient.getDisputeSize())), marketSubject: true })).marketSubject).toBe(true);
  });
});

describe("R4 interface additions", () => {
  it("has builders and decoders for bind_damm_vault_from_pool, delist_market, MarketLink.is_house and Vote.last_vetoer", async () => {
    expect(typeof coinsClient.getBindDammVaultFromPoolInstruction).toBe("function");
    expect(typeof perpsClient.getDelistMarketInstruction).toBe("function");
    // ZR5: delist takes the dust sweep account and the relist-lock marker; create_market takes the marker too
    const zlink = address("SysvarRent111111111111111111111111111111111");
    const signer = createNoopSigner(address("SysvarC1ock11111111111111111111111111111111"));
    const dm = await pda.perps.delistMarker(zlink);
    expect(dm).toBe((await perpsClient.findDelistMarkerPda({ marketLink: zlink }, { programAddress: PROGRAM_IDS.perps }))[0]);
    const ixd = await admin.delistPerpMarketIx({ admin: signer, marketLink: zlink, marketCreator: zlink });
    expect(ixd.accounts!.some((a) => a.address === dm)).toBe(true);
    expect(ixd.accounts!.length).toBe(11);
    const link = new Uint8Array(marketsClient.getMarketLinkSize()); link.set(marketsClient.MARKET_LINK_DISCRIMINATOR, 0);
    link[link.length - 1] = 1;
    expect(marketsClient.getMarketLinkDecoder().decode(link).isHouse).toBe(true);
    const vote = new Uint8Array(coinsClient.getVoteSize()); vote.set(coinsClient.VOTE_DISCRIMINATOR, 0);
    expect(coinsClient.getVoteDecoder().decode(vote).lastVetoer).toBeDefined();
  });
});
