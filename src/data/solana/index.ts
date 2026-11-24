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
import { WalletManager } from "./wallet";

export function createSolanaApi(base: Services): Services {
  const cfg = solanaConfig();
  const wallet = new WalletManager(cfg);
  const port = sdkPort(cfg, wallet);
  const indexer = new Indexer(cfg.indexerUrl);
  return createSolanaServices({
    port, indexer, base, proofUrl: cfg.proofUrl,
    catalog: loadCatalog(indexer, cfg.catalogUrl),
    mode: { get: () => useUI.getState().mode, subscribe: (cb) => useUI.subscribe((s, p) => { if (s.mode !== p.mode) cb(); }) },
  });
}
export { createSolanaServices } from "./services";
