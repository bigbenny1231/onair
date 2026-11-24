/** Timestamped logger with redaction. Same line format as services/house-runner. */

export type Log = (m: string) => void;

const SECRET_PATTERNS: RegExp[] = [
  /\blip_[A-Za-z0-9]{8,}\b/g, // Lichess personal API tokens
  /(authorization:\s*bearer\s+)[^\s"']+/gi,
  /("?(?:token|passphrase|seed|secret|auth)"?\s*[:=]\s*)"[^"]*"/gi,
];

/** Remove anything that looks like a token or secret from a log line. */
export function redact(s: string): string {
  let out = s;
  for (const re of SECRET_PATTERNS) out = out.replace(re, (_m, pre?: string) => (typeof pre === "string" ? `${pre}[redacted]` : "[redacted]"));
  return out;
}

export function consoleLog(prefix = ""): Log {
  return (m) => console.log(`${new Date().toISOString()} ${prefix}${redact(m)}`);
}

/** Collects lines in memory (tests and the local UI's recent log). */
export class MemoryLog {
  readonly lines: string[] = [];
  private max: number;
  private next?: Log;
  constructor(max = 500, next?: Log) {
    this.max = max;
    this.next = next;
  }
  log: Log = (m) => {
    const line = redact(m);
    this.lines.push(line);
    if (this.lines.length > this.max) this.lines.shift();
    this.next?.(line);
  };
}
