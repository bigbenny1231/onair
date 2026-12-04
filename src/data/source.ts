/**
 * Which data layer is running, and the copy that depends on it. In mock mode nothing is on chain, so the UI
 * keeps its layout but says "demo" / "sample" instead of claiming a proof or a check that never ran.
 * In solana mode every claim below is backed: calls only pay after onair_proof holds a verdict, and
 * Verify clip re-hashes the frames against the on-chain frame root (src/data/solana/proofCheck.ts).
 *
 * A build made for solana (VITE_DATA=solana) with a VITE_INDEXER_URL first checks that the indexer answers. A devnet
 * build never swaps in demo data: when the indexer does not answer it stays on the chain layer, keeps asking with
 * backoff, and `serverStatus` says "retrying" so the page can say it can't reach the server. Other solana builds
 * (localnet) still fall back to the demo data, with `demoFallback` true. Top-level await: the first check runs once,
 * before the first render.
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
export function pickSource(wantSolana: boolean, indexerUrl: string | undefined, up: boolean | undefined, noDemo = false): DataSource {
  if (!wantSolana) return "mock";
  if (!indexerUrl || noDemo) return "solana";
  return up === false ? "mock" : "solana";
}

/** Where solana mode runs (VITE_CLUSTER, default localnet), as copy says it. */
const CLUSTER = (import.meta.env.VITE_CLUSTER as string | undefined) ?? "localnet";
/** A devnet (or mainnet) build shows only what is real: it never falls back to the demo data. */
export const NO_DEMO = WANT_SOLANA && (CLUSTER === "devnet" || CLUSTER === "mainnet");

/** Wait before the next health check after `failures` failed ones: 2 s, doubling, at most 30 s. */
export const retryDelay = (failures: number) => Math.min(30_000, 2000 * 2 ** Math.max(0, failures - 1));

const indexerUp = WANT_SOLANA && INDEXER_URL ? await probeIndexer(INDEXER_URL) : undefined;
/** True only when a build that may fall back (not devnet) asked for solana, an indexer is set and it could not be reached: the page shows demo data. */
export const demoFallback = WANT_SOLANA && !!INDEXER_URL && indexerUp === false && !NO_DEMO;
export const DATA_SOURCE: DataSource = pickSource(WANT_SOLANA, INDEXER_URL, indexerUp, NO_DEMO);
export const onChain = DATA_SOURCE === "solana";

/** Whether the Onair server (the indexer) answers: "retrying" while a devnet build keeps asking with backoff. */
export type ServerStatus = "up" | "retrying";
let serverState: ServerStatus = NO_DEMO && INDEXER_URL && indexerUp === false ? "retrying" : "up";
const serverSubs = new Set<() => void>();
export const serverStatus = () => serverState;
export function onServerStatus(cb: () => void): () => void { serverSubs.add(cb); return () => { serverSubs.delete(cb); }; }
/** Ask /healthz again with backoff until it answers (`probe` and `wait` are for tests). */
export async function retryUntilUp(probe: () => Promise<boolean>, set: (s: ServerStatus) => void, wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): Promise<void> {
  for (let failures = 1; ; failures++) {
    await wait(retryDelay(failures));
    if (await probe()) { set("up"); return; }
  }
}
if (serverState === "retrying" && typeof window !== "undefined") {
  void retryUntilUp(() => probeIndexer(INDEXER_URL), (st) => { serverState = st; serverSubs.forEach((f) => f()); });
}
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
