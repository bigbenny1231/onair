import { describe, expect, it, vi } from "vitest";
import { BUSY_MESSAGE, isRateLimited, plainError, plainMessage, withBackoff } from "./rpcErrors";

const raw = "Solana error #8100002: HTTP error (429): Too Many Requests; statusCode=429";
describe("rate limit wording", () => {
  it("maps the raw RPC 429 to plain words, in strings and errors, and leaves other text alone", () => {
    expect(isRateLimited(new Error(raw))).toBe(true);
    expect(plainMessage(raw)).toBe(BUSY_MESSAGE);
    expect(plainError(new Error(raw))).toBe(BUSY_MESSAGE);
    expect(plainError(Object.assign(new Error("x"), { cause: { message: "y", context: { statusCode: 429 } } }))).toBe(BUSY_MESSAGE);
    expect(plainMessage("Bond must be at least 1,000 pts")).toBe("Bond must be at least 1,000 pts");
    expect(plainMessage(undefined)).toBeUndefined();
  });
});
describe("withBackoff", () => {
  const sleep = vi.fn(async () => undefined);
  it("retries a rate-limited read and returns the answer", async () => {
    const f = vi.fn().mockRejectedValueOnce(new Error(raw)).mockRejectedValueOnce(new Error(raw)).mockResolvedValue("ok");
    await expect(withBackoff(f, 3, 1, sleep)).resolves.toBe("ok");
    expect(f).toHaveBeenCalledTimes(3);
  });
  it("gives up after the last try and never retries other errors", async () => {
    const f = vi.fn().mockRejectedValue(new Error(raw));
    await expect(withBackoff(f, 3, 1, sleep)).rejects.toThrow(/429/);
    expect(f).toHaveBeenCalledTimes(3);
    const g = vi.fn().mockRejectedValue(new Error("nope"));
    await expect(withBackoff(g, 3, 1, sleep)).rejects.toThrow("nope");
    expect(g).toHaveBeenCalledTimes(1);
  });
});

describe("toast", () => {
  it("shows the busy sentence instead of the raw RPC error", async () => {
    const { useUI } = await import("@/state/ui");
    useUI.getState().toast({ title: raw, body: raw, tone: "no" });
    const t = useUI.getState().toasts.at(-1)!;
    expect(t.title).toBe(BUSY_MESSAGE);
    expect(t.body).toBe(BUSY_MESSAGE);
  });
});
