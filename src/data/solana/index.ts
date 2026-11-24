/**
 * Entry for VITE_DATA=solana: wires config, the wallet manager, the SDK-backed ChainPort, the indexer and
 * the catalog into the Services contracts. Loaded with a dynamic import so mock builds carry none of it.
 */
import { useUI } from "@/state/ui";
import type { Services } from "../services/contracts";
import { solanaConfig } from "./config";
import { Indexer, loadCatalog } from "./indexer";
import { sdkPort } from "./sdkPort";
import { ChatClient, HouseFeed, presence } from "./relay";
import { createSolanaServices } from "./services";
import { WalletManager } from "./wallet";
import { streams } from "../fixtures";

export function createSolanaApi(base: Services): Services {
  const cfg = solanaConfig();
  const wallet = new WalletManager(cfg);
  const port = sdkPort(cfg, wallet);
  const indexer = new Indexer(cfg.indexerUrl);
  const feed = cfg.relayUrl ? new HouseFeed(cfg.relayUrl) : undefined;
  const chat = cfg.relayUrl ? new ChatClient(cfg.relayUrl, { wallet: () => port.owner(), connect: () => port.connect(), signMessage: port.signMessage }) : undefined;
  watchViewers(cfg.relayUrl);
  return createSolanaServices({
    port, indexer, base, proofUrl: cfg.proofUrl, feed, chat, relayUrl: cfg.relayUrl, cluster: cfg.cluster,
    catalog: loadCatalog(indexer, cfg.catalogUrl),
    mode: { get: () => useUI.getState().mode, subscribe: (cb) => useUI.subscribe((s, p) => { if (s.mode !== p.mode) cb(); }) },
  });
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
