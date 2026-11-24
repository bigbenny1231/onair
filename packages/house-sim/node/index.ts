/**
 * Node-only helpers (kept out of the browser entry). Runs the same single-threaded
 * stockfish-19-lite-single.wasm build the browser uses, in a child process speaking UCI over
 * stdin/stdout, so searches match the browser bit for bit. Stockfish is GPL v3: see CREDITS.md.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import type { UciTransport } from "../src/chess/uci.ts";

const require = createRequire(import.meta.url);

export const STOCKFISH_FLAVOR = "lite-single";

export function stockfishPath(): string {
  const init = require("stockfish") as { findEngine(name: string): string };
  return init.findEngine(STOCKFISH_FLAVOR);
}

export function nodeStockfishTransport(): UciTransport {
  const child = spawn(process.execPath, [stockfishPath()], { stdio: ["pipe", "pipe", "inherit"] });
  let cb: (line: string) => void = () => undefined;
  let rest = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    rest += chunk;
    let nl: number;
    while ((nl = rest.indexOf("\n")) >= 0) {
      const line = rest.slice(0, nl).replace(/\r$/, "");
      rest = rest.slice(nl + 1);
      if (line) cb(line);
    }
  });
  return {
    send: (c) => {
      child.stdin.write(c + "\n");
    },
    onLine: (f) => {
      cb = f;
    },
    terminate: () => {
      try {
        child.stdin.end("quit\n");
      } catch {
        /* already closed */
      }
      setTimeout(() => child.kill(), 500).unref();
    },
  };
}
