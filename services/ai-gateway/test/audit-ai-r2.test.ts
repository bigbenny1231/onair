import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createGatewayServer, parseCallerTokens } from "../src/server.js";
import { answer, fastConfig, makeGateway, usage, type Handler } from "./helpers.js";

const guard = (label: string): Handler => answer(`Safety: ${label}\nCategories: None`, { ...usage(), inputTokens: 40 });
const haiku: Handler = answer({ verdict: "safe", categories: [] }, usage(1500, 150));

describe("per-user paid limit cannot be dodged by choosing userIds (OFFAI-1)", () => {
  it("rotating userIds from one caller is bounded by the caller-wide ceiling", async () => {
    const { gateway, providers } = makeGateway({ config: fastConfig(1), ollama: guard("Controversial"), anthropic: haiku, capUsd: 100 });
    for (let i = 0; i < 600; i++) await gateway.run("chat_moderation", { text: `l${i}`, userId: `rot${i}` }, { caller: "relay" });
    expect(providers.anthropic!.calls.length).toBe(gateway.config.perCallerPaidPerHour.chat_moderation);
  });
  it("the same userId under two authenticated callers has two buckets, and one caller's spammer does not starve the other", async () => {
    const { gateway, providers } = makeGateway({ config: fastConfig(1), ollama: guard("Controversial"), anthropic: haiku, capUsd: 100 });
    for (let i = 0; i < 30; i++) await gateway.run("chat_moderation", { text: `l${i}`, userId: "same" }, { caller: "a" });
    expect(providers.anthropic!.calls.length).toBe(12);
    await gateway.run("chat_moderation", { text: "x", userId: "same" }, { caller: "b" });
    expect(providers.anthropic!.calls.length).toBe(13);
  });
});

describe("per-caller tokens name the caller the gateway keys on (OFFAI-14)", () => {
  it("a caller token's name reaches run() and the per-user bucket is per token", async () => {
    const { gateway, providers } = makeGateway({ config: fastConfig(1), ollama: guard("Controversial"), anthropic: haiku, capUsd: 100 });
    const server = createGatewayServer({
      gateway,
      token: "full-access-token-0123456789",
      callers: parseCallerTokens("relay:relay-token-0123456789:chat_moderation,agents:agents-token-0123456789:vault_review|coin_screening"),
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (token: string, job: string, input: unknown) =>
      fetch(`${url}/v1/run`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ job, input }) });
    for (let i = 0; i < 20; i++) await post("relay-token-0123456789", "chat_moderation", { text: `l${i}`, userId: "u" });
    expect(providers.anthropic!.calls.length).toBe(12);
    // The agents token may not run the relay's job, and the relay token may not run theirs.
    expect((await post("agents-token-0123456789", "chat_moderation", { text: "x" })).status).toBe(403);
    expect((await post("relay-token-0123456789", "vault_review", {})).status).toBe(403);
    // The admin token is a separate caller with its own bucket.
    await post("full-access-token-0123456789", "chat_moderation", { text: "y", userId: "u" });
    expect(providers.anthropic!.calls.length).toBe(13);
    server.close();
  });
});
