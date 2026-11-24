/**
 * ChainPort on @onair/sdk. Reads go through the SDK reader / lister, writes through the SDK instruction
 * builders and Onair.send, signed by the WalletManager's signer. Calls, rides and cash-outs use a session
 * key when the wallet is an extension (one approval, then local signing up to the cap). Play needs points
 * in the internal onair_calls Wallet: a call tops it up from the PTS token account in the same approval.
 */
import { actions, admin, decode, endSessionIxs, ensureAtaIx, MODE, modeMint, modeName, Onair, OUTCOME, PANEL_KIND, pda, planSession, RIDE_STATUS, sessionKeyFromBytes, subjectCreator, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, VAULT_KIND, unwrapSolIxs, wrapSolIxs } from "@onair/sdk";
import { AccountRole, createSolanaRpcSubscriptions, type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import type { Mode } from "../types";
import type { SolanaConfig } from "./config";
import type { CallView, ChainPort, TxResult, WithdrawRequestView } from "./port";
import { slippageBps } from "../settings";
import type { WalletManager } from "./wallet";
import { clearHint, loadHint, loadSecret, saveHint, seedFromSignature, sessionMessage } from "./sessionStore";

const DEFAULT = "11111111111111111111111111111111";
const hex = (b: ArrayLike<number>) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const mOf = (code: number): Mode => modeName(code as 0 | 1);
const code = (m: Mode) => (m === "play" ? MODE.PLAY : MODE.REAL);
const opt = (a: string) => (a === DEFAULT ? undefined : a);
const ws = (rpc: string, wsUrl: string) => wsUrl || rpc.replace(/^http/, "ws");
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
/** System program transfer, so the owner can top a session key up inside the approval of the action it signs. */
const transferLamports = (from: TransactionSigner, to: Address, lamports: bigint): Instruction => {
  const data = new Uint8Array(12); const dv = new DataView(data.buffer); dv.setUint32(0, 2, true); dv.setBigUint64(4, lamports, true);
  return { programAddress: SYSTEM_PROGRAM, accounts: [{ address: from.address, role: AccountRole.WRITABLE_SIGNER, signer: from } as never, { address: to, role: AccountRole.WRITABLE }], data };
};
/** A session key pays the fee and the Position rent (107 bytes, 1,635,600 lamports) of every distinct call it places. */
const SESSION_KEY_LAMPORTS = 80_000_000n;
const PER_CALL_LAMPORTS = 1_700_000n;
/** What a first session approval moves into the app's wallet at most (the rest of the cap only bounds what the key may spend). */
const SESSION_DEPOSIT: Record<Mode, bigint> = { play: 5_000_000_000n, real: 500_000_000n };
const DEFAULT_DISPUTE_UNIT: Record<Mode, bigint> = { play: 1_000_000n, real: 10_000_000n };
const TOKEN_AMOUNT_OFFSET = 64;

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
  const safe = async <T,>(f: () => Promise<T>): Promise<T | undefined> => { try { return await f(); } catch { return undefined; } };

  async function tokenBal(owner: string, mint: string) {
    const prog = (await read.ownerOf(A(mint))) ?? TOKEN_PROGRAM;
    return onair.client.tokenBalance(await pda.ata(A(owner), A(mint), prog === TOKEN_2022_PROGRAM ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM));
  }
  async function tokenAddr(owner: string, mint: string) {
    const prog = (await read.ownerOf(A(mint))) ?? TOKEN_PROGRAM;
    return pda.ata(A(owner), A(mint), prog === TOKEN_2022_PROGRAM ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM);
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
    if (!live && wallet.session) await endSessionQuiet(); // expired or cap used up: revoke it and take its lamports back
    if (live) {
      const pre = await topUp(owner, m, amount);
      // The key pays rent and fees for each distinct call: when it runs low the owner signs this action and tops it up in the same approval.
      const keyBalance = await onair.client.lamports(live.key.address).catch(() => SESSION_KEY_LAMPORTS);
      if (keyBalance < 3n * PER_CALL_LAMPORTS) return { s: owner, pre: [...pre, transferLamports(owner, live.key.address, SESSION_KEY_LAMPORTS)] };
      if (pre.length) await send(pre, owner);
      return { s: live.key, pre: [] };
    }
    const held = m === "play" ? await tokenBal(owner.address, await modeMint(0)) : (await onair.client.lamports(owner.address)) - (SESSION_KEY_LAMPORTS + 20_000_000n); // keep fees + the key's funds
    const have = await internal(owner.address, m);
    const avail = have + (held > 0n ? held : 0n);
    // Move only what the user's quick actions need: the bet itself, topped up to a modest session budget (Withdraw gives it back).
    const budget = avail < SESSION_DEPOSIT[m] ? avail : SESSION_DEPOSIT[m];
    const target = amount > budget ? amount : budget;
    // The key is derived from a signed message (or random as a fallback) so a reload can find it again: see sessionStore.ts.
    const { key, derived, secret } = await newSessionKey(owner.address);
    const { plan, ixs } = await planSession({ owner, nowSecs: nowSecs(), ttlSecs: cfg.sessionTtlSecs, spendCap: cfg.sessionCap, feeLamports: SESSION_KEY_LAMPORTS, key });
    await send([...(await topUp(owner, m, target)), ...ixs], owner); // the one approval
    wallet.session = { key: plan.signer, expiresAt: Number(plan.expiresAt), cap: plan.spendCap, spent: 0n };
    saveHint({ owner: owner.address, signer: plan.signer.address, expiresAt: Number(plan.expiresAt), cap: plan.spendCap.toString(), derived }, secret);
    return { s: plan.signer, pre: [] };
  }
  /** Revoke the session token and sweep what is left on the key back to the owner. */
  async function endSessionIxsFor(): Promise<Instruction[]> {
    const s = wallet.session; if (!s) return [];
    const left = await onair.client.lamports(s.key.address).catch(() => 0n);
    return endSessionIxs({ owner: signer(), session: s.key, leftoverLamports: left });
  }
  /** A failed end keeps the stored hint, so the next connect sweeps the key (recoverSession). */
  async function endSessionQuiet() { const o = signer().address; try { await send(await endSessionIxsFor(), signer()); clearHint(o); } catch { /* recoverSession retries on the next connect */ } wallet.session = undefined; }
  /** A fresh session key: derived from the wallet's signature when it can sign messages (recoverable after a reload), else random. */
  async function newSessionKey(owner: string) {
    if (wallet.canSignMessage) {
      try { return { key: await sessionKeyFromBytes(await seedFromSignature(await wallet.signMessage(sessionMessage(owner)))), derived: true, secret: undefined as Uint8Array | undefined }; } catch { /* declined: use a random key */ }
    }
    const secret = crypto.getRandomValues(new Uint8Array(32));
    return { key: await sessionKeyFromBytes(secret), derived: false, secret };
  }
  /**
   * After a reload or a reconnect: find the session key this wallet left behind. A live session is resumed (spent comes from the
   * on-chain token); an expired or used-up one is revoked and its lamports swept back to the owner, in one transaction.
   */
  const recoverTried = new Set<string>();
  async function recoverSession(): Promise<"none" | "resumed" | "swept"> {
    const owner = wallet.owner; if (!owner || wallet.session || recoverTried.has(owner)) return "none";
    recoverTried.add(owner); // once per page load: a declined prompt is not asked again until the next reload
    const hint = loadHint(owner); if (!hint) return "none";
    const [tokenPda, lamports] = await Promise.all([pda.calls.session(A(owner), A(hint.signer)), onair.client.lamports(A(hint.signer)).catch(() => 0n)]);
    const token = await safe(() => read.session(tokenPda));
    if (!token && lamports === 0n) { clearHint(owner); return "none"; }
    let key;
    if (hint.derived) { if (!wallet.canSignMessage) return "none"; key = await sessionKeyFromBytes(await seedFromSignature(await wallet.signMessage(sessionMessage(owner)))); }
    else { const secret = loadSecret(owner); if (!secret) { clearHint(owner); return "none"; } key = await sessionKeyFromBytes(secret); }
    if (key.address !== hint.signer) return "none"; // a wallet whose signatures are not deterministic: leave the hint, nothing to guess
    if (token && nowSecs() < Number(token.expiresAt) - 30 && token.spent < token.spendCap && lamports >= 3n * PER_CALL_LAMPORTS) {
      wallet.session = { key, expiresAt: Number(token.expiresAt), cap: token.spendCap, spent: token.spent };
      return "resumed";
    }
    await send(await endSessionIxs({ owner: signer(), session: key, leftoverLamports: lamports, revoke: !!token }), signer());
    clearHint(owner);
    return "swept";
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
  /** Real mode closes the wSOL account so proceeds land as SOL. The swap already confirmed: a rejected or failed unwrap must not turn the sale into an error. */
  const unwrapIfReal = async (m: Mode): Promise<boolean> => {
    if (m !== "real") return true;
    try { await send(await unwrapSolIxs(signer())); return true; } catch { return false; }
  };
  /** Slippage floor: the quoted output less the user's tolerance, never zero (a zero would accept any fill). */
  const withSlip = (out: bigint) => { const v = (out * BigInt(10_000 - slippageBps())) / 10_000n; return v > 0n ? v : 1n; };
  /**
   * The program's own quote: dry-run the swap and read how much the output TOKEN ACCOUNT (the owner's ATA, never the mint) would
   * gain; the floor is that gain less the user's slippage. When the dry run cannot price the trade (RPC cannot simulate, the program
   * errs, the account is missing or gains nothing) the trade is refused: sending it with a 1 base unit floor would mean no price
   * protection exactly when something is wrong. Nothing has been sent at that point.
   */
  async function minOutFor(ixs: Instruction[], payer: TransactionSigner, watch: string, before: bigint, computeUnits: number): Promise<bigint> {
    const refuse = (why: string) => new Error(`Couldn't price this trade (${why}). Nothing was sent. Try again in a moment.`);
    let r: Awaited<ReturnType<typeof onair.simulate>>;
    try { r = await onair.simulate(ixs, payer, { computeUnits, accounts: [A(watch)] }); } catch { throw refuse("the network can't simulate it right now"); }
    if (r.err) throw refuse("the dry run failed");
    const d = r.accounts[0];
    if (!d || d.length < TOKEN_AMOUNT_OFFSET + 8) throw refuse("no token account in the dry run");
    const after = new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(TOKEN_AMOUNT_OFFSET, true);
    if (after <= before) throw refuse("it would return nothing");
    return withSlip(after - before);
  }
  /** A fresh mark: the poke the open bundles is dry-run and the market's mark is read back, so the price limit never rests on a stale stored mark. */
  async function freshMark(perp: string, payer: TransactionSigner): Promise<bigint> {
    const fail = () => new Error("Couldn't read the current price. Nothing was sent. Try again in a moment.");
    let r: Awaited<ReturnType<typeof onair.simulate>>;
    try { r = await onair.simulate([await actions.trade.pokeMarkIx(read, A(perp))], payer, { computeUnits: 200_000, accounts: [A(perp)] }); } catch { throw fail(); }
    const d = r.err ? undefined : r.accounts[0];
    if (!d) throw fail();
    let mark: unknown; try { mark = decode.perpMarket(d).lastMark; } catch { throw fail(); }
    const m = typeof mark === "bigint" ? mark : typeof mark === "number" ? BigInt(Math.trunc(mark)) : 0n;
    if (m <= 0n) throw fail();
    return m;
  }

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
      if (wallet.wantsSession) await recoverSession().catch(() => undefined); // a session left by a reload or a disconnect: resume or sweep it
      return a;
    },
    recoverSession,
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
    async callPosition(call, owner) { const p = await read.position(await pda.calls.position(A(call), A(owner))); return p ? { yes: p.yesAmount, no: p.noAmount, claimed: p.claimed, payout: p.payout, disputeClaimed: p.disputeClaimed } : undefined; },
    async rider(ride, owner) { const p = await read.rider(await pda.calls.rider(A(ride), A(owner))); return p ? { shares: p.shares, stake: p.stake, entryIndex: p.entryIndex, cashedOut: p.cashedOut, payout: p.payout, disputeClaimed: p.disputeClaimed } : undefined; },
    async balances(owner) {
      // Spendable per mode: the internal calls Wallet plus what the owner holds (PTS token account; SOL + wSOL).
      const [ip, ir, pts, lam, wsol] = await Promise.all([internal(owner, "play"), internal(owner, "real"), tokenBal(owner, await modeMint(0)), onair.client.lamports(A(owner)), tokenBal(owner, await modeMint(1))]);
      return { play: ip + pts, real: ir + lam + wsol };
    },
    async appBalances(owner) { const [play, real] = await Promise.all([internal(owner, "play"), internal(owner, "real")]); return { play, real }; },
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
      return { link, mode: mOf(l.mode), reserveYes: pm.reserveYes, reserveNo: pm.reserveNo, resolved: pm.resolved, outcome: l.outcome, status: l.status, endTs: Number(l.endTs), voidAt: Number(l.voidAt), lZero: pm.lZero };
    },
    tokenBalance: tokenBal,
    async coinPool(mint) {
      const coin = await read.coin(await pda.coins.coin(A(mint)));
      const pool = coin && (await read.virtualPool(coin.pool));
      return pool ? { quoteReserve: pool.poolState.quoteReserve } : undefined;
    },
    async verdict(subject) {
      const k = await proofKeys(subject); if (!k) return undefined;
      const v = await read.verdict(k.verdict);
      return v ? { subject, grade: v.grade, status: v.status, outcome: v.outcome, originalOutcome: v.originalOutcome, settledBy: v.settledBy, evidenceRoot: hex(v.evidenceRoot), drandRound: Number(v.drandRound), settledAt: Number(v.settledAt), disputeEndsAt: Number(v.disputeEndsAt), confidenceBps: v.confidenceBps, modelsAgree: v.modelsAgree, pot: v.pot, mode: mOf(v.mode) } : undefined;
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
    async feedKey(creatorAccount) { return (await read.creator(A(creatorAccount)))?.feedKey; },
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
      const out = side === "YES" ? pm.yesMint : pm.noMint;
      const buy = (minOut: bigint) => actions.trade.marketBuyIxs(read, { trader: owner, link: A(link), side, amount, wrapLamports: m === "real" ? amount : undefined, minOut });
      const minOut = await minOutFor(await buy(0n), owner, await tokenAddr(owner.address, out), await tokenBal(owner.address, out), PM_AMM_CU);
      const { r, delta } = await withDelta(owner.address, out, async () => send(await buy(minOut), owner, PM_AMM_CU));
      return { ...r, shares: delta };
    },
    async marketSell({ link, side, shares, mode: m }) {
      const owner = signer();
      const l = await read.marketLink(A(link)); const pm = l && (await read.pmMarket(l.pmMarket));
      if (!pm) throw new Error("Market not found");
      const sell = (minOut: bigint) => actions.trade.marketSellIxs(read, { trader: owner, link: A(link), side, amount: shares, minOut });
      const minOut = await minOutFor(await sell(0n), owner, await tokenAddr(owner.address, pm.collateralMint), await tokenBal(owner.address, pm.collateralMint), PM_AMM_CU);
      const { r, delta } = await withDelta(owner.address, pm.collateralMint, async () => send(await sell(minOut), owner, PM_AMM_CU));
      return { ...r, proceeds: delta, unwrapped: await unwrapIfReal(m) };
    },
    async marketRefund({ link, mode: m }) {
      const owner = signer();
      const l = await read.marketLink(A(link)); const pm = l && (await read.pmMarket(l.pmMarket));
      if (!pm) throw new Error("Market not found");
      const rf = await actions.trade.refundVoidIxs(read, { holder: owner, link: A(link) });
      if (rf.yes + rf.no === 0n) throw new Error("No shares of this market to refund");
      const { r, delta } = await withDelta(owner.address, pm.collateralMint, async () => send(rf.ixs, owner, PM_AMM_CU));
      return { ...r, payout: delta > 0n ? delta : rf.payout, yes: rf.yes, no: rf.no, unwrapped: await unwrapIfReal(m) };
    },
    async perpOpen({ perp, side, collateral, leverage, mode: m }) {
      const owner = signer();
      const pm = await read.perpMarket(A(perp)); if (!pm) throw new Error("Perp not found");
      const fee = (collateral * BigInt(leverage) * BigInt(pm.openFeeBps)) / 10_000n;
      // Worst acceptable mark: a fresh mark (the bundled poke, dry-run) moved by the user's slippage tolerance (LONG opens at or below it, SHORT at or above).
      const bps = BigInt(slippageBps()); const mark = await freshMark(perp, owner);
      const up = (mark * (10_000n + bps)) / 10_000n;
      const limitMark = side === "LONG" ? (up > 1_000_000n ? 1_000_000n : up) : (mark * (10_000n - bps)) / 10_000n;
      const { ixs, position } = await actions.trade.openPerpIxs(read, { owner, perpMarket: A(perp), side, collateral, leverage, limitMark, wrapLamports: m === "real" ? collateral + fee + 10_000n : undefined });
      // a fresh mark sample in front (the program asks clients to bundle it); opens wait for a 15 s mark warmup
      return { ...(await retryLagging(async () => send([await actions.trade.pokeMarkIx(read, A(perp)), ...ixs]))), position };
    },
    async perpClose({ position, mode: m }) {
      const owner = signer();
      const p = await read.perpPosition(A(position)); const pm = p && (await read.perpMarket(p.market));
      if (!pm) throw new Error("Position not found");
      const { r, delta } = await withDelta(owner.address, pm.mint, async () => retryLagging(async () => send([await actions.trade.pokeMarkIx(read, p.market), ...(await actions.trade.closePerpIx(read, { owner, position: A(position) }))])));
      return { ...r, out: delta, unwrapped: await unwrapIfReal(m) };
    },
    async coinBuy({ mint, amount, mode: m }) {
      const owner = signer();
      const buy = (minOut: bigint) => actions.trade.coinBuyIxs(read, { trader: owner, baseMint: A(mint), amountIn: amount, wrapLamports: m === "real" ? amount : undefined, minOut });
      const minOut = await minOutFor(await buy(0n), owner, await tokenAddr(owner.address, mint), await tokenBal(owner.address, mint), 400_000);
      const { r, delta } = await withDelta(owner.address, mint, async () => send(await buy(minOut)));
      return { ...r, tokens: delta };
    },
    async coinSell({ mint, tokens, mode: m }) {
      const owner = signer();
      const quote = await modeMint(code(m));
      const sell = (minOut: bigint) => actions.trade.coinSellIxs(read, { trader: owner, baseMint: A(mint), amountIn: tokens, minOut });
      const minOut = await minOutFor(await sell(0n), owner, await tokenAddr(owner.address, quote), await tokenBal(owner.address, quote), 400_000);
      const { r, delta } = await withDelta(owner.address, quote, async () => send(await sell(minOut)));
      return { ...r, out: delta, unwrapped: await unwrapIfReal(m) };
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
      const md = mOf(v?.mode ?? 0);
      // The program's bond: 10% of max(the call's live pools, the verdict's pot), at least 5 and at most 50 dispute units
      // (ProofConfig.dispute_unit: 0.01 SOL in Real, 1 point in Play). Wrap exactly that, less any wSOL already held.
      const cfgDoc = await safe(async () => read.proofConfig(await pda.proof.config()));
      const unit = cfgDoc?.disputeUnit?.[v?.mode ?? 0] ?? DEFAULT_DISPUTE_UNIT[md];
      const call = await safe(() => read.call(A(subject)));
      const livePot = call ? call.yesPool + call.noPool : 0n;
      const pot = v ? (livePot > v.pot ? livePot : v.pot) : 0n;
      const tenth = pot / 10n;
      const bond = tenth < 5n * unit ? 5n * unit : tenth > 50n * unit ? 50n * unit : tenth;
      const wsolHeld = md === "real" ? await tokenBal(signer().address, await modeMint(1)) : 0n;
      return send(await actions.proof.openDisputeIxs(read, { disputer: signer(), subject: A(subject), creator: k.creator, claimedOutcome, wrapLamports: md === "real" ? (bond > wsolHeld ? bond - wsolHeld : 0n) || undefined : undefined }));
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

    async withdraw({ mode: m, amount }) {
      const owner = signer();
      const have = await internal(owner.address, m);
      const amt = amount === undefined ? have : amount;
      if (amt > have) throw new Error("That is more than the app wallet holds");
      // Real mode: any wrapped SOL the owner holds (a sale whose unwrap failed) is closed to plain SOL here, even with nothing in the app wallet.
      const wsolHeld = m === "real" ? await tokenBal(owner.address, await modeMint(1)) : 0n;
      const ixs: Instruction[] = [];
      if (amt > 0n) {
        ixs.push((await ensureAtaIx(owner, owner.address, await modeMint(code(m)))).ix);
        ixs.push(await actions.calls.withdrawIx({ owner, mode: code(m), amount: amt }));
      }
      if (m === "real" && (amt > 0n || wsolHeld > 0n)) ixs.push(...(await unwrapSolIxs(owner))); // proceeds arrive as wSOL: close it so they are plain SOL
      const ending = await endSessionIxsFor(); // leaving also revokes the session key and takes its lamports back
      ixs.push(...ending);
      if (!ixs.length) throw new Error("Nothing to withdraw");
      const r = await send(ixs, owner);
      if (ending.length) { wallet.session = undefined; clearHint(owner.address); }
      return { ...r, amount: amt + wsolHeld };
    },
    async endSession() {
      if (!wallet.session) return undefined;
      const r = await send(await endSessionIxsFor(), signer());
      wallet.session = undefined; clearHint(signer().address);
      return r;
    },
    canSignSilently: () => wallet.kind === "burner" || !!wallet.liveSession(nowSecs(), 0n),
    async proofConfig() {
      const c = await safe(async () => read.proofConfig(await pda.proof.config()));
      return c ? { resolverStake: c.resolverStake, disputeUnit: { play: c.disputeUnit[0] ?? 0n, real: c.disputeUnit[1] ?? 0n } } : undefined;
    },
    async profile(owner) { const p = await read.profile(await pda.core.profile(A(owner))); return p ? { rep: Number(p.rep), tier: Number(p.tier) } : undefined; },
    async claimDisputePayout({ call, owner }) { return send([await actions.calls.claimDisputePayoutIx(read, { call: A(call), owner: A(owner) })], wallet.liveSession(nowSecs(), 0n)?.key ?? signer()); },
    async claimRideDisputePayout({ ride, call, owner }) { return send([await actions.calls.claimRideDisputePayoutIx(read, { ride: A(ride), call: A(call), owner: A(owner) })], wallet.liveSession(nowSecs(), 0n)?.key ?? signer()); },

    async vaultShares({ kind, mode: m, owner }) { return tokenBal(owner, await pda.vaults.shares(await pda.vaults.vault(kind, code(m)))); },
    async vaultRequests(owner) {
      const byVault = new Map<string, { kind: number; mode: Mode }>();
      for (const kind of Object.values(VAULT_KIND)) for (const m of ["play", "real"] as Mode[]) byVault.set(await pda.vaults.vault(kind, code(m)), { kind, mode: m });
      return (await list.withdrawRequestsOf(A(owner))).flatMap(({ address, data: r }): WithdrawRequestView[] => {
        const v = byVault.get(r.vault);
        return v && r.shares > 0n ? [{ address, vault: r.vault, kind: v.kind, mode: v.mode, seq: Number(r.seq), shares: r.shares, requestedAt: Number(r.requestedAt), readyAt: Number(r.readyAt) }] : [];
      });
    },
    async vaultRequestWithdraw({ kind, mode: m, shares }) { return send([await admin.requestWithdrawIx(read, { owner: signer(), kind, mode: code(m), shares })]); },
    async vaultCancelWithdraw({ kind, mode: m, request }) { return send([await admin.cancelWithdrawIx({ owner: signer(), kind, mode: code(m), request: A(request) })]); },
  };

  async function waitSig(sig: string) {
    for (let i = 0; i < 40; i++) {
      const { value } = await onair.rpc.getSignatureStatuses([sig as never]).send();
      if (value[0]?.confirmationStatus) return;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}
