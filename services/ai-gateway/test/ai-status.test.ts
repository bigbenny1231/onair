import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createGatewayServer } from "../src/server.js";
import { sanitizeDetail, describeError } from "../src/sanitize.js";
import { coachInput, makeGateway, usage } from "./helpers.js";
import { stubOutput } from "../src/providers/stub.js";

/** An error shaped like the Anthropic SDK's APIError: HTTP status plus the API's error body. */
function apiError(status: number, type: string, message: string) {
  return Object.assign(new Error(`${status} ${message}`), { status, error: { type: "error", error: { type, message } } });
}

describe("sanitize", () => {
  it("strips API keys and bearer tokens, and caps the length", () => {
    const s = sanitizeDetail("bad key sk-ant-api03-ABC_def-123 sent with Bearer abc.def.ghi and " + "x".repeat(400));
    expect(s).not.toMatch(/sk-ant-/);
    expect(s).not.toMatch(/abc\.def\.ghi/);
    expect(s.length).toBeLessThanOrEqual(200);
  });

  it("describes a provider error with its status, type and message", () => {
    expect(describeError(apiError(400, "invalid_request_error", "model not found"))).toBe("400 invalid_request_error: model not found");
    expect(describeError(new Error("connection refused"))).toBe("connection refused");
  });
});

describe("gateway failure record and /healthz", () => {
  it("a failed model call is explained in the result and remembered, and a later ok sets lastOkAt", async () => {
    let fail = true;
    const { gateway } = makeGateway({
      anthropic: (req) => {
        if (fail) throw apiError(400, "invalid_request_error", "model claude-x is not available for key sk-ant-secret123");
        return { text: JSON.stringify(stubOutput(req.job, req.input, req.model.provider)), usage: usage() };
      },
    });
    expect(gateway.health().lastFailure).toBeNull();
    expect(gateway.health().lastOkAt).toBeNull();

    const held = await gateway.run("coin_screening", { mint: "Mint111", name: "Botball Fan", symbol: "BOTS", creator: "Creator111" });
    expect(held.status).toBe("held");
    expect(held.error).toMatch(/^haiku-5-5 error: 400 invalid_request_error: model claude-x/);
    expect(held.error).not.toMatch(/sk-ant-/);
    expect(held.attempts[0]!.detail).toMatch(/^400 invalid_request_error/);

    const h = gateway.health();
    expect(h.lastFailure).toMatchObject({ job: "coin_screening", model: "haiku-5-5", outcome: "error" });
    expect(h.lastFailure!.detail).not.toMatch(/sk-ant-/);
    expect(typeof h.lastFailure!.at).toBe("number");
    expect(h.lastOkAt).toBeNull();

    fail = false;
    const ok = await gateway.run("coach_pick", coachInput);
    expect(ok.error).toBeUndefined();
    expect(gateway.health().lastOkAt).toEqual(expect.any(Number));
    expect(gateway.health().lastFailure).toMatchObject({ outcome: "error" });
  });

  it("GET /healthz reports the key flags and the failure record", async () => {
    const { gateway } = makeGateway({ anthropic: () => { throw apiError(500, "api_error", "boom"); } });
    await gateway.run("coin_screening", { mint: "Mint111", name: "Botball Fan", symbol: "BOTS", creator: "Creator111" });
    const server = createGatewayServer({ gateway, token: null });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/healthz`);
      const body = (await res.json()) as any;
      expect(body).toMatchObject({
        ok: true,
        providers: { anthropic: false, gemini: false },
        lastOkAt: null,
        lastFailure: { job: "coin_screening", outcome: "error" },
      });
    } finally {
      server.close();
    }
  });
});
