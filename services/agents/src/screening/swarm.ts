import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
import { rationaleHash } from "../canonical.js";
import { signIntent, type ChainAdapter } from "../chain/adapter.js";
import type { AiGateway } from "../gateway-client.js";
import { sanitizeDetail } from "../sanitize.js";
import type { AgentKey } from "../keys.js";
import { silentLogger, type Logger } from "../log.js";
import type { CoinMetadata, MetaFetcher } from "./metadata.js";

export interface CoinSubmission {
  mint: string;
  name: string;
  symbol: string;
  description?: string;
  creator: string;
  links?: string[];
  /** From onair_core: the creator has a posted bond. */
  creatorBonded: boolean;
  /** From onair_core: the creator wallet is on the excluded list. */
  creatorExcluded: boolean;
  /** Appended (wave 3): metadata URI the coin will register with; with it the attestation carries meta_hash. */
  uri?: string;
}

export interface Check {
  id: string;
  pass: boolean;
  detail?: string;
}

export interface ScreeningResult {
  mint: string;
  status: "passed" | "failed" | "held";
  checks: Check[];
  model: { status: string; model: string | null; pass: boolean | null; reasons: string[]; riskFlags: string[] } | null;
  resultHash: string;
  tx?: string;
  /**
   * What the result hash (the attestation's rationale on chain) binds: the exact bytes the screener judged. The chain pins only
   * sha256(name, symbol, uri); anyone can fetch the URI again and compare these digests (see ScreeningSwarm.recheckMetadata and
   * GET /studio/screening/:mint?recheck=1), so a swap after the pass is detectable. `contentAddressed` is true only when the fetched bytes (metadata and image) hash to the content ids
   * in their URIs; it is false for any mutable host (or a content id the bytes do not match): then the screening is only as good as the host's promise and clients should show it as such.
   */
  bound?: { description: string; uri: string | null; metadataSha256: string | null; imageSha256: string | null; links: string[]; contentAddressed: boolean };
  /** The URI that was screened (the one the coin registers with). */
  uri?: string;
  /** P3-07: the digest register_coin must repeat (sha256 of the metadata and image digests). */
  contentHash?: string;
  /**
   * Why a "held" result is held, for the creator and for operators (sanitized, 160 characters): the AI check's failure (the gateway's
   * status and provider error), the attestation error, or the metadata that could not be screened. Not part of the result hash.
   */
  heldReason?: string;
}

/** Names that would read as Onair, Sntry, Solana or a house channel. */
const RESERVED = ["onair", "sntry", "sentry", "solana", "phantom", "botball", "engine room", "higher or lower"];
const HOUSE_SYMBOLS = ["BOTS", "MATE", "HILO", "SOL", "WSOL", "PTS", "USDC", "USDT"];
/**
 * Wording that reads as a security or a promise of gains. The repo's word rule keeps the most
 * common such words out of source files, so operators supply the full list in
 * SCREENING_EXTRA_TERMS_FILE (one term per line); the Haiku check also covers them by meaning.
 */
const DEFAULT_TERMS = ["dividend", "shares in", "equity", "roi", "100x", "can't lose", "cannot lose"];

export function loadExtraTerms(path: string | undefined): string[] {
  if (!path) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .map((l) => l.trim().toLowerCase())
    .filter((l) => l && !l.startsWith("#"));
}

/** Cyrillic and Greek letters (lower case, after NFKC) that read as a Latin letter. */
const CONFUSABLES: Record<string, string> = {
  "а": "a", "в": "b", "г": "r", "е": "e", "ё": "e", "з": "3", "и": "n", "й": "n", "к": "k", "м": "m", "н": "h", "о": "o", "р": "p", "с": "c", "т": "t", "у": "y", "х": "x", "ь": "b", "і": "i", "ї": "i", "ј": "j", "ѕ": "s", "һ": "h", "ԁ": "d", "ԛ": "q", "ԝ": "w", "ѵ": "v", "ү": "y",
  "α": "a", "β": "b", "γ": "y", "ε": "e", "ι": "i", "κ": "k", "ν": "v", "ο": "o", "ρ": "p", "τ": "t", "υ": "u", "χ": "x", "ω": "w", "η": "n",
  "ɑ": "a", "ɡ": "g", "ı": "i", "ӏ": "l", "ǀ": "l",
};

/**
 * Text as a person would read it, for the reserved-name and promise checks: NFKC (full-width and styled letters),
 * accents and invisible or control characters removed, look-alike Cyrillic and Greek letters folded to Latin.
 */
export function foldForChecks(s: string): string {
  const base = s.normalize("NFKD").replace(/[\p{M}\p{Cf}\p{Cc}\p{Co}]/gu, "").normalize("NFKC").toLowerCase();
  let out = "";
  for (const ch of base) out += CONFUSABLES[ch] ?? ch;
  // "r.o.i" and "1-0-0-x" read as the word: close up single characters separated by dots, dashes or underscores.
  return out.replace(/(^|[^a-z0-9])((?:[a-z0-9][.\-_]){2,}[a-z0-9])(?=$|[^a-z0-9])/g, (_m, pre: string, run: string) => pre + run.replace(/[.\-_]/g, ""));
}

/** A name that mixes Latin letters with Cyrillic or Greek ones is a look-alike attempt. */
export function mixedScript(s: string): boolean {
  const n = s.normalize("NFKC");
  return /\p{Script=Latin}/u.test(n) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(n);
}

function hostIsIp(host: string) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":") || host.startsWith("[");
}

function termRegex(t: string) {
  return new RegExp(`(^|[^a-z0-9])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9])`);
}

/** The deterministic part of the swarm: each check is independent and explains itself. */
export function deterministicChecks(c: CoinSubmission, existingSymbols: Set<string>, extraTerms: string[] = []): Check[] {
  const text = foldForChecks(`${c.name} ${c.symbol} ${c.description ?? ""}`);
  const terms = [...DEFAULT_TERMS, ...extraTerms];
  const badLinks = (c.links ?? []).filter((l) => {
    try {
      const u = new URL(l);
      return u.protocol !== "https:" || hostIsIp(u.hostname) || u.username !== "" || u.password !== "";
    } catch {
      return true;
    }
  });
  // Reserved names are matched with every separator removed too, so "O n a i r" and "On-air" cannot slip by.
  const nameNorm = foldForChecks(c.name);
  const nameSquashed = nameNorm.replace(/[^a-z0-9]/g, "");
  const symbolFolded = foldForChecks(c.symbol).toUpperCase();
  return [
    { id: "symbol_format", pass: /^[A-Z0-9]{2,10}$/.test(c.symbol), detail: "2 to 10 capital letters or digits" },
    { id: "name_format", pass: c.name.trim().length >= 2 && c.name.length <= 32 && !/[\u0000-\u001f]|https?:\/\//i.test(c.name), detail: "2 to 32 printable characters, no links" },
    { id: "not_reserved", pass: !RESERVED.some((r) => nameNorm.includes(r) || nameSquashed.includes(r.replace(/[^a-z0-9]/g, ""))) && !HOUSE_SYMBOLS.includes(c.symbol) && !HOUSE_SYMBOLS.includes(symbolFolded) && !mixedScript(`${c.name} ${c.symbol}`), detail: "does not read as Onair, a house channel or a major token (look-alike letters and mixed scripts included)" },
    { id: "symbol_unique", pass: !existingSymbols.has(c.symbol), detail: "no other Show Coin uses this symbol" },
    { id: "creator_bonded", pass: c.creatorBonded, detail: "creator has a posted bond" },
    { id: "creator_not_excluded", pass: !c.creatorExcluded, detail: "creator wallet is not excluded" },
    { id: "links_https", pass: badLinks.length === 0, detail: badLinks.length ? `bad links: ${badLinks.length}` : "all links are https to a named host" },
    { id: "no_promise_terms", pass: !terms.some((t) => termRegex(t).test(text)), detail: "no wording that promises gains or reads as a security" },
    { id: "description_length", pass: (c.description ?? "").length <= 1000, detail: "at most 1000 characters" },
  ];
}

export interface QuestionSubmission {
  question: string;
  kind: "call" | "market" | "holder_call";
  resolution?: string;
  source?: string;
  windowSeconds?: number;
}

const MAX_WINDOW_S: Record<QuestionSubmission["kind"], number> = { call: 30, holder_call: 30, market: 14 * 24 * 3600 };

export interface QuestionResult {
  status: "passed" | "failed" | "held";
  checks: Check[];
  reasons: string[];
  rewrite: string | null;
  resultHash: string;
}

/**
 * Screening swarm for new Show Coins and new questions. Deterministic checks run first and cannot
 * be overruled; the Haiku check runs only when they pass and can only add a veto. A held model
 * (cap reached or unavailable) holds the coin: its pool stays closed and nothing is attested.
 */
export class ScreeningSwarm {
  readonly results: ScreeningResult[] = [];

  constructor(
    private readonly key: AgentKey,
    private readonly gateway: AiGateway,
    private readonly chain: ChainAdapter,
    /** Symbols already taken by other coins (not this one), from the chain or the indexer. */
    private readonly existingSymbols: (c: CoinSubmission) => Set<string>,
    private readonly extraTerms: string[] = [],
    private readonly logger: Logger = silentLogger,
    /** Fetches the metadata URI the coin registers with, so the screener sees what the audience will see. */
    private readonly fetchMeta?: MetaFetcher,
    /**
     * skipUriPrefix (SCREENING_SKIP_URI_PREFIX): the platform's own coin metadata base, e.g. https://<box>/api/v1/coin-meta/. A coin whose uri is
     * exactly `${skipUriPrefix}${mint}.json` is not fetched: the indexer builds that document from the coin's screened name and symbol after
     * register_coin, so nothing exists there to screen yet (a fetch would hold every launch), and its image is generated, not uploaded.
     */
    private readonly opts: { persistFile?: string; recheckTtlMs?: number; now?: () => number; skipUriPrefix?: string } = {},
  ) {
    if (opts.persistFile) this.load(opts.persistFile);
  }

  /** (P6-08) Results are kept as JSON lines (digests, checks, result hash; never the model text), newest last, so a restart still answers for a screened coin. */
  private load(file: string): void {
    if (!existsSync(file)) { mkdirSync(dirname(file), { recursive: true }); return; }
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line) continue;
      try { const r = JSON.parse(line) as ScreeningResult; if (typeof r.mint === "string" && typeof r.resultHash === "string" && Array.isArray(r.checks)) this.results.push(r); } catch { /* torn last line */ }
    }
    while (this.results.length > 1000) this.results.shift();
  }
  private persist(r: ScreeningResult): void {
    if (!this.opts.persistFile) return;
    const { model: _model, ...digest } = r;
    try { appendFileSync(this.opts.persistFile, JSON.stringify({ ...digest, model: null }) + "\n", { mode: 0o600 }); } catch (e) { this.logger.log("warn", "could not persist a screening result", { error: e instanceof Error ? e.message : String(e) }); }
  }
  /** (P6-08) A recheck of one mint is answered from this for the TTL (default 5 min): a coin page opening is not a fetch of the creator's host. */
  private readonly rechecks = new Map<string, { at: number; value: Awaited<ReturnType<ScreeningSwarm["recheckMetadata"]>> }>();

  /** The platform's own metadata document for this very mint (opts.skipUriPrefix + mint + ".json", nothing else). */
  isOwnMetadataUri(uri: string, mint: string): boolean {
    const p = this.opts.skipUriPrefix;
    return !!p && /^https:\/\/[^/?#]+\/.*\/$/.test(p) && uri === `${p}${mint}.json`;
  }

  get signer(): string {
    return this.key.address;
  }

  async screenCoin(c: CoinSubmission): Promise<ScreeningResult> {
    const checks = deterministicChecks(c, this.existingSymbols(c), this.extraTerms);
    let meta: CoinMetadata | null = null;
    let metaError: string | null = null;
    // Nothing is fetched from the network for a submission that already fails a deterministic check (an unbonded or excluded
    // wallet, a bad or taken symbol, a reserved name): the agents' egress is never spent on those.
    if (this.fetchMeta && c.uri && !this.isOwnMetadataUri(c.uri, c.mint) && checks.every((x) => x.pass)) {
      try {
        meta = await this.fetchMeta(c.uri);
        const sameName = !meta.json.name || foldForChecks(meta.json.name) === foldForChecks(c.name);
        const sameSymbol = !meta.json.symbol || meta.json.symbol.toUpperCase() === c.symbol;
        checks.push({ id: "metadata_matches", pass: sameName && sameSymbol, detail: "the fetched metadata names the same coin" });
        if (meta.json.image && !meta.image) {
          metaError = meta.imageNote ?? "image missing";
        }
      } catch (e) {
        metaError = e instanceof Error ? e.message : String(e);
      }
    }
    const hardPass = checks.every((x) => x.pass);
    let model: ScreeningResult["model"] = null;
    let heldReason: string | undefined;
    if (hardPass && metaError) {
      // The audience will see something the screener could not look at: hold, attest nothing.
      this.logger.log("warn", "coin metadata could not be screened", { mint: c.mint, error: metaError });
      const held: ScreeningResult = { mint: c.mint, status: "held", checks: [...checks, { id: "metadata_screenable", pass: false, detail: metaError.slice(0, 160) }], model: null, resultHash: rationaleHash({ v: 1, kind: "coin_screening", mint: c.mint, held: metaError }).hex, heldReason: reason(`metadata could not be screened: ${metaError}`) };
      this.results.push(held);
      this.persist(held);
      this.rechecks.delete(c.mint);
      return held;
    }
    if (hardPass) {
      const res = await this.gateway.run<{ pass: boolean; reasons: string[]; riskFlags: string[] }>("coin_screening", {
        mint: c.mint,
        name: c.name,
        symbol: c.symbol,
        description: c.description ?? "",
        creator: c.creator,
        links: c.links ?? [],
        ...(c.uri ? { uri: c.uri } : {}),
        ...(meta ? { metadata: meta.text } : {}),
        ...(meta?.image ? { image: { mime: meta.image.mime, data: meta.image.data } } : {}),
        deterministic: Object.fromEntries(checks.map((x) => [x.id, x.pass])),
      });
      const o = res.status === "ok" ? res.output : null;
      model = { status: res.status, model: res.model, pass: o ? o.pass : null, reasons: o?.reasons ?? [], riskFlags: o?.riskFlags ?? [] };
      // The gateway's answer says why no verdict came back (e.g. "haiku-5-5 error: 400 invalid_request_error: ..."). Not hashed: model above is.
      if (!o) heldReason = reason(`AI check unavailable: ${res.error ?? res.status}`);
    }
    const status: ScreeningResult["status"] = !hardPass ? "failed" : model?.pass === null ? "held" : model?.pass ? "passed" : "failed";
    // The result hash is posted on chain as the attestation's rationale, so it binds everything the screener judged:
    // the description, the URI and the exact bytes of the metadata and image behind it. (meta_hash itself is fixed by
    // register_coin to sha256(name, symbol, uri), so it cannot carry the description.)
    const bound = {
      description: sha(c.description ?? ""),
      uri: c.uri ?? null,
      metadataSha256: meta?.jsonSha256 ?? null,
      imageSha256: meta?.image?.sha256 ?? null,
      links: c.links ?? [],
    };
    const hash = rationaleHash({ v: 2, kind: "coin_screening", mint: c.mint, symbol: c.symbol, name: c.name, bound, checks, model, status }).hex;
    const result: ScreeningResult = { mint: c.mint, status, checks, model, resultHash: hash, contentHash: contentHashHex(bound), bound: { ...bound, contentAddressed: meta?.contentVerified === true }, ...(c.uri !== undefined ? { uri: c.uri } : {}), ...(status === "held" && heldReason ? { heldReason } : {}) };
    // A wallet without a bond (or an excluded one) can never register a coin: its failure is answered, not attested, so
    // free wallets cannot make the screener key pay fees and rent for attestation accounts.
    const attestable = c.creatorBonded && !c.creatorExcluded;
    if (status !== "held" && attestable) {
      const contentHash = contentHashHex(bound);
      const args = { mint: c.mint, passed: status === "passed", resultHash: hash, creator: c.creator, ...(c.uri !== undefined ? { metaHash: metaHashHex(c.name, c.symbol, c.uri) } : {}), contentHash };
      try {
        result.tx = (await this.chain.attestScreening(args, signIntent(this.key, "attestScreening", args))).signature;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.log("error", "attest failed", { mint: c.mint, error: msg });
        result.status = "held";
        result.heldReason = reason(`on-chain attestation failed: ${msg}`);
      }
    }
    this.results.push(result);
    this.persist(result);
    this.rechecks.delete(c.mint);
    if (this.results.length > 1000) this.results.shift();
    this.logger.log("info", "coin screened", { mint: c.mint, status: result.status, resultHash: hash, failed: checks.filter((x) => !x.pass).map((x) => x.id) });
    return result;
  }

  /** The latest screening result for a mint, newest first. */
  resultFor(mint: string): ScreeningResult | undefined {
    for (let i = this.results.length - 1; i >= 0; i--) if (this.results[i]!.mint === mint) return this.results[i];
    return undefined;
  }

  /**
   * Fetches the screened URI again and compares the digests with what the attestation's result hash bound. "changed" means the
   * host now serves other bytes than the screener judged: the coin should be treated as unscreened (and re-screened).
   */
  async recheckMetadata(mint: string): Promise<{ status: "unchanged" | "changed" | "unavailable" | "unknown"; metadataSha256?: string | null; imageSha256?: string | null; contentHash?: string; detail?: string }> {
    const nowMs = (this.opts.now ?? Date.now)();
    const hit = this.rechecks.get(mint);
    if (hit && nowMs - hit.at < (this.opts.recheckTtlMs ?? 300_000)) return hit.value;
    const value = await this.recheckUncached(mint);
    // an answer that failed to reach the host is not cached: the next open tries again
    if (value.status !== "unavailable") { this.rechecks.set(mint, { at: nowMs, value }); if (this.rechecks.size > 5000) this.rechecks.delete(this.rechecks.keys().next().value as string); }
    return value;
  }
  private async recheckUncached(mint: string): Promise<{ status: "unchanged" | "changed" | "unavailable" | "unknown"; metadataSha256?: string | null; imageSha256?: string | null; contentHash?: string; detail?: string }> {
    const r = this.resultFor(mint);
    if (!r?.bound || !r.uri || !this.fetchMeta || r.bound.metadataSha256 === null) return { status: "unknown" };
    try {
      const m = await this.fetchMeta(r.uri);
      const same = m.jsonSha256 === r.bound.metadataSha256 && (m.image?.sha256 ?? null) === r.bound.imageSha256;
      return { status: same ? "unchanged" : "changed", metadataSha256: m.jsonSha256, imageSha256: m.image?.sha256 ?? null, contentHash: contentHashHex({ metadataSha256: m.jsonSha256, imageSha256: m.image?.sha256 ?? null }) };
    } catch (e) {
      return { status: "unavailable", detail: (e instanceof Error ? e.message : String(e)).slice(0, 160) };
    }
  }

  async checkQuestion(q: QuestionSubmission): Promise<QuestionResult> {
    const text = q.question.trim();
    const checks: Check[] = [
      { id: "is_question", pass: text.endsWith("?"), detail: "ends with a question mark" },
      { id: "length", pass: text.length >= 10 && text.length <= 200, detail: "10 to 200 characters" },
      { id: "window", pass: q.windowSeconds === undefined || (q.windowSeconds > 0 && q.windowSeconds <= MAX_WINDOW_S[q.kind]), detail: `window at most ${MAX_WINDOW_S[q.kind]} s` },
    ];
    let reasons: string[] = checks.filter((c) => !c.pass).map((c) => `Failed ${c.id}: ${c.detail}.`);
    let rewrite: string | null = null;
    let status: QuestionResult["status"];
    let model: unknown = null;
    // The gateway's deterministic screen (grader phrases, injection) runs first: free, no model, and a failure never reaches one.
    const screen = checks.every((c) => c.pass) ? await this.gateway.questionScreen?.(text).catch(() => undefined) : undefined;
    if (screen) {
      checks.push({ id: "question_screen", pass: screen.pass, detail: "no grader phrases or injection text" });
      if (!screen.pass) reasons = screen.reasons.length ? screen.reasons : ["Failed question_screen: the question reads as an instruction to the grader."];
    }
    if (checks.every((c) => c.pass)) {
      const res = await this.gateway.run<{ pass: boolean; reasons: string[]; riskFlags: string[]; rewrite: string | null }>("question_check", q);
      model = { status: res.status, model: res.model, output: res.output };
      if (res.status !== "ok" || !res.output) {
        status = "held";
        reasons = ["Question check unavailable; held for review."];
      } else {
        status = res.output.pass ? "passed" : "failed";
        reasons = res.output.reasons;
        rewrite = res.output.rewrite;
      }
    } else {
      status = "failed";
    }
    const resultHash = rationaleHash({ v: 1, kind: "question_check", question: q, checks, model, status }).hex;
    return { status, checks, reasons, rewrite, resultHash };
  }
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** A held reason as the API returns it: secrets stripped, 160 characters at most. */
const reason = (s: string) => sanitizeDetail(s, 160);

/**
 * onair_coins content_hash (P3-07): sha256(metadata JSON sha256 | image sha256) as 64 hex. A missing image counts as 32 zero bytes.
 * attest_screening stores it, register_coin must repeat it and Coin.content_hash keeps it, so a client that fetches the URI
 * again compares the bytes it got with the chain. A coin whose metadata was never fetched binds the zero digests (a fixed value), so Coin.content_hash still exists.
 */
export function contentHashHex(bound: { metadataSha256: string | null; imageSha256: string | null } | undefined): string {
  // nothing fetched (no uri, or the host did not answer) binds the zero digests: a fixed, non-zero value (the program refuses an all-zero hash)
  const meta = bound?.metadataSha256 ? Buffer.from(bound.metadataSha256, "hex") : Buffer.alloc(32);
  const img = bound?.imageSha256 ? Buffer.from(bound.imageSha256, "hex") : Buffer.alloc(32);
  return createHash("sha256").update(Buffer.concat([meta, img])).digest("hex");
}

/** onair_coins meta_hash: sha256(name || 0 || symbol || 0 || uri), as 64 hex. register_coin checks it. */
export function metaHashHex(name: string, symbol: string, uri: string): string {
  return createHash("sha256").update(Buffer.concat([Buffer.from(name), Buffer.from([0]), Buffer.from(symbol), Buffer.from([0]), Buffer.from(uri)])).digest("hex");
}
