/**
 * Entry for VITE_DATA=solana: wires config, the wallet manager, the SDK-backed ChainPort, the indexer and
 * the catalog into the Services contracts. Loaded with a dynamic import so mock builds carry none of it.
 */
import { useUI } from "@/state/ui";
import type { Services } from "../services/contracts";
import { solanaConfig } from "./config";
import { Indexer, loadCatalog } from "./indexer";
import { sdkPort } from "./sdkPort";
import { createSolanaServices } from "./services";
import { createSolanaStudio } from "./studio";
import { sdkStudioPort } from "./studioPort";
import { WalletManager } from "./wallet";

export function createSolanaApi(base: Services): Services {
  const cfg = solanaConfig();
  const wallet = new WalletManager(cfg);
  const port = sdkPort(cfg, wallet);
  const indexer = new Indexer(cfg.indexerUrl);
  const mode = { get: () => useUI.getState().mode, subscribe: (cb: () => void) => useUI.subscribe((s, p) => { if (s.mode !== p.mode) cb(); }) };
  const studio = createSolanaStudio({ port: sdkStudioPort(cfg, wallet, port), mode, proofUrl: cfg.proofUrl, agentsUrl: cfg.agentsUrl, relayUrl: cfg.relayUrl, coinUriBase: cfg.coinUriBase });
  return createSolanaServices({
    studio,
    port, indexer, base, proofUrl: cfg.proofUrl,
    catalog: loadCatalog(indexer, cfg.catalogUrl),
    mode,
  });
}
export { createSolanaServices } from "./services";
