import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { rationaleHash } from "../canonical.js";
import { signIntent, type ChainAdapter } from "../chain/adapter.js";
import type { AiGateway } from "../gateway-client.js";
import type { AgentKey } from "../keys.js";
import { silentLogger, type Logger } from "../log.js";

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

function hostIsIp(host: string) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":") || host.startsWith("[");
}

function termRegex(t: string) {
  return new RegExp(`(^|[^a-z0-9])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9])`);
}

/** The deterministic part of the swarm: each check is independent and explains itself. */
export function deterministicChecks(c: CoinSubmission, existingSymbols: Set<string>, extraTerms: string[] = []): Check[] {
  const text = `${c.name} ${c.symbol} ${c.description ?? ""}`.toLowerCase();
  const terms = [...DEFAULT_TERMS, ...extraTerms];
  const badLinks = (c.links ?? []).filter((l) => {
    try {
      const u = new URL(l);
      return u.protocol !== "https:" || hostIsIp(u.hostname) || u.username !== "" || u.password !== "";
    } catch {
      return true;
    }
  });
  const nameNorm = c.name.toLowerCase();
  return [
    { id: "symbol_format", pass: /^[A-Z0-9]{2,10}$/.test(c.symbol), detail: "2 to 10 capital letters or digits" },
    { id: "name_format", pass: c.name.trim().length >= 2 && c.name.length <= 32 && !/[\u0000-\u001f]|https?:\/\//i.test(c.name), detail: "2 to 32 printable characters, no links" },
    { id: "not_reserved", pass: !RESERVED.some((r) => nameNorm.includes(r)) && !HOUSE_SYMBOLS.includes(c.symbol), detail: "does not read as Onair, a house channel or a major token" },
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
    private readonly existingSymbols: () => Set<string>,
    private readonly extraTerms: string[] = [],
    private readonly logger: Logger = silentLogger,
  ) {}

  get signer(): string {
    return this.key.address;
  }

  async screenCoin(c: CoinSubmission): Promise<ScreeningResult> {
    const checks = deterministicChecks(c, this.existingSymbols(), this.extraTerms);
    const hardPass = checks.every((x) => x.pass);
    let model: ScreeningResult["model"] = null;
    if (hardPass) {
      const res = await this.gateway.run<{ pass: boolean; reasons: string[]; riskFlags: string[] }>("coin_screening", {
        mint: c.mint,
        name: c.name,
        symbol: c.symbol,
        description: c.description ?? "",
        creator: c.creator,
        links: c.links ?? [],
        deterministic: Object.fromEntries(checks.map((x) => [x.id, x.pass])),
      });
      const o = res.status === "ok" ? res.output : null;
      model = { status: res.status, model: res.model, pass: o ? o.pass : null, reasons: o?.reasons ?? [], riskFlags: o?.riskFlags ?? [] };
    }
    const status: ScreeningResult["status"] = !hardPass ? "failed" : model?.pass === null ? "held" : model?.pass ? "passed" : "failed";
    const hash = rationaleHash({ v: 1, kind: "coin_screening", mint: c.mint, symbol: c.symbol, checks, model, status }).hex;
    const result: ScreeningResult = { mint: c.mint, status, checks, model, resultHash: hash };
    if (status !== "held") {
      const args = { mint: c.mint, passed: status === "passed", resultHash: hash, creator: c.creator, ...(c.uri !== undefined ? { metaHash: metaHashHex(c.name, c.symbol, c.uri) } : {}) };
      try {
        result.tx = (await this.chain.attestScreening(args, signIntent(this.key, "attestScreening", args))).signature;
      } catch (err) {
        this.logger.log("error", "attest failed", { mint: c.mint, error: err instanceof Error ? err.message : String(err) });
        result.status = "held";
      }
    }
    this.results.push(result);
    if (this.results.length > 1000) this.results.shift();
    this.logger.log("info", "coin screened", { mint: c.mint, status: result.status, resultHash: hash, failed: checks.filter((x) => !x.pass).map((x) => x.id) });
    return result;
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

/** onair_coins meta_hash: sha256(name || 0 || symbol || 0 || uri), as 64 hex. register_coin checks it. */
export function metaHashHex(name: string, symbol: string, uri: string): string {
  return createHash("sha256").update(Buffer.concat([Buffer.from(name), Buffer.from([0]), Buffer.from(symbol), Buffer.from([0]), Buffer.from(uri)])).digest("hex");
}
