/** P6-01: the remote co-signer plugs into the SDK's own send path as a partial signer. */
import { address, appendTransactionMessageInstructions, compileTransaction, createTransactionMessage, generateKeyPairSigner, pipe, setTransactionMessageFeePayerSigner, setTransactionMessageLifetimeUsingBlockhash, signTransactionMessageWithSigners } from "@solana/kit";
import { getTransferSolInstruction } from "@solana-program/system";
import { describe, expect, it } from "vitest";
import { httpCosigner, remoteCosigner } from "../src";

async function realTx() {
  const payer = await generateKeyPairSigner(); const dest = await generateKeyPairSigner();
  const msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayerSigner(payer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM" as never, lastValidBlockHeight: 10n }, m),
    (m) => appendTransactionMessageInstructions([getTransferSolInstruction({ source: payer, destination: dest.address, amount: 1n })], m));
  return compileTransaction(msg) as never;
}

describe("remoteCosigner", () => {
  it("signs with the remote key's signature over the message bytes, next to the fee payer's own", async () => {
    const payer = await generateKeyPairSigner(); const admin = await generateKeyPairSigner(); const dest = await generateKeyPairSigner();
    let seen: Uint8Array | undefined;
    const remote = remoteCosigner(admin.address, async ({ messageBytes, wire }) => {
      seen = messageBytes; expect(typeof wire).toBe("string");
      const [sig] = await admin.signMessages([{ content: messageBytes, signatures: {} }]);
      return sig![admin.address]!;
    });
    // the admin as a second signer of an instruction: a zero-lamport self transfer only to carry the signer account
    const ix = getTransferSolInstruction({ source: remote as never, destination: dest.address, amount: 0n });
    const msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayerSigner(payer, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM" as never, lastValidBlockHeight: 10n }, m), (m) => appendTransactionMessageInstructions([ix], m));
    const signed = await signTransactionMessageWithSigners(msg);
    expect(Object.keys(signed.signatures).sort()).toEqual([payer.address, admin.address].sort());
    expect(signed.signatures[admin.address]).toBeTruthy();
    expect(seen).toEqual(new Uint8Array(compileTransaction(msg).messageBytes));
  });
  it("refuses a signature that is not 64 bytes", async () => {
    const a = address("FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM");
    const r = remoteCosigner(a, async () => new Uint8Array(3));
    await expect(r.signTransactions([await realTx()])).rejects.toThrow(/64-byte/);
  });
  it("httpCosigner reads the key from /config and posts the wire transaction to /cosign", async () => {
    const calls: string[] = [];
    const f = (async (u: string, init?: { body?: string }) => {
      calls.push(u);
      if (u.endsWith("/config")) return new Response(JSON.stringify({ admin: "FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM" }));
      expect(JSON.parse(init!.body!).transaction).toBeTruthy();
      return new Response(JSON.stringify({ signature: btoa(String.fromCharCode(...new Uint8Array(64).fill(5))) }));
    }) as unknown as typeof fetch;
    const s = await httpCosigner("https://cosign.example/", f);
    expect(s.address).toBe("FhVo3mqL8PW5pH5U2CN4XE33DokiyZnUwuGpH2hmHLuM");
    const out = await s.signTransactions([await realTx()]);
    expect(out[0]![s.address]!.length).toBe(64);
    expect(calls).toEqual(["https://cosign.example/config", "https://cosign.example/cosign"]);
  });
});
