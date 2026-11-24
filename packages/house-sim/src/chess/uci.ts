/**
 * A small UCI client over any line-based engine transport (stockfish.wasm in a Worker, or the
 * Node build). Every search starts from a cleared state (ucinewgame clears the hash) and runs to a
 * fixed node count on one thread, so the same position always gives the same answer, on the
 * server and in the browser.
 */
export interface UciTransport {
  send(cmd: string): void;
  /** Register the single line listener. */
  onLine(cb: (line: string) => void): void;
  terminate(): void;
}

export interface UciLine {
  multipv: number;
  move: string;
  /** Score in centipawns from the side to move; mates map to +/-(MATE_CP - plies). */
  cp: number;
  mate: number | null;
  depth: number;
}

export interface SearchResult {
  best: string;
  lines: UciLine[];
}

export const MATE_CP = 30_000;

export interface SearchRequest {
  /** UCI moves from the standard start position. */
  moves: string[];
  nodes: number;
  multipv?: number;
}

export class UciClient {
  private transport: UciTransport;
  private waiter: { re: RegExp; resolve: (lines: string[]) => void } | null = null;
  private buffer: string[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private ready: Promise<void> | null = null;
  readonly engineName: { value: string } = { value: "" };

  constructor(transport: UciTransport) {
    this.transport = transport;
    transport.onLine((line) => {
      this.buffer.push(line);
      if (line.startsWith("id name ")) this.engineName.value = line.slice(8).trim();
      const w = this.waiter;
      if (w && w.re.test(line)) {
        this.waiter = null;
        const lines = this.buffer;
        this.buffer = [];
        w.resolve(lines);
      }
    });
  }

  private until(re: RegExp): Promise<string[]> {
    return new Promise((resolve) => {
      this.waiter = { re, resolve };
    });
  }

  init(): Promise<void> {
    if (!this.ready) {
      this.ready = (async () => {
        const ok = this.until(/^uciok/);
        this.transport.send("uci");
        await ok;
        this.transport.send("setoption name Threads value 1");
        this.transport.send("setoption name Hash value 16");
        this.transport.send("setoption name UCI_ShowWDL value false");
        const rd = this.until(/^readyok/);
        this.transport.send("isready");
        await rd;
      })();
    }
    return this.ready;
  }

  /** Serialised: one search at a time. */
  search(req: SearchRequest): Promise<SearchResult> {
    const run = async (): Promise<SearchResult> => {
      await this.init();
      const multipv = req.multipv ?? 1;
      this.transport.send("ucinewgame");
      this.transport.send(`setoption name MultiPV value ${multipv}`);
      this.transport.send(req.moves.length ? `position startpos moves ${req.moves.join(" ")}` : "position startpos");
      const rd = this.until(/^readyok/);
      this.transport.send("isready");
      await rd;
      this.buffer = [];
      const done = this.until(/^bestmove/);
      this.transport.send(`go nodes ${req.nodes}`);
      const out = await done;
      return parseSearch(out, multipv);
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p;
  }

  terminate(): void {
    this.transport.terminate();
  }
}

export function parseSearch(lines: string[], multipv: number): SearchResult {
  const last = new Map<number, UciLine>();
  for (const line of lines) {
    if (!line.startsWith("info ") || !line.includes(" pv ")) continue;
    const t = line.split(" ");
    let mpv = 1;
    let cp: number | null = null;
    let mate: number | null = null;
    let depth = 0;
    let move = "";
    for (let i = 1; i < t.length; i++) {
      const k = t[i];
      if (k === "multipv") mpv = Number(t[++i]);
      else if (k === "depth") depth = Number(t[++i]);
      else if (k === "score") {
        const kind = t[++i];
        const v = Number(t[++i]);
        if (kind === "cp") cp = v;
        else if (kind === "mate") mate = v;
      } else if (k === "pv") {
        move = t[i + 1] ?? "";
        break;
      }
    }
    if (!move || (cp === null && mate === null)) continue;
    const score = mate !== null ? (mate > 0 ? MATE_CP - mate : -MATE_CP - mate) : (cp as number);
    if (mpv <= multipv) last.set(mpv, { multipv: mpv, move, cp: score, mate, depth });
  }
  const bm = lines.find((l) => l.startsWith("bestmove"));
  const best = bm ? (bm.split(" ")[1] ?? "") : "";
  const sorted = [...last.values()].sort((a, b) => a.multipv - b.multipv);
  return { best, lines: sorted };
}

/** Browser transport: stockfish-19-lite-single.js in a Web Worker (the .wasm sits next to it). */
export function workerTransport(scriptUrl: string): UciTransport {
  const W = (globalThis as unknown as { Worker: new (url: string) => { postMessage(m: string): void; onmessage: ((e: { data: unknown }) => void) | null; terminate(): void } }).Worker;
  const worker = new W(scriptUrl);
  let cb: (line: string) => void = () => undefined;
  worker.onmessage = (e) => {
    const data = typeof e.data === "string" ? e.data : String(e.data);
    for (const l of data.split("\n")) if (l) cb(l);
  };
  return { send: (c) => worker.postMessage(c), onLine: (f) => (cb = f), terminate: () => worker.terminate() };
}
