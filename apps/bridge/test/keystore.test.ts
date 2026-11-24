import { readFileSync, statSync } from "node:fs";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesToHex } from "../src/bytes.ts";
import { fingerprint, Vault, type KeychainLike } from "../src/keystore.ts";
import { MemoryLog, redact } from "../src/log.ts";
import { tmp } from "./helpers.ts";

const FAST = { N: 1 << 10, r: 8, p: 1 };
const pass = (p: string) => async () => p;

class MemKeychain implements KeychainLike {
  m = new Map<string, string>();
  get(a: string) {
    return this.m.get(a) ?? null;
  }
  set(a: string, v: string) {
    this.m.set(a, v);
  }
  delete(a: string) {
    this.m.delete(a);
  }
}

describe("feed key vault", () => {
  it("creates an encrypted file key, reopens it with the passphrase and refuses a wrong one", async () => {
    const dir = tmp();
    const v = await Vault.open({ dir, store: "file", create: true, passphrase: pass("correct horse 9"), scrypt: FAST });
    expect(v.backend).toBe("file");
    const raw = readFileSync(Vault.filePath(dir), "utf8");
    expect(statSync(Vault.filePath(dir)).mode & 0o777).toBe(0o600);
    expect(Vault.readPublicKey(dir)).toBe(v.key.publicKeyBase58);
    expect(raw).toContain(v.key.publicKeyBase58);
    // the signature verifies with the public key the file shows
    const msg = new TextEncoder().encode("hello");
    expect(ed25519.verify(v.key.sign(msg), msg, v.key.publicKey)).toBe(true);
    const again = await Vault.open({ dir, store: "file", passphrase: pass("correct horse 9") });
    expect(again.key.publicKeyBase58).toBe(v.key.publicKeyBase58);
    await expect(Vault.open({ dir, store: "file", passphrase: pass("wrong passphrase") })).rejects.toThrow(/wrong passphrase/);
    await expect(Vault.open({ dir: tmp(), store: "file", passphrase: pass("x") })).rejects.toThrow(/keygen/);
    await expect(Vault.open({ dir: tmp(), store: "file", create: true, passphrase: pass("short"), scrypt: FAST })).rejects.toThrow(/8 characters/);
  });

  it("never exposes the seed: not in the file, JSON, inspect or string forms", async () => {
    const dir = tmp();
    const v = await Vault.open({ dir, store: "file", create: true, passphrase: pass("correct horse 9"), scrypt: FAST });
    v.setLichessToken("lip_abcdefghijklmnop");
    const shown = [JSON.stringify(v), JSON.stringify(v.key), inspect(v), inspect(v.key), String(v.key), JSON.stringify(Object.entries(v.key))].join(" ");
    expect(shown).not.toMatch(/seed/);
    expect(shown).not.toContain("lip_");
    const file = readFileSync(Vault.filePath(dir), "utf8");
    expect(file).not.toContain("lip_");
    expect(Object.keys(v.key)).toEqual(["publicKey", "publicKeyBase58"]);
    // token survives a reopen
    const again = await Vault.open({ dir, store: "file", passphrase: pass("correct horse 9") });
    expect(again.lichessToken).toBe("lip_abcdefghijklmnop");
  });

  it("uses the OS keychain when it works and prefers an existing key wherever it is", async () => {
    const dir = tmp();
    const kc = new MemKeychain();
    const v = await Vault.open({ dir, store: "auto", keychain: kc, create: true });
    expect(v.backend).toBe("keychain");
    expect(kc.m.size).toBe(1);
    const stored = [...kc.m.values()][0]!;
    expect(stored).not.toContain(v.key.publicKeyBase58); // only the seed and token, no extras needed
    const again = await Vault.open({ dir, store: "auto", keychain: kc });
    expect(again.key.publicKeyBase58).toBe(v.key.publicKeyBase58);
    await expect(Vault.open({ dir: tmp(), store: "keychain", keychain: null })).rejects.toThrow(/keychain is not available/);
    // falls back to the file when no keychain exists
    const f = await Vault.open({ dir: tmp(), store: "auto", keychain: null, create: true, passphrase: pass("correct horse 9"), scrypt: FAST });
    expect(f.backend).toBe("file");
  });

  it("fingerprint is short and stable", () => {
    expect(fingerprint("BHsa8ZU3fxfjnsHz397TKePqT1Y2xszHWLPtVvQDWJPV")).toBe("BHsa-WJPV");
  });
});

describe("log redaction", () => {
  it("removes Lichess tokens, bearer headers and secret-looking fields", () => {
    expect(redact("token lip_AbCdEf123456 used")).toBe("token [redacted] used");
    expect(redact("Authorization: Bearer abc.def")).toBe("Authorization: Bearer [redacted]");
    expect(redact('{"passphrase":"hunter22","x":1}')).toBe('{"passphrase":[redacted],"x":1}');
    const m = new MemoryLog(2);
    m.log("a lip_1234567890ab");
    m.log("b");
    m.log("c");
    expect(m.lines).toEqual(["b", "c"]);
    expect(bytesToHex(new Uint8Array([1]))).toBe("01");
  });
});
