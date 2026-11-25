/**
 * Posts the relay's daily house-archive digest on chain (SPL Memo, signed by the house keeper), so the operator cannot edit an archived dispute window
 * afterwards. See services/relay/src/archive-digest.ts for what the digest is and packages/house-sim/src/archive.ts (verifyArchiveWindow) for how a disputer checks a
 * saved window against it.
 *
 * Once a UTC day has ended, the relay serves its leaves (GET /house/archive/digest?day=). This poster does not take the relay's root on trust: it recomputes the
 * root from the leaves, posts `onair-archive-v1 <day> <count> <root> <prevRoot>` (prevRoot = the previous posted day's root, so the days form a chain), and records the
 * signature. One memo per day, in order; a day already posted (state file) is never posted twice; a failure is retried on the next tick.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { archiveMerkleRoot } from "@onair/house-sim";

export interface PostedDay { day: string; root: string; count: number; prevRoot: string; signature: string; at: number }
export interface DigestPosterOptions {
  relayUrl: string;
  /** Sends a memo with the house keeper as signer and fee payer; resolves with the signature. */
  postMemo: (text: string) => Promise<string>;
  /**
   * ZR5 (L2): looks for an already landed successful memo with exactly this text in the keeper's recent history (resolves its signature, or null). After a
   * post that threw (a timeout can still land), the next tick asks this BEFORE posting the same day again, so the day is not posted twice.
   */
  findMemo?: (text: string) => Promise<string | null>;
  stateFile?: string;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (m: string) => void;
  /** Days posted per tick (default 3: a runner that was down catches up in a few ticks). */
  perTick?: number;
}
const ZERO = "0".repeat(64);
export const memoOf = (d: { day: string; count: number; root: string }, prevRoot: string) => `onair-archive-v1 ${d.day} ${d.count} ${d.root} ${prevRoot}`;

export class ArchiveDigestPoster {
  private posted: PostedDay[] = [];
  /** The text of a post that threw and may still have landed. */
  private pending: { day: string; text: string } | null = null;
  private readonly o: DigestPosterOptions;
  private running = false;
  constructor(o: DigestPosterOptions) {
    this.o = o;
    if (o.stateFile && existsSync(o.stateFile)) {
      try {
        const j = JSON.parse(readFileSync(o.stateFile, "utf8")) as { posted?: PostedDay[]; pending?: { day: string; text: string } | null };
        this.posted = j.posted ?? [];
        this.pending = j.pending ?? null;
      } catch { this.posted = []; }
    }
  }
  private save(): void {
    if (!this.o.stateFile) return;
    try {
      mkdirSync(dirname(this.o.stateFile), { recursive: true });
      const tmp = `${this.o.stateFile}.tmp`;
      writeFileSync(tmp, JSON.stringify({ posted: this.posted.slice(-400), pending: this.pending }));
      renameSync(tmp, this.o.stateFile);
    } catch (e) { this.o.log?.(`archive digest state not saved: ${(e as Error).message}`); }
  }
  status(): { last: PostedDay | null; days: number } { return { last: this.posted.at(-1) ?? null, days: this.posted.length }; }
  postedDays(): PostedDay[] { return [...this.posted]; }

  private async get<T>(path: string): Promise<T | null> {
    const r = await (this.o.fetch ?? fetch)(`${this.o.relayUrl.replace(/\/$/, "")}${path}`, { signal: AbortSignal.timeout(10_000) });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`relay ${path}: HTTP ${r.status}`);
    return (await r.json()) as T;
  }

  /** Posts every finished, not yet posted day (oldest first). Returns the days posted now. */
  async tick(): Promise<string[]> {
    if (this.running) return [];
    this.running = true;
    const out: string[] = [];
    try {
      const list = await this.get<{ days: { day: string; complete: boolean }[] }>("/house/archive/digest");
      const done = new Set(this.posted.map((p) => p.day));
      const last = this.posted.at(-1)?.day ?? "";
      // days in order, after the last posted one (a day between two posted ones is never back-filled: the chain of roots would fork)
      const todo = (list?.days ?? []).filter((d) => d.complete && !done.has(d.day) && d.day > last).map((d) => d.day).sort().slice(0, this.o.perTick ?? 3);
      for (const day of todo) {
        const d = await this.get<{ day: string; count: number; root: string; complete: boolean; leaves: { channel: string; windowId: number; leaf: string }[] }>(`/house/archive/digest?day=${day}`);
        if (!d || !d.complete || !d.leaves.length) continue;
        const root = archiveMerkleRoot(d.leaves.map((l) => l.leaf));
        if (root !== d.root || d.count !== d.leaves.length) throw new Error(`the relay's digest for ${day} does not match its own leaves; nothing posted`);
        const prevRoot = this.posted.at(-1)?.root ?? ZERO;
        const text = memoOf({ day, count: d.count, root }, prevRoot);
        let signature: string | null = null;
        // a post that threw may have landed: confirm on chain before sending the same day again (an identical re-post is tolerated by verifiers, but not free)
        if (this.pending && this.pending.day === day && this.pending.text === text && this.o.findMemo) {
          signature = await this.o.findMemo(text).catch(() => null);
          if (signature) this.o.log?.(`archive digest for ${day} had already landed (${signature}): not posted again`);
        }
        if (!signature) {
          this.pending = { day, text };
          this.save();
          signature = await this.o.postMemo(text);
        }
        this.pending = null;
        this.posted.push({ day, root, count: d.count, prevRoot, signature, at: (this.o.now ?? Date.now)() });
        this.save();
        out.push(day);
        this.o.log?.(`archive digest for ${day} posted on chain: ${d.count} windows, root ${root}, ${signature}`);
      }
    } finally { this.running = false; }
    return out;
  }
}
