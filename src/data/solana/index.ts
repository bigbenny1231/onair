/**
 * Entry for VITE_DATA=solana: wires config, the wallet manager, the SDK-backed ChainPort, the indexer and
 * the catalog into the Services contracts. Loaded with a dynamic import so mock builds carry none of it.
 */
import { useUI } from "@/state/ui";
import type { Services } from "../services/contracts";
import { staticBase } from "./staticBase";
import type { BaseServices } from "./services";
import { solanaConfig } from "./config";
import { Indexer, loadCatalog } from "./indexer";
import { sdkPort } from "./sdkPort";
import { ChatClient, HouseFeed, presence } from "./relay";
import { createSolanaServices } from "./services";
import { createSolanaStudio } from "./studio";
import { sdkStudioPort } from "./studioPort";
import { WalletManager, standardWallets } from "./wallet";
import { coins, streams } from "../fixtures";
import { browserStorage, withSavedPerks } from "./profileStore";

const isLoopback = (url: string) => { try { return ["127.0.0.1", "localhost", "[::1]", "::1"].includes(new URL(url).hostname); } catch { return false; } };

export function createSolanaApi(base: BaseServices = staticBase): Services {
  const cfg = solanaConfig();
  const wallet = new WalletManager(cfg);
  // Devnet / localnet: the test wallet is kept in this browser in Play and Real alike (playBurner never stores one on mainnet).
  wallet.persistBurner = () => cfg.cluster !== "mainnet";
  const port = sdkPort(cfg, wallet);
  const indexer = new Indexer(cfg.indexerUrl);
  const feed = cfg.relayUrl ? new HouseFeed(cfg.relayUrl) : undefined;
  const chat = cfg.relayUrl ? new ChatClient(cfg.relayUrl, { wallet: () => port.owner(), connect: () => port.connect(), signMessage: port.signMessage }) : undefined;
  watchViewers(cfg.relayUrl);
  const mode = { get: () => useUI.getState().mode, subscribe: (cb: () => void) => useUI.subscribe((s, p) => { if (s.mode !== p.mode) cb(); }) };
  const studioPort = sdkStudioPort(cfg, wallet, port);
  const studio = createSolanaStudio({ port: studioPort, mode, proofUrl: cfg.proofUrl, feedKeyPins: cfg.proofFeedKeys, audience: cfg.studioAudience, agentsAudience: cfg.agentsAudience, indexerUrl: cfg.indexerUrl, agentsUrl: cfg.agentsUrl, relayUrl: cfg.relayUrl?.replace(/^ws/, "http").replace(/\/$/, ""), coinUriBase: cfg.coinUriBase, packAppId: cfg.packAppId, packOrigins: cfg.packOrigins,
    requireProfile: true, coinLookup: (sym) => { const c = coins.find((x) => x.sym === sym); return c && withSavedPerks(c, browserStorage()); } });
  const services = createSolanaServices({
    studio,
    coinSymbolOf: async (owner) => (await studioPort.coinOf(owner))?.symbol,
    port, indexer, base, proofUrl: cfg.proofUrl, textUrl: cfg.agentsUrl, feed, chat, relayUrl: cfg.relayUrl, liveUrl: cfg.liveUrl, cluster: cfg.cluster, trustRelayDrand: cfg.clusterExplicit && cfg.cluster === "localnet" && isLoopback(cfg.rpcUrl),
    catalog: loadCatalog(indexer, cfg.catalogUrl), reloadCatalog: () => loadCatalog(indexer, cfg.catalogUrl),
    mode, notify: (t) => useUI.getState().toast(t),
  });
  autoFundPlay(services, wallet, cfg);
  return services;
}
export { createSolanaServices } from "./services";

/**
 * "N watching" comes from the relay: sockets in each stream's chat room. The stream list itself is the app's
 * catalog (fixtures keyed by app id), so its sample viewer counts are replaced in place; with no relay they
 * read 0 rather than a made-up number.
 */
function watchViewers(relayUrl?: string) {
  for (const s of streams) s.viewers = 0;
  if (!relayUrl) return;
  const poll = async () => { const p = await presence(relayUrl); if (p) for (const s of streams) s.viewers = p[s.id] ?? 0; };
  void poll();
  setInterval(() => void poll(), 10_000);
}

/**
 * A first visit in Play: once the page has loaded and no browser wallet registered, make the Play burner and fund it (fee SOL, today's points)
 * so the points are there before the first call. Devnet / localnet only; a Wallet Standard wallet is never replaced by it; a failure is silent
 * (the call sheet's Get points button tells what went wrong).
 */
function autoFundPlay(api: Services, wallet: WalletManager, cfg: ReturnType<typeof solanaConfig>) {
  if (typeof window === "undefined" || cfg.cluster === "mainnet" || !api.wallet.connect) return;
  // Wallet extensions register a moment after the page loads: wait up to 3 s for one before making a burner, so a Phantom user is never put on one.
  let tries = 0;
  const t = setInterval(() => {
    if (wallet.signer || standardWallets().length > 0) { clearInterval(t); return; }
    if (++tries < 6) return;
    clearInterval(t);
    if (useUI.getState().mode !== "play") return;
    void api.wallet.connect?.().catch(() => undefined);
  }, 500);
}
