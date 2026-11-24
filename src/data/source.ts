/**
 * Which data layer is running, and the copy that depends on it. In mock mode nothing is on chain, so the UI
 * keeps its layout but says "demo" / "sample" instead of claiming a proof or a check that never ran.
 * In solana mode every claim below is backed: calls only pay after onair_proof holds a verdict, and
 * Verify clip re-hashes the frames against the on-chain frame root (src/data/solana/proofCheck.ts).
 */
export type DataSource = "mock" | "solana";
export const DATA_SOURCE: DataSource = import.meta.env.VITE_DATA === "solana" ? "solana" : "mock";
export const onChain = DATA_SOURCE === "solana";

export const copy = onChain
  ? {
      settledBy: "Settled on Solana devnet by Proof of Moment",
      resultLine: "Proof on Solana devnet · next call in a moment",
      settles: "At close · verified on Solana",
      confirming: "Confirming on Solana…",
      programLine: "onair_calls · Solana devnet",
      frameTicks: "Green ticks = frame hashes on Solana",
      launchSteps: ["Name and ticker screened", "Creator bond checked", "Screening swarm signed (3 of 3)", "Coin registered with onair_coins", "DBC pool opened"],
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
