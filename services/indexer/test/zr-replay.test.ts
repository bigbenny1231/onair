/** The replay set of wallet-signed requests is persisted: a restart neither invalidates fresh messages nor lets a seen one through. */
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { generateKeyPairSigner, signBytes } from "@solana/kit";
import { createApi, QUESTION_META_DOMAIN } from "../src/api.ts";
import type { Db } from "../src/db.ts";

const text = "Does it clear the boss in under 30 seconds?";
const hash = createHash("sha256").update(text).digest("hex");

describe("signed-message replay across a restart", () => {
  it("accepts a message signed before the restart once, refuses its replay after another restart", async () => {
    const authority = await generateKeyPairSigner(true);
    const STREAM = (await generateKeyPairSigner()).address;
    const persisted: string[] = [];
    const rows = [
      { address: STREAM, program: "onair_calls", name: "Stream", lamports: 1, slot: 1, data: { authority: authority.address, operator: "11111111111111111111111111111111", is_house: false } },
      { address: "C1", program: "onair_calls", name: "Call", lamports: 1, slot: 1, data: { stream: STREAM, question_hash: hash, index: "0" } },
    ];
    const db = {
      async account(a: string) { return rows.find((r) => r.address === a) ?? null; },
      async accountsByName() { return [rows[1]]; },
      async putMeta() {}, async replaceMeta() {},
      async recentSignedSeen() { return [...persisted]; },
      async recordSignedSeen(s: string) { persisted.push(s); },
    } as unknown as Db;
    const message = JSON.stringify({ domain: QUESTION_META_DOMAIN, authority: authority.address, stream: STREAM, questionHash: hash, text, ts: Math.floor(Date.now() / 1000) - 5 });
    const signature = Buffer.from(await signBytes((authority as unknown as { keyPair: CryptoKeyPair }).keyPair.privateKey, new TextEncoder().encode(message))).toString("hex");
    const post = async (startedAtS: number) => {
      const { server } = createApi({ db, startedAtS });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/questions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message, signature }) });
      server.close();
      return r.status;
    };
    expect(await post(Math.floor(Date.now() / 1000) + 60)).toBe(200); // a "restart" after the message was signed: still fine
    await new Promise((r) => setTimeout(r, 20));
    expect(persisted).toEqual([signature]);
    expect(await post(Math.floor(Date.now() / 1000) + 120)).toBe(409); // replay after another restart
  });
});
