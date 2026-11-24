/**
 * Which data layer is running, and the copy that depends on it. In mock mode nothing is on chain, so the UI
 * keeps its layout but says "demo" / "sample" instead of claiming a proof or a check that never ran.
 * In solana mode every claim below is backed: calls only pay after onair_proof holds a verdict, and
 * Verify clip re-hashes the frames against the on-chain frame root (src/data/solana/proofCheck.ts).
 */
export type DataSource = "mock" | "solana";
export const DATA_SOURCE: DataSource = import.meta.env.VITE_DATA === "solana" ? "solana" : "mock";
export const onChain = DATA_SOURCE === "solana";
/** Where solana mode runs (VITE_CLUSTER, default localnet), as copy says it. */
const CLUSTER = (import.meta.env.VITE_CLUSTER as string | undefined) ?? "localnet";
export const chainName = CLUSTER === "mainnet" ? "Solana" : CLUSTER === "devnet" ? "Solana devnet" : "a local Solana validator";

/** What a Real-mode balance is, from the cluster it runs on: test SOL off mainnet, real money on it. */
export const realFunds = !onChain ? "demo SOL, no value" : CLUSTER === "mainnet" ? "real SOL, real money, you can lose it" : `${CLUSTER === "devnet" ? "devnet" : "local validator"} test SOL, no value`;
export const realModeLine = `Real mode · ${realFunds}`;

export const copy = onChain
  ? {
      settledBy: `Settled on ${chainName} by Proof of Moment`,
      resultLine: `Proof on ${chainName} · next call in a moment`,
      settles: "At close · verified on Solana",
      confirming: "Confirming on Solana…",
      programLine: `onair_calls · ${chainName}`,
      frameTicks: "Green ticks = frame hashes on Solana",
      launchSteps: ["Creator bond checked", "Name and ticker screened", "Screening attested on chain", "Coin registered with onair_coins", "DBC pool opened"],
    }
  : {
      settledBy: "Demo data · Proof of Moment preview",
      resultLine: "Demo result · next call in a moment",
      settles: "At close · demo data",
      confirming: "Confirming…",
      programLine: "demo data · sample values, nothing on chain",
      frameTicks: "Green ticks = sample frame hashes",
      launchSteps: ["Name and ticker screened", "Creator bond checked", "Screening swarm check (sample)", "Coin registered (demo)", "Curve pool opened (demo)"],
    };
