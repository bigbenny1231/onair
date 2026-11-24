/**
 * Watchdog: runs the house runner as a child process and restarts it when it exits or its
 * heartbeat goes stale. On restart the runner resumes every channel from its last committed
 * window and voids any window that was open (see HouseChannel.resume).
 *
 * Usage: node src/watchdog.ts   (same environment as the runner)
 */
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.ts";

export interface WatchdogOptions {
  script: string;
  heartbeatFile: string;
  staleMs?: number;
  restartDelayMs?: number;
  maxRestartsPerHour?: number;
  log?: (m: string) => void;
  spawnChild?: () => ChildProcess;
}

export class Watchdog {
  private child: ChildProcess | null = null;
  private timer: NodeJS.Timeout | null = null;
  private restarts: number[] = [];
  private stopping = false;
  private startedAt = 0;
  readonly o: Required<Omit<WatchdogOptions, "spawnChild">> & { spawnChild?: () => ChildProcess };
  starts = 0;

  constructor(o: WatchdogOptions) {
    this.o = { staleMs: 15_000, restartDelayMs: 1_000, maxRestartsPerHour: 60, log: (m) => console.log(`${new Date().toISOString()} [watchdog] ${m}`), ...o };
  }

  start(): void {
    this.launch();
    this.timer = setInterval(() => this.check(), 1000);
  }

  private launch(): void {
    this.starts += 1;
    this.startedAt = Date.now();
    const child = this.o.spawnChild ? this.o.spawnChild() : spawn(process.execPath, [this.o.script], { stdio: "inherit", env: process.env });
    this.child = child;
    child.on("exit", (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      if (this.stopping) return;
      this.o.log(`runner exited (${signal ?? code}); restarting`);
      this.scheduleRestart();
    });
  }

  private scheduleRestart(): void {
    const now = Date.now();
    this.restarts = this.restarts.filter((t) => now - t < 3_600_000);
    this.restarts.push(now);
    const backoff = this.restarts.length > this.o.maxRestartsPerHour ? 60_000 : this.o.restartDelayMs;
    setTimeout(() => {
      if (!this.stopping) this.launch();
    }, backoff).unref();
  }

  private heartbeatAge(): number {
    try {
      return Date.now() - Number(readFileSync(this.o.heartbeatFile, "utf8"));
    } catch {
      return Infinity;
    }
  }

  private check(): void {
    if (!this.child || this.stopping) return;
    // Give a fresh process time to load (stockfish, physics) before judging its heartbeat.
    if (Date.now() - this.startedAt < this.o.staleMs) return;
    if (this.heartbeatAge() > this.o.staleMs) {
      this.o.log("heartbeat stale; killing the runner");
      this.child.kill("SIGKILL");
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    const c = this.child;
    if (c && c.exitCode === null) {
      await new Promise<void>((r) => {
        c.once("exit", () => r());
        c.kill("SIGTERM");
      });
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cfg = loadConfig();
  const dog = new Watchdog({ script: fileURLToPath(new URL("./main.ts", import.meta.url)), heartbeatFile: cfg.heartbeatFile });
  dog.start();
  process.on("SIGINT", () => void dog.stop().then(() => process.exit(0)));
  process.on("SIGTERM", () => void dog.stop().then(() => process.exit(0)));
}
