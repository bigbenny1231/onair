/**
 * Audit (verify-sdk-proof): builder-level SDK findings. Tests assert the CORRECT behaviour: they fail on the
 * audited code and pass once fixed.
 *   OFFSDK-3   closePerpIx must tolerate a missing owner token account (the app closes the wSOL ATA itself)
 *   OFFSDK-6   ruleDisputeIx / lapseDisputeIx must tolerate a missing disputer token account
 *   OFFSDK-14  OnairClient.send must not report a timeout while the blockhash is still valid
 *   OFFSDK-15  OnairClient.tokenBalance must not turn RPC errors into 0
 */
import { address, createNoopSigner, generateKeyPairSigner, type Instruction } from "@solana/kit";
import { describe, expect, it } from "vitest";
import { actions, OnairClient, pda, PROGRAM_IDS, type Reader } from "../src";

const A = address("7xQeVVnZ8b4Gy9JLmMxnSRpFkV6Nt1Y3k8p2uZcN9Dm1");
const B = address("FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM");
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
function fakeReader(accounts: Record<string, Record<string, unknown>>): Reader {
  const get = async (a: string) => (accounts[a] as never) ?? null;
  return new Proxy({}, { get: (_t, k) => (k === "ownerOf" ? async (a: string) => (accounts[a]?.owner as never) ?? null : get) }) as Reader;
}
const isCreateAtaIdempotent = (ix: Instruction) => ix.programAddress === ATA_PROGRAM && ix.data?.[0] === 1;
const asList = (x: Instruction | Instruction[]) => (Array.isArray(x) ? x : [x]);

describe("OFFSDK-3: perp close without an existing owner token account", () => {
  it("closePerpIx makes sure the owner's token account exists (idempotent create) before Close", async () => {
    const market = await pda.perps.market(A);
    const position = await pda.perps.position(market, B, 0n);
    const read = fakeReader({
      [position]: { market, owner: B },
      [market]: { mint: A, escrow: A, mode: 1, pmMarket: A },
    });
    const out = asList(await actions.trade.closePerpIx(read, { owner: createNoopSigner(B), position }));
    expect(out.some(isCreateAtaIdempotent)).toBe(true);
  });
});

describe("OFFSDK-6: dispute rulings with the disputer's token account closed", () => {
  // Since the round-2 program fix, rule_dispute / lapse_dispute recreate the disputer's ATA on chain (paid by the
  // cranker), so the SDK passes the ATA program, the disputer, the mint and the payer instead of a separate create.
  it("ruleDisputeIx and lapseDisputeIx pass what the program needs to recreate the disputer's ATA", async () => {
    const verdict = await pda.proof.verdict(B, A);
    const snapshot = await pda.proof.snapshot(verdict);
    const dispute = await pda.proof.dispute(verdict);
    const read = fakeReader({ [verdict]: { mode: 1, creator: B, subject: A }, [snapshot]: { payer: A }, [dispute]: { owner: PROGRAM_IDS.proof, disputer: A, mode: 1 } });
    const payer = await generateKeyPairSigner();
    for (const out of [asList(await actions.proof.ruleDisputeIx(read, verdict, payer)), asList(await actions.proof.lapseDisputeIx(read, { verdict, payer }))]) {
      const keys = out.flatMap((i) => (i.accounts ?? []).map((a) => a.address as string));
      expect(out.some(isCreateAtaIdempotent) || (keys.includes(ATA_PROGRAM) && keys.includes(payer.address) && keys.includes(A))).toBe(true);
    }
  });
});

describe("OFFSDK-15: tokenBalance error handling", () => {
  it("rethrows RPC failures instead of returning 0", async () => {
    const c = new OnairClient({ rpcUrl: "http://127.0.0.1:1" });
    (c as unknown as { rpc: unknown }).rpc = { getTokenAccountBalance: () => ({ send: async () => { throw new Error("429 Too Many Requests"); } }) };
    await expect(c.tokenBalance(A)).rejects.toThrow(/429/);
  });
  it("still returns 0 for an account that does not exist", async () => {
    const c = new OnairClient({ rpcUrl: "http://127.0.0.1:1" });
    (c as unknown as { rpc: unknown }).rpc = { getTokenAccountBalance: () => ({ send: async () => { throw new Error("Invalid param: could not find account"); } }) };
    expect(await c.tokenBalance(A)).toBe(0n);
  });
});

describe("OFFSDK-14: send timeout vs blockhash validity", () => {
  it("does not reject as 'not confirmed' while lastValidBlockHeight has not passed", async () => {
    const c = new OnairClient({ rpcUrl: "http://127.0.0.1:1", pollMs: 5 });
    const calls = { status: 0 };
    (c as unknown as { rpc: unknown }).rpc = {
      getLatestBlockhash: () => ({ send: async () => ({ value: { blockhash: "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM", lastValidBlockHeight: 1_000n } }) }),
      sendTransaction: () => ({ send: async () => "sig" }),
      getSignatureStatuses: () => ({ send: async () => { calls.status++; return { value: [null] }; } }),
      getBlockHeight: () => ({ send: async () => 500n }), // blockhash still valid for ~500 blocks
    };
    const payer = await generateKeyPairSigner();
    const p = c.send([], payer, { timeoutMs: 30 }).then(() => "ok", (e: Error) => e.message);
    const settled = await Promise.race([p, new Promise((r) => setTimeout(() => r("still-waiting"), 400))]);
    expect(settled).toBe("still-waiting");
  });
});
