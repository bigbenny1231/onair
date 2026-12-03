/**
 * StudioPort: what the six Studio screens need from the chain, in chain terms (addresses, base units, unix
 * seconds). sdkStudioPort implements it on @onair/sdk with the same WalletManager as the viewer side; tests
 * use a fake. Kept apart from port.ts so the viewer and Studio data layers can change independently.
 *
 *   Go live            register_creator, create_stream (one stream per creator and mode)
 *   Connect your game  register_creator / set_feed_key with the Bridge's public key
 *   Post bond          post_bond, withdraw_bond (core bond_cooldown after the last exposure change)
 *   Launch coin        register_coin after the screening swarm's attest_screening
 *   Show pack          commit_questions (pack root under the pack subject, then each call's commitment)
 *   Host console       open_call (Real: + resolver registry), lock_call, reveal (Grade C, only once the call
 *                      has locked), settle_call, finalize, disputes
 */
import { actions, admin, bondShortMessage, CALL_PHASE, COMMIT_KIND, creatorBondCheck, creatorPerpListable, ensureAtaIx, ERROR_COPY, latestCut, MAX_CREATOR_SEED, MIN_SEED, MODE, modeMint, modeName, Onair, pda, realOpenReady, unwrapSolIxs, type Commitment } from "@onair/sdk";
import { generateKeyPairSigner, type Address, type Instruction, type TransactionSigner } from "@solana/kit";
import { withBackoff } from "@/lib/rpcErrors";
import type { Mode } from "../types";
import type { SolanaConfig } from "./config";
import type { TxResult, Unsub } from "./port";
import { transferLamports } from "./sdkPort";
import type { WalletManager } from "./wallet";

/** Plain copy for creatorPerpListable's reasons. */
const perpWhy = (why: "not-creator" | "not-creator-funded" | "not-open"): string => ({ "not-creator": "only the market's creator lists its perp", "not-creator-funded": "the creator has to fund the market itself", "not-open": "the market is not open" })[why];

/**
 * fin-chain / final integration: everything the program checks before a creator may list a season perp on a market it funds itself, decided
 * before the first transaction of the launch (a refusal here leaves nothing on chain). The market is funded by this wallet in the same launch,
 * so the funding and the open status are given; the stream and the terms are not.
 */
export function checkPerpListing(stream: { creator: string; isHouse: boolean } | null | undefined, i: { wallet: string; creatorAccount: string; sym: string; liquidity: bigint }): void {
  if (!stream) throw new Error("Go live first: your stream is not on chain yet");
  if (stream.isHouse) throw new Error("A house channel's perp is listed by Onair, not from the Studio. Nothing was opened.");
  if (stream.creator !== i.creatorAccount) throw new Error("Only the stream's own creator can list its season perp. Nothing was opened.");
  if (!/^[A-Za-z0-9]{1,10}$/.test(i.sym)) throw new Error("A perp symbol is 1 to 10 letters or digits. Nothing was opened.");
  const why = creatorPerpListable({ creator: i.wallet, creatorDeposits: 1, lpDeposited: i.liquidity, status: 0 }, i.wallet);
  if (why) throw new Error(`This market could not list a perp (${perpWhy(why)}). Nothing was opened.`);
}

export interface CreatorAccount {
  authority: string; feedKey: string; bond: Record<Mode, bigint>; exposure: Record<Mode, bigint>; slashed: Record<Mode, bigint>;
  lastExposureAt: number; disputesOpen: number;
}
export interface CoreParams { bondCooldown: number; exposureCapBps: number; paused: boolean }
export interface StudioStream { address: string; id: number; mode: Mode; nextCall: number }
export interface StudioCall {
  address: string; index: number; phase: number; outcome: number; questionHash: string;
  openedAt: number; lockAt: number; watchEndsAt: number; yesPool: bigint; noPool: bigint;
}
export interface StudioVerdict { status: number; outcome: number; grade: number; disputeEndsAt: number; pot: bigint }
export interface CreatorDispute {
  verdict: string; subject: string; disputer: string; claimedOutcome: number; bond: bigint; mode: Mode; status: number; openedAt: number;
  panel?: { closesAt: number; tallied: boolean; votes: number; seats: number };
}
export interface CommitmentView { hash: string; committedAt: number; revealed: boolean; answer: number }

export interface StudioPort {
  owner(): string | undefined;
  onOwner(cb: () => void): Unsub;
  connect(): Promise<string>;
  nowSecs(): number;
  /** Sign a UTF-8 message with the connected wallet (Studio requests to the proof worker and the agents). */
  signMessage(message: Uint8Array): Promise<Uint8Array>;
  /** Send lamports from the connected wallet (a creator without a bond prepays its frame-proof fees to the worker's payer); gives the signature. */
  sendLamports?(to: string, lamports: bigint): Promise<string>;
  /** The owner's funds in base units: `total` is the balance the app shows (Wallet plus app wallet), `app` the part parked in the app wallet, which a bond cannot spend until it is withdrawn to the Wallet. Absent in fakes: the bond pre-check is skipped. */
  funds?(owner: string): Promise<{ total: Record<Mode, bigint>; app: Record<Mode, bigint> } | undefined>;

  coreParams(): Promise<CoreParams | undefined>;
  creator(authority: string): Promise<CreatorAccount | undefined>;
  /** The Creator account's address (its PDA) for a wallet: the address the indexer's creator metadata is kept under. Optional: absent = no creator metadata. */
  creatorAddress?(authority: string): Promise<string>;
  registerCreator(feedKey: string): Promise<TxResult>;
  setFeedKey(feedKey: string): Promise<TxResult>;
  postBond(i: { amount: bigint; mode: Mode }): Promise<TxResult>;
  withdrawBond(i: { amount: bigint; mode: Mode }): Promise<TxResult>;

  stream(authority: string, mode: Mode): Promise<StudioStream | undefined>;
  createStream(mode: Mode): Promise<TxResult & { stream: string }>;
  call(address: string): Promise<StudioCall | undefined>;
  verdict(call: string): Promise<StudioVerdict | undefined>;
  commitment(subject: string): Promise<CommitmentView | undefined>;

  commitPack(i: { subject: string; root: Uint8Array }): Promise<TxResult>;
  /** What this creator committed on chain (newest first): the pack backup is found again from these hashes. Optional: absent = no recovery. */
  commitmentsOf?(): Promise<{ subject: string; hash: string; committedAt: number }[]>;
  /** commit_questions for the next call's subject and open_call in one transaction. */
  openQuestion(i: { stream: string; questionHash: Uint8Array; answer: number; salt: Uint8Array }): Promise<TxResult & { call: string; commitment: string }>;
  /** lock_call when still open, reveal (Grade C), and settle_call once the watch window is over. */
  revealAndSettle(i: { call: string; mode: Mode; questionHash: Uint8Array; answer: number; salt: Uint8Array }): Promise<TxResult & { settled: boolean }>;
  settle(call: string): Promise<TxResult>;
  finalize(call: string): Promise<TxResult>;
  disputes(authority: string): Promise<CreatorDispute[]>;
  drawPanel(verdict: string): Promise<TxResult>;
  ruleDispute(verdict: string): Promise<TxResult>;
  /** lapse_dispute (wave 1d, permissionless 6 h after a dispute opened with no panel drawn). */
  lapseDispute?(verdict: string): Promise<TxResult>;

  /** A fresh base mint for a coin (its address goes to the screening swarm, the key signs register_coin). */
  newMint(): Promise<{ address: string; signer: unknown }>;
  /** The fresh mint key's own signature over `message` (the screening request carries it: proof the creator holds the mint key, RT-C-4). */
  signWithMint(mint: { address: string; signer: unknown }, message: Uint8Array): Promise<Uint8Array>;
  registerCoin(i: { mint: { address: string; signer: unknown }; mode: Mode; name: string; symbol: string; uri: string; contentHash: Uint8Array }): Promise<TxResult & { coin: string; pool: string }>;
  /** The calls on a stream with their question hash and whether this creator committed a pack answer for them (recovering a backup older than the chain). */
  callsOfStream?(stream: string): Promise<{ call: string; questionHash: string; committed: boolean }[]>;
  /** The connected creator's registered coin, if any (its mode and quote mint are what a fund or a vote on it uses). */
  coinOf(authority: string): Promise<{ mint: string; symbol?: string; coin?: string; mode?: Mode; quoteMint?: string } | undefined>;

  // ---- Launch a market (P6-01): one method per kind of thing the Studio's launch tab opens on chain
  /** open_call alone (no sealed answer): a call judged from the frames (two vision models + panel), the Bridge, or a panel. Real mode checks the resolver registry first. */
  openCall(i: { stream: string; questionHash: Uint8Array }): Promise<TxResult & { call: string }>;
  /**
   * A creator's funded market (create_market + the Oracle's deposit_liquidity, one transaction through an address lookup table the creator
   * pays) and, with `perp`, the season perp on it. Checks the creator's bond, the resolver registry and the creator seed bounds first. The creator
   * signs alone (P2-09), also for the perp: it lists it itself (createCreatorPerpMarketIx, standard terms) and everything the program checks is checked before the first transaction.
   */
  launchMarket(i: { stream: string; mode: Mode; name: string; endTs: number; kind: number; segment: number; initialPriceBps: number; liquidity: bigint; perp?: { sym: string } }): Promise<TxResult & { market: string; marketId: string; perp?: string; perpTx?: string; perpBlocked?: string; seededNote?: string }>;
  /** A viewer challenge: a creator fund on the creator's coin with one milestone. */
  createFund(i: { mint: string; goal: bigint; deadline: number; titleHash: Uint8Array }): Promise<TxResult & { fund: string }>;
  /** A holder vote on the creator's coin (the coin's creator may open any action). */
  createVote(i: { mint: string; action: number; questionHash: Uint8Array; durationSecs: number }): Promise<TxResult & { vote: string }>;
  /** onair_coins' allowed vote lengths in seconds. */
  voteLimits(): Promise<{ min: number; max: number } | undefined>;
  onAccount(address: string, cb: () => void): Unsub;
}

const fmtSeed = (m: number, v: bigint) => (m === MODE.PLAY ? `${Number(v) / 1e6} PTS` : `${Number(v) / 1e9} SOL`);
const hex = (b: ArrayLike<number>) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const code = (m: Mode) => (m === "play" ? MODE.PLAY : MODE.REAL);
const A = (s: string) => s as Address;

/** Why Real is closed right now: too few resolvers staked, or too little SOL behind them for the per-call pot cap (P1-01). */
async function realGateCopy(read: Parameters<typeof realOpenReady>[0]): Promise<string> {
  const r = await realOpenReady(read);
  return r.staked < r.needed ? ERROR_COPY.TooFewResolvers! : ERROR_COPY.RealStakeTooLow!;
}

export function sdkStudioPort(cfg: SolanaConfig, wallet: WalletManager, viewer: { onAccount(address: string, cb: () => void): Unsub; nowSecs(): number; connect(): Promise<string>; balances?(owner: string): Promise<Record<Mode, bigint>>; appBalances?(owner: string): Promise<Record<Mode, bigint>> }): StudioPort {
  const onair = new Onair({ rpcUrl: cfg.rpcUrl, retry429: 4 });
  const { read, list } = onair;
  const signer = (): TransactionSigner => { if (!wallet.signer) throw new Error("Connect a wallet first"); return wallet.signer; };
  const send = async (ixs: Instruction[], computeUnits = 400_000): Promise<TxResult> => {
    const who = signer();
    try {
      const r = await onair.send(ixs, who, { computeUnits });
      return { signature: r.signature, events: r.events.map((e) => ({ name: e.name, data: e.data })) };
    } catch (e) {
      // A preflight refusal with no program logs is almost always an empty fee payer: say that, not the raw RPC code.
      if (/-32002/.test(e instanceof Error ? e.message : String(e)) && (await onair.client.lamports(who.address).catch(() => 1n)) < 5_000n)
        throw new Error(cfg.cluster === "mainnet" ? "This wallet has no SOL for the network fee." : "This wallet has no devnet SOL for the network fee yet. Reconnect, or try again in a minute.");
      throw e;
    }
  };
  const creatorPda = (authority: string) => pda.core.creator(A(authority));

  async function streamFor(authority: string, mode: Mode): Promise<StudioStream | undefined> {
    const address = await pda.calls.stream(A(authority), code(mode));
    const s = await read.stream(address);
    return s ? { address, id: Number(s.id), mode: modeName(s.mode as 0 | 1), nextCall: Number(s.nextCall) } : undefined;
  }

  return {
    owner: () => wallet.owner,
    onOwner: (cb) => wallet.on(cb),
    // The viewer port's connect: a Play burner gets its devnet fee SOL (airdrop, then the deployment's faucet) and the daily points there.
    // wallet.connect() alone left a Studio burner empty, so its first transaction (register, bond) failed preflight with no SOL.
    connect: () => viewer.connect(),
    nowSecs: () => viewer.nowSecs(),
    signMessage: (m) => wallet.signMessage(m),
    async sendLamports(to, lamports) { return (await send([transferLamports(signer(), A(to), lamports)], 50_000)).signature; },
    async funds(owner) {
      if (!viewer.balances || !viewer.appBalances) return undefined;
      const [total, app] = await Promise.all([viewer.balances(owner), viewer.appBalances(owner)]);
      return { total, app };
    },

    async coreParams() {
      const c = await read.coreConfig(await pda.core.config());
      return c ? { bondCooldown: Number(c.bondCooldown), exposureCapBps: c.exposureCapBps, paused: c.paused } : undefined;
    },
    async creator(authority) {
      const c = await withBackoff(async () => read.creator(await creatorPda(authority)));
      if (!c) return undefined;
      const pair = (x: readonly bigint[] | bigint[]) => ({ play: x[0] ?? 0n, real: x[1] ?? 0n });
      return { authority: c.authority, feedKey: c.feedKey, bond: pair(c.bond), exposure: pair(c.exposure), slashed: pair(c.slashed), lastExposureAt: Number(c.lastExposureAt), disputesOpen: c.disputesOpen };
    },
    async creatorAddress(authority) { return String(await creatorPda(authority)); },
    async registerCreator(feedKey) { return send([await actions.core.registerCreatorIx(signer(), A(feedKey))]); },
    async setFeedKey(feedKey) {
      // the creator's present key: its claim is closed by the rotation (a feed key belongs to one creator)
      const s = signer();
      const c = await read.creator(await creatorPda(s.address));
      if (!c) throw new Error("register as a creator first");
      return send([await actions.core.setFeedKeyIx(s, A(feedKey), c.feedKey)]);
    },
    async postBond({ amount, mode }) { return send(await actions.core.postBondIxs(signer(), code(mode), amount)); },
    async withdrawBond({ amount, mode }) {
      const s = signer();
      const mint = await modeMint(code(mode));
      const pre = (await read.ownerOf(await pda.ata(s.address, mint))) ? [] : [(await ensureAtaIx(s, s.address, mint)).ix];
      const post = mode === "real" ? await unwrapSolIxs(s) : [];
      return send([...pre, await actions.core.withdrawBondIx(s, code(mode), amount), ...post]);
    },

    stream: streamFor,
    async createStream(mode) {
      const { ix, stream } = await admin.createStreamIx({ authority: signer(), id: BigInt(code(mode)), mode: code(mode) });
      return { ...(await send([ix])), stream };
    },
    async call(address) {
      const c = await read.call(A(address));
      return c ? { address, index: Number(c.index), phase: c.phase, outcome: c.outcome, questionHash: hex(c.questionHash), openedAt: Number(c.openedAt), lockAt: Number(c.lockAt), watchEndsAt: Number(c.watchEndsAt), yesPool: c.yesPool, noPool: c.noPool } : undefined;
    },
    async verdict(call) {
      const c = await read.call(A(call)); if (!c) return undefined;
      const s = await read.stream(c.stream); if (!s) return undefined;
      const v = await read.verdict(await pda.proof.verdict(s.creator, A(call)));
      return v ? { status: v.status, outcome: v.outcome, grade: v.grade, disputeEndsAt: Number(v.disputeEndsAt), pot: v.pot } : undefined;
    },
    async commitment(subject) {
      const owner = wallet.owner; if (!owner) return undefined;
      const c: Commitment | null = await read.commitment(await pda.proof.commit(await creatorPda(owner), A(subject), COMMIT_KIND.QUESTION));
      return c ? { hash: hex(c.hash), committedAt: Number(c.committedAt), revealed: c.revealed, answer: c.answer } : undefined;
    },

    async commitmentsOf() {
      const owner = wallet.owner; if (!owner) return [];
      const rows = await list.commitmentsOf(await creatorPda(owner));
      return rows.filter((r) => r.data.kind === COMMIT_KIND.QUESTION).map((r) => ({ subject: String(r.data.subject), hash: hex(r.data.hash), committedAt: Number(r.data.committedAt) })).sort((a, b) => b.committedAt - a.committedAt);
    },
    async commitPack({ subject, root }) {
      const s = signer();
      return send([await actions.proof.commitQuestionIx({ payer: s, signer: s, creatorAuthority: s.address, subject: A(subject), hash: root })]);
    },
    async openQuestion({ stream, questionHash, answer, salt }) {
      const s = signer();
      const st = await read.stream(A(stream));
      if (!st) throw new Error("Go live first: your stream is not on chain yet");
      // Wave 1f: Real calls open only once REAL_MIN_RESOLVERS resolvers have staked (TooFewResolvers otherwise);
      // say so before asking the wallet to sign. openCallIx appends the resolver registry for a Real stream.
      if (st.mode === MODE.REAL && !(await realOpenReady(read)).ok) throw new Error(await realGateCopy(read));
      const call = await pda.calls.call(A(stream), st.nextCall);
      const commitment = await actions.proof.questionCommitment(call, questionHash, answer, salt);
      const commit = await actions.proof.commitQuestionIx({ payer: s, signer: s, creatorAuthority: s.address, subject: call, hash: commitment });
      const opened = await admin.openCallIx(read, { signer: s, stream: A(stream), questionHash });
      if (opened.call !== call) throw new Error("Another call opened first; try again");
      return { ...(await send([commit, opened.ix])), call, commitment: hex(commitment) };
    },
    async revealAndSettle({ call, mode, questionHash, answer, salt }) {
      const s = signer();
      const c = await read.call(A(call)); if (!c) throw new Error("Call not found");
      const now = BigInt(viewer.nowSecs());
      const ixs: Instruction[] = [];
      if (c.phase === CALL_PHASE.OPEN) {
        if (now < c.lockAt) throw new Error("Calls are still open on this question");
        ixs.push(await admin.lockCallIx(read, A(call)));
      }
      ixs.push(await actions.proof.revealIx({ payer: s, signer: s, creatorAuthority: s.address, subject: A(call), mode: code(mode), questionHash, answer, salt, stream: c.stream }));
      const settled = now >= c.watchEndsAt;
      if (settled) ixs.push(await admin.settleCallIx(read, A(call)));
      return { ...(await send(ixs)), settled };
    },
    async settle(call) { return send([await admin.settleCallIx(read, A(call))]); },
    async finalize(call) {
      const c = await read.call(A(call)); const st = c && (await read.stream(c.stream));
      if (!st) throw new Error("Call not found");
      return send([await admin.finalizeIx(st.creator, A(call))]);
    },
    async disputes(authority) {
      const me = await creatorPda(authority);
      const all = await list.disputes();
      const out: CreatorDispute[] = [];
      for (const { data: d } of all) {
        const v = await read.verdict(d.verdict);
        if (!v || v.creator !== me) continue;
        const p = await read.panel(await pda.proof.panel(d.verdict, 1));
        out.push({
          verdict: d.verdict, subject: v.subject, disputer: d.disputer, claimedOutcome: d.claimedOutcome, bond: d.bond, mode: modeName(d.mode as 0 | 1), status: d.status, openedAt: Number(d.openedAt),
          panel: p ? { closesAt: Number(p.closesAt), tallied: p.tallied, votes: p.votes.filter((x) => x !== 0).length, seats: p.members.length } : undefined,
        });
      }
      return out.sort((a, b) => b.openedAt - a.openedAt);
    },
    async drawPanel(verdict) { return send([await actions.proof.drawDisputePanelIx(read, { payer: signer(), verdict: A(verdict) })]); },
    async lapseDispute(verdict) { return send([await actions.proof.lapseDisputeIx(read, { verdict: A(verdict), payer: signer() })]); },
    async ruleDispute(verdict) { return send([await actions.proof.ruleDisputeIx(read, A(verdict), signer())]); },

    async newMint() { const k = await generateKeyPairSigner(); return { address: k.address, signer: k }; },
    async signWithMint(mint, message) {
      const k = mint.signer as { signMessages(m: { content: Uint8Array; signatures: Record<string, never> }[]): Promise<Record<string, Uint8Array>[]> };
      const [sig] = await k.signMessages([{ content: message, signatures: {} }]);
      const out = sig?.[mint.address];
      if (!out) throw new Error("The new coin's key could not sign the request");
      return out;
    },
    async registerCoin({ mint, mode, name, symbol, uri, contentHash }) {
      const r = await actions.coins.registerCoinIx(read, { creator: signer(), baseMint: mint.signer as TransactionSigner, mode, name, symbol, uri, contentHash });
      return { ...(await send([r.ix], 600_000)), coin: r.coin, pool: r.pool };
    },
    async callsOfStream(stream) {
      const s = signer();
      const rows = await list.callsOf(A(stream));
      return Promise.all(rows.map(async ({ address, data }) => ({ call: address, questionHash: hex(data.questionHash), committed: !!(await read.commitment(await pda.proof.commit(await creatorPda(s.address), address, COMMIT_KIND.QUESTION))) })));
    },
    async coinOf(authority) {
      // a read over every coin account: retried on a rate limit, never sent twice
      const all = await withBackoff(() => list.coins());
      const mine = all.find((c) => c.data.creator === authority);
      return mine ? { mint: mine.data.baseMint, symbol: mine.data.symbol || undefined, coin: mine.address, mode: modeName(mine.data.mode as 0 | 1), quoteMint: mine.data.quoteMint } : undefined;
    },

    async openCall({ stream, questionHash }) {
      const s = signer();
      const st = await read.stream(A(stream));
      if (!st) throw new Error("Go live first: your stream is not on chain yet");
      if (st.mode === MODE.REAL && !(await realOpenReady(read)).ok) throw new Error(await realGateCopy(read));
      const opened = await admin.openCallIx(read, { signer: s, stream: A(stream), questionHash });
      return { ...(await send([opened.ix])), call: opened.call };
    },
    async launchMarket(i) {
      const s = signer();
      const m = code(i.mode);
      if (m === MODE.REAL && !(await realOpenReady(read)).ok) throw new Error(await realGateCopy(read));
      const bond = await creatorBondCheck(read, { creator: s.address, mode: m, amount: i.liquidity > MAX_CREATOR_SEED[m as 0 | 1] ? MAX_CREATOR_SEED[m as 0 | 1] : i.liquidity });
      if (!bond.ok) throw new Error(bondShortMessage(bond, "Your bond"));
      // P2-09: the creator signs create_market and the Oracle deposit alone (no admin co-signer). The program bounds a creator-funded market by
      // MAX_CREATOR_SEED and a floor (MIN_SEED), so say so here instead of failing on chain.
      const max = MAX_CREATOR_SEED[m as 0 | 1]; const min = MIN_SEED[m as 0 | 1];
      const liquidity = i.liquidity > max ? max : i.liquidity; // clamped, and said so in the result
      if (liquidity < min) throw new Error(`A market needs at least ${fmtSeed(m, min)} of Oracle liquidity to open. Nothing was opened.`);
      // A season perp is listed by the market's own creator on a market it funded (fin-chain): everything the program checks about the stream and the
      // terms is checked here, before the first transaction, so a perp that cannot be listed never leaves a half-launched market behind.
      if (i.perp) checkPerpListing(await read.stream(A(i.stream)), { wallet: s.address, creatorAccount: await creatorPda(s.address), sym: i.perp.sym, liquidity });
      // The skew fee of a seed away from 50% is paid from the creator's own collateral token account (the opening here is at 50%, which is free).
      const collateral = await pda.ata(s.address, await modeMint(m));
      const payerToken = (await read.ownerOf(collateral)) ? collateral : undefined;
      const marketId = BigInt(Math.floor(Date.now() / 1000)) * 1_000_000n + BigInt(Math.floor(Math.random() * 1_000_000));
      const keys = await admin.marketKeys(marketId);
      const r = await admin.openFundedMarket(onair.client, {
        creator: s, marketId, endTs: BigInt(i.endTs), name: i.name, initialPriceBps: i.initialPriceBps, kind: i.kind, mode: m, stream: A(i.stream), segment: i.segment, amount: liquidity, payerToken,
      }, { lookupAuthority: s });
      const out = { signature: r.signature, events: r.events.map((e) => ({ name: e.name, data: e.data })), market: keys.link, marketId: marketId.toString(), ...(liquidity < i.liquidity ? { seededNote: `A market you open yourself takes at most ${fmtSeed(m, max)} of Oracle liquidity, so it opened with that.` } : {}) };
      if (!i.perp) return out;
      // fin-chain: the creator lists the season perp on the market it just funded, no Onair signature (createCreatorPerpMarketIx: standard terms only).
      // creatorPerpListable was checked before anything was sent; read the link again now, so a market that somehow is not listable is said, not failed.
      const link = await read.marketLink(A(keys.link));
      const why = link ? creatorPerpListable(link, s.address) : "not-open";
      if (why) return { ...out, perpBlocked: `The market is open, but its season perp could not be listed (${perpWhy(why)}).` };
      const perp = await admin.createCreatorPerpMarketIx({
        creator: s, marketLink: keys.link, pmMarket: keys.pmMarket, marketAuthority: keys.authority, mode: m, sym: i.perp.sym, kind: 0,
        cutTs: latestCut(await onair.now(), BigInt(i.endTs)),
      });
      const pr = await send([perp.ix]).catch((e: Error) => e);
      if (pr instanceof Error) return { ...out, perpBlocked: `The market is open, but its season perp was not listed: ${pr.message}` };
      return { ...out, perp: perp.perpMarket, perpTx: pr.signature };
    },
    async createFund({ mint, goal, deadline, titleHash }) {
      const s = signer();
      const coin = await pda.coins.coin(A(mint));
      const f = await actions.coins.createFundIx(read, { creator: s, coin, goal, deadline: BigInt(deadline), milestonesBps: [10_000], titleHash });
      return { ...(await send([f.ix])), fund: f.fund };
    },
    async createVote({ mint, action, questionHash, durationSecs }) {
      const s = signer();
      const coin = await pda.coins.coin(A(mint));
      const v = await actions.coins.createVoteIx(read, { proposer: s, coin, action, questionHash, durationSecs });
      return { ...(await send([v.ix])), vote: v.vote };
    },
    async voteLimits() {
      const c = await read.coinsConfig(await pda.coins.config());
      return c ? { min: Number(c.minVoteSecs), max: Number(c.maxVoteSecs) } : undefined;
    },
    onAccount: (a, cb) => viewer.onAccount(a, cb),
  };
}
