/**
 * Solana ChainAdapter for the agents (AGENTS_CHAIN=solana). Every write is signed by the agent key
 * that signed its intent (that key also pays the fee), and instruction wiring comes from
 * chain/onair-ix.ts, shared with the house runner and the keeper.
 *
 *   postAiVerdict    onair_proof post_ai_verdict (verdict key; models agreed). Confidence below the
 *                    program's fast-path minimum makes the verdict PENDING on chain (panel review).
 *                    Wave 1f: no verdict before the subject is ready (a call's lock_at, a market's end_ts);
 *                    both verdict writes here wait up to subjectWaitMs, then refuse with SubjectNotReady.
 *   requestPanel     onair_proof post_ai_verdict(models_agree = false, outcome VOID = "no AI call")
 *                    when no verdict exists, then draw_panel(REVIEW), in one transaction.
 *   attestScreening  onair_coins attest_screening (screening key)
 *   proposeMove      quorum_vaults propose (vault agent key); moves map to the program's actions:
 *                    set_seed_size -> SET_ALLOWANCE(onair_calls), raise/lower_reserve_cap ->
 *                    SET_ALLOWANCE(onair_perps), deposit_liquidity / release_milestone -> TRANSFER
 *                    to params.destination (a token account). Moves the program has no action for
 *                    are refused with UnsupportedMove.
 *   approveMove      quorum_vaults approve
 *   seedCall         unsupported: onair_calls draws a Sentinel seed only inside open_call.
 *
 * Keys come from AGENT_KEYS_DIR (agent keypair files) and are never logged.
 */
import { DEFAULT_PUBKEY, fromHex, pubkeyBytes } from "./idl-codec.ts";
import { ChainError, OUTCOME, OnairClient, VERDICT_STATUS, signerFromEd25519, type ProgramIds } from "./onair-client.ts";
import { bondShortMessage, OnairIx } from "./onair-ix.ts";
import type { AgentKey } from "../keys.js";
import type { MintStatus } from "../studio.js";
import {
  MODE_CODE,
  VAULT_KIND_CODE,
  type ApproveArgs,
  type AttestArgs,
  type ChainAdapter,
  type PanelArgs,
  type ProposeArgs,
  type SeedArgs,
  type SignedIntent,
  type TxResult,
  type VaultKind,
  type VaultMoveWire,
  type VerdictArgs,
} from "./adapter.js";

const ACTION = { TRANSFER: 0, UNPAUSE: 1, MARK_NAV: 2, SET_ALLOWANCE: 3 } as const;
const PANEL_REVIEW = 0;
const GRADE_M = 3;

/** The Oracle vault's withdraw_liquidity move: executed as the permissionless collect_liquidity crank of the named market link. */
function isCollect(vault: VaultKind, move: VaultMoveWire): boolean {
  const m = move.params?.market;
  return vault === "oracle" && move.action === "withdraw_liquidity" && typeof m === "string" && m.length >= 32;
}

export class UnsupportedMove extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedMove";
  }
}

export interface SolanaAgentsOptions {
  rpcUrl: string;
  keys: AgentKey[];
  programIds?: ProgramIds;
  commitment?: "confirmed" | "finalized";
  /** Lifetime of a screening attestation (must be <= onair_coins max_screening_ttl). */
  screeningTtlS?: number;
  /** How long requestPanel waits for the committed panel slot before leaving the draw to the keeper. */
  panelWaitMs?: number;
  /** How long a verdict write waits for its subject to be ready (call locked, market ended); default 20 s. */
  subjectWaitMs?: number;
}

/** The proposal a vault move becomes: quorum_vaults propose arguments. */
export interface ProposalArgs {
  actionKind: number;
  amount: bigint;
  target: string;
  param: bigint;
  adjust: bigint;
}

function hash32(hex: string, what: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error(`${what} must be 32 bytes as 64 hex characters`);
  return fromHex(hex.toLowerCase());
}

function u64(v: string | number | boolean | undefined, what: string): bigint {
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === "string" && /^[0-9]{1,20}$/.test(v)) return BigInt(v);
  throw new UnsupportedMove(`${what} must be a u64`);
}

/**
 * Maps an agent's vault move onto the program's four proposal actions. `allowance` is the current
 * standing allowance for the grantee program (if any), so a change to one limit keeps the other.
 */
export function moveToProposal(
  vault: VaultKind,
  move: VaultMoveWire,
  ids: { onair_calls: string; onair_perps: string },
  allowance: { max_per_draw: bigint; max_outstanding: bigint; outstanding?: bigint } | null,
): ProposalArgs {
  const amount = u64(move.amount, "amount");
  switch (move.action) {
    case "set_seed_size": {
      // A seed draws both sides at once: the per-draw limit is twice the per-side seed.
      const perDraw = u64(move.params.seedPerSide, "params.seedPerSide") * 2n;
      const cap = allowance && allowance.max_outstanding > perDraw ? allowance.max_outstanding : perDraw;
      return { actionKind: ACTION.SET_ALLOWANCE, amount: perDraw, target: ids.onair_calls, param: cap, adjust: 0n };
    }
    case "raise_reserve_cap":
    case "lower_reserve_cap": {
      // set_allowance overwrites ONE allowance per grantee program (all Tempo markets share it), so a
      // market's cap must move the program-wide allowance by the change in that market's cap, never replace it.
      // `amount` is the size of the step (cap change). Without an existing allowance the cap is the whole allowance.
      const cap = u64(move.params.cap, "params.cap");
      if (!allowance) return { actionKind: ACTION.SET_ALLOWANCE, amount: cap, target: ids.onair_perps, param: cap, adjust: 0n };
      const raise = move.action === "raise_reserve_cap";
      let total = raise ? allowance.max_outstanding + amount : allowance.max_outstanding > amount ? allowance.max_outstanding - amount : 0n;
      // Never below what is already drawn against it.
      if (allowance.outstanding !== undefined && total < allowance.outstanding) total = allowance.outstanding;
      return { actionKind: ACTION.SET_ALLOWANCE, amount: allowance.max_per_draw, target: ids.onair_perps, param: total, adjust: 0n };
    }
    case "deposit_liquidity":
    case "release_milestone": {
      const dest = move.params.destination;
      if (typeof dest !== "string" || dest.length < 32) throw new UnsupportedMove(`${move.action} needs params.destination (the receiving token account)`);
      if (amount === 0n) throw new UnsupportedMove(`${move.action} needs a nonzero amount`);
      return { actionKind: ACTION.TRANSFER, amount, target: dest, param: 0n, adjust: 0n };
    }
    default:
      // pause_new_opens (pausing is the policy key's), withdraw_liquidity and sweep_fees_to_holder_fund
      // (funds coming back go through return_funds, not a proposal) have no proposal action.
      throw new UnsupportedMove(`${vault} move ${move.action} has no quorum_vaults proposal action`);
  }
}

export class SolanaChainAdapter implements ChainAdapter {
  readonly client: OnairClient;
  readonly ixs: OnairIx;
  private readonly keys = new Map<string, AgentKey>();
  private readonly ttl: bigint;
  private readonly panelWaitMs: number;
  private readonly subjectWaitMs: number;

  constructor(o: SolanaAgentsOptions) {
    this.client = new OnairClient({ rpcUrl: o.rpcUrl, commitment: o.commitment ?? "confirmed", programIds: o.programIds });
    this.ixs = new OnairIx(this.client);
    for (const k of o.keys) this.keys.set(k.address, k);
    this.ttl = BigInt(o.screeningTtlS ?? 86_400);
    this.panelWaitMs = o.panelWaitMs ?? 15_000;
    this.subjectWaitMs = o.subjectWaitMs ?? 20_000;
  }

  /**
   * Bond and exclusion for a creator wallet, read from onair_core (for Studio coin screening).
   * Creator layout: 8 discriminator, authority 32, feed_key 32, is_house 1, bond [u64; 2].
   */
  async creatorFacts(authority: string): Promise<{ bonded: boolean; excluded: boolean }> {
    const [creator, excluded] = await Promise.all([
      this.client.pda("onair_core", ["creator", pubkeyBytes(authority)]),
      this.client.pda("onair_core", ["excluded", pubkeyBytes(authority)]),
    ]);
    const [c, x] = await Promise.all([this.client.fetchRaw(creator), this.client.fetchRaw(excluded)]);
    let bonded = false;
    if (c && c.owner === this.client.ids.onair_core && c.data.length >= 89) {
      const v = new DataView(c.data.buffer, c.data.byteOffset, c.data.byteLength);
      bonded = v.getBigUint64(73, true) > 0n || v.getBigUint64(81, true) > 0n;
    }
    return { bonded, excluded: !!x && x.owner === this.client.ids.onair_core };
  }

  /**
   * What the chain says about a mint someone asks the screener to attest: a token mint already at that address, a registered
   * Coin, or the current Screening attestation (creator, expiry, used). A fresh register_coin mint has none of the three.
   */
  async mintStatus(mint: string): Promise<MintStatus> {
    const [scrAddr, coinAddr] = await Promise.all([
      this.client.pda("onair_coins", ["screening", pubkeyBytes(mint)]),
      this.client.pda("onair_coins", ["coin", pubkeyBytes(mint)]),
    ]);
    const [raw, hasScr, hasCoin] = await Promise.all([
      this.client.fetchRaw(mint),
      this.client.existsOwned("onair_coins", scrAddr),
      this.client.existsOwned("onair_coins", coinAddr),
    ]);
    const coin = hasCoin ? await this.client.account<{ creator: unknown }>("onair_coins", coinAddr, "Coin") : null;
    const scr = hasScr ? await this.client.account<{ creator: unknown; expires_at: unknown; used: unknown }>("onair_coins", scrAddr, "Screening") : null;
    return {
      exists: !!raw && raw.owner !== "11111111111111111111111111111111",
      coinCreator: coin ? String(coin.creator) : null,
      screening: scr ? { creator: String(scr.creator), expiresAtS: Number(scr.expires_at), used: Boolean(scr.used) } : null,
    };
  }

  /** The kit signer for the key that signed the intent (it also pays the fee). */
  private signer(intent: SignedIntent) {
    const k = this.keys.get(intent.signer);
    if (!k) throw new Error(`no agent key ${intent.signer} loaded`);
    return signerFromEd25519(k.address, (m) => k.sign(m));
  }

  async committedFrameRoot(subject: string): Promise<string | null> {
    const creator = await this.client.subjectCreator(subject);
    const acc = await this.client.account<{ root: Uint8Array | number[] }>("onair_proof", await this.client.pdas.proof.frames(creator, subject), "FrameRoot");
    return acc ? Buffer.from(acc.root as Uint8Array).toString("hex") : null;
  }

  async committedFrameCount(subject: string): Promise<number | null> {
    const creator = await this.client.subjectCreator(subject);
    const acc = await this.client.account<{ frame_count?: number | bigint; frameCount?: number | bigint }>("onair_proof", await this.client.pdas.proof.frames(creator, subject), "FrameRoot");
    const n = acc ? (acc.frame_count ?? acc.frameCount) : undefined;
    return n === undefined ? null : Number(n);
  }

  /** Same mapping the proposal uses, without the chain: tells the agent a move can never execute before it is reviewed. */
  unsupportedMove(vault: VaultKind, move: VaultMoveWire): string | null {
    if (isCollect(vault, move)) return null;
    try {
      moveToProposal(vault, move, this.client.ids, { max_per_draw: 0n, max_outstanding: 0n });
      return null;
    } catch (e) {
      if (e instanceof UnsupportedMove) return e.message;
      throw e;
    }
  }

  async seedCall(args: SeedArgs, _intent: SignedIntent): Promise<TxResult> {
    throw new UnsupportedMove(
      `seedCall(${args.callId}): onair_calls draws Sentinel seeds only inside open_call (seed_each); an existing call cannot be seeded`,
    );
  }

  async postAiVerdict(args: VerdictArgs, intent: SignedIntent): Promise<TxResult> {
    if (args.grade !== "M") throw new UnsupportedMove("grade F verdicts are the creator's signed feed (settle_feed), not an AI write");
    const signer = this.signer(intent);
    const outcome = args.outcome === "yes" ? OUTCOME.YES : OUTCOME.NO;
    const existing = await this.ixs.verdict(args.subject);
    if (existing) {
      if (existing.settled_by === signer.address && existing.ai_outcome === outcome) return { signature: "" };
      throw new ChainError(`verdict for ${args.subject} already exists (status ${existing.status})`, { program: this.client.ids.onair_proof, permanent: true });
    }
    await this.ixs.whenSubjectReady(args.subject, this.subjectWaitMs);
    const ix = await this.ixs.postAiVerdict({
      verdictKey: signer,
      subject: args.subject,
      outcome,
      evidenceRoot: hash32(args.evidenceRoot, "evidenceRoot"),
      modelsAgree: true,
      confidenceBps: Math.max(0, Math.min(10_000, Math.round(args.confidenceBps ?? 10_000))),
    });
    const r = await this.client.send([ix], { payer: signer });
    return { signature: r.signature, slot: Number(r.slot) };
  }

  /**
   * Asks for a human review panel. post_ai_verdict (VOID, models disagree) commits a panel slot
   * PANEL_DELAY_SLOTS ahead, so the draw goes in a second transaction once that slot has passed. If
   * the slot is not reached within `panelWaitMs` the post's signature is returned and the keeper
   * draws the panel (it also recommits a slot whose hash aged out of SlotHashes).
   */
  async requestPanel(args: PanelArgs, intent: SignedIntent): Promise<TxResult> {
    const signer = this.signer(intent);
    const creator = await this.client.subjectCreator(args.subject);
    const verdictAddr = await this.client.pdas.proof.verdict(creator, args.subject);
    const panel = await this.client.pdas.proof.panel(verdictAddr, PANEL_REVIEW);
    if (await this.client.fetchRaw(panel)) return { signature: "" };
    let v = await this.ixs.verdict(args.subject, creator);
    let posted: TxResult | null = null;
    if (!v) {
      // No verdict yet: record that the AI made no call (PENDING, grade M); this commits the panel slot.
      await this.ixs.whenSubjectReady(args.subject, this.subjectWaitMs);
      const ix = await this.ixs.postAiVerdict({ verdictKey: signer, subject: args.subject, outcome: OUTCOME.VOID, evidenceRoot: hash32(args.evidenceRoot, "evidenceRoot"), modelsAgree: false, confidenceBps: 0 });
      const r = await this.client.send([ix], { payer: signer });
      posted = { signature: r.signature, slot: Number(r.slot) };
      v = await this.ixs.verdict(args.subject, creator);
    }
    if (!v || v.grade !== GRADE_M || v.status !== VERDICT_STATUS.PENDING) {
      throw new ChainError(
        `verdict for ${args.subject} is grade ${v?.grade} status ${v?.status}: a review panel needs a pending grade M verdict (a settled verdict is challenged with a staked dispute)`,
        { program: this.client.ids.onair_proof, permanent: true },
      );
    }
    const deadline = Date.now() + this.panelWaitMs;
    while (BigInt(await this.client.rpc.getSlot({ commitment: "confirmed" }).send()) <= BigInt(v.panel_slot)) {
      if (Date.now() > deadline) return posted ?? { signature: "" };
      await new Promise((r) => setTimeout(r, 400));
    }
    const draw = await this.ixs.drawPanel({ payer: signer, subject: args.subject, kind: PANEL_REVIEW, verdictCreator: creator });
    try {
      const r = await this.client.send([draw], { payer: signer, computeUnits: 400_000 });
      return { signature: r.signature, slot: Number(r.slot) };
    } catch (e) {
      if (!(e instanceof ChainError) || e.errorName !== "SlotHashUnavailable") throw e;
      // The committed slot aged out: commit a fresh one; the keeper draws once it passes.
      const r = await this.client.send([await this.ixs.recommitPanelSlot(verdictAddr)], { payer: signer });
      return { signature: r.signature, slot: Number(r.slot) };
    }
  }

  async attestScreening(args: AttestArgs, intent: SignedIntent): Promise<TxResult> {
    const signer = this.signer(intent);
    const ix = await this.ixs.attestScreening({
      screener: signer,
      baseMint: args.mint,
      creator: args.creator ?? DEFAULT_PUBKEY,
      approved: args.passed,
      riskFlags: 0,
      metaHash: args.metaHash ? hash32(args.metaHash, "metaHash") : new Uint8Array(32),
      // a passing attestation needs a non-zero content hash (ContentMismatch otherwise at register); nothing fetched = nothing bound
      contentHash: args.contentHash ? hash32(args.contentHash, "contentHash") : undefined,
      rationaleHash: hash32(args.resultHash, "resultHash"),
      ttlSecs: this.ttl,
    });
    const r = await this.client.send([ix], { payer: signer });
    return { signature: r.signature, slot: Number(r.slot) };
  }

  async proposeMove(args: ProposeArgs, intent: SignedIntent): Promise<TxResult & { proposalId: string }> {
    const signer = this.signer(intent);
    if (isCollect(args.vault, args.move)) {
      // The Oracle's "withdrawal" is the permissionless collect_liquidity crank: the market's liquidity goes back to the Oracle vault in one
      // transaction, so there is no proposal to approve (approveMove answers the same transaction).
      const link = String(args.move.params.market);
      const ix = await this.ixs.collectLiquidity({ cranker: signer, link });
      const r = await this.client.send([ix], { payer: signer });
      return { signature: r.signature, slot: Number(r.slot), proposalId: `collect:${r.signature}` };
    }
    const vault = await this.client.pdas.vaults.vault(VAULT_KIND_CODE[args.vault], MODE_CODE[args.mode]);
    const grantee = args.move.action === "set_seed_size" ? this.client.ids.onair_calls : /reserve_cap$/.test(args.move.action) ? this.client.ids.onair_perps : null;
    const allowance = grantee
      ? await this.client.account<{ max_per_draw: bigint; max_outstanding: bigint; outstanding: bigint }>("quorum_vaults", await this.client.pdas.vaults.allowance(vault, grantee), "Allowance")
      : null;
    const p = moveToProposal(args.vault, args.move, this.client.ids, allowance);
    // Wave 1g: liquidity counts against the market creator's core bond (125% of it at the 80% cap). Check before
    // asking the quorum, so a short bond is said plainly instead of failing ExposureCapExceeded at deposit.
    const creator = args.move.params.creator;
    if (args.move.action === "deposit_liquidity" && typeof creator === "string" && creator.length >= 32) {
      const b = await this.ixs.creatorBond(creator, MODE_CODE[args.mode], p.amount);
      if (!b.ok) throw new UnsupportedMove(bondShortMessage(b));
    }
    const { ix, id } = await this.ixs.propose({ proposer: signer, vault, ...p, rationaleHash: hash32(args.rationaleHash, "rationaleHash") });
    const r = await this.client.send([ix], { payer: signer });
    const ev = r.events.find((e) => e.name === "Proposed");
    const proposalId = ev ? String((ev.data as { id: bigint }).id) : id.toString();
    return { signature: r.signature, slot: Number(r.slot), proposalId };
  }

  async approveMove(args: ApproveArgs, intent: SignedIntent): Promise<TxResult> {
    if (args.proposalId.startsWith("collect:")) return { signature: args.proposalId.slice("collect:".length), slot: 0 };
    const signer = this.signer(intent);
    const vault = await this.client.pdas.vaults.vault(VAULT_KIND_CODE[args.vault], MODE_CODE[args.mode]);
    const ix = await this.ixs.approve({ signer, vault, id: BigInt(args.proposalId) });
    const r = await this.client.send([ix], { payer: signer });
    return { signature: r.signature, slot: Number(r.slot) };
  }
}
