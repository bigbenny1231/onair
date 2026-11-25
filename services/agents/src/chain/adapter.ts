import { canonicalJson } from "../canonical.js";
import { AgentKey, base58, verifySignature } from "../keys.js";

export type VaultKind = "sentinel" | "oracle" | "tempo" | "herald";
export type Mode = "play" | "real";

/** quorum_vaults kind and mode codes (frozen interface: Vault PDA [b"vault", [kind], [mode]]). */
export const VAULT_KIND_CODE: Record<VaultKind, number> = { sentinel: 0, oracle: 1, tempo: 2, herald: 3 };
export const MODE_CODE: Record<Mode, number> = { play: 0, real: 1 };
/** onair_proof grade and outcome codes. */
export const GRADE_CODE = { F: 0, C: 1, R: 2, M: 3 } as const;
export const OUTCOME_CODE = { yes: 1, no: 2, void: 3 } as const;

/**
 * What an agent signs for every chain write: canonical JSON of {domain, action, payload}.
 * Wave 2 signs the Solana transaction with the same key; this intent stays as the off-chain audit
 * record that ties the key, the action and the rationale hash together.
 */
export interface SignedIntent {
  signer: string;
  /** Canonical JSON that was signed. */
  message: string;
  /** base58 Ed25519 signature over the UTF-8 bytes of message. */
  signature: string;
}

export const INTENT_DOMAIN = "onair-agent-intent-v1";

export function signIntent(key: AgentKey, action: string, payload: unknown): SignedIntent {
  const message = canonicalJson({ domain: INTENT_DOMAIN, action, payload });
  return { signer: key.address, message, signature: base58.encode(key.sign(new TextEncoder().encode(message))) };
}

export function verifyIntent(intent: SignedIntent, action: string, payload: unknown): boolean {
  if (intent.message !== canonicalJson({ domain: INTENT_DOMAIN, action, payload })) return false;
  try {
    return verifySignature(base58.decode(intent.signer), new TextEncoder().encode(intent.message), base58.decode(intent.signature));
  } catch {
    return false;
  }
}

export interface TxResult {
  signature: string;
  slot?: number;
}

export interface VaultMoveWire {
  action: string;
  /** u64 base units of the mode's mint, as a decimal string. */
  amount: string;
  params: Record<string, string | number | boolean>;
}

export interface SeedArgs {
  mode: Mode;
  callId: string;
  streamId: string;
  /** Equal on both sides. */
  amountPerSide: string;
}
export interface ProposeArgs {
  vault: VaultKind;
  mode: Mode;
  move: VaultMoveWire;
  rationaleHash: string;
}
export interface ApproveArgs {
  vault: VaultKind;
  mode: Mode;
  proposalId: string;
  rationaleHash: string;
}
export interface AttestArgs {
  mint: string;
  passed: boolean;
  resultHash: string;
  /** Appended (wave 2): the coin's creator wallet, written into the on-chain attestation. */
  creator?: string;
  /** Appended (wave 2): sha256(name || 0 || symbol || 0 || uri) as 64 hex (onair_coins meta_hash). */
  metaHash?: string;
  /** P3-07: sha256(metadata sha256 | image sha256) as 64 hex (onair_coins content_hash); register_coin must repeat it. */
  contentHash?: string;
}
export interface VerdictArgs {
  subject: string;
  grade: "M" | "F";
  outcome: "yes" | "no";
  evidenceRoot: string;
  rationaleHash: string;
  /** Appended (wave 2): the lower of the two models' confidence, in bps (on-chain fast path needs >= 9000). */
  confidenceBps?: number;
}
export interface PanelArgs {
  subject: string;
  grade: "M" | "F";
  reason: string;
  evidenceRoot: string;
  rationaleHash: string;
}

/**
 * Every chain write the agents make. Wave 2 implements it against the programs:
 *  - seedCall        -> onair_calls Sentinel seed (draws from quorum_vaults through the standing allowance)
 *  - proposeMove     -> quorum_vaults propose (rationale hash stored with the proposal)
 *  - approveMove     -> quorum_vaults approve (32-byte rationale hash arg)
 *  - attestScreening -> onair_coins attest_screening
 *  - postAiVerdict   -> onair_proof post_ai_verdict
 *  - requestPanel    -> onair_proof draw_panel
 * Hashes are 32-byte values written as 64 hex characters.
 */
export interface ChainAdapter {
  /**
   * False only for adapters that never write to a chain (LoggingChainAdapter). Anything else is
   * treated as real, so gateway dry-run output is refused by it.
   */
  readonly writesChain?: boolean;
  /**
   * Why a vault move cannot become a proposal on this chain, or null when it can. The agent checks
   * it before it pays for a review, so a move that can never execute costs nothing.
   */
  /** The frame root committed on chain for a subject (onair_proof FrameRoot), 64 hex, or null when none is committed yet. */
  committedFrameRoot?(subject: string): Promise<string | null>;
  /** FrameRoot.frame_count for a subject (how many frames the root covers), or null when none is committed. */
  committedFrameCount?(subject: string): Promise<number | null>;
  unsupportedMove?(vault: VaultKind, move: VaultMoveWire): string | null;
  seedCall(args: SeedArgs, intent: SignedIntent): Promise<TxResult>;
  proposeMove(args: ProposeArgs, intent: SignedIntent): Promise<TxResult & { proposalId: string }>;
  approveMove(args: ApproveArgs, intent: SignedIntent): Promise<TxResult>;
  attestScreening(args: AttestArgs, intent: SignedIntent): Promise<TxResult>;
  postAiVerdict(args: VerdictArgs, intent: SignedIntent): Promise<TxResult>;
  requestPanel(args: PanelArgs, intent: SignedIntent): Promise<TxResult>;
}

export type ChainMethod = keyof ChainAdapter;
