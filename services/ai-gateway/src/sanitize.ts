/**
 * Text that leaves the service (HTTP bodies, the health endpoint, logs) must never carry an API key or a bearer token, and
 * a provider's error text is capped so one long message cannot flood a status page.
 */
export function sanitizeDetail(text: unknown, max = 200): string {
  return String(text ?? "")
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, "[redacted]")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, "[redacted]")
    .replace(/((?:x-api-key|x-goog-api-key|api[_-]?key|key)\s*[:=]\s*)["']?[^\s"'&,]+/gi, "$1[redacted]")
    .replace(/[A-Za-z0-9_-]{40,}/g, "[redacted]")
    .slice(0, max);
}

/**
 * One line that says what a provider refused: "400 invalid_request_error: <message>". The Anthropic SDK puts the HTTP status on
 * the error and the API's body (type and message) under `error`; other providers fall back to the plain message.
 */
export function describeError(err: unknown): string {
  if (!err || typeof err !== "object") return String(err);
  const e = err as { status?: unknown; message?: unknown; name?: unknown; error?: { error?: unknown; type?: unknown; message?: unknown } };
  const body = (e.error?.error ?? e.error) as { type?: unknown; message?: unknown } | undefined;
  const status = typeof e.status === "number" ? String(e.status) : "";
  const type = typeof body?.type === "string" ? body.type : "";
  const message = typeof body?.message === "string" && body.message ? body.message : typeof e.message === "string" && e.message ? e.message : String(e.name ?? "error");
  const head = [status, type].filter(Boolean).join(" ");
  return head ? `${head}: ${message}` : message;
}
