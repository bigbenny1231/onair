/**
 * ChainPort on @onair/sdk. Reads go through the SDK reader / lister, writes through the SDK instruction
 * builders and Onair.send, signed by the WalletManager's signer. Calls, rides and cash-outs use a session
 * key when the wallet is an extension (one approval, then local signing up to the cap). Play needs points
 * in the internal onair_calls Wallet: a call tops it up from the PTS token account in the same approval.
 */
import { actions, admin, MODE, modeMint, modeName, Onair, OUTCOME, PANEL_KIND, pda, planSession, RIDE_STATUS, subjectCreator, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, toBase, unwrapSolIxs, wrapSolIxs } from "@onair/sdk";
import { createSolanaRpcSubscriptions, type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import type { Mode } from "../types";
import type { SolanaConfig } from "./config";
import type { CallView, ChainPort, TxResult } from "./port";
import type { WalletManager } from "./wallet";

const DEFAULT = "11111111111111111111111111111111";
const hex = (b: ArrayLike<number>) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const mOf = (code: number): Mode => modeName(code as 0 | 1);
const code = (m: Mode) => (m === "play" ? MODE.PLAY : MODE.REAL);
const opt = (a: string) => (a === DEFAULT ? undefined : a);
const ws = (rpc: string, wsUrl: string) => wsUrl || rpc.replace(/^http/, "ws");

export function sdkPort(cfg: SolanaConfig, wallet: WalletManager): ChainPort {
  const onair = new Onair({ rpcUrl: cfg.rpcUrl });
  const { read, list } = onair;
  const subs = createSolanaRpcSubscriptions(ws(cfg.rpcUrl, cfg.wsUrl));
  let clockSkew = 0;
  const syncClock = () => onair.now().then((t) => { clockSkew = t * 1000 - Date.now(); }).catch(() => undefined);
  void syncClock(); setInterval(syncClock, 60_000);
  const nowSecs = () => Math.floor((Date.now() + clockSkew) / 1000);

  const signer = (): TransactionSigner => { if (!wallet.signer) throw new Error("Connect a wallet first"); return wallet.signer; };
  const ok = (r: { signature: string; events: { name: string; data: Record<string, unknown> }[] }): TxResult => ({ signature: r.signature, events: r.events.map((e) => ({ name: e.name, data: e.data })) });
  const send = async (ixs: Instruction[], payer: TransactionSigner = signer(), computeUnits = 400_000) => ok(await onair.send(ixs, payer, { computeUnits }));
  /** Wave 1h: perp opens and closes refuse with MarkLagging while the mark catches up with a pool move; poke again and retry. */
  const MARK_RETRIES = 3;
  async function retryLagging<T>(f: () => Promise<T>): Promise<T> {
    for (let i = 0; ; i++) {
      try { return await f(); } catch (e) {
        if (i >= MARK_RETRIES || (e as { code?: string }).code !== "MarkLagging") throw e;
        await new Promise((r) => setTimeout(r, 3_000));
      }
    }
  }
  /** pm-AMM swaps solve the invariant numerically; 400k is not always enough (1.4M is the per-transaction cap). */
  const PM_AMM_CU = 1_000_000;
  /** Verdict / FrameRoot are seeded by the subject owner's Creator PDA, which never changes for a subject. */
  const creators = new Map<string, Promise<Address | undefined>>();
  async function proofKeys(subject: string) {
    let p = creators.get(subject);
    if (!p) { p = subjectCreator(read, A(subject)).catch(() => undefined); creators.set(subject, p); }
    const creator = await p;
    if (!creator) { creators.delete(subject); return undefined; }
    return { creator, verdict: await pda.proof.verdict(creator, A(subject)), frames: await pda.proof.frames(creator, A(subject)) };
  }
  const A = (s: string) => s as Address;

  async function tokenBal(owner: string, mint: string) {
    const prog = (await read.ownerOf(A(mint))) ?? TOKEN_PROGRAM;
    return onair.client.tokenBalance(await pda.ata(A(owner), A(mint), prog === TOKEN_2022_PROGRAM ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM));
  }
  async function internal(owner: string, m: Mode) { return (await read.wallet(await pda.calls.wallet(A(owner), code(m))))?.balance ?? 0n; }

  /** Instructions that make sure the internal Wallet holds `amount` (deposit the shortfall from the token account / SOL). */
  async function topUp(owner: TransactionSigner, m: Mode, amount: bigint): Promise<Instruction[]> {
    const have = await internal(owner.address, m);
    if (have >= amount) return [];
    return actions.calls.depositIxs({ owner, mode: code(m), amount: amount - have });
  }

  /**
   * Signer, fee payer and pre-instructions for a quick action (call, ride). Without sessions the owner signs
   * the top-up and the action together. With sessions the first approval tops up the internal Wallet for the
   * whole session (up to the cap and what the owner holds) and creates the session key; later actions are
   * signed by the key with no approval until the cap, the expiry or the balance runs out.
   */
  async function quickSigner(m: Mode, amount: bigint): Promise<{ s: TransactionSigner; pre: Instruction[] }> {
    const owner = signer();
    if (!wallet.wantsSession) return { s: owner, pre: await topUp(owner, m, amount) };
    const live = wallet.liveSession(nowSecs(), amount);
    if (live) {
      const pre = await topUp(owner, m, amount);
      if (pre.length) await send(pre, owner);
      return { s: live.key, pre: [] };
    }
    const held = m === "play" ? await tokenBal(owner.address, await modeMint(0)) : (await onair.client.lamports(owner.address)) - 80_000_000n; // keep fees + session funding
    const have = await internal(owner.address, m);
    const avail = have + (held > 0n ? held : 0n);
    const target = amount > avail ? amount : avail < cfg.sessionCap ? avail : cfg.sessionCap;
    const { plan, ixs } = await planSession({ owner, nowSecs: nowSecs(), ttlSecs: cfg.sessionTtlSecs, spendCap: cfg.sessionCap });
    await send([...(await topUp(owner, m, target)), ...ixs], owner); // the one approval
    wallet.session = { key: plan.signer, expiresAt: Number(plan.expiresAt), cap: plan.spendCap, spent: 0n };
    return { s: plan.signer, pre: [] };
  }
  const spend = (amount: bigint) => { if (wallet.session) wallet.session.spent += amount; };

  async function callView(address: string): Promise<CallView | undefined> {
    const c = await read.call(A(address));
    if (!c) return undefined;
    const s = await read.stream(c.stream);
    return {
      address, stream: c.stream, index: Number(c.index), mode: mOf(s?.mode ?? 0), phase: c.phase, outcome: c.outcome,
      questionHash: hex(c.questionHash), openedAt: Number(c.openedAt), lockAt: Number(c.lockAt), watchStartsAt: Number(c.watchStartsAt), watchEndsAt: Number(c.watchEndsAt),
      drandRound: Number(c.drandRound), yesPool: c.yesPool, noPool: c.noPool, ride: opt(c.ride), surviveSide: c.surviveSide, riderPool: c.riderPool,
    };
  }

  async function withDelta<T>(owner: string, mint: string, run: () => Promise<T>) {
    const before = await tokenBal(owner, mint);
    const r = await run();
    return { r, delta: (await tokenBal(owner, mint)) - before };
  }
  const unwrapIfReal = async (m: Mode) => { if (m === "real") await send(await unwrapSolIxs(signer())); };

  return {
    owner: () => wallet.owner,
    onOwner: (cb) => wallet.on(cb),
    async connect() {
      const a = await wallet.connect();
      if (wallet.kind === "burner") {
        // Devnet / localnet Play burner: airdrop fee SOL, then claim the daily points.
        try { if ((await onair.client.lamports(a)) < 50_000_000n) { const sig = await onair.rpc.requestAirdrop(a, 1_000_000_000n as never).send(); await waitSig(String(sig)); } } catch { /* faucet limits */ }
        try { await send([await actions.core.claimDailyIx(signer())]); } catch { /* already claimed today */ }
      }
      return a;
    },
    signMessage: (message) => wallet.signMessage(message),
    nowSecs,

    async stream(address) {
      const s = await read.stream(A(address));
      return s ? { address, mode: mOf(s.mode), isHouse: s.isHouse, nextCall: Number(s.nextCall), activeRide: opt(s.activeRide), creator: s.creator } : undefined;
    },
    call: callView,
    async callAt(stream, index) { const address = await pda.calls.call(A(stream), index); return { address, view: await callView(address) }; },
    async ride(address) {
      const r = await read.ride(A(address));
      return r ? { address, stream: r.stream, id: Number(r.id), status: r.status, surviveSide: r.surviveSide, questionHash: hex(r.questionHash), index: r.index, totalShares: r.totalShares, balance: r.balance, rungCall: opt(r.rungCall), rungs: r.rungs, riders: r.riders } : undefined;
    },
    async callPosition(call, owner) { const p = await read.position(await pda.calls.position(A(call), A(owner))); return p ? { yes: p.yesAmount, no: p.noAmount, claimed: p.claimed, payout: p.payout } : undefined; },
    async rider(ride, owner) { const p = await read.rider(await pda.calls.rider(A(ride), A(owner))); return p ? { shares: p.shares, stake: p.stake, entryIndex: p.entryIndex, cashedOut: p.cashedOut, payout: p.payout } : undefined; },
    async balances(owner) {
      // Spendable per mode: the internal calls Wallet plus what the owner holds (PTS token account; SOL + wSOL).
      const [ip, ir, pts, lam, wsol] = await Promise.all([internal(owner, "play"), internal(owner, "real"), tokenBal(owner, await modeMint(0)), onair.client.lamports(A(owner)), tokenBal(owner, await modeMint(1))]);
      return { play: ip + pts, real: ir + lam + wsol };
    },
    async eligible(owner) { return !!(await read.profile(await pda.core.profile(A(owner))))?.eligible; },
    async perp(address) {
      const p = await read.perpMarket(A(address));
      return p ? { address, mode: mOf(p.mode), lastMark: p.lastMark, lastMarkTs: Number(p.lastMarkTs), borrowBpsHour: p.borrowBpsHour, maxLeverage: p.maxLeverage, gainCapK: p.gainCapK, settled: p.settledAt > 0n } : undefined;
    },
    async perpPosition(address) {
      const p = await read.perpPosition(A(address));
      return p ? { address, market: p.market, side: p.side === 0 ? "LONG" : "SHORT", leverage: p.leverage, collateral: p.collateral, notional: p.notional, entry: p.entry, koYes: p.koYes, reserve: p.reserve, openFee: p.openFee, openedAt: Number(p.openedAt) } : undefined;
    },
    async market(link) {
      const l = await read.marketLink(A(link)); if (!l) return undefined;
      const pm = await read.pmMarket(l.pmMarket); if (!pm) return undefined;
      return { link, mode: mOf(l.mode), reserveYes: pm.reserveYes, reserveNo: pm.reserveNo, resolved: pm.resolved, outcome: l.outcome, status: l.status, endTs: Number(l.endTs), voidAt: Number(l.voidAt) };
    },
    tokenBalance: tokenBal,
    async verdict(subject) {
      const k = await proofKeys(subject); if (!k) return undefined;
      const v = await read.verdict(k.verdict);
      return v ? { subject, grade: v.grade, status: v.status, outcome: v.outcome, evidenceRoot: hex(v.evidenceRoot), drandRound: Number(v.drandRound), settledAt: Number(v.settledAt), disputeEndsAt: Number(v.disputeEndsAt), confidenceBps: v.confidenceBps, modelsAgree: v.modelsAgree, pot: v.pot, mode: mOf(v.mode) } : undefined;
    },
    async frameRoot(subject) {
      const k = await proofKeys(subject); if (!k) return undefined;
      const f = await read.frameRoot(k.frames);
      return f ? { subject, root: hex(f.root), frameCount: f.frameCount, firstTs: Number(f.firstTs), lastTs: Number(f.lastTs), committedAt: Number(f.committedAt) } : undefined;
    },
    async creator(authority) {
      const c = await read.creator(await pda.core.creator(A(authority)));
      return c ? { bond: { play: c.bond[0] ?? 0n, real: c.bond[1] ?? 0n }, exposure: { play: c.exposure[0] ?? 0n, real: c.exposure[1] ?? 0n }, feedKey: c.feedKey } : undefined;
    },
    async resolvers() { return (await list.resolvers()).map(({ data: r }) => ({ wallet: r.wallet, stake: r.stake, votesCorrect: r.votesCorrect, votesWrong: r.votesWrong, votesMissed: r.votesMissed })); },
    async disputes() {
      const ds = await list.disputes();
      return Promise.all(ds.map(async ({ address, data: x }) => ({ address, verdict: x.verdict, subject: (await read.verdict(x.verdict))?.subject, disputer: x.disputer, bond: x.bond, mode: mOf(x.mode), status: x.status, openedAt: Number(x.openedAt), marketSubject: x.marketSubject === true })));
    },
    onAccount(address, cb) {
      const ctl = new AbortController();
      (async () => {
        try {
          const it = await subs.accountNotifications(A(address), { commitment: "confirmed", encoding: "base64" }).subscribe({ abortSignal: ctl.signal });
          for await (const _n of it) { void _n; cb(); }
        } catch { /* closed or websocket unavailable: callers also poll */ }
      })();
      return () => ctl.abort();
    },

    async placeCall({ stream, call, side, amount, mode: m }) {
      const owner = signer();
      const { s, pre } = await quickSigner(m, amount);
      const ix = await actions.calls.placeCallIx(read, { owner: owner.address, signer: s, stream: A(stream), call: A(call), side, amount });
      const r = await send([...pre, ix], s);
      spend(amount);
      return r;
    },
    async claim({ call, owner }) {
      const payer = wallet.liveSession(nowSecs(), 0n)?.key ?? signer();
      return send([await actions.calls.claimIx(read, { call: A(call), owner: A(owner) })], payer);
    },
    async joinRide({ ride, amount, mode: m }) {
      const owner = signer();
      const { s, pre } = await quickSigner(m, amount);
      const r = await send([...pre, await actions.calls.joinRideIx(read, { owner: owner.address, signer: s, ride: A(ride), stake: amount })], s);
      spend(amount);
      return r;
    },
    async cashOut({ ride }) {
      const owner = signer();
      const s = wallet.liveSession(nowSecs(), 0n)?.key ?? owner;
      const rv = await read.ride(A(ride));
      if (!rv || rv.status === RIDE_STATUS.BUSTED) throw new Error("This ride is over");
      return send([await actions.calls.cashOutIx(read, { owner: owner.address, signer: s, ride: A(ride) })], s);
    },
    async marketBuy({ link, side, amount, mode: m }) {
      const owner = signer();
      const l = await read.marketLink(A(link)); const pm = l && (await read.pmMarket(l.pmMarket));
      if (!pm) throw new Error("Market not found");
      const { r, delta } = await withDelta(owner.address, side === "YES" ? pm.yesMint : pm.noMint, async () => send(await actions.trade.marketBuyIxs(read, { trader: owner, link: A(link), side, amount, wrapLamports: m === "real" ? amount : undefined }), owner, PM_AMM_CU));
      return { ...r, shares: delta };
    },
    async marketSell({ link, side, shares, mode: m }) {
      const owner = signer();
      const l = await read.marketLink(A(link)); const pm = l && (await read.pmMarket(l.pmMarket));
      if (!pm) throw new Error("Market not found");
      const { r, delta } = await withDelta(owner.address, pm.collateralMint, async () => send(await actions.trade.marketSellIxs(read, { trader: owner, link: A(link), side, amount: shares }), owner, PM_AMM_CU));
      await unwrapIfReal(m);
      return { ...r, proceeds: delta };
    },
    async marketRefund({ link, mode: m }) {
      const owner = signer();
      const l = await read.marketLink(A(link)); const pm = l && (await read.pmMarket(l.pmMarket));
      if (!pm) throw new Error("Market not found");
      const rf = await actions.trade.refundVoidIxs(read, { holder: owner, link: A(link) });
      if (rf.yes + rf.no === 0n) throw new Error("No shares of this market to refund");
      const { r, delta } = await withDelta(owner.address, pm.collateralMint, async () => send(rf.ixs, owner, PM_AMM_CU));
      await unwrapIfReal(m);
      return { ...r, payout: delta > 0n ? delta : rf.payout, yes: rf.yes, no: rf.no };
    },
    async perpOpen({ perp, side, collateral, leverage, mode: m }) {
      const owner = signer();
      const pm = await read.perpMarket(A(perp)); if (!pm) throw new Error("Perp not found");
      const fee = (collateral * BigInt(leverage) * BigInt(pm.openFeeBps)) / 10_000n;
      const { ixs, position } = await actions.trade.openPerpIxs(read, { owner, perpMarket: A(perp), side, collateral, leverage, wrapLamports: m === "real" ? collateral + fee + 10_000n : undefined });
      // a fresh mark sample in front (the program asks clients to bundle it); opens wait for a 15 s mark warmup
      return { ...(await retryLagging(async () => send([await actions.trade.pokeMarkIx(read, A(perp)), ...ixs]))), position };
    },
    async perpClose({ position, mode: m }) {
      const owner = signer();
      const p = await read.perpPosition(A(position)); const pm = p && (await read.perpMarket(p.market));
      if (!pm) throw new Error("Position not found");
      const { r, delta } = await withDelta(owner.address, pm.mint, async () => retryLagging(async () => send([await actions.trade.pokeMarkIx(read, p.market), await actions.trade.closePerpIx(read, { owner, position: A(position) })])));
      await unwrapIfReal(m);
      return { ...r, out: delta };
    },
    async coinBuy({ mint, amount, mode: m }) {
      const owner = signer();
      const { r, delta } = await withDelta(owner.address, mint, async () => send(await actions.trade.coinBuyIxs(read, { trader: owner, baseMint: A(mint), amountIn: amount, wrapLamports: m === "real" ? amount : undefined })));
      return { ...r, tokens: delta };
    },
    async coinSell({ mint, tokens, mode: m }) {
      const owner = signer();
      const quote = await modeMint(code(m));
      const { r, delta } = await withDelta(owner.address, quote, async () => send(await actions.trade.coinSellIxs(read, { trader: owner, baseMint: A(mint), amountIn: tokens })));
      await unwrapIfReal(m);
      return { ...r, out: delta };
    },
    async vaultDeposit({ kind, amount, mode: m }) {
      const owner = signer();
      const pre = m === "real" ? await wrapSolIxs(owner, amount) : [];
      return send([...pre, await admin.vaultDepositIx({ owner, kind, mode: code(m), amount })]);
    },
    async stakeResolver() { return send([await actions.proof.stakeResolverIx(signer())]); },
    async openDispute({ subject, claimedOutcome }) {
      const k = await proofKeys(subject); if (!k) throw new Error("No verdict for this yet");
      const v = await read.verdict(k.verdict);
      const unit = toBase(mOf(v?.mode ?? 0), 1);
      const bond = v ? (v.pot / 10n < 5n * unit ? 5n * unit : v.pot / 10n > 50n * unit ? 50n * unit : v.pot / 10n) : 0n;
      return send(await actions.proof.openDisputeIxs(read, { disputer: signer(), subject: A(subject), creator: k.creator, claimedOutcome, wrapLamports: v?.mode === 1 ? bond : undefined }));
    },
    async vote({ subject, uphold }) {
      const k = await proofKeys(subject); if (!k) throw new Error("Dispute closed");
      const verdict = k.verdict;
      const [v, d] = await Promise.all([read.verdict(verdict), read.dispute(await pda.proof.dispute(verdict))]);
      if (!v || !d) throw new Error("Dispute closed");
      const choice = uphold ? d.claimedOutcome : v.outcome || OUTCOME.VOID;
      return send([await actions.proof.voteIx(read, { voter: signer(), subject: A(subject), creator: k.creator, kind: PANEL_KIND.DISPUTE, choice })]);
    },
    async postBond({ amount, mode: m }) { return send(await actions.core.postBondIxs(signer(), code(m), amount)); },
  };

  async function waitSig(sig: string) {
    for (let i = 0; i < 40; i++) {
      const { value } = await onair.rpc.getSignatureStatuses([sig as never]).send();
      if (value[0]?.confirmationStatus) return;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}
