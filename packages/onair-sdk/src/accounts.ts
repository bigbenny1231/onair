/**
 * Account fetch, decode and listing. Single reads use the generated `fetchMaybe*` helpers; lists use
 * getProgramAccounts with the account discriminator plus memcmp filters on the leading fields (the
 * fallback path when no indexer URL is set).
 */
import { getBase58Decoder, getBase64Encoder, type Address, type Base58EncodedBytes, type ReadonlyUint8Array, type Rpc, type SolanaRpcApi } from "@solana/kit";
import * as C from "./generated/calls/accounts";
import * as K from "./generated/core/accounts";
import * as P from "./generated/proof/accounts";
import * as M from "./generated/markets/accounts";
import * as R from "./generated/perps/accounts";
import * as O from "./generated/coins/accounts";
import * as V from "./generated/vaults/accounts";
import * as A from "./generated/pmAmm/accounts";
import * as D from "./generated/dbc/accounts";
import { programIds } from "./pda";

export type { Call, Position as CallPosition, RideRound, RidePosition, Stream, Wallet as CallWallet, SessionToken, Treasury, CallsConfig } from "./generated/calls/accounts";
export type { Config as CoreConfig, Creator, Profile } from "./generated/core/accounts";
export type { Verdict, Dispute, Panel, Resolver, ResolverRegistry, ProofConfig, Commitment, DrawSnapshot } from "./generated/proof/accounts";
export type { MarketLink } from "./generated/markets/accounts";
export type { PerpMarket, PerpPosition } from "./generated/perps/accounts";
export type { Coin, CoinsConfig, Screening, Vote, VoteLock, CreatorFund, Contribution } from "./generated/coins/accounts";
export type { Vault, Allowance } from "./generated/vaults/accounts";
export type { Market as PmMarket } from "./generated/pmAmm/accounts";
export type { VirtualPool, PoolConfig } from "./generated/dbc/accounts";

type RpcT = Rpc<SolanaRpcApi>;
type Dec<T> = { decode(b: ReadonlyUint8Array | Uint8Array): T };
const b58 = getBase58Decoder();
const b64 = getBase64Encoder();

async function one<T>(rpc: RpcT, a: Address, d: Dec<T>): Promise<T | null> {
  const { value } = await rpc.getAccountInfo(a, { encoding: "base64", commitment: "confirmed" }).send();
  if (!value) return null;
  return d.decode(new Uint8Array(b64.encode(value.data[0])));
}

/** Decode raw account data (websocket notifications, indexer passthrough). */
export const decode = {
  call: (b: Uint8Array) => C.getCallDecoder().decode(b),
  stream: (b: Uint8Array) => C.getStreamDecoder().decode(b),
  ride: (b: Uint8Array) => C.getRideRoundDecoder().decode(b),
  wallet: (b: Uint8Array) => C.getWalletDecoder().decode(b),
  perpMarket: (b: Uint8Array) => R.getPerpMarketDecoder().decode(b),
  pmMarket: (b: Uint8Array) => A.getMarketDecoder().decode(b),
  virtualPool: (b: Uint8Array) => D.getVirtualPoolDecoder().decode(b),
};

/** Single-account reads; null when the account does not exist. */
export function reader(rpc: RpcT) {
  return {
    /** Raw account (owner and data bytes); null when missing. */
    raw: async (a: Address): Promise<{ owner: Address; data: Uint8Array } | null> => {
      const { value } = await rpc.getAccountInfo(a, { encoding: "base64", commitment: "confirmed" }).send();
      return value ? { owner: value.owner, data: new Uint8Array(b64.encode(value.data[0])) } : null;
    },
    /** Program that owns an account (e.g. Token vs Token-2022 for a mint); null when missing. */
    ownerOf: async (a: Address): Promise<Address | null> => (await rpc.getAccountInfo(a, { encoding: "base64", commitment: "confirmed" }).send()).value?.owner ?? null,
    /** SPL token account amount (Token or Token-2022 layout, u64 at byte 64); 0 when the account is missing. */
    tokenAmount: async (a: Address): Promise<bigint> => {
      const { value } = await rpc.getAccountInfo(a, { encoding: "base64", commitment: "confirmed" }).send();
      const d = value ? new Uint8Array(b64.encode(value.data[0])) : undefined;
      return d && d.length >= 72 ? new DataView(d.buffer, d.byteOffset).getBigUint64(64, true) : 0n;
    },
    coreConfig: (a: Address) => one(rpc, a, K.getConfigDecoder()),
    creator: (a: Address) => one(rpc, a, K.getCreatorDecoder()),
    profile: (a: Address) => one(rpc, a, K.getProfileDecoder()),
    callsConfig: (a: Address) => one(rpc, a, C.getCallsConfigDecoder()),
    treasury: (a: Address) => one(rpc, a, C.getTreasuryDecoder()),
    stream: (a: Address) => one(rpc, a, C.getStreamDecoder()),
    call: (a: Address) => one(rpc, a, C.getCallDecoder()),
    position: (a: Address) => one(rpc, a, C.getPositionDecoder()),
    wallet: (a: Address) => one(rpc, a, C.getWalletDecoder()),
    ride: (a: Address) => one(rpc, a, C.getRideRoundDecoder()),
    rider: (a: Address) => one(rpc, a, C.getRidePositionDecoder()),
    session: (a: Address) => one(rpc, a, C.getSessionTokenDecoder()),
    verdict: (a: Address) => one(rpc, a, P.getVerdictDecoder()),
    frameRoot: (a: Address) => one(rpc, a, P.getFrameRootDecoder()),
    dispute: (a: Address) => one(rpc, a, P.getDisputeDecoder()),
    panel: (a: Address) => one(rpc, a, P.getPanelDecoder()),
    resolver: (a: Address) => one(rpc, a, P.getResolverDecoder()),
    registry: (a: Address) => one(rpc, a, P.getResolverRegistryDecoder()),
    proofConfig: (a: Address) => one(rpc, a, P.getProofConfigDecoder()),
    snapshot: (a: Address) => one(rpc, a, P.getDrawSnapshotDecoder()),
    marketLink: (a: Address) => one(rpc, a, M.getMarketLinkDecoder()),
    perpMarket: (a: Address) => one(rpc, a, R.getPerpMarketDecoder()),
    perpPosition: (a: Address) => one(rpc, a, R.getPerpPositionDecoder()),
    coin: (a: Address) => one(rpc, a, O.getCoinDecoder()),
    coinsConfig: (a: Address) => one(rpc, a, O.getCoinsConfigDecoder()),
    screening: (a: Address) => one(rpc, a, O.getScreeningDecoder()),
    vote: (a: Address) => one(rpc, a, O.getVoteDecoder()),
    voteLock: (a: Address) => one(rpc, a, O.getVoteLockDecoder()),
    vetoStake: (a: Address) => one(rpc, a, O.getVetoStakeDecoder()),
    fund: (a: Address) => one(rpc, a, O.getCreatorFundDecoder()),
    contribution: (a: Address) => one(rpc, a, O.getContributionDecoder()),
    commitment: (a: Address) => one(rpc, a, P.getCommitmentDecoder()),
    vault: (a: Address) => one(rpc, a, V.getVaultDecoder()),
    allowance: (a: Address) => one(rpc, a, V.getAllowanceDecoder()),
    pmMarket: (a: Address) => one(rpc, a, A.getMarketDecoder()),
    virtualPool: (a: Address) => one(rpc, a, D.getVirtualPoolDecoder()),
    poolConfig: (a: Address) => one(rpc, a, D.getPoolConfigDecoder()),
  };
}
export type Reader = ReturnType<typeof reader>;

/** memcmp on an address field at `offset` (after the 8-byte discriminator). */
export const byAddress = (offset: number, a: Address) => ({ offset, bytes: a as unknown as string });

async function list<T>(rpc: RpcT, program: Address, disc: ReadonlyUint8Array, d: Dec<T>, filters: { offset: number; bytes: string }[] = []): Promise<{ address: Address; data: T }[]> {
  const res = await rpc.getProgramAccounts(program, {
    encoding: "base64", commitment: "confirmed",
    filters: [{ memcmp: { offset: 0n, bytes: b58.decode(disc) as Base58EncodedBytes, encoding: "base58" } }, ...filters.map((f) => ({ memcmp: { offset: BigInt(f.offset), bytes: f.bytes as Base58EncodedBytes, encoding: "base58" as const } }))],
  }).send();
  return (res as unknown as { pubkey: Address; account: { data: [string, string] } }[]).map((r) => ({ address: r.pubkey, data: d.decode(new Uint8Array(b64.encode(r.account.data[0]))) }));
}

/** getProgramAccounts listings (no indexer). Offsets follow the struct field order in programs/<name>/src. */
export function lister(rpc: RpcT) {
  const ids = () => programIds();
  return {
    streams: () => list(rpc, ids().calls, C.STREAM_DISCRIMINATOR, C.getStreamDecoder()),
    callsOf: (stream: Address) => list(rpc, ids().calls, C.CALL_DISCRIMINATOR, C.getCallDecoder(), [byAddress(8, stream)]),
    ridesOf: (stream: Address) => list(rpc, ids().calls, C.RIDE_ROUND_DISCRIMINATOR, C.getRideRoundDecoder(), [byAddress(8, stream)]),
    /** Position: call @8, owner @40. */
    positionsOf: (owner: Address) => list(rpc, ids().calls, C.POSITION_DISCRIMINATOR, C.getPositionDecoder(), [byAddress(40, owner)]),
    /** RidePosition: ride @8, owner @40. */
    ridersOf: (owner: Address) => list(rpc, ids().calls, C.RIDE_POSITION_DISCRIMINATOR, C.getRidePositionDecoder(), [byAddress(40, owner)]),
    sessionsOf: (owner: Address) => list(rpc, ids().calls, C.SESSION_TOKEN_DISCRIMINATOR, C.getSessionTokenDecoder(), [byAddress(8, owner)]),
    creators: () => list(rpc, ids().core, K.CREATOR_DISCRIMINATOR, K.getCreatorDecoder()),
    marketLinks: () => list(rpc, ids().markets, M.MARKET_LINK_DISCRIMINATOR, M.getMarketLinkDecoder()),
    perpMarkets: () => list(rpc, ids().perps, R.PERP_MARKET_DISCRIMINATOR, R.getPerpMarketDecoder()),
    /** PerpPosition: market @8, owner @40. */
    perpPositionsOf: (owner: Address) => list(rpc, ids().perps, R.PERP_POSITION_DISCRIMINATOR, R.getPerpPositionDecoder(), [byAddress(40, owner)]),
    coins: () => list(rpc, ids().coins, O.COIN_DISCRIMINATOR, O.getCoinDecoder()),
    /** CreatorFund: coin @8 (the creator funds of one Show Coin; viewer challenges are single-milestone funds). */
    fundsOf: (coin: Address) => list(rpc, ids().coins, O.CREATOR_FUND_DISCRIMINATOR, O.getCreatorFundDecoder(), [byAddress(8, coin)]),
    /** Vote: coin @8 (holder votes of one Show Coin). */
    votesOf: (coin: Address) => list(rpc, ids().coins, O.VOTE_DISCRIMINATOR, O.getVoteDecoder(), [byAddress(8, coin)]),
    /** Contribution: fund @8, backer @40 (what one wallet put into funds). */
    contributionsOf: (backer: Address) => list(rpc, ids().coins, O.CONTRIBUTION_DISCRIMINATOR, O.getContributionDecoder(), [byAddress(40, backer)]),
    vaults: () => list(rpc, ids().vaults, V.VAULT_DISCRIMINATOR, V.getVaultDecoder()),
    /** WithdrawRequest: vault @8, owner @40 (queued vault exits of one owner; 0 shares = cancelled). */
    withdrawRequestsOf: (owner: Address) => list(rpc, ids().vaults, V.WITHDRAW_REQUEST_DISCRIMINATOR, V.getWithdrawRequestDecoder(), [byAddress(40, owner)]),
    resolvers: () => list(rpc, ids().proof, P.RESOLVER_DISCRIMINATOR, P.getResolverDecoder()),
    disputes: () => list(rpc, ids().proof, P.DISPUTE_DISCRIMINATOR, P.getDisputeDecoder()),
    /** Commitment: subject @8, creator @40 (what one creator committed: a show pack's root sits under its pack subject). */
    commitmentsOf: (creator: Address) => list(rpc, ids().proof, P.COMMITMENT_DISCRIMINATOR, P.getCommitmentDecoder(), [byAddress(40, creator)]),
    verdictsBy: (creator: Address) => list(rpc, ids().proof, P.VERDICT_DISCRIMINATOR, P.getVerdictDecoder()).then((xs) => xs.filter((x) => x.data.creator === creator)),
  };
}
export type Lister = ReturnType<typeof lister>;
