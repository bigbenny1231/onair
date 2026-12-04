/**
 * Onair chain client on @solana/kit: builds any instruction of the seven Onair programs by name
 * from the IDL (PDAs resolved from the IDL's seeds, optional accounts filled with the program id),
 * sends and confirms transactions, decodes accounts and the events a transaction emitted.
 *
 * CANONICAL COPY: services/indexer/src/chain/onair-client.ts. scripts/sync-chain-codec.mjs copies
 * it into services/house-runner and services/agents; a test fails if a copy drifts.
 *
 * Keys never leave their signer objects and are never logged.
 */
import { readFileSync } from "node:fs";
import {
  AccountRole,
  address,
  addSignersToTransactionMessage,
  appendTransactionMessageInstructions,
  compressTransactionMessageUsingAddressLookupTables,
  createDefaultRpcTransport,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createSolanaRpcFromTransport,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getProgramDerivedAddress,
  getSignatureFromTransaction,
  isSolanaError,
  pipe,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type SignatureBytes,
  type TransactionPartialSigner,
  type TransactionSigner,
} from "@solana/kit";
import { DEFAULT_PUBKEY, IdlCodec, base58Decode, base58Encode, eventsFromLogs, pubkeyBytes, type IdlInstructionAccount, type IdlSeed, type IdlType, type LogEvent } from "./idl-codec.ts";
import { IDLS, type OnairProgram } from "./idls.ts";

export type { OnairProgram } from "./idls.ts";
export type Commitment = "processed" | "confirmed" | "finalized";

export const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
export const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022_PROGRAM = address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ASSOCIATED_TOKEN_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const ED25519_PROGRAM = address("Ed25519SigVerify111111111111111111111111111");
export const BPF_LOADER_UPGRADEABLE = address("BPFLoaderUpgradeab1e11111111111111111111111");
export const ADDRESS_LOOKUP_TABLE_PROGRAM = address("AddressLookupTab1e1111111111111111111111111");
export const COMPUTE_BUDGET_PROGRAM = address("ComputeBudget111111111111111111111111111111");
export const INSTRUCTIONS_SYSVAR = address("Sysvar1nstructions1111111111111111111111111");
export const NATIVE_MINT = address("So11111111111111111111111111111111111111112");
/** OnairClient.now(): the pause before its second clock read (the third waits twice this). */
export const NOW_RETRY_MS = 300;

/** Ids from declare_id! (Anchor.toml); override per deployment with ProgramIds. */
export const DEFAULT_PROGRAM_IDS: Record<OnairProgram, string> = Object.fromEntries(
  (Object.keys(IDLS) as OnairProgram[]).map((p) => [p, IDLS[p].address]),
) as Record<OnairProgram, string>;

export type ProgramIds = Partial<Record<OnairProgram, string>>;

/** One account for `ix`: an address, a signer (address + signs), or null for an absent optional account. */
export type AccountInput = string | TransactionSigner | null;

/** The Call and Stream fields the adapters and keeper read (decoded onair_calls accounts). */
export interface CallAccount {
  stream: string; index: bigint; question_hash: Uint8Array; phase: number; opened_at: bigint; lock_at: bigint;
  watch_starts_at: bigint; watch_ends_at: bigint; reveal_deadline: bigint; secret_hash: Uint8Array; drand_round: bigint;
  holder_threshold: bigint; yes_pool: bigint; no_pool: bigint; seed_each: bigint; ride: string; survive_side: number;
  rider_pool: bigint; exposure: bigint; outcome: number; winning_pool: bigint; losing_pool: bigint; fee_total: bigint;
  paid_out: bigint; settled_at: bigint; bump: number; dispute_paid: bigint;
}
export interface StreamAccount {
  authority: string; creator: string; operator: string; id: bigint; mode: number; is_house: boolean; coin_mint: string;
  next_call: bigint; next_ride: bigint; active_ride: string; creator_fees: bigint; protocol_fees: bigint;
  holder_fees: bigint; resolver_fees: bigint; bump: number;
  /** P1-04: house streams, bit i = the i-th most recent resolved call voided for no reveal; and when the last such void happened (unix s). */
  void_bits: number; last_void_at: bigint;
}
export interface VerdictAccount {
  subject: string; grade: number; outcome: number; status: number; evidence_root: Uint8Array; drand_round: bigint;
  settled_at: bigint; dispute_ends_at: bigint; bump: number; creator: string; mode: number; pot: bigint;
  models_agree: boolean; confidence_bps: number; ai_outcome: number; original_outcome: number; settled_by: string; panel_slot: bigint;
}
export interface DisputeAccount {
  verdict: string; disputer: string; claimed_outcome: number; bond: bigint; mode: number; opened_at: bigint; status: number;
  slashed: bigint; reward: bigint; bump: number;
}
export interface DrawSnapshotAccount {
  verdict: string; payer: string; panel_slot: bigint; barred: string[]; entries: { wallet: string; weight: bigint }[]; bump: number;
}

export class ChainError extends Error {
  readonly program?: string;
  readonly code?: number;
  readonly errorName?: string;
  readonly logs: string[];
  /** The program refused: retrying the same transaction cannot help. */
  readonly permanent: boolean;
  /** Set when the blockhash expired before this transaction confirmed (it may still have landed: check before retrying). */
  readonly expiredSignature?: string;
  constructor(message: string, o: { program?: string; code?: number; errorName?: string; logs?: string[]; permanent?: boolean; expiredSignature?: string } = {}) {
    super(message);
    this.name = "ChainError";
    this.program = o.program;
    this.code = o.code;
    this.errorName = o.errorName;
    this.logs = o.logs ?? [];
    this.permanent = o.permanent ?? o.code !== undefined;
    this.expiredSignature = o.expiredSignature;
  }
}

export interface SendOptions {
  /** Pays the fee. Defaults to the first signer found among the instructions' accounts. */
  payer?: TransactionSigner;
  /** Extra signers not named in any account meta. */
  signers?: TransactionSigner[];
  computeUnits?: number;
  /** Address lookup tables to compress the message with ({ table: its addresses }); see ensureLookupTable. */
  lookupTables?: Record<string, readonly string[]>;
  /** micro-lamports per CU */
  priorityFee?: number;
  /**
   * Re-send the SAME signed transaction (same blockhash, so it can land at most once) every this many ms until it
   * confirms or its blockhash expires (P5-02). 0 / unset: send once.
   */
  rebroadcastMs?: number;
  /** After the blockhash expired without the transaction landing: build, sign and send ONE fresh-blockhash retry. */
  freshRetry?: boolean;
  /** Fetch the confirmed transaction and decode its events (one more RPC round trip). */
  events?: boolean;
}

export interface SendResult {
  signature: string;
  slot: number;
  events: LogEvent[];
  logs: string[];
}

export interface OnairClientOptions {
  rpcUrl: string;
  commitment?: Commitment;
  programIds?: ProgramIds;
  pollMs?: number;
  /** Retry a rate-limited (429) or briefly failing RPC request (retryingTransport). Off by default: services with their own retry loops keep failing fast. */
  rpcRetry?: boolean;
}

function isSigner(v: unknown): v is TransactionSigner {
  return !!v && typeof v === "object" && "address" in v && ("signTransactions" in v || "modifyAndSignTransactions" in v || "signAndSendTransactions" in v);
}

const u8 = (n: number) => Uint8Array.of(n);
const u16le = (n: number) => Uint8Array.of(n & 0xff, (n >> 8) & 0xff);
const u32le = (n: number) => Uint8Array.of(n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff);
export function u64le(n: bigint | number): Uint8Array {
  let v = BigInt(n);
  const out = new Uint8Array(8);
  for (let i = 0; i < 8; i++) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}
const utf8 = (s: string) => new TextEncoder().encode(s);
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

/** HTTP statuses a public RPC returns when it is busy or rate limiting (devnet's public endpoint answers 429 under load). */
const RETRYABLE_HTTP = new Set([429, 500, 502, 503, 504]);

/**
 * The default HTTP transport with retries: a rate-limited (429) or briefly failing (5xx, network) request waits and is sent again,
 * honoring Retry-After when the RPC gives one, so one throttled read does not end a long run (devnet bootstrap, keepers). Any
 * JSON-RPC error inside a 200 response, and every other HTTP status, is returned at once. Re-sending sendTransaction is safe: the
 * same signed transaction lands at most once.
 */
export function retryingTransport(url: string, o: { attempts?: number; baseMs?: number; maxMs?: number } = {}): ReturnType<typeof createDefaultRpcTransport> {
  const inner = createDefaultRpcTransport({ url });
  const attempts = o.attempts ?? 8, baseMs = o.baseMs ?? 500, maxMs = o.maxMs ?? 15_000;
  return (async (config: Parameters<typeof inner>[0]) => {
    for (let i = 1; ; i++) {
      try {
        return await inner(config);
      } catch (e) {
        const http = isSolanaError(e, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR) ? (e.context as { statusCode: number; headers?: Headers }) : undefined;
        const network = !http && e instanceof TypeError; // fetch failed: connection reset, DNS, TLS
        if (i >= attempts || (!network && !(http && RETRYABLE_HTTP.has(http.statusCode)))) throw e;
        const after = Number(http?.headers?.get?.("retry-after"));
        const wait = Number.isFinite(after) && after > 0 ? Math.min(after * 1000, maxMs) : Math.min(baseMs * 2 ** (i - 1), maxMs) * (0.75 + Math.random() / 2);
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }) as ReturnType<typeof createDefaultRpcTransport>;
}

export class OnairClient {
  readonly rpc: ReturnType<typeof createSolanaRpc>;
  readonly commitment: Commitment;
  readonly ids: Record<OnairProgram, Address>;
  readonly codecs = new Map<string, IdlCodec>();
  private readonly byName = new Map<OnairProgram, IdlCodec>();
  private readonly pollMs: number;

  constructor(o: OnairClientOptions) {
    this.rpc = o.rpcRetry ? (createSolanaRpcFromTransport(retryingTransport(o.rpcUrl)) as ReturnType<typeof createSolanaRpc>) : createSolanaRpc(o.rpcUrl);
    this.commitment = o.commitment ?? "confirmed";
    this.pollMs = o.pollMs ?? 400;
    const ids = {} as Record<OnairProgram, Address>;
    for (const p of Object.keys(IDLS) as OnairProgram[]) {
      const id = o.programIds?.[p] ?? DEFAULT_PROGRAM_IDS[p];
      ids[p] = address(id);
      const codec = new IdlCodec({ ...IDLS[p], address: id });
      this.codecs.set(id, codec);
      this.byName.set(p, codec);
    }
    this.ids = ids;
  }

  codec(p: OnairProgram): IdlCodec {
    return this.byName.get(p)!;
  }

  programOf(id: string): OnairProgram | undefined {
    for (const [p, c] of this.byName) if (c.address === id) return p;
    return undefined;
  }

  /* ---------------- addresses ---------------- */

  async pda(program: OnairProgram | Address, seeds: (Uint8Array | string)[]): Promise<Address> {
    const programAddress = (program in this.ids ? this.ids[program as OnairProgram] : program) as Address;
    const [pda] = await getProgramDerivedAddress({ programAddress, seeds: seeds.map((s) => (typeof s === "string" ? utf8(s) : s)) });
    return pda;
  }

  /** Associated token account of (owner, mint) under a token program. */
  /** The amount in a token account (raw units), 0n when it does not exist. */
  async tokenBalance(account: string): Promise<bigint> {
    try { return BigInt((await this.rpc.getTokenAccountBalance(address(account), { commitment: this.commitment }).send()).value.amount); } catch { return 0n; }
  }

  async ata(owner: string, mint: string, tokenProgram: string = TOKEN_PROGRAM): Promise<Address> {
    return this.pda(ASSOCIATED_TOKEN_PROGRAM, [pubkeyBytes(owner), pubkeyBytes(tokenProgram), pubkeyBytes(mint)]);
  }

  /* ---------------- well-known PDAs (seeds from the programs' `seeds` modules) ---------------- */

  readonly pdas = {
    core: {
      config: () => this.pda("onair_core", ["config"]),
      mintAuth: () => this.pda("onair_core", ["mint_auth"]),
      vaultAuth: () => this.pda("onair_core", ["vault_auth"]),
      ptsMint: () => this.pda("onair_core", ["pts_mint"]),
      passMint: () => this.pda("onair_core", ["pass_mint"]),
      bondVault: (mode: number) => this.pda("onair_core", ["bond_vault", u8(mode)]),
      disputePool: (mode: number) => this.pda("onair_core", ["dispute_pool", u8(mode)]),
      creator: (authority: string) => this.pda("onair_core", ["creator", pubkeyBytes(authority)]),
      excluded: (wallet: string) => this.pda("onair_core", ["excluded", pubkeyBytes(wallet)]),
      profile: (wallet: string) => this.pda("onair_core", ["profile", pubkeyBytes(wallet)]),
    },
    proof: {
      config: () => this.pda("onair_proof", ["proof_config"]),
      auth: () => this.pda("onair_proof", ["proof_auth"]),
      callerAuth: () => this.pda("onair_proof", ["onair_caller"]),
      registry: () => this.pda("onair_proof", ["resolvers"]),
      stakeVault: () => this.pda("onair_proof", ["stake_vault"]),
      escrow: (mode: number) => this.pda("onair_proof", ["escrow", u8(mode)]),
      /** `creator` is the subject owner's Creator PDA (see subjectCreator). */
      verdict: (creator: string, subject: string) => this.pda("onair_proof", ["verdict", pubkeyBytes(creator), pubkeyBytes(subject)]),
      frames: (creator: string, subject: string) => this.pda("onair_proof", ["frames", pubkeyBytes(creator), pubkeyBytes(subject)]),
      commit: (creator: string, subject: string, kind: number) => this.pda("onair_proof", ["commit", pubkeyBytes(creator), pubkeyBytes(subject), u8(kind)]),
      resolver: (wallet: string) => this.pda("onair_proof", ["resolver", pubkeyBytes(wallet)]),
      /** P1-01: the Real-mode resolver pool (wSOL stake) is a second registry / stake vault, with its own resolver PDAs. */
      registryReal: () => this.pda("onair_proof", ["resolvers_real"]),
      stakeVaultReal: () => this.pda("onair_proof", ["stake_vault_real"]),
      resolverReal: (wallet: string) => this.pda("onair_proof", ["resolver_real", pubkeyBytes(wallet)]),
      /** The registry / resolver / stake vault of `mode`'s pool (0 Play PTS, 1 Real wSOL). */
      registryOf: (mode: number) => this.pda("onair_proof", [mode === 1 ? "resolvers_real" : "resolvers"]),
      resolverOf: (mode: number, wallet: string) => this.pda("onair_proof", [mode === 1 ? "resolver_real" : "resolver", pubkeyBytes(wallet)]),
      stakeVaultOf: (mode: number) => this.pda("onair_proof", [mode === 1 ? "stake_vault_real" : "stake_vault"]),
      /** P1-09: the dispute floor lives in FLOOR_SHARDS shards; a subject writes shard `subject[0] % 16`. */
      floor: (index: number) => this.pda("onair_proof", ["floor", u8(index)]),
      floorFor: (subject: string) => this.pda("onair_proof", ["floor", u8(pubkeyBytes(subject)[0]! % FLOOR_SHARDS)]),
      floors: () => Promise.all(Array.from({ length: FLOOR_SHARDS }, (_, i) => this.pda("onair_proof", ["floor", u8(i)]))),
      panel: (verdict: string, kind: number) => this.pda("onair_proof", ["panel", pubkeyBytes(verdict), u8(kind)]),
      dispute: (verdict: string) => this.pda("onair_proof", ["dispute", pubkeyBytes(verdict)]),
      /** DrawSnapshot: registry weights frozen when a panel slot is committed; closed by draw_panel or a lapse. */
      snapshot: (verdict: string) => this.pda("onair_proof", ["snapshot", pubkeyBytes(verdict)]),
    },
    calls: {
      config: () => this.pda("onair_calls", ["calls_config"]),
      treasury: (mode: number) => this.pda("onair_calls", ["treasury", u8(mode)]),
      escrow: (mode: number) => this.pda("onair_calls", ["escrow", u8(mode)]),
      callerAuth: () => this.pda("onair_calls", ["onair_caller"]),
      granteeAuth: () => this.pda("onair_calls", ["onair_grantee"]),
      wallet: (owner: string, mode: number) => this.pda("onair_calls", ["wallet", pubkeyBytes(owner), u8(mode)]),
      stream: (authority: string, id: bigint | number) => this.pda("onair_calls", ["stream", pubkeyBytes(authority), u64le(id)]),
      call: (stream: string, index: bigint | number) => this.pda("onair_calls", ["call", pubkeyBytes(stream), u64le(index)]),
      position: (call: string, owner: string) => this.pda("onair_calls", ["position", pubkeyBytes(call), pubkeyBytes(owner)]),
      ride: (stream: string, id: bigint | number) => this.pda("onair_calls", ["ride", pubkeyBytes(stream), u64le(id)]),
      rider: (ride: string, owner: string) => this.pda("onair_calls", ["rider", pubkeyBytes(ride), pubkeyBytes(owner)]),
      session: (owner: string, signer: string) => this.pda("onair_calls", ["session", pubkeyBytes(owner), pubkeyBytes(signer)]),
    },
    vaults: {
      registry: () => this.pda("quorum_vaults", ["registry"]),
      vault: (kind: number, mode: number) => this.pda("quorum_vaults", ["vault", u8(kind), u8(mode)]),
      allowance: (vault: string, grantee: string) => this.pda("quorum_vaults", ["allowance", pubkeyBytes(vault), pubkeyBytes(grantee)]),
      granteeAuth: (program: OnairProgram) => this.pda(program, ["onair_grantee"]),
    },
  };

  /**
   * The Creator PDA that seeds a subject's Verdict, FrameRoot and Commitments: for a call, its
   * stream's creator; for a market link (or a perp market, via its market link), the Creator PDA of
   * the link's creator wallet. A perp market resolves to the creator of its own subject's verdict.
   */
  async subjectCreator(subject: string): Promise<string> {
    const raw = await this.fetchRaw(subject);
    if (!raw) throw new Error(`subject ${subject} does not exist`);
    const linkCreator = async (link: string) => {
      const l = await this.account<{ creator: string }>("onair_markets", link, "MarketLink");
      if (!l) throw new Error(`market link ${link} does not exist`);
      return this.pdas.core.creator(l.creator);
    };
    if (raw.owner === this.ids.onair_calls) {
      const c = this.codec("onair_calls").decodeAccount(raw.data, "Call");
      if (!c) throw new Error(`${subject} is not a call`);
      const stream = await this.account<StreamAccount>("onair_calls", String(c.data.stream), "Stream");
      if (!stream) throw new Error(`stream ${String(c.data.stream)} does not exist`);
      return stream.creator;
    }
    if (raw.owner === this.ids.onair_markets) return linkCreator(subject);
    if (raw.owner === this.ids.onair_perps) {
      const m = this.codec("onair_perps").decodeAccount(raw.data, "PerpMarket");
      if (!m) throw new Error(`${subject} is not a perp market`);
      return linkCreator(String(m.data.market_link));
    }
    throw new Error(`cannot tell who owns subject ${subject}`);
  }

  /** ProofConfig.cluster_tag: the 32 bytes every settle message is bound to (zero until the admin sets one). */
  async clusterTag(): Promise<Uint8Array> {
    const cfg = await this.account<{ cluster_tag: ArrayLike<number> }>("onair_proof", await this.pdas.proof.config(), "ProofConfig");
    if (!cfg) throw new Error("proof config does not exist");
    return Uint8Array.from(cfg.cluster_tag);
  }

  /** Verdict PDA of a subject (call or market link). */
  async verdictAddress(subject: string, creator?: string): Promise<string> {
    return this.pdas.proof.verdict(creator ?? (await this.subjectCreator(subject)), subject);
  }

  /**
   * The optional accounts settle_call / void_forward need for a call: the window commitment PDA (house streams
   * always pass it: settle_call fails WindowRequired without it, and a commitment missing at that address is read
   * on chain as "nothing sealed"; void_forward takes no window, so drop it there),
   * the ride (rungs), core exposure accounts and pot recording, and Sentinel repay accounts when the
   * call was seeded. Read from chain, so it is right for any call.
   */
  async callFollowupAccounts(callAddr: string): Promise<Record<string, AccountInput>> {
    const call = await this.account<CallAccount>("onair_calls", callAddr, "Call");
    if (!call) throw new Error(`call ${callAddr} does not exist`);
    const stream = await this.account<StreamAccount>("onair_calls", call.stream, "Stream");
    if (!stream) throw new Error(`stream ${call.stream} does not exist`);
    const mode = stream.mode;
    const out: Record<string, AccountInput> = {
      stream: call.stream,
      call: callAddr,
      window: stream.is_house ? await this.pdas.proof.commit(stream.creator, callAddr, COMMIT_KIND.WINDOW) : null,
      ride: call.ride !== DEFAULT_PUBKEY ? call.ride : null,
      core_config: await this.pdas.core.config(),
      creator: stream.creator,
      caller_auth: await this.pdas.calls.callerAuth(),
      treasury: await this.pdas.calls.treasury(mode),
    };
    if (BigInt(call.seed_each) > 0n) {
      const vault = await this.pdas.vaults.vault(0, mode);
      const v = await this.account<{ treasury: string }>("quorum_vaults", vault, "Vault");
      Object.assign(out, {
        sentinel_vault: vault,
        sentinel_allowance: await this.pdas.vaults.allowance(vault, this.ids.onair_calls),
        sentinel_treasury: v!.treasury,
        escrow: await this.pdas.calls.escrow(mode),
        grantee_auth: await this.pdas.calls.granteeAuth(),
        token_program: TOKEN_PROGRAM,
      });
    } else {
      Object.assign(out, { sentinel_vault: null, sentinel_allowance: null, sentinel_treasury: null, escrow: null, grantee_auth: null, token_program: null });
    }
    // P1-04 / N2: a house call with players that voids for no reveal slashes the operator's stake inside settle_call / void_forward (core bond vault ->
    // dispute pool), so a house stream always carries those accounts and the legacy Token program (without them the void fails MissingCoreAccounts).
    // A creator stream takes none of them.
    if (stream.is_house) {
      Object.assign(out, {
        core_vault_auth: await this.pdas.core.vaultAuth(),
        bond_vault: await this.pdas.core.bondVault(mode),
        dispute_pool: await this.pdas.core.disputePool(mode),
        token_program: TOKEN_PROGRAM,
      });
    } else {
      Object.assign(out, { core_vault_auth: null, bond_vault: null, dispute_pool: null });
    }
    return out;
  }

  /* ---------------- reads ---------------- */

  async fetchRaw(addr: string, commitment: Commitment = this.commitment): Promise<{ data: Uint8Array; owner: string; lamports: bigint } | null> {
    const { value } = await this.rpc.getAccountInfo(address(addr), { encoding: "base64", commitment }).send();
    if (!value) return null;
    return { data: Uint8Array.from(Buffer.from(value.data[0], "base64")), owner: value.owner, lamports: BigInt(value.lamports) };
  }

  /**
   * True when `addr` holds an account owned by `program`. A pre-funded System-owned address (anyone can send lamports
   * to a PDA's address) is NOT an account of the program: account() throws on it, existsOwned() says false so callers
   * treat it as absent and let the program's `init` convert it.
   */
  async existsOwned(program: OnairProgram, addr: string): Promise<boolean> {
    const raw = await this.fetchRaw(addr);
    return !!raw && raw.owner === this.ids[program] && raw.data.length > 0;
  }

  /** Decoded account, or null when it does not exist. `name` checks the type. */
  async account<T = Record<string, unknown>>(program: OnairProgram, addr: string, name?: string): Promise<T | null> {
    const raw = await this.fetchRaw(addr);
    if (!raw) return null;
    if (raw.owner !== this.ids[program]) throw new Error(`${addr} is owned by ${raw.owner}, not ${program}`);
    const dec = this.codec(program).decodeAccount(raw.data, name);
    if (!dec) throw new Error(`${addr} is not a ${name ?? program} account`);
    return dec.data as T;
  }

  /** Every account of one type, decoded (getProgramAccounts filtered on the discriminator). */
  async accounts<T = Record<string, unknown>>(program: OnairProgram, name: string, filters: { offset: number; bytes: string }[] = []): Promise<{ address: string; data: T }[]> {
    const codec = this.codec(program);
    const disc = base58Encode(codec.accountDiscriminator(name));
    const res = await this.rpc
      .getProgramAccounts(this.ids[program], {
        encoding: "base64",
        commitment: this.commitment,
        filters: [{ memcmp: { offset: 0n, bytes: disc, encoding: "base58" } }, ...filters.map((f) => ({ memcmp: { offset: BigInt(f.offset), bytes: f.bytes, encoding: "base58" as const } }))] as never,
      })
      .send();
    const out: { address: string; data: T }[] = [];
    for (const r of res as unknown as { pubkey: string; account: { data: [string, string] } }[]) {
      const dec = codec.decodeAccount(Uint8Array.from(Buffer.from(r.account.data[0], "base64")), name);
      if (dec) out.push({ address: r.pubkey, data: dec.data as T });
    }
    return out;
  }

  /**
   * Addresses of every account of one type (optionally filtered), with no account data: a getProgramAccounts with a zero-length
   * dataSlice, so a scan costs 32 bytes per account instead of the whole account. Used by the keeper's incremental closeouts.
   */
  async addresses(program: OnairProgram, name: string, filters: { offset: number; bytes: string }[] = []): Promise<string[]> {
    const disc = base58Encode(this.codec(program).accountDiscriminator(name));
    const res = await this.rpc
      .getProgramAccounts(this.ids[program], {
        encoding: "base64",
        commitment: this.commitment,
        dataSlice: { offset: 0, length: 0 },
        filters: [{ memcmp: { offset: 0n, bytes: disc, encoding: "base58" } }, ...filters.map((f) => ({ memcmp: { offset: BigInt(f.offset), bytes: f.bytes, encoding: "base58" as const } }))] as never,
      } as never)
      .send();
    return (res as unknown as { pubkey: string }[]).map((r) => r.pubkey).sort();
  }

  async now(): Promise<number> {
    // A skipped slot, a pruned block or a node without block-time answers with an RPC error: retry once on the next
    // slot, then fall back to the local clock instead of failing the caller (keeper passes, settlers). The tries are spaced
    // (300 ms, then 600 ms): back to back they land on the same slot, and on a rate-limited RPC they only add to the 429s.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, NOW_RETRY_MS * attempt));
      try {
        const slot = await this.rpc.getSlot({ commitment: this.commitment }).send();
        const t = await this.rpc.getBlockTime(slot).send();
        if (t != null) return Number(t);
      } catch {
        /* retry */
      }
    }
    return Math.floor(Date.now() / 1000);
  }

  /**
   * Creates an address lookup table holding `addresses` (paid and owned by `authority`) and waits until it is usable.
   * A funded market open (create_market + the Oracle deposit_liquidity in one transaction) needs it: the pair is over
   * 1232 bytes without. Returns the map for SendOptions.lookupTables.
   */
  async ensureLookupTable(authority: TransactionSigner, addresses: readonly string[]): Promise<Record<string, string[]>> {
    // The newest block before the newest finalized slot: the bank's own slot (a single-node validator finalizes at once, so a simulation can run
    // on exactly that bank) is not yet in its SlotHashes, and a skipped slot never is (devnet skips some); the lookup table program refuses
    // either ("<slot> is not a recent slot"). getBlocks lists only slots that produced a block.
    const fin = await this.rpc.getSlot({ commitment: "finalized" }).send();
    let recent = fin > 0n ? fin - 1n : fin;
    try {
      const from = fin > 32n ? fin - 32n : 0n;
      const blocks = fin > 0n ? await this.rpc.getBlocks(from, fin - 1n, { commitment: "finalized" }).send() : [];
      const last = blocks.length ? blocks[blocks.length - 1] : undefined;
      if (last !== undefined) recent = BigInt(last);
    } catch { /* an RPC without getBlocks: the slot before finalized, as before */ }
    const slotBytes = u64le(recent);
    const [table, bump] = await getProgramDerivedAddress({ programAddress: ADDRESS_LOOKUP_TABLE_PROGRAM, seeds: [base58Decode(authority.address), slotBytes] });
    const metas = (): { address: Address; role: AccountRole; signer?: TransactionSigner }[] => [
      { address: table, role: AccountRole.WRITABLE },
      { address: authority.address as Address, role: AccountRole.READONLY_SIGNER, signer: authority },
      { address: authority.address as Address, role: AccountRole.WRITABLE_SIGNER, signer: authority },
      { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
    ];
    const create = { programAddress: ADDRESS_LOOKUP_TABLE_PROGRAM, accounts: metas(), data: concat(u32le(0), slotBytes, u8(bump)) } as Instruction;
    const extends_: Instruction[] = [];
    for (let i = 0; i < addresses.length; i += 20) {
      const chunk = addresses.slice(i, i + 20);
      extends_.push({ programAddress: ADDRESS_LOOKUP_TABLE_PROGRAM, accounts: metas(), data: concat(u32le(2), u64le(BigInt(chunk.length)), ...chunk.map((a) => base58Decode(a))) } as Instruction);
    }
    await this.send([create, ...extends_.slice(0, 1)], { payer: authority });
    for (const e of extends_.slice(1)) await this.send([e], { payer: authority });
    const start = (await this.rpc.getSlot({ commitment: this.commitment }).send()) + 1n;
    for (let i = 0; i < 100 && (await this.rpc.getSlot({ commitment: this.commitment }).send()) < start; i++) await new Promise((r) => setTimeout(r, 200));
    return { [table]: [...addresses] };
  }

  /** Every non-signer account the instructions touch except top-level invoked programs: what a lookup table should hold. */
  static lookupAddressesFor(ixs: readonly Instruction[]): string[] {
    const invoked = new Set(ixs.map((i) => i.programAddress as string));
    const out = new Set<string>();
    for (const ix of ixs) for (const a of (ix.accounts ?? []) as readonly { address: string; role: AccountRole; signer?: unknown }[]) {
      if (a.role === AccountRole.READONLY_SIGNER || a.role === AccountRole.WRITABLE_SIGNER || a.signer) continue;
      if (!invoked.has(a.address)) out.add(a.address);
    }
    return [...out];
  }

  /* ---------------- instructions ---------------- */

  /**
   * One instruction of an Onair program by name. Accounts not given are filled from the IDL:
   * fixed addresses, PDAs from their seeds (arg seeds from `args`, account-field seeds read from
   * chain), and optional accounts as the program id (Anchor's "none"). Pass null to leave an
   * optional account out explicitly.
   */
  async ix(program: OnairProgram, name: string, args: Record<string, unknown>, given: Record<string, AccountInput> = {}): Promise<Instruction> {
    const codec = this.codec(program);
    const def = codec.instruction(name);
    const flat = flatten(def.accounts);
    const resolved = new Map<string, Address>();
    const signers = new Map<string, TransactionSigner>();
    for (const [k, v] of Object.entries(given)) {
      if (!flat.some((a) => a.name === k)) throw new Error(`${program}.${name}: no account "${k}"`);
      if (v === null) resolved.set(k, this.ids[program]);
      else if (isSigner(v)) {
        resolved.set(k, v.address);
        signers.set(k, v);
      } else resolved.set(k, address(v));
    }
    for (const a of flat) if (!resolved.has(a.name) && a.address) resolved.set(a.name, address(a.address));
    // Init gates read the upgrade authority from the program's ProgramData (PDA [program id] under the upgradeable loader).
    if (flat.some((a) => a.name === "program_data") && !resolved.has("program_data")) {
      const [pd] = await getProgramDerivedAddress({ programAddress: BPF_LOADER_UPGRADEABLE, seeds: [base58Decode(this.ids[program])] });
      resolved.set("program_data", pd);
    }
    // PDAs can depend on other accounts: resolve in passes until nothing changes.
    for (let pass = 0; pass < flat.length; pass++) {
      let progress = false;
      for (const a of flat) {
        if (resolved.has(a.name) || !a.pda) continue;
        const pda = await this.resolvePda(codec, def.args, a, args, resolved).catch((e: Error) => {
          if (e.message.startsWith("unresolved:")) return null;
          throw e;
        });
        if (pda) {
          resolved.set(a.name, pda);
          progress = true;
        }
      }
      if (!progress) break;
    }
    const accounts = flat.map((a) => {
      let addr = resolved.get(a.name);
      if (!addr) {
        if (!a.optional) throw new Error(`${program}.${name}: account "${a.name}" is required`);
        addr = this.ids[program];
      }
      const absent = a.optional && addr === this.ids[program];
      const role = absent ? AccountRole.READONLY : a.signer ? (a.writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : a.writable ? AccountRole.WRITABLE : AccountRole.READONLY;
      const signer = signers.get(a.name);
      return signer && !absent ? { address: addr, role, signer } : { address: addr, role };
    });
    return { programAddress: this.ids[program], accounts, data: codec.encodeInstruction(name, args) } as Instruction;
  }

  private async resolvePda(codec: IdlCodec, argDefs: { name: string; type: IdlType }[], a: IdlInstructionAccount, args: Record<string, unknown>, resolved: Map<string, Address>): Promise<Address> {
    const seeds: Uint8Array[] = [];
    for (const s of a.pda!.seeds) seeds.push(await this.seedBytes(codec, argDefs, s, args, resolved));
    let programAddress = codec.address as Address;
    const p = a.pda!.program;
    if (p) programAddress = address(base58Encode(await this.seedBytes(codec, argDefs, p, args, resolved)));
    const [pda] = await getProgramDerivedAddress({ programAddress, seeds });
    return pda;
  }

  private async seedBytes(codec: IdlCodec, argDefs: { name: string; type: IdlType }[], s: IdlSeed, args: Record<string, unknown>, resolved: Map<string, Address>): Promise<Uint8Array> {
    if (s.kind === "const") return Uint8Array.from(s.value!);
    const [head, ...rest] = s.path!.split(".");
    if (s.kind === "arg") {
      const def = argDefs.find((d) => d.name === head);
      if (!def) throw new Error(`seed arg ${s.path} not in instruction args`);
      let type = def.type;
      let value = args[head!];
      for (const f of rest) {
        if (typeof type !== "object" || !("defined" in type)) throw new Error(`seed path ${s.path} is not a struct field`);
        const td = codec.typeDef(type.defined.name);
        if (td.type.kind !== "struct") throw new Error(`seed path ${s.path}`);
        const fd = (td.type.fields as { name: string; type: IdlType }[]).find((x) => x.name === f)!;
        type = fd.type;
        value = (value as Record<string, unknown>)[f];
      }
      return codec.encodeValue(type, value);
    }
    const base = resolved.get(head!);
    if (!base) throw new Error(`unresolved: ${s.path}`);
    if (!rest.length) return base58Decode(base);
    const raw = await this.fetchRaw(base);
    if (!raw) throw new Error(`seed account ${head} (${base}) does not exist`);
    const accName = s.account!;
    let owner: IdlCodec | undefined = this.codecs.get(raw.owner);
    if (!owner || !owner.idl.accounts?.some((x) => x.name === accName)) owner = codec;
    const dec = owner.decodeAccount(raw.data, accName);
    if (!dec) throw new Error(`seed account ${head} is not a ${accName}`);
    let value: unknown = dec.data;
    let type: IdlType = { defined: { name: accName } };
    for (const f of rest) {
      const td = owner.typeDef((type as { defined: { name: string } }).defined.name);
      const fd = ((td.type as { fields: { name: string; type: IdlType }[] }).fields).find((x) => x.name === f)!;
      type = fd.type;
      value = (value as Record<string, unknown>)[f];
    }
    return owner.encodeValue(type, value);
  }

  /* ---------------- transactions ---------------- */

  async send(ixs: Instruction[], o: SendOptions = {}): Promise<SendResult> {
    const all: Instruction[] = [];
    if (o.computeUnits) all.push({ programAddress: COMPUTE_BUDGET_PROGRAM, accounts: [], data: concat(u8(2), u32le(o.computeUnits)) } as Instruction);
    if (o.priorityFee) all.push({ programAddress: COMPUTE_BUDGET_PROGRAM, accounts: [], data: concat(u8(3), u64le(o.priorityFee)) } as Instruction);
    all.push(...ixs);
    let payer = o.payer;
    if (!payer) {
      for (const ix of ixs) for (const m of (ix.accounts ?? []) as readonly { signer?: TransactionSigner }[]) if (!payer && m.signer) payer = m.signer;
    }
    if (!payer) throw new Error("no fee payer");
    const feePayer = payer;
    const extra = o.signers ?? [];
    let signature: string;
    let slot: number;
    try {
      ({ signature, slot } = await this.sendAttempt(all, feePayer, extra, o));
    } catch (e) {
      // P5-02: the blockhash expired without the transaction landing. Look once more (it may have landed in the
      // last blocks), then retry exactly once on a fresh blockhash.
      if (!(o.freshRetry && e instanceof ChainError && !e.permanent && e.expiredSignature)) throw e;
      const look = async () => (await this.rpc.getSignatureStatuses([e.expiredSignature as never], { searchTransactionHistory: true }).send()).value[0];
      let st = await look();
      // A signature still only "processed" at expiry may yet land (or be dropped with its fork): wait for it to settle one way or the
      // other before building a second transaction, so one logical send cannot be two landed ones.
      for (let i = 0; st && !st.err && st.confirmationStatus === "processed" && i < 20; i++) {
        await new Promise((r) => setTimeout(r, this.pollMs));
        st = await look();
      }
      if (st && !st.err && st.confirmationStatus === "processed") throw new ChainError(`transaction ${e.expiredSignature} is still processed after its blockhash expired; not re-sending yet`, { permanent: false });
      if (st && !st.err && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) {
        signature = e.expiredSignature;
        slot = Number(st.slot);
      } else {
        ({ signature, slot } = await this.sendAttempt(all, feePayer, extra, { ...o, freshRetry: false }));
      }
    }
    let events: LogEvent[] = [];
    let logs: string[] = [];
    if (o.events) ({ events, logs } = await this.transactionEvents(signature));
    return { signature, slot, events, logs };
  }

  /** One build, sign, send and confirm round on the latest blockhash (re-sent with that blockhash while rebroadcastMs is set). */
  private async sendAttempt(all: Instruction[], payer: TransactionSigner, extra: TransactionSigner[], o: SendOptions): Promise<{ signature: string; slot: number }> {
    const { value: blockhash } = await this.rpc.getLatestBlockhash({ commitment: this.commitment }).send();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(payer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
      (m) => appendTransactionMessageInstructions(all, m),
    );
    const compressed = o.lookupTables ? compressTransactionMessageUsingAddressLookupTables(message, o.lookupTables as Record<Address, Address[]>) : message;
    const tx = await signTransactionMessageWithSigners(extra.length ? addSignersToTransactionMessage(extra, compressed) : compressed);
    const signature = getSignatureFromTransaction(tx);
    const wire = getBase64EncodedWireTransaction(tx);
    try {
      await this.rpc.sendTransaction(wire, { encoding: "base64", preflightCommitment: this.commitment }).send();
    } catch (err) {
      throw this.toChainError(err);
    }
    const resend = o.rebroadcastMs && o.rebroadcastMs > 0
      ? { everyMs: o.rebroadcastMs, send: () => this.rpc.sendTransaction(wire, { encoding: "base64", skipPreflight: true }).send().then(() => undefined) }
      : undefined;
    const slot = await this.confirm(signature, blockhash.lastValidBlockHeight, resend);
    return { signature, slot };
  }

  /** Waits for `confirmed` (or the client's commitment); throws ChainError if the transaction failed. */
  async confirm(signature: string, lastValidBlockHeight: bigint, rebroadcast?: { everyMs: number; send: () => Promise<void> }): Promise<number> {
    let lastSent = Date.now();
    for (;;) {
      const { value } = await this.rpc.getSignatureStatuses([signature as never]).send();
      const st = value[0];
      if (st?.err) {
        const { logs } = await this.transactionEvents(signature).catch(() => ({ logs: [] as string[] }));
        throw this.fromLogs(`transaction ${signature} failed: ${stringify(st.err)}`, logs, st.err);
      }
      if (st && (st.confirmationStatus === "finalized" || (st.confirmationStatus === "confirmed" && this.commitment !== "finalized"))) return Number(st.slot);
      const height = await this.rpc.getBlockHeight({ commitment: this.commitment }).send();
      if (height > lastValidBlockHeight) throw new ChainError(`blockhash expired before ${signature} confirmed`, { permanent: false, expiredSignature: signature });
      if (rebroadcast && Date.now() - lastSent >= rebroadcast.everyMs) {
        lastSent = Date.now();
        await rebroadcast.send().catch(() => undefined); // a node that already has it, or a transient RPC error: keep polling
      }
      await new Promise((r) => setTimeout(r, this.pollMs));
    }
  }

  async transactionEvents(signature: string): Promise<{ events: LogEvent[]; logs: string[]; slot: number; blockTime: number | null }> {
    for (let i = 0; i < 20; i++) {
      const tx = (await this.rpc.getTransaction(signature as never, { commitment: this.commitment === "processed" ? "confirmed" : this.commitment, maxSupportedTransactionVersion: 0, encoding: "json" }).send()) as unknown as {
        slot: bigint;
        blockTime: bigint | null;
        meta: { logMessages?: string[] | null } | null;
      } | null;
      if (tx) {
        const logs = tx.meta?.logMessages ?? [];
        return { events: eventsFromLogs(logs, this.codecs), logs, slot: Number(tx.slot), blockTime: tx.blockTime === null ? null : Number(tx.blockTime) };
      }
      await new Promise((r) => setTimeout(r, this.pollMs));
    }
    throw new Error(`transaction ${signature} not found`);
  }

  /* ---------------- errors ---------------- */

  private fromLogs(message: string, logs: string[], raw?: unknown): ChainError {
    // In a CPI the inner program fails first and every caller above it then logs "failed" with the same code, so the LAST failed line
    // names the outermost program and would map the code to that program's error table. The program that raised the error is the one
    // that logged the AnchorError line (the innermost on the invoke stack at that line), else the FIRST failed line.
    let program: string | undefined;
    let code: number | undefined;
    let anchorName: string | undefined;
    const stack: string[] = [];
    for (const l of logs) {
      const inv = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) invoke \[\d+\]/.exec(l);
      if (inv) { stack.push(inv[1]!); continue; }
      const a = /AnchorError.*Error Code: (\w+)\. Error Number: (\d+)/.exec(l);
      if (a && anchorName === undefined) {
        anchorName = a[1];
        code = Number(a[2]);
        program = stack[stack.length - 1];
        continue;
      }
      const m = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) failed: custom program error: 0x([0-9a-f]+)/.exec(l);
      if (m && code === undefined) {
        program = m[1];
        code = parseInt(m[2]!, 16);
      }
      if (/^Program [1-9A-HJ-NP-Za-km-z]{32,44} (success|failed)/.test(l)) stack.pop();
    }
    if (code === undefined && raw) {
      const m = /"Custom":"?(\d+)/.exec(stringify(raw));
      if (m) code = Number(m[1]);
    }
    let errorName: string | undefined;
    if (program && code !== undefined) errorName = this.codecs.get(program)?.errorFor(code)?.name;
    if (!errorName && anchorName) errorName = anchorName;
    if (!errorName && !anchorName) errorName = /AnchorError.*Error Code: (\w+)/.exec(logs.find((l) => l.includes("AnchorError")) ?? "")?.[1];
    const text = errorName ? `${message} (${errorName})` : message;
    return new ChainError(text, { program, code, errorName, logs, permanent: code !== undefined || !!raw });
  }

  private toChainError(err: unknown): ChainError {
    const parts: string[] = [];
    let logs: string[] = [];
    let raw: unknown;
    let e: unknown = err;
    for (let d = 0; e && d < 6; d++) {
      if (e instanceof Error) parts.push(e.message);
      const ctx = (e as { context?: { logs?: unknown; __serverMessage?: string } }).context;
      if (ctx && Array.isArray(ctx.logs)) logs = ctx.logs as string[];
      if (isSolanaError(e) && (e.context as { code?: unknown })?.code !== undefined) raw = { Custom: (e.context as { code: unknown }).code };
      e = (e as { cause?: unknown }).cause;
    }
    const preflight = logs.length > 0 || parts.some((p) => /simulation failed|custom program error/i.test(p));
    const ce = this.fromLogs(parts.join(" | ") || String(err), logs, raw);
    if (!preflight && ce.code === undefined) return new ChainError(ce.message, { logs, permanent: false });
    return ce;
  }
}

function flatten(accts: IdlInstructionAccount[]): IdlInstructionAccount[] {
  return accts.flatMap((a) => (a.accounts ? flatten(a.accounts) : [a]));
}

function stringify(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
}

/* ---------------- signers and keys ---------------- */

/** A Solana CLI keypair file (JSON array of 64 bytes). */
export async function loadKeypairFile(path: string): Promise<KeyPairSigner> {
  const arr = JSON.parse(readFileSync(path, "utf8")) as number[];
  if (!Array.isArray(arr) || arr.length !== 64) throw new Error(`${path}: keypair must be a JSON array of 64 bytes`);
  return createKeyPairSignerFromBytes(Uint8Array.from(arr));
}

/**
 * Wraps any Ed25519 signing function (a house feed signer, an agent key) as a kit transaction
 * signer. A Solana transaction signature is a plain Ed25519 signature over the message bytes.
 */
export function signerFromEd25519(addr: string, sign: (msg: Uint8Array) => Uint8Array | Promise<Uint8Array>): TransactionPartialSigner {
  const a = address(addr);
  return {
    address: a,
    async signTransactions(txs) {
      const out = [];
      for (const tx of txs) out.push({ [a]: (await sign(new Uint8Array(tx.messageBytes))) as SignatureBytes });
      return out as never;
    },
  };
}

/**
 * Native Ed25519 precompile instruction with one signature, all data inside the instruction
 * (instruction indexes 0xFFFF), the layout onair_proof's settle_feed accepts (SIGNED_MESSAGES.md).
 */
export function ed25519Instruction(publicKey: Uint8Array, signature: Uint8Array, message: Uint8Array): Instruction {
  if (publicKey.length !== 32 || signature.length !== 64) throw new Error("ed25519: bad key or signature length");
  const PK = 16;
  const SIG = PK + 32;
  const MSG = SIG + 64;
  const header = concat(u8(1), u8(0), u16le(SIG), u16le(0xffff), u16le(PK), u16le(0xffff), u16le(MSG), u16le(message.length), u16le(0xffff));
  return { programAddress: ED25519_PROGRAM, accounts: [], data: concat(header, publicKey, signature, message) } as Instruction;
}

/* ---------------- Onair byte strings (docs/build/SIGNED_MESSAGES.md) ---------------- */

export const SETTLE_DOMAIN = utf8("ONAIR_SETTLE_V1\0");
export const WINDOW_DOMAIN = utf8("ONAIR_WINDOW_V1\0");
export const COMMIT_Q_DOMAIN = utf8("ONAIR_COMMIT_Q1\0");

/** onair_proof params::FLOOR_SHARDS. */
export const FLOOR_SHARDS = 16;
/** Length of settle_feed's signed message since P1-14: 123 bytes of fields + the 32-byte cluster tag. */
export const SETTLE_MSG_LEN = 155;

/**
 * settle_feed's signed message, 155 bytes. `clusterTag` is ProofConfig.cluster_tag (32 bytes, read it with
 * OnairClient.clusterTag()); a message signed for another tag is refused on chain. Omitted = the zero tag (the default).
 */
export function settleMessage(proofProgram: string, grade: number, mode: number, subject: string, outcome: number, evidenceRoot: Uint8Array, drandRound: bigint | number, clusterTag: Uint8Array = new Uint8Array(32)): Uint8Array {
  if (evidenceRoot.length !== 32) throw new Error("evidence root must be 32 bytes");
  if (clusterTag.length !== 32) throw new Error("cluster tag must be 32 bytes");
  return concat(SETTLE_DOMAIN, pubkeyBytes(proofProgram), u8(grade), u8(mode), pubkeyBytes(subject), u8(outcome), evidenceRoot, u64le(drandRound), clusterTag);
}

export const GRADE = { F: 0, C: 1, R: 2, M: 3 } as const;
export const OUTCOME = { NONE: 0, YES: 1, NO: 2, VOID: 3 } as const;
export const COMMIT_KIND = { QUESTION: 0, CONFIG_ROOT: 1, WINDOW: 2 } as const;
export const VERDICT_STATUS = { PENDING: 0, PROVISIONAL: 1, FINAL: 2, DISPUTED: 3, OVERTURNED: 4 } as const;
export const DISPUTE_STATUS = { OPEN: 0, UPHELD: 1, OVERTURNED: 2, LAPSED: 3 } as const;
export const PANEL_KIND = { REVIEW: 0, DISPUTE: 1 } as const;
/** onair_proof params::LAPSE_SECS: a review or dispute with no panel this long after it became necessary may be lapsed. */
export const LAPSE_SECS = 21_600;
/** onair_calls void reasons (CallVoided.reason); BAD_VERDICT = a verdict written under the wrong mode. */
export const VOID_REASON = { VERDICT: 0, NO_REVEAL: 1, NO_CALLERS: 2, NO_WINNERS: 3, OPERATOR: 4, STALE: 5, BAD_VERDICT: 6 } as const;
export const CALL_PHASE = { OPEN: 0, LOCKED: 1, SETTLED: 2, VOIDED: 3 } as const;

export { DEFAULT_PUBKEY, base58Decode, base58Encode, concat, utf8 };
