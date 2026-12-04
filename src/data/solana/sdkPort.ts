/**
 * ChainPort on @onair/sdk. Reads go through the SDK reader / lister, writes through the SDK instruction
 * builders and Onair.send, signed by the WalletManager's signer. Calls, rides and cash-outs use a session
 * key when the wallet is an extension (one approval, then local signing up to the cap). Play needs points
 * in the internal onair_calls Wallet: a call tops it up from the PTS token account in the same approval.
 */
import { actions, admin, anchorError, CALL_PHASE, callsClient, dbcMath, math, coinsClient, COMMIT_KIND, decode, endSessionIxs, friendlyError, fromBase, marketsClient, perpsClient, ensureAtaIx, MODE, modeMint, modeName, Onair, OnairTxError, OUTCOME, PANEL_KIND, pda, planSession, proofClient, RIDE_STATUS, sessionKeyFromBytes, subjectCreator, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, VAULT_KIND, VOTE_ACTION, unwrapSolIxs, wrapSolIxs } from "@onair/sdk";
import { AccountRole, createSolanaRpcSubscriptions, getAddressDecoder, type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import type { Mode } from "../types";
import type { SolanaConfig } from "./config";
import type { CallView, ChainPort, FundStatus, CoinFundView, CoinVoteView, TxResult, WithdrawRequestView } from "./port";
import { plainError, withBackoff } from "@/lib/rpcErrors";
import { slippageBps } from "../settings";
import { forgetPlayBurner, type WalletManager } from "./wallet";
import { clearHint, ensureSalt, loadHint, loadSalt, loadSecret, saveHint, seedFromSignature, sessionMessage } from "./sessionStore";

const DEFAULT = "11111111111111111111111111111111";
const hex = (b: ArrayLike<number>) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const mOf = (code: number): Mode => modeName(code as 0 | 1);
const code = (m: Mode) => (m === "play" ? MODE.PLAY : MODE.REAL);
const opt = (a: string) => (a === DEFAULT ? undefined : a);
const ws = (rpc: string, wsUrl: string) => wsUrl || rpc.replace(/^http/, "ws");
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
/** System program transfer, so the owner can top a session key up inside the approval of the action it signs. */
export const transferLamports = (from: TransactionSigner, to: Address, lamports: bigint): Instruction => {
  const data = new Uint8Array(12); const dv = new DataView(data.buffer); dv.setUint32(0, 2, true); dv.setBigUint64(4, lamports, true);
  return { programAddress: SYSTEM_PROGRAM, accounts: [{ address: from.address, role: AccountRole.WRITABLE_SIGNER, signer: from } as never, { address: to, role: AccountRole.WRITABLE }], data };
};
/** A session key pays the fee and the Position rent (107 bytes, 1,635,600 lamports) of every distinct call it places. */
const SESSION_KEY_LAMPORTS = 80_000_000n;
const PER_CALL_LAMPORTS = 1_700_000n;
/** What a first session approval moves into the app's wallet at most (the rest of the cap only bounds what the key may spend). */
const SESSION_DEPOSIT: Record<Mode, bigint> = { play: 5_000_000_000n, real: 500_000_000n };
const fmtAmt = (m: Mode, base: bigint) => (m === "play" ? `${fromBase("play", base).toLocaleString("en-US", { maximumFractionDigits: 0 })} pts` : `${fromBase("real", base).toLocaleString("en-US", { maximumFractionDigits: 3 })} SOL`);
const DEFAULT_DISPUTE_UNIT: Record<Mode, bigint> = { play: 1_000_000n, real: 10_000_000n };
const TOKEN_AMOUNT_OFFSET = 64;

export function sdkPort(cfg: SolanaConfig, wallet: WalletManager): ChainPort {
  const onair = new Onair({ rpcUrl: cfg.rpcUrl, retry429: 4 });
  const { read, list } = onair;
  const subs = createSolanaRpcSubscriptions(ws(cfg.rpcUrl, cfg.wsUrl));
  let clockSkew = 0;
  const syncClock = () => onair.now().then((t) => { clockSkew = t * 1000 - Date.now(); }).catch(() => undefined);
  void syncClock(); setInterval(syncClock, 60_000);
  const nowSecs = () => Math.floor((Date.now() + clockSkew) / 1000);

  const signer = (): TransactionSigner => { if (!wallet.signer) throw new Error("Connect a wallet first"); return wallet.signer; };
  const ok = (r: { signature: string; events: { name: string; data: Record<string, unknown> }[] }): TxResult => ({ signature: r.signature, events: r.events.map((e) => ({ name: e.name, data: e.data })) });
  const send = async (ixs: Instruction[], payer: TransactionSigner = signer(), computeUnits = 400_000) => {
    try { return ok(await onair.send(ixs, payer, { computeUnits })); } catch (e) {
      // A preflight refusal with no program logs is almost always an empty fee payer (the same rule as studioPort): say that, not the raw RPC code.
      if (/-32002/.test(e instanceof Error ? e.message : String(e)) && (await onair.client.lamports(payer.address).catch(() => 1n)) < 5_000n)
        throw new Error(cfg.cluster === "mainnet" ? "This wallet has no SOL for the network fee." : "This wallet has no devnet SOL for the network fee yet. Tap Get fee SOL, or try again in a minute.");
      throw e;
    }
  };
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

  /** The raw account, only when it is owned by `program` and starts with `disc`; undefined otherwise (a forged or foreign account). */
  async function ownedRaw(address: string, program: Address, disc: ArrayLike<number>): Promise<Uint8Array | undefined> {
    const r = await safe(() => read.raw(A(address)));
    if (!r || r.owner !== program || r.data.length < disc.length) return undefined;
    for (let i = 0; i < disc.length; i++) if (r.data[i] !== disc[i]) return undefined;
    return r.data;
  }
  const ids = () => pda.programIds();
  async function pinStream(address: string, mode: Mode, house?: boolean, label?: string): Promise<boolean> {
    const raw = await ownedRaw(address, ids().calls, callsClient.STREAM_DISCRIMINATOR); if (!raw) return false;
    const s = decode.stream(raw);
    if (!((await pda.calls.stream(s.authority, s.id)) === address && mOf(s.mode) === mode && (!house || s.isHouse))) return false;
    // P6-11: a stream created with a label binds its catalog slug: sha256(slug) must be Stream.label_hash (a stream with no label binds nothing)
    if (label !== undefined && s.labelHash.some((b) => b !== 0)) {
      const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(label)));
      if (h.some((b, i) => b !== s.labelHash[i])) return false;
    }
    return true;
  }
  /**
   * R2 (RT-E-3): a pin also binds the account to the catalog ENTRY it is shown as. `stream` is the already pinned stream address the app's
   * own list puts the market or perp on, and a market (or the market behind a perp) must belong to exactly that stream, so an indexer
   * cannot show one market under another's name by pointing at a genuine market on a stream of its own.
   */
  async function pinMarket(address: string, mode: Mode, opts?: { house?: boolean; stream?: string }): Promise<boolean> {
    if (!(await ownedRaw(address, ids().markets, marketsClient.MARKET_LINK_DISCRIMINATOR))) return false;
    const l = await safe(() => read.marketLink(A(address)));
    if (!l || mOf(l.mode) !== mode) return false;
    if (opts?.stream !== undefined && l.stream !== opts.stream) return false;
    return pinStream(l.stream, mode, opts?.house);
  }
  async function pinPerp(address: string, mode: Mode, opts?: { house?: boolean; stream?: string }): Promise<boolean> {
    const raw = await ownedRaw(address, ids().perps, perpsClient.PERP_MARKET_DISCRIMINATOR); if (!raw) return false;
    const p = decode.perpMarket(raw);
    return (await pda.perps.market(p.marketLink)) === address && mOf(p.mode) === mode && (await pinMarket(p.marketLink, mode, opts));
  }
  /**
   * `streams` are the pinned catalog streams the app's own list says carry this coin: the stream's on-chain coin_mint (when it has one)
   * must be this mint, so a symbol cannot be pointed at another genuine coin. A stream with no coin on chain cannot contradict anything.
   */
  async function pinCoin(mint: string, mode: Mode, opts?: { streams?: string[]; sym?: string }): Promise<boolean> {
    const coinPda = await pda.coins.coin(A(mint));
    if (!(await ownedRaw(coinPda, ids().coins, coinsClient.COIN_DISCRIMINATOR))) return false;
    const c = await safe(() => read.coin(coinPda));
    if (!c || c.baseMint !== mint || mOf(c.mode) !== mode) return false;
    // P6-11: the catalog ticker is the one the chain holds for this coin (a coin registered before symbols were stored has none and binds nothing)
    if (opts?.sym !== undefined && c.symbol && c.symbol.toUpperCase() !== opts.sym.toUpperCase()) return false;
    for (const sa of opts?.streams ?? []) {
      const raw = await ownedRaw(sa, ids().calls, callsClient.STREAM_DISCRIMINATOR);
      if (!raw) return false;
      const cm = decode.stream(raw).coinMint;
      if (cm !== DEFAULT && cm !== mint) return false;
    }
    return true;
  }

  /**
   * The token program that owns a mint (Token or Token-2022), which picks the owner's ATA. A mint never changes owner, so a definite answer
   * is kept: one read per mint, and a later rate-limited read cannot send a balance to the wrong ATA (a Token-2022 coin read through the
   * Token ATA shows 0). A failed read throws rather than guessing; a mint with no account (null) is taken as Token.
   */
  const mintPrograms = new Map<string, Address>();
  async function mintProgram(mint: string): Promise<Address> {
    const hit = mintPrograms.get(mint); if (hit) return hit;
    const owner = await read.ownerOf(A(mint));
    if (owner === null) return TOKEN_PROGRAM;
    const prog = owner === TOKEN_2022_PROGRAM ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM;
    mintPrograms.set(mint, prog);
    return prog;
  }
  async function tokenBal(owner: string, mint: string) {
    return onair.client.tokenBalance(await pda.ata(A(owner), A(mint), await mintProgram(mint)));
  }
  async function tokenAddr(owner: string, mint: string) {
    return pda.ata(A(owner), A(mint), await mintProgram(mint));
  }
  /** A market's YES and NO outcome mints (pm-AMM yes_mint / no_mint behind its MarketLink): fixed at creation, read once. */
  const outcomeMints = new Map<string, { yes: string; no: string }>();
  async function outcomeMintsOf(link: string): Promise<{ yes: string; no: string } | undefined> {
    const hit = outcomeMints.get(link); if (hit) return hit;
    const l = await safe(() => read.marketLink(A(link))); const pm = l ? await safe(() => read.pmMarket(l.pmMarket)) : undefined;
    if (!pm) return undefined;
    const v = { yes: String(pm.yesMint), no: String(pm.noMint) };
    outcomeMints.set(link, v);
    return v;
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
    const { target } = await sessionTerms(m, amount);
    // The key is derived from a signed message (or random as a fallback) so a reload can find it again: see sessionStore.ts.
    const { key, derived, secret } = await newSessionKey(owner.address);
    // The spend cap is the budget this approval deposits, not the 10 SOL ceiling of the config (RT-E-7); the config cap only bounds it.
    const spendCap = target < cfg.sessionCap ? target : cfg.sessionCap;
    const { plan, ixs } = await planSession({ owner, nowSecs: nowSecs(), ttlSecs: cfg.sessionTtlSecs, spendCap, feeLamports: SESSION_KEY_LAMPORTS, key });
    // A token left on chain for this very key (this device lost its hint, or a half-ended session) makes `init` fail: revoke it and sweep the key in the same approval (RT-E-6).
    const tokenPda = await pda.calls.session(owner.address as Address, plan.signer.address);
    const stale = await safe(() => read.session(tokenPda));
    const clear = stale ? await endSessionIxs({ owner, session: key, leftoverLamports: await onair.client.lamports(key.address).catch(() => 0n) }) : [];
    await send([...clear, ...(await topUp(owner, m, target)), ...ixs], owner); // the one approval
    wallet.session = { key: plan.signer, expiresAt: Number(plan.expiresAt), cap: plan.spendCap, spent: 0n };
    saveHint({ owner: owner.address, signer: plan.signer.address, expiresAt: Number(plan.expiresAt), cap: plan.spendCap.toString(), derived }, secret);
    return { s: plan.signer, pre: [] };
  }
  /**
   * What a first session approval moves, in base units: `budget` is what the owner holds for quick actions (capped at SESSION_DEPOSIT), `target` is
   * what the app wallet must hold after the top-up (the stake itself when that is larger). This is the single place the numbers come from, so the
   * sheet's disclosure (approvalNote) and the transaction cannot differ.
   */
  async function sessionTerms(m: Mode, amount: bigint) {
    const owner = signer();
    const held = m === "play" ? await tokenBal(owner.address, await modeMint(0)) : (await onair.client.lamports(owner.address)) - (SESSION_KEY_LAMPORTS + 20_000_000n); // keep fees + the key's funds
    const have = await internal(owner.address, m);
    const avail = have + (held > 0n ? held : 0n);
    // Move only what the user's quick actions need: the bet itself, topped up to a modest session budget (Withdraw gives it back).
    const budget = avail < SESSION_DEPOSIT[m] ? avail : SESSION_DEPOSIT[m];
    const target = amount > budget ? amount : budget;
    return { budget, target, have };
  }
  /**
   * End the session in a transaction of its own, reading the key's balance when it is built and again on every retry (RT-E-9): the sweep must equal the
   * key's exact balance (a system account left with 1..890,879 lamports fails the rent check), so 1 lamport of dust or a spend by the key between read and
   * landing fails that attempt, and the next one reads fresh. The token is only revoked while it still exists. Gives the result, or throws after the attempts.
   */
  async function endSessionRetry(attempts = 4): Promise<TxResult> {
    const s = wallet.session!; let last: unknown;
    for (let i = 0; i < attempts; i++) {
      const exists = !!(await safe(async () => read.session(await pda.calls.session(A(signer().address), s.key.address))));
      const left = await onair.client.lamports(s.key.address).catch(() => 0n);
      const ixs = await endSessionIxs({ owner: signer(), session: s.key, leftoverLamports: left, revoke: exists });
      if (!ixs.length) return { signature: "", events: [] };
      try { return await send(ixs, signer()); } catch (e) { last = e; await new Promise((r) => setTimeout(r, 400 * (i + 1))); }
    }
    throw last instanceof Error ? last : new Error("Could not end the session key");
  }
  /** A failed end keeps the stored hint, so the next connect sweeps the key (recoverSession). */
  async function endSessionQuiet() { const o = signer().address; try { await endSessionRetry(); clearHint(o); } catch { /* recoverSession retries on the next connect */ } wallet.session = undefined; }
  /** A fresh session key: derived from the wallet's signature over an Onair-and-origin-bound message with this device's salt (recoverable after a reload), else random. */
  async function newSessionKey(owner: string) {
    const salt = wallet.canSignMessage ? ensureSalt(owner) : undefined;
    if (salt) {
      try { return { key: await sessionKeyFromBytes(await seedFromSignature(await wallet.signMessage(sessionMessage(owner, salt)), salt)), derived: true, secret: undefined as Uint8Array | undefined }; } catch { /* declined: use a random key */ }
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
    if (hint.derived) {
      const salt = loadSalt(owner); // this device's salt: without it (cleared storage) the key cannot be re-derived, and is another device's anyway
      if (!wallet.canSignMessage || !salt) return "none";
      key = await sessionKeyFromBytes(await seedFromSignature(await wallet.signMessage(sessionMessage(owner, salt)), salt));
    }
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
  wallet.beforeDisconnect = async () => { if (wallet.session) await endSessionQuiet(); };
  const spend = (amount: bigint) => { if (wallet.session) wallet.session.spent += amount; };

  async function callView(address: string): Promise<CallView | undefined> {
    const c = await read.call(A(address));
    if (!c) return undefined;
    const s = await read.stream(c.stream);
    return {
      address, stream: c.stream, index: Number(c.index), mode: mOf(s?.mode ?? 0), phase: c.phase, outcome: c.outcome,
      questionHash: hex(c.questionHash), openedAt: Number(c.openedAt), lockAt: Number(c.lockAt), watchStartsAt: Number(c.watchStartsAt), watchEndsAt: Number(c.watchEndsAt),
      drandRound: Number(c.drandRound), voidReason: c.voidReason, secretHash: hex(c.secretHash), yesPool: c.yesPool, noPool: c.noPool, ride: opt(c.ride), surviveSide: c.surviveSide, riderPool: c.riderPool,
    };
  }

  async function withDelta<T>(owner: string, mint: string, run: () => Promise<T>) {
    const before = await tokenBal(owner, mint);
    const r = await run();
    // The read right after confirmation can still be the old balance (a lagging node, or the RPC gate's 1 s reuse of an identical read):
    // read again a few times before calling the change zero.
    let delta = (await tokenBal(owner, mint)) - before;
    for (const wait of [400, 800, 1600]) {
      if (delta !== 0n) break;
      await new Promise((res) => setTimeout(res, wait));
      delta = (await tokenBal(owner, mint)) - before;
    }
    return { r, delta };
  }
  /** Real mode closes the wSOL account so proceeds land as SOL. The swap already confirmed: a rejected or failed unwrap must not turn the sale into an error. */
  const unwrapIfReal = async (m: Mode): Promise<boolean> => {
    if (m !== "real") return true;
    try { await send(await unwrapSolIxs(signer())); return true; } catch { return false; }
  };
  /** Slippage floor: the quoted output less the user's tolerance, never zero (a zero would accept any fill). */
  const withSlip = (out: bigint) => { const v = (out * BigInt(10_000 - slippageBps())) / 10_000n; return v > 0n ? v : 1n; };
  /**
   * What the user SAW (RT-E-8): the first dry-run price of a trade the sheet showed, kept for REF_TTL_MS. A floor taken only from a
   * click-time dry run is measured on the price after any front-run, so it would accept it. The reference is recorded when the quote
   * is shown (quoteRef) and wins while fresh; the click-time run must stay within the user's tolerance of it, and the floor never
   * rests on a better price than the one seen.
   */
  const REF_TTL_MS = 120_000;
  const refs = new Map<string, { value: bigint; at: number }>();
  const refGet = (k: string) => { const r = refs.get(k); return r && Date.now() - r.at < REF_TTL_MS ? r.value : undefined; };
  const refPut = (k: string, value: bigint) => { if (refGet(k) === undefined) refs.set(k, { value, at: Date.now() }); };
  const refuse = (why: string) => new Error(`Couldn't price this trade (${why}). Nothing was sent. Try again in a moment.`);
  /** How much the output TOKEN ACCOUNT (the owner's ATA, never the mint) would gain: the dry run's own answer. */
  async function simGain(ixs: Instruction[], payer: TransactionSigner, watch: string, before: bigint, computeUnits: number): Promise<bigint> {
    let r: Awaited<ReturnType<typeof onair.simulate>>;
    try { r = await onair.simulate(ixs, payer, { computeUnits, accounts: [A(watch)] }); } catch { throw refuse("the network can't simulate it right now"); }
    // A program refusal the person can act on (past the cut, market ended, side full…) says so in plain words, with its code (retryLagging reads it).
    if (r.err) { const ae = anchorError(r.logs); const why = friendlyError(ae.code); throw why ? new OnairTxError(why, r.logs, ae.code) : refuse("the dry run failed"); }
    const d = r.accounts[0];
    if (!d || d.length < TOKEN_AMOUNT_OFFSET + 8) throw refuse("no token account in the dry run");
    const after = new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(TOKEN_AMOUNT_OFFSET, true);
    if (after <= before) throw refuse("it would return nothing");
    return after - before;
  }
  /**
   * The program's own quote: the floor is the gain less the user's slippage, measured from the price the user saw when there is one.
   * When the dry run cannot price the trade the trade is refused: sending it with a 1 base unit floor would mean no price protection
   * exactly when something is wrong. Nothing has been sent at that point.
   */
  async function minOutFor(ixs: Instruction[], payer: TransactionSigner, watch: string, before: bigint, computeUnits: number, refKey?: string): Promise<bigint> {
    const gain = await simGain(ixs, payer, watch, before, computeUnits);
    const seen = refKey ? refGet(refKey) : undefined;
    if (seen !== undefined && gain * 10_000n < seen * BigInt(10_000 - slippageBps())) { if (refKey) refs.delete(refKey); throw new Error("The price moved against you since you saw this quote. Nothing was sent. Check the new quote and try again."); }
    if (refKey) refPut(refKey, gain);
    return withSlip(seen !== undefined && seen < gain ? seen : gain);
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

  /** Below this a send is refused at preflight for the fee: the burner asks the faucet again. */
  const FEE_LOW = 10_000_000n;
  /** Devnet / localnet Play burner: fee SOL (the deployment's faucet, then the public airdrop), then the daily points. Says what happened. */
  async function fundBurner(a: Address): Promise<FundStatus> {
    const out: FundStatus = { sol: "skipped", points: "skipped" };
    const lamports = async () => { try { return await withBackoff(() => onair.client.lamports(a)); } catch { return undefined; } };
    const bal0 = await lamports();
    const needSol = bal0 === undefined || bal0 < 50_000_000n;
    if (needSol) {
      out.sol = "failed";
      // The deployment's own fee faucet first (devnet only): the public airdrop is rate limited, usually refuses, and its wait made the free points button slow.
      if (cfg.faucetUrl && cfg.cluster !== "mainnet") {
        try {
          const r = await fetch(cfg.faucetUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet: a }), signal: AbortSignal.timeout(15_000) });
          const j = (await r.json().catch(() => ({}))) as { signature?: string; error?: string };
          if (r.ok && j.signature) { await waitSig(j.signature); out.sol = "funded"; } else out.error = j.error ?? `The fee faucet answered ${r.status}`;
        } catch (e) { out.error = e instanceof Error && /abort|timeout/i.test(`${e.name} ${e.message}`) ? "The fee faucet did not answer in 15 seconds" : "The fee faucet could not be reached"; }
      }
      if (out.sol !== "funded") {
        try { const sig = await onair.rpc.requestAirdrop(a, 1_000_000_000n as never).send(); await waitSig(String(sig)); out.sol = "funded"; delete out.error; } catch { out.error ??= "The public devnet airdrop is rate limited"; }
      }
      const after = await lamports();
      if (after !== undefined && after >= FEE_LOW) { out.sol = out.sol === "funded" ? "funded" : "ok"; delete out.error; }
      else if (out.sol === "funded" && after === undefined) { /* funded, balance unread */ }
      else out.sol = "failed";
    } else out.sol = "ok";
    if (out.sol === "failed") { out.points = "skipped"; out.error ??= "No devnet SOL for the network fee yet"; return out; }
    // A stored burner reconnects on every visit: when today's claim is already on its profile, nothing is sent (no fee, no failed transaction).
    try {
      const prof = await read.profile(await pda.core.profile(a));
      if (prof && prof.lastClaim > 0n && Number(prof.lastClaim) / 86_400 >> 0 >= Math.floor(nowSecs() / 86_400)) { out.points = "already"; return out; }
    } catch { /* unreadable: the claim itself decides */ }
    try { await send([await actions.core.claimDailyIx(signer())]); out.points = "claimed"; } catch (e) {
      if ((e as { code?: string }).code === "AlreadyClaimedToday" || /AlreadyClaimedToday/.test(String((e as Error)?.message))) out.points = "already";
      else { out.points = "failed"; out.error = plainError(e); }
    }
    return out;
  }

  return {
    owner: () => wallet.owner,
    onOwner: (cb) => wallet.on(cb),
    async connect() {
      const a = await wallet.connect();
      if (wallet.kind === "burner") await fundBurner(a).catch(() => undefined);
      if (wallet.wantsSession) await recoverSession().catch(() => undefined); // a session left by a reload or a disconnect: resume or sweep it
      return a;
    },
    // A connected Play burner asks for its daily points again (the free refill button); connect() runs this only on the first connect.
    walletKind: () => wallet.kind,
    async forgetBurner() {
      if (wallet.kind !== "burner") return false;
      await wallet.disconnect();
      forgetPlayBurner(cfg.cluster);
      return true;
    },
    /** A Play burner that was started before a browser wallet registered: drop it and connect the wallet. false when there is nothing to swap. */
    async swapBurnerForWallet(prefer) {
      if (wallet.kind !== "burner" || !wallet.hasStandardWallet()) return false;
      await wallet.disconnect();
      await wallet.connect(prefer);
      return true;
    },
    async refillPlay() { return wallet.kind === "burner" && wallet.owner ? fundBurner(wallet.owner) : { sol: "skipped", points: "skipped" }; },
    lamports: (owner) => onair.client.lamports(A(owner)),
    recoverSession,
    signMessage: (message) => wallet.signMessage(message),
    nowSecs,
    /** Record the price the user is looking at (first sight wins for a couple of minutes); never throws. */
    async quoteRef(i) {
      try {
        const owner = signer();
        if (i.kind === "marketBuy" || i.kind === "marketSell") {
          const l = await read.marketLink(A(i.link)); const pm = l && (await read.pmMarket(l.pmMarket)); if (!pm) return;
          if (i.kind === "marketBuy") {
            const out = i.side === "YES" ? pm.yesMint : pm.noMint;
            await minOutFor(await actions.trade.marketBuyIxs(read, { trader: owner, link: A(i.link), side: i.side, amount: i.amount, wrapLamports: i.mode === "real" ? i.amount : undefined, minOut: 0n }), owner, await tokenAddr(owner.address, out), await tokenBal(owner.address, out), PM_AMM_CU, `mb|${i.link}|${i.side}|${i.amount}`);
          } else {
            await minOutFor(await actions.trade.marketSellIxs(read, { trader: owner, link: A(i.link), side: i.side, amount: i.amount, minOut: 0n }), owner, await tokenAddr(owner.address, pm.collateralMint), await tokenBal(owner.address, pm.collateralMint), PM_AMM_CU, `ms|${i.link}|${i.side}|${i.amount}`);
          }
        } else if (i.kind === "coinBuy") {
          await minOutFor(await actions.trade.coinBuyIxs(read, { trader: owner, baseMint: A(i.mint), amountIn: i.amount, wrapLamports: i.mode === "real" ? i.amount : undefined, minOut: 0n }), owner, await tokenAddr(owner.address, i.mint), await tokenBal(owner.address, i.mint), 400_000, `cb|${i.mint}|${i.amount}`);
        } else if (i.kind === "coinSell") {
          const quote = await modeMint(code(i.mode));
          await minOutFor(await actions.trade.coinSellIxs(read, { trader: owner, baseMint: A(i.mint), amountIn: i.amount, minOut: 0n }), owner, await tokenAddr(owner.address, quote), await tokenBal(owner.address, quote), 400_000, `cs|${i.mint}|${i.amount}`);
        } else if (i.kind === "perpOpen") {
          refPut(`po|${i.perp}`, await freshMark(i.perp, owner));
        } else if (i.kind === "perpClose") {
          const p = await read.perpPosition(A(i.position)); const pm = p && (await read.perpMarket(p.market)); if (!pm) return;
          refPut(`pc|${i.position}`, await simGain([await actions.trade.pokeMarkIx(read, p.market), ...(await actions.trade.closePerpIx(read, { owner, position: A(i.position) }))], owner, await tokenAddr(owner.address, pm.mint), await tokenBal(owner.address, pm.mint), 400_000));
        }
      } catch { /* not connected, or the dry run cannot price it now: the trade itself decides */ }
    },
    /** What the first quick-call approval does, in words (the same numbers the transaction uses): shown on the call sheet before the user holds to confirm (RT-E-7). */
    async approvalNote({ mode: m, amount }) {
      if (!wallet.wantsSession || !wallet.signer) return undefined;
      if (wallet.liveSession(nowSecs(), amount)) {
        const keyLeft = await onair.client.lamports(wallet.session!.key.address).catch(() => SESSION_KEY_LAMPORTS);
        const have = await internal(wallet.signer.address, m);
        const short = amount > have ? amount - have : 0n; const keyLow = keyLeft < 3n * PER_CALL_LAMPORTS;
        const parts = [...(short > 0n ? [`move ${fmtAmt(m, short)} into the app wallet`] : []), ...(keyLow ? [`top the quick-call key up with ${fmtAmt("real", SESSION_KEY_LAMPORTS)} for fees`] : [])];
        return parts.length ? `This approval will also ${parts.join(" and ")}.` : undefined;
      }
      const { target, have } = await sessionTerms(m, amount);
      const deposit = target > have ? target - have : 0n;
      const cap = target < cfg.sessionCap ? target : cfg.sessionCap;
      return `First call this session: one approval moves ${fmtAmt(m, deposit)} from your wallet into the app wallet (your quick-call budget, not just this stake), sends ${fmtAmt("real", SESSION_KEY_LAMPORTS)} to a one-time quick-call key for fees, and lets that key place calls up to ${fmtAmt(m, cap)} for ${Math.round(cfg.sessionTtlSecs / 3600)} h without more popups. Withdraw takes it all back.`;
    },
    async pinCatalogAddress(kind, address, m, opts) {
      try { return kind === "stream" ? await pinStream(address, m, opts?.house, opts?.label) : kind === "market" ? await pinMarket(address, m, opts) : kind === "perp" ? await pinPerp(address, m, opts) : await pinCoin(address, m, opts); } catch { return false; }
    },
    async callRoundsBefore(stream, index, n) {
      const out: number[] = [];
      for (let i = index - 1; i >= 0 && i >= index - n; i--) {
        const c = await safe(async () => read.call(await pda.calls.call(A(stream), BigInt(i))));
        if (c) out.push(Number(c.drandRound));
      }
      return out;
    },
    async configCommit(creator, rootHex) {
      const bytes = Uint8Array.from(rootHex.match(/../g)?.map((b) => parseInt(b, 16)) ?? []);
      if (bytes.length !== 32) return undefined;
      const subject = getAddressDecoder().decode(bytes);
      const commitAddr = await pda.proof.commit(A(creator), subject, COMMIT_KIND.CONFIG_ROOT);
      if (!(await ownedRaw(commitAddr, ids().proof, proofClient.COMMITMENT_DISCRIMINATOR))) return undefined;
      const c = await safe(() => read.commitment(commitAddr));
      return c && c.creator === creator && c.kind === COMMIT_KIND.CONFIG_ROOT ? { hash: hex(c.hash), committedAt: Number(c.committedAt) } : undefined;
    },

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
    async wrappedSol(owner) { return tokenBal(owner, await modeMint(1)); },
    async appBalances(owner) { const [play, real] = await Promise.all([internal(owner, "play"), internal(owner, "real")]); return { play, real }; },
    async eligible(owner) { return !!(await read.profile(await pda.core.profile(A(owner))))?.eligible; },
    async perp(address) {
      const p = await read.perpMarket(A(address));
      return p ? { address, mode: mOf(p.mode), lastMark: p.lastMark, lastMarkTs: Number(p.lastMarkTs), borrowBpsHour: p.borrowBpsHour, maxLeverage: p.maxLeverage, gainCapK: p.gainCapK, settled: p.settledAt > 0n, moment: p.kind === 1, cutTs: Number(p.cutTs), closeOnlySecs: p.closeOnlySecs } : undefined;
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
    async marketShares(owner, links) {
      const found: { link: string; yes: Address; no: Address }[] = [];
      for (const link of links) {
        const m = await outcomeMintsOf(link); if (!m) continue;
        const [yes, no] = await Promise.all([tokenAddr(owner, m.yes), tokenAddr(owner, m.no)]).catch(() => [undefined, undefined] as const);
        if (yes && no) found.push({ link, yes, no });
      }
      const out: Record<string, { yes: bigint; no: bigint }> = {};
      const atas = found.flatMap((f) => [f.yes, f.no]);
      for (let i = 0; i < atas.length; i += 100) {
        const chunk = atas.slice(i, i + 100);
        const { value } = await onair.rpc.getMultipleAccounts(chunk, { encoding: "base64", commitment: "confirmed" }).send();
        (value as unknown as ({ data: readonly [string, string] } | null)[]).forEach((acc, j) => {
          const f = found[(i + j) >> 1]!; const e = (out[f.link] ??= { yes: 0n, no: 0n });
          // No account: none held. An SPL token account (Token or Token-2022) keeps its amount at byte 64.
          const d = acc ? Uint8Array.from(atob(acc.data[0]), (c) => c.charCodeAt(0)) : undefined;
          const amount = d && d.length >= TOKEN_AMOUNT_OFFSET + 8 ? new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(TOKEN_AMOUNT_OFFSET, true) : 0n;
          if ((i + j) % 2 === 0) e.yes = amount; else e.no = amount;
        });
      }
      return out;
    },
    async coinPool(mint) {
      const coin = await read.coin(await pda.coins.coin(A(mint)));
      const pool = coin && (await read.virtualPool(coin.pool));
      if (!coin || !pool) return undefined;
      const cfg = await read.poolConfig(coin.dbcConfig).catch(() => null);
      // A failed config read is not "no curve": say so, so the last good figures stay on screen instead of being wiped by one RPC hiccup.
      if (!cfg) return { quoteReserve: pool.poolState.quoteReserve, configUnread: true as const };
      // A migrated or full pool no longer swaps on its curve: its quote is not exact (undefined falls back to the estimate and the label drops).
      const done = pool.poolState.isMigrated !== 0 || (cfg ? pool.poolState.quoteReserve >= cfg.migrationQuoteThreshold : false);
      const dbc = cfg && !done ? dbcMath.dbcView(cfg, { sqrtPrice: pool.poolState.sqrtPrice }) : undefined;
      // The pool's own curve and price whatever its fee mode: the price, the supply sold and the graduation point all come from it.
      const points = cfg ? cfg.curve.filter((p) => p.sqrtPrice > 0n && p.liquidity > 0n).map((p) => ({ sqrtPrice: p.sqrtPrice, liquidity: p.liquidity })) : [];
      const curve = cfg && points.length ? {
        sqrtPrice: pool.poolState.sqrtPrice, sqrtStartPrice: cfg.sqrtStartPrice, points, migrationSqrtPrice: cfg.migrationSqrtPrice || undefined,
        migrationQuoteThreshold: cfg.migrationQuoteThreshold, swapBaseAmount: cfg.swapBaseAmount, baseDecimals: cfg.tokenDecimal,
        feeNumerator: cfg.poolFees.baseFee.cliffFeeNumerator, feeOnQuote: cfg.collectFeeMode === 0, done,
      } : undefined;
      return { quoteReserve: pool.poolState.quoteReserve, ...(dbc ? { dbc } : {}), ...(curve ? { curve } : {}) };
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
    async resolvers() { return (await list.resolvers()).map(({ data: r }) => ({ wallet: r.wallet, stake: r.stake, votesCorrect: r.votesCorrect, votesWrong: r.votesWrong, votesMissed: r.votesMissed, mode: r.mode === 1 ? ("real" as const) : ("play" as const) })); },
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
      const done = await send([await actions.calls.claimIx(read, { call: A(call), owner: A(owner) })], payer);
      // P1-04: a house call that voided because the house never revealed (or went stale) slashed its bond: the share of that penalty is paid on top of the
      // refund (penalize_house_void sets it once, claim_void_penalty pays this position's share; both are permissionless and go in the same transaction).
      // R3-3: the bond also pays a seed bonus (HouseVoidPenalized.seed_bonus) to the Sentinel side; it is not part of the players' share. A dispute-made VOID (reason VERDICT) slashes nothing.
      const c = await safe(async () => read.call(A(call)));
      if (c && c.phase === CALL_PHASE.VOIDED && (c.voidReason === 1 || c.voidReason === 5)) {
        const st = await safe(async () => read.stream(c.stream));
        const pos = await safe(async () => read.position(await pda.calls.position(A(call), A(owner))));
        if (st?.isHouse && pos && !pos.voidPenaltyClaimed) {
          // a second transaction, best effort: a share of zero (nothing to claim) must never undo the refund that was just paid
          const extra = [...(c.voidPenaltySet ? [] : [await actions.calls.penalizeHouseVoidIx(read, A(call))]), await actions.calls.claimVoidPenaltyIx(read, { call: A(call), owner: A(owner) })];
          await send(extra, payer).catch(() => undefined);
        }
      }
      return done;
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
      const refKey = `mb|${link}|${side}|${amount}`;
      const minOut = await minOutFor(await buy(0n), owner, await tokenAddr(owner.address, out), await tokenBal(owner.address, out), PM_AMM_CU, refKey);
      const { r, delta } = await withDelta(owner.address, out, async () => send(await buy(minOut), owner, PM_AMM_CU));
      refs.delete(refKey);
      return { ...r, shares: delta };
    },
    async marketSell({ link, side, shares, mode: m }) {
      const owner = signer();
      const l = await read.marketLink(A(link)); const pm = l && (await read.pmMarket(l.pmMarket));
      if (!pm) throw new Error("Market not found");
      const sell = (minOut: bigint) => actions.trade.marketSellIxs(read, { trader: owner, link: A(link), side, amount: shares, minOut });
      const refKey = `ms|${link}|${side}|${shares}`;
      const minOut = await minOutFor(await sell(0n), owner, await tokenAddr(owner.address, pm.collateralMint), await tokenBal(owner.address, pm.collateralMint), PM_AMM_CU, refKey);
      const { r, delta } = await withDelta(owner.address, pm.collateralMint, async () => send(await sell(minOut), owner, PM_AMM_CU));
      refs.delete(refKey);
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
      // The limit rests on the mark the user SAW when it is still fresh (a pool moved by a front-runner moves the fresh mark, not this one); the program rejects an open beyond it.
      const refKey = `po|${perp}`;
      const bps = BigInt(slippageBps()); const fresh = await freshMark(perp, owner); const mark = refGet(refKey) ?? fresh;
      refPut(refKey, fresh);
      // A refused open (the program's limit, a lagging mark, a failed build) drops the reference as well: it holds the first price seen for 2 minutes, so a retry
      // would be measured from the old price and refused again however the market now stands. The next quote shown records the current one (R2).
      try {
        const up = (mark * (10_000n + bps)) / 10_000n;
        const limitMark = side === "LONG" ? (up > 1_000_000n ? 1_000_000n : up) : (mark * (10_000n - bps)) / 10_000n;
        const { ixs, position } = await actions.trade.openPerpIxs(read, { owner, perpMarket: A(perp), side, collateral, leverage, limitMark, wrapLamports: m === "real" ? collateral + fee + 10_000n : undefined });
        // a fresh mark sample in front (the program asks clients to bundle it); opens wait for a 15 s mark warmup
        const sent = await retryLagging(async () => send([await actions.trade.pokeMarkIx(read, A(perp)), ...ixs]));
        return { ...sent, position };
      } finally {
        refs.delete(refKey);
      }
    },
    async perpClose({ position, mode: m }) {
      const owner = signer();
      const p = await read.perpPosition(A(position)); const pm = p && (await read.perpMarket(p.market));
      if (!pm) throw new Error("Position not found");
      const closeIxs = async (minPayout?: bigint) => [await actions.trade.pokeMarkIx(read, p.market), ...(await actions.trade.closePerpIx(read, { owner, position: A(position), minPayout }))];
      // P2-03 / P6-12: close_with_limit puts the payout floor on chain. The floor comes from the payout the user saw (the on-screen quote), less their
      // slippage tolerance; with no quote it is the dry run's payout less the tolerance. An exit is never blocked just because a dry run is unavailable.
      const refKey = `pc|${position}`;
      const seen = refGet(refKey);
      let floor: bigint | undefined;
      try {
        const gain = await simGain(await closeIxs(), owner, await tokenAddr(owner.address, pm.mint), await tokenBal(owner.address, pm.mint), 400_000);
        if (seen !== undefined && gain * 10_000n < seen * BigInt(10_000 - slippageBps())) { refs.delete(refKey); throw new Error("The payout moved against you since you saw it. Nothing was sent. Check the position and try again."); }
        refPut(refKey, gain);
        floor = ((seen ?? gain) * BigInt(10_000 - slippageBps())) / 10_000n;
      } catch (e) { if (seen !== undefined && /moved against you/.test((e as Error).message)) throw e; floor = seen !== undefined ? (seen * BigInt(10_000 - slippageBps())) / 10_000n : undefined; }
      const { r, delta } = await withDelta(owner.address, pm.mint, async () => retryLagging(async () => send(await closeIxs(floor))));
      refs.delete(refKey);
      return { ...r, out: delta, unwrapped: await unwrapIfReal(m) };
    },
    async coinBuy({ mint, amount, mode: m }) {
      const owner = signer();
      const buy = (minOut: bigint) => actions.trade.coinBuyIxs(read, { trader: owner, baseMint: A(mint), amountIn: amount, wrapLamports: m === "real" ? amount : undefined, minOut });
      const refKey = `cb|${mint}|${amount}`;
      const minOut = await minOutFor(await buy(0n), owner, await tokenAddr(owner.address, mint), await tokenBal(owner.address, mint), 400_000, refKey);
      const { r, delta } = await withDelta(owner.address, mint, async () => send(await buy(minOut)));
      refs.delete(refKey);
      return { ...r, tokens: delta };
    },
    async coinSell({ mint, tokens, mode: m }) {
      const owner = signer();
      const quote = await modeMint(code(m));
      const sell = (minOut: bigint) => actions.trade.coinSellIxs(read, { trader: owner, baseMint: A(mint), amountIn: tokens, minOut });
      const refKey = `cs|${mint}|${tokens}`;
      const minOut = await minOutFor(await sell(0n), owner, await tokenAddr(owner.address, quote), await tokenBal(owner.address, quote), 400_000, refKey);
      const { r, delta } = await withDelta(owner.address, quote, async () => send(await sell(minOut)));
      refs.delete(refKey);
      return { ...r, out: delta, unwrapped: await unwrapIfReal(m) };
    },
    async vaultDeposit({ kind, amount, mode: m }) {
      const owner = signer();
      const pre = m === "real" ? await wrapSolIxs(owner, amount) : [];
      return send([...pre, await admin.vaultDepositIx({ owner, kind, mode: code(m), amount })]);
    },
    async stakeResolver(m = "play") {
      const s = signer();
      if (m !== "real") return send([await actions.proof.stakeResolverIx(s)]);
      // the Real pool takes wrapped SOL: top the wSOL account up to the stake first, like every other Real spend
      const cfg = await safe(async () => read.proofConfig(await pda.proof.config()));
      const need = cfg?.realResolverStake ?? 500_000_000n;
      const have = await tokenBal(s.address, await modeMint(MODE.REAL));
      return send([...(await wrapSolIxs(s, need > have ? need - have : 0n)), await actions.proof.stakeResolverRealIx(s)]);
    },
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
      // The funds move first, in their own transaction; ending the session key is a second one that reads the key's balance when it is built and
      // retries, so dust or a spend on the key can never fail the Withdraw itself (RT-E-9).
      let r: TxResult | undefined;
      if (ixs.length) r = await send(ixs, owner);
      if (wallet.session) {
        try { const e = await endSessionRetry(); r ??= e; wallet.session = undefined; clearHint(owner.address); }
        catch (e) { if (!r) throw e; /* the withdraw landed; the hint stays so the next connect sweeps the key (recoverSession) */ }
      }
      if (!r) throw new Error("Nothing to withdraw");
      return { ...r, amount: amt + wsolHeld };
    },
    async endSession() {
      if (!wallet.session) return undefined;
      const r = await endSessionRetry();
      wallet.session = undefined; clearHint(signer().address);
      return r;
    },
    canSignSilently: () => wallet.kind === "burner" || !!wallet.liveSession(nowSecs(), 0n),
    async proofConfig() {
      const c = await safe(async () => read.proofConfig(await pda.proof.config()));
      return c ? { resolverStake: c.resolverStake, realResolverStake: c.realResolverStake, disputeUnit: { play: c.disputeUnit[0] ?? 0n, real: c.disputeUnit[1] ?? 0n } } : undefined;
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
    async vaultNav({ kind, mode: m }) {
      const vaultAddr = await pda.vaults.vault(kind, code(m));
      const v = await read.vault(vaultAddr); if (!v) return undefined;
      const supply = BigInt((await onair.rpc.getTokenSupply(v.shareMint, { commitment: "confirmed" }).send()).value.amount);
      return { assets: math.vaultNav(v), shares: supply };
    },

    // ---- P6-02 / P6-03: instructions that had no path in the app
    async claimDisputeRefund({ verdict }) { return send([await actions.proof.claimDisputeRefundIx(read, { verdict: A(verdict), disputer: signer() })]); },
    async refundsDue(owner) {
      return (await list.disputes()).filter(({ data: x }) => x.disputer === owner && x.refundOwed > 0n).map(({ address, data: x }) => ({ dispute: address, verdict: x.verdict, amount: x.refundOwed, mode: mOf(x.mode) }));
    },
    async resolverSelf(owner, m = "play") {
      const r = await read.resolver(await pda.proof.resolverOf(code(m), A(owner)));
      return r ? { stake: r.stake, exitRequestedAt: Number(r.exitRequestedAt) } : undefined;
    },
    async requestUnstakeResolver(m = "play") { return send([await actions.proof.requestUnstakeResolverIx(signer(), code(m))]); },
    async unstakeResolver(m = "play") { return send([await actions.proof.unstakeResolverIx(signer(), code(m)), ...(m === "real" ? await unwrapSolIxs(signer()) : [])]); },
    async cancelUnstakeResolver(m = "play") { return send([await actions.proof.cancelUnstakeResolverIx(signer(), code(m))]); },
    async coinVotes({ mint, owner }) {
      const coin = await pda.coins.coin(A(mint));
      const rows = await list.votesOf(coin);
      const out: CoinVoteView[] = [];
      for (const { address: a, data: v } of rows) {
        const lock = owner ? await safe(async () => read.voteLock(await pda.coins.lock(a, A(owner)))) : undefined;
        const vs = owner && (v.action === VOTE_ACTION.HOLDER_FUND_SPEND || v.action === VOTE_ACTION.HOLDER_BASE_SPEND) ? await safe(async () => read.vetoStake(await pda.coins.vetoStake(a, A(owner)))) : undefined;
        out.push({ address: a, id: Number(v.id), action: v.action, questionHash: hex(v.questionHash), target: v.target, amount: v.amount, param: Number(v.param), endsAt: Number(v.endsAt) * 1000, status: v.status, tally: [v.tally[0]!, v.tally[1]!], voters: v.voters, consumed: v.consumed, passedAt: Number(v.passedAt) * 1000, vetoFloor: v.vetoFloor, ...(vs && vs.amount > 0n ? { vetoStake: { amount: vs.amount, unlocksAt: Number(vs.unlocksAt) * 1000 } } : {}), vetoNeeded: vetoStillNeeded(v), ...(v.lastVetoer && v.lastVetoer !== "11111111111111111111111111111111" ? { lastVetoer: v.lastVetoer } : {}), ...(lock && lock.amount > 0n ? { lock: { option: lock.option, amount: lock.amount, unlocksAt: Number(lock.unlocksAt) * 1000 } } : {}) });
      }
      return out.sort((x, y) => y.id - x.id);
    },
    async coinFunds({ mint, owner }) {
      const coin = await pda.coins.coin(A(mint));
      const rows = await list.fundsOf(coin);
      const out: CoinFundView[] = [];
      for (const { address: a, data: f } of rows) {
        const c = owner ? await safe(async () => read.contribution(await pda.coins.contribution(a, A(owner)))) : undefined;
        out.push({ address: a, id: Number(f.id), creator: f.creator, titleHash: hex(f.titleHash), goal: f.goal, raised: f.raised, released: f.released, deadline: Number(f.deadline) * 1000, status: f.status, backers: f.backers, milestoneCount: f.milestoneCount, nextMilestone: f.nextMilestone, lastReleaseAt: Number(f.lastReleaseAt) * 1000, failMarkedAt: Number(f.failMarkedAt) * 1000, pendingVote: f.pendingVote, backerYes: f.backerYes, backerNo: f.backerNo, creatorRaised: f.creatorRaised, ...(c && c.votedMilestone > 0 ? { votedMilestone: { milestone: c.votedMilestone - 1, yes: c.votedYes } } : {}), ...(c && c.amount > 0n ? { mine: c.amount } : {}) });
      }
      return out.sort((x, y) => y.id - x.id);
    },
    async coinContent({ mint }) {
      const c = await read.coin(await pda.coins.coin(A(mint)));
      return c ? { contentHash: hex(c.contentHash), symbol: c.symbol } : undefined;
    },
    async coinVoteLimits() {
      const c = await read.coinsConfig(await pda.coins.config());
      return c ? { min: Number(c.minVoteSecs), max: Number(c.maxVoteSecs) } : undefined;
    },
    async castCoinVote({ mint, vote, option, amount }) { return send([await actions.coins.castVoteIx(read, { voter: signer(), coin: await pda.coins.coin(A(mint)), vote: A(vote), option, amount })]); },
    async executeCoinVote({ mint, vote }) { return send([await actions.coins.executeVoteIx(read, { coin: await pda.coins.coin(A(mint)), vote: A(vote) })]); },
    async unlockCoinVote({ mint, vote }) { return send([await actions.coins.unlockVoteIx(read, { voter: signer(), coin: await pda.coins.coin(A(mint)), vote: A(vote) })]); },
    async proposeCoinVote({ mint, action, questionHash, durationSecs, target, param }) {
      // a release-milestone vote names its fund as the target and the milestone index as the param (P3-03)
      const v = await actions.coins.createVoteIx(read, { proposer: signer(), coin: await pda.coins.coin(A(mint)), action, questionHash, durationSecs, ...(target ? { target: A(target) } : {}), ...(param !== undefined ? { param: BigInt(param) } : {}) });
      return { ...(await send([v.ix])), vote: v.vote };
    },
    async contributeToFund({ mint, fund, amount, mode: m }) {
      const s = signer();
      const c = await read.coin(await pda.coins.coin(A(mint)));
      if (!c) throw new Error("This coin is not on chain");
      // Real funds are wrapped SOL: top the wSOL account up first, like every other Real spend
      const have = m === "real" ? await tokenBal(s.address, c.quoteMint) : 0n;
      const pre = m === "real" ? await wrapSolIxs(s, amount > have ? amount - have : 0n) : [];
      return send([...pre, await actions.coins.contributeIx(read, { backer: s, fund: A(fund), quoteMint: c.quoteMint, amount })]);
    },
    async refundFund({ mint, fund }) {
      const c = await read.coin(await pda.coins.coin(A(mint)));
      if (!c) throw new Error("This coin is not on chain");
      return send(await actions.coins.refundFundIxs(read, { backer: signer(), fund: A(fund), quoteMint: c.quoteMint }));
    },
    async releaseFundMilestone({ mint, fund, vote }) {
      const c = await read.coin(await pda.coins.coin(A(mint)));
      const f = await read.fund(A(fund));
      if (!c || !f) throw new Error("This fund is not on chain");
      return send([await actions.coins.releaseMilestoneIx(read, { fund: A(fund), vote: A(vote), creator: f.creator, quoteMint: c.quoteMint })]);
    },
    async voteFundMilestone({ fund, approve }) { return send([await actions.coins.voteMilestoneIx({ backer: signer(), fund: A(fund), approve })]); },
    async vetoCoinVote({ mint, vote, amount }) {
      const coin = await pda.coins.coin(A(mint));
      if (!(await read.coin(coin))) throw new Error("This coin is not on chain");
      return send([await actions.coins.vetoVoteIx(read, { vetoer: signer(), coin, vote: A(vote), amount })]);
    },
    async releaseCoinVeto({ mint, vote }) {
      const coin = await pda.coins.coin(A(mint));
      return send([await actions.coins.releaseVetoIx(read, { vetoer: signer(), coin, vote: A(vote) })]);
    },
    async coinBaseBalance({ mint, owner }) { return tokenBal(owner, mint); },
    async claimCoinFees({ mint, kind }) {
      const coin = await pda.coins.coin(A(mint));
      const c = await read.coin(coin);
      if (!c) throw new Error("This coin is not on chain");
      void kind;
      return send([await actions.coins.claimPartnerPoolCreationFeeIx({ coin, creatorWallet: c.creator, dbcConfig: c.dbcConfig, pool: c.pool })]);
    },
    async claimCoinPartner({ mint, kind }) {
      const coin = await pda.coins.coin(A(mint));
      return send([await (kind === "surplus" ? actions.coins.claimPartnerSurplusIx(read, coin) : actions.coins.claimMigrationFeeIx(read, coin))]);
    },
    async payCoinSpend({ mint, vote, kind }) {
      const coin = await pda.coins.coin(A(mint));
      const v = await read.vote(A(vote));
      if (!v) throw new Error("This vote is not on chain");
      return send([await (kind === "base" ? actions.coins.holderBaseSpendIx(read, { coin, vote: A(vote), destination: v.target, payer: signer() }) : actions.coins.fundSpendIx(read, { coin, vote: A(vote), destination: v.target, payer: signer() }))]);
    },
  };

  async function waitSig(sig: string) {
    for (let i = 0; i < 40; i++) {
      const { value } = await onair.rpc.getSignatureStatuses([sig as never]).send();
      if (value[0]?.confirmationStatus) return;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

/**
 * R3-5 / R4 (NF-B): what is still missing, in tokens from all vetoers together, for a veto to cancel this spend. A stake made while the vote is open and
 * at least ANTI_SNIPE_SECS before it ends counts twice ("early"); one made in the vote's last window or after it passed counts once ("late"). The veto
 * cancels when 2 x early + late exceeds the yes tally: at execute_vote for stakes made while the vote was open, at once for later ones.
 */
export function vetoStillNeeded(v: { status: number; tally: readonly bigint[]; vetoStaked: bigint; vetoEarly: bigint }): bigint {
  const yes = v.tally[0]!;
  const late = v.vetoStaked > v.vetoEarly ? v.vetoStaked - v.vetoEarly : 0n;
  const need = yes - 2n * v.vetoEarly - late + 1n;
  return need > 0n ? need : 0n;
}
