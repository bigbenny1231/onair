export type Level = "debug" | "info" | "warn" | "error";

export interface Logger {
  log(level: Level, msg: string, fields?: Record<string, unknown>): void;
}

const KEY_PATTERNS = [/sk-ant-[A-Za-z0-9_-]{8,}/g, /AIza[0-9A-Za-z_-]{20,}/g, /Bearer\s+[A-Za-z0-9._-]{8,}/gi];

/**
 * JSON-lines logger that scrubs secrets. Every line is checked for the configured secret values
 * (API keys, gateway token) and for key-shaped strings before it is written.
 */
export class JsonLogger implements Logger {
  private secrets: string[];

  constructor(
    secrets: (string | undefined)[],
    private readonly sink: (line: string) => void = (l) => process.stdout.write(l + "\n"),
    private readonly minLevel: Level = "info",
  ) {
    this.secrets = secrets.filter((s): s is string => typeof s === "string" && s.length >= 6);
  }

  redact(text: string): string {
    let out = text;
    for (const s of this.secrets) out = out.split(s).join("[redacted]");
    for (const p of KEY_PATTERNS) out = out.replace(p, "[redacted]");
    return out;
  }

  log(level: Level, msg: string, fields: Record<string, unknown> = {}) {
    const order: Level[] = ["debug", "info", "warn", "error"];
    if (order.indexOf(level) < order.indexOf(this.minLevel)) return;
    let line: string;
    try {
      line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields });
    } catch {
      line = JSON.stringify({ ts: new Date().toISOString(), level, msg });
    }
    this.sink(this.redact(line));
  }
}

export const silentLogger: Logger = { log() {} };
