/**
 * Which data layer is running, and the copy that depends on it. In mock mode nothing is on chain, so the UI
 * keeps its layout but says "demo" / "sample" instead of claiming a proof or a check that never ran.
 * In solana mode every claim below is backed: calls only pay after onair_proof holds a verdict, and
 * Verify clip re-hashes the frames against the on-chain frame root (src/data/solana/proofCheck.ts).
 *
 * A build made for solana (VITE_DATA=solana) with a VITE_INDEXER_URL first checks that the indexer answers. When it
 * does not, the page runs on the demo data and `demoFallback` is true, so the UI can say so. Top-level await: the
 * check runs once, before the first render.
 */
export type DataSource = "mock" | "solana";

const WANT_SOLANA = import.meta.env.VITE_DATA === "solana";
const INDEXER_URL = (import.meta.env.VITE_INDEXER_URL as string | undefined) || undefined;

/**
 * Whether the indexer answers GET `<url>/healthz` with a 2xx within `timeoutMs`. Any other outcome (network error,
 * timeout, non-2xx) is false. An empty or missing url is false too: there is nothing to answer.
 */
export async function probeIndexer(url: string | undefined, fetchImpl: typeof fetch = fetch, timeoutMs = 4000): Promise<boolean> {
  if (!url) return false;
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => { timer = setTimeout(() => { ctrl.abort(); resolve(false); }, timeoutMs); });
  const answer = (async () => {
    try {
      const res = await fetchImpl(`${url.replace(/\/+$/, "")}/healthz`, { signal: ctrl.signal });
      return res.ok;
    } catch {
      return false;
    }
  })();
  try {
    return await Promise.race([answer, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The layer to run. Not solana when the build did not ask for it. Solana with no indexer URL (nothing to probe) or
 * with the probe not yet made (`up` undefined) stays solana. Only a probe that failed (`up === false`) falls back to mock.
 */
export function pickSource(wantSolana: boolean, indexerUrl: string | undefined, up: boolean | undefined): DataSource {
  if (!wantSolana) return "mock";
  if (!indexerUrl) return "solana";
  return up === false ? "mock" : "solana";
}

const indexerUp = WANT_SOLANA && INDEXER_URL ? await probeIndexer(INDEXER_URL) : undefined;
/** True only when the build asked for solana, an indexer is set and it could not be reached: the page shows demo data. */
export const demoFallback = WANT_SOLANA && !!INDEXER_URL && indexerUp === false;
export const DATA_SOURCE: DataSource = pickSource(WANT_SOLANA, INDEXER_URL, indexerUp);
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
      launchSteps: ["Name and ticker screened", "Fair-play bond checked", "Screening attested on chain", "Show Coin registered on chain", "Meteora curve pool opened"],
    }
  : {
      settledBy: "Demo data · Proof of Moment preview",
      resultLine: "Demo result · next call in a moment",
      settles: "At close · demo data",
      confirming: "Confirming…",
      programLine: "demo data · sample values, nothing on chain",
      frameTicks: "Green ticks = sample frame hashes",
      launchSteps: ["Name and ticker screened", "Fair-play bond checked", "Screening attested", "Show Coin registered", "Meteora curve pool opened"],
    };
