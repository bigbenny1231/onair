import type { AiGateway } from "../gateway-client.js";
import { silentLogger, type Logger } from "../log.js";

export interface PackQuestion {
  id: string;
  prompt: string;
  higherLabel?: string;
  lowerLabel?: string;
}

export interface CommittedPack {
  packId: string;
  /** Pack root posted on chain before air (commit_questions). */
  root: string;
  questions: PackQuestion[];
}

export interface HostLines {
  intro: string;
  higher: string;
  lower: string;
  source: "model" | "template";
  model: string | null;
}

export interface HostOptions {
  /** Parallel generations; the local model runs one at a time on 2 vCPU. */
  concurrency: number;
  style?: string;
}

export function templateLines(q: PackQuestion): HostLines {
  return {
    intro: `Next up: ${q.prompt}`.slice(0, 160),
    higher: `It's higher!${q.higherLabel ? ` ${q.higherLabel}` : ""} Nice read if you called it.`.slice(0, 160),
    lower: `It's lower!${q.lowerLabel ? ` ${q.lowerLabel}` : ""} Nice read if you called it.`.slice(0, 160),
    source: "template",
    model: null,
  };
}

/**
 * AI host for Higher or Lower Live. As soon as a pack is committed it writes the host lines for
 * both outcomes of every question (on the local model, through the gateway), so model speed never
 * matters on air. The host never sees answers. At reveal, lineFor() answers at once from memory and
 * falls back to a template line if generation has not finished or failed.
 */
export class HiloHost {
  private packs = new Map<string, Map<string, HostLines>>();
  private questions = new Map<string, Map<string, PackQuestion>>();
  private pending = new Map<string, Promise<{ generated: number; templated: number }>>();

  constructor(
    private readonly gateway: AiGateway,
    private readonly opts: HostOptions = { concurrency: 1 },
    private readonly logger: Logger = silentLogger,
    private readonly maxPacks = 50,
  ) {}

  /** Starts generation and gives back its completion; calling twice for one pack reuses the first run. */
  onPackCommitted(pack: CommittedPack): Promise<{ generated: number; templated: number }> {
    const existing = this.pending.get(pack.packId);
    if (existing) return existing;
    const lines = new Map<string, HostLines>();
    this.packs.set(pack.packId, lines);
    this.questions.set(pack.packId, new Map(pack.questions.map((q) => [q.id, q])));
    while (this.packs.size > this.maxPacks) {
      const oldest = this.packs.keys().next().value!;
      this.packs.delete(oldest);
      this.questions.delete(oldest);
    }
    const job = this.generate(pack, lines).finally(() => this.pending.delete(pack.packId));
    this.pending.set(pack.packId, job);
    return job;
  }

  private async generate(pack: CommittedPack, lines: Map<string, HostLines>) {
    let generated = 0;
    let templated = 0;
    const queue = [...pack.questions];
    const worker = async () => {
      for (let q = queue.shift(); q; q = queue.shift()) {
        const res = await this.gateway.run<{ intro: string; higher: string; lower: string }>("host_lines", {
          packId: pack.packId,
          questionId: q.id,
          prompt: q.prompt,
          ...(q.higherLabel ? { higherLabel: q.higherLabel } : {}),
          ...(q.lowerLabel ? { lowerLabel: q.lowerLabel } : {}),
          ...(this.opts.style ? { style: this.opts.style } : {}),
        });
        if (res.status === "ok" && res.output) {
          lines.set(q.id, { ...res.output, source: "model", model: res.model });
          generated++;
        } else {
          // The gateway's own template (cap reached) or ours (gateway down) — same wording.
          lines.set(q.id, res.status === "template" && res.output ? { ...res.output, source: "template", model: null } : templateLines(q));
          templated++;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, this.opts.concurrency) }, worker));
    this.logger.log("info", "host lines ready", { packId: pack.packId, generated, templated });
    return { generated, templated };
  }

  /** Never waits: the pre-written line, or a template if it is not ready. */
  private resolve(packId: string, question: PackQuestion | string): PackQuestion {
    if (typeof question !== "string") return question;
    return this.questions.get(packId)?.get(question) ?? { id: question, prompt: "the next one" };
  }

  lineFor(packId: string, questionOrId: PackQuestion | string, outcome: "higher" | "lower"): { text: string; source: "model" | "template" } {
    const question = this.resolve(packId, questionOrId);
    const l = this.packs.get(packId)?.get(question.id);
    if (!l) return { text: templateLines(question)[outcome], source: "template" };
    return { text: l[outcome], source: l.source };
  }

  introFor(packId: string, questionOrId: PackQuestion | string): { text: string; source: "model" | "template" } {
    const question = this.resolve(packId, questionOrId);
    const l = this.packs.get(packId)?.get(question.id);
    if (!l) return { text: templateLines(question).intro, source: "template" };
    return { text: l.intro, source: l.source };
  }

  linesFor(packId: string): Record<string, HostLines> | null {
    const m = this.packs.get(packId);
    return m ? Object.fromEntries(m) : null;
  }
}
