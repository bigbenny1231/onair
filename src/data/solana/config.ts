/**
 * Solana data layer settings, all from Vite env (VITE_DATA=solana turns this layer on).
 *   VITE_RPC_URL        RPC http endpoint (default http://127.0.0.1:8899)
 *   VITE_RPC_WS         RPC websocket (default: the http URL with ws:// and port + 1)
 *   VITE_CLUSTER        devnet | localnet | mainnet, REQUIRED in a production build (burner Play keys and airdrops only off mainnet; only an explicit
 *                       localnet on a loopback RPC trusts the relay's local drand key)
 *   VITE_INDEXER_URL    indexer REST base (docs/build/INDEXER_API.md); empty = getProgramAccounts fallback
 *   VITE_CATALOG_URL    catalog JSON when there is no indexer (default ./catalog.json)
 *   VITE_RELAY_URL      services/relay base (http or ws): live house feed, room chat, replay bundles, Studio's Bridge
 *                       status (GET /bridges/:feedKey); empty = local sim, no chat, Bridge status from chain only
 *   VITE_PROOF_URL      proof worker HTTP base for Verify clip (docs/build/PROOF_WORKER.md; default /proof)
 *   VITE_SESSION_KEYS   on | off: one approval, then calls and rides are signed by an in-memory session key
 *   VITE_SESSION_CAP    session spend cap in base units (default 10000000000 = 10,000 pts or 10 SOL)
 *   VITE_AGENTS_URL     agents base for Studio coin screening (POST /studio/screen-coin); empty = launch refused
 *   VITE_PROOF_FEED_KEYS comma separated feed keys the proof worker may sign with; goLive registers only a key from this list (else the worker must be same-origin, https or loopback)
 *   VITE_AGENTS_STUDIO_AUDIENCE the agents service's AGENTS_STUDIO_AUDIENCE, signed into screen_coin requests as "aud" (default: the origin of VITE_AGENTS_URL plus /studio, matching the compose default)
 *   VITE_COIN_URI_BASE  base of Show Coin metadata uris, <base>/<mint>.json (the indexer's /api/v1/coin-meta; bound on chain); default empty
 *   VITE_FAUCET_URL     devnet fee faucet (POST {wallet}) a Play burner asks when the public airdrop refuses; empty = airdrop only
 */
export interface SolanaConfig {
  rpcUrl: string; wsUrl: string; cluster: "devnet" | "localnet" | "mainnet";
  /** True when the cluster was set (VITE_CLUSTER or an override) rather than defaulted. Only an explicit localnet trusts local test keys. */
  clusterExplicit: boolean;
  indexerUrl?: string; relayUrl?: string;
  /** The house runner's public base (its /status): VITE_LIVE_URL, else <relay origin>/live. */
  liveUrl?: string; catalogUrl: string; proofUrl: string;
  sessionKeys: boolean; sessionCap: bigint; sessionTtlSecs: number;
  agentsUrl?: string; coinUriBase?: string;
  /** Devnet fee faucet for Play burners (VITE_FAUCET_URL); never used on mainnet. */
  faucetUrl?: string;
  /** Feed keys the proof worker is trusted to sign with (VITE_PROOF_FEED_KEYS, comma separated). */
  proofFeedKeys?: string[];
  /** The stable app id in the pack key message (VITE_PACK_APP_ID, default "onair") and the origins older packs may have been sealed on (VITE_PACK_ORIGINS, comma separated). */
  packAppId?: string; packOrigins?: string[];
  /** The proof worker's name in signed Studio messages (its PROOF_STUDIO_AUDIENCE); sent as "aud". */
  studioAudience?: string;
  /** The agents service's name in the signed screen_coin request (its AGENTS_STUDIO_AUDIENCE); sent as "aud", omitted when unset. */
  agentsAudience?: string;
}

const env = (import.meta.env ?? {}) as Record<string, string | undefined>;
const wsFor = (http: string) => {
  try { const u = new URL(http); u.protocol = u.protocol === "https:" ? "wss:" : "ws:"; if (u.port) u.port = String(Number(u.port) + 1); return u.toString(); }
  catch { return "ws://127.0.0.1:8900"; }
};

/** The agents' AGENTS_STUDIO_AUDIENCE default (deploy/docker-compose.yml): <public origin>/studio. Only derived from an absolute agents URL. */
function defaultAgentsAudience(agentsUrl: string | undefined): string | undefined {
  try { return agentsUrl ? `${new URL(agentsUrl).origin}/studio` : undefined; } catch { return undefined; }
}

export function solanaConfig(over: Partial<SolanaConfig> = {}): SolanaConfig {
  const rpcUrl = over.rpcUrl ?? env.VITE_RPC_URL ?? "http://127.0.0.1:8899";
  const given = over.cluster || env.VITE_CLUSTER || undefined;
  // A production build must name its cluster: a forgotten or mistyped VITE_CLUSTER must not quietly become a localnet that trusts
  // local test keys (RT-E-5). Only the dev server and tests may default (to localnet, still untrusted unless explicit).
  if (!given && !import.meta.env?.DEV) throw new Error("VITE_CLUSTER is not set: it must be devnet, localnet or mainnet");
  const cluster = (given ?? "localnet") as SolanaConfig["cluster"];
  if (!["devnet", "localnet", "mainnet"].includes(cluster)) throw new Error(`VITE_CLUSTER must be devnet, localnet or mainnet (got "${cluster}")`);
  return {
    rpcUrl, cluster, clusterExplicit: !!given,
    wsUrl: over.wsUrl ?? env.VITE_RPC_WS ?? wsFor(rpcUrl),
    indexerUrl: over.indexerUrl ?? (env.VITE_INDEXER_URL || undefined),
    relayUrl: over.relayUrl ?? (env.VITE_RELAY_URL || undefined),
    liveUrl: over.liveUrl ?? (env.VITE_LIVE_URL || (() => { try { const r = over.relayUrl ?? env.VITE_RELAY_URL; return r ? `${new URL(r.replace(/^ws/, "http")).origin}/live` : undefined; } catch { return undefined; } })()),
    catalogUrl: over.catalogUrl ?? env.VITE_CATALOG_URL ?? "./catalog.json",
    proofUrl: over.proofUrl ?? env.VITE_PROOF_URL ?? "/proof",
    sessionKeys: over.sessionKeys ?? env.VITE_SESSION_KEYS !== "off",
    sessionCap: over.sessionCap ?? BigInt(env.VITE_SESSION_CAP ?? "10000000000"),
    sessionTtlSecs: over.sessionTtlSecs ?? 4 * 3600,
    agentsUrl: over.agentsUrl ?? (env.VITE_AGENTS_URL || undefined),
    proofFeedKeys: over.proofFeedKeys ?? (env.VITE_PROOF_FEED_KEYS ? env.VITE_PROOF_FEED_KEYS.split(",").map((k) => k.trim()).filter(Boolean) : undefined),
    packAppId: over.packAppId ?? (env.VITE_PACK_APP_ID || undefined),
    packOrigins: over.packOrigins ?? (env.VITE_PACK_ORIGINS ? env.VITE_PACK_ORIGINS.split(",").map((k) => k.trim()).filter(Boolean) : undefined),
    coinUriBase: over.coinUriBase ?? (env.VITE_COIN_URI_BASE || undefined),
    faucetUrl: over.faucetUrl ?? (env.VITE_FAUCET_URL || undefined),
    agentsAudience: over.agentsAudience ?? (env.VITE_AGENTS_STUDIO_AUDIENCE || defaultAgentsAudience(over.agentsUrl ?? (env.VITE_AGENTS_URL || undefined))),
    studioAudience: over.studioAudience ?? (env.VITE_PROOF_STUDIO_AUDIENCE || undefined),
  };
}
