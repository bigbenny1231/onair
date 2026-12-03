/**
 * Text that leaves the service (a public status route, a studio response, a log line) never carries an API key or a bearer token,
 * and is capped so one long provider message cannot flood a page. Same rules as services/ai-gateway (src/sanitize.ts).
 */
export function sanitizeDetail(text: unknown, max = 200): string {
  return String(text ?? "")
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .slice(0, max);
}
