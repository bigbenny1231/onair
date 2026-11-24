/**
 * The bonded feed key. An Ed25519 seed made on this machine and kept here only:
 *  - in the OS keychain (macOS Keychain, Windows Credential Manager, Secret Service on Linux) through
 *    @napi-rs/keyring when it works on this machine, or
 *  - in an encrypted file (scrypt + AES-256-GCM, passphrase from the streamer), mode 0600.
 *
 * The seed never leaves this module: callers get a {@link FeedKey} that can sign and show its public key.
 * It is never logged, serialized, sent to the relay or written in clear. The Lichess token lives in the
 * same vault.
 */
import { createCipheriv, createDecipheriv, randomBytes as nodeRandom, scryptSync } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { inspect } from "node:util";
import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesToHex, hexToBytes, toBase58 } from "./bytes.ts";

export interface FeedKey {
  readonly publicKey: Uint8Array;
  readonly publicKeyBase58: string;
  sign(message: Uint8Array): Uint8Array;
}

class SeedKey implements FeedKey {
  readonly #seed: Uint8Array;
  readonly publicKey: Uint8Array;
  readonly publicKeyBase58: string;
  constructor(seed: Uint8Array) {
    if (seed.length !== 32) throw new Error("feed key seed must be 32 bytes");
    this.#seed = Uint8Array.from(seed);
    this.publicKey = ed25519.getPublicKey(this.#seed);
    this.publicKeyBase58 = toBase58(this.publicKey);
  }
  sign(message: Uint8Array): Uint8Array {
    return ed25519.sign(message, this.#seed);
  }
  toJSON(): unknown {
    return { publicKey: this.publicKeyBase58 };
  }
  toString(): string {
    return `FeedKey(${this.publicKeyBase58})`;
  }
  [inspect.custom](): string {
    return this.toString();
  }
}

/** For tests and the vector writer only: a key from a known seed. */
export const keyFromSeed = (seed: Uint8Array): FeedKey => new SeedKey(seed);

/** Short fingerprint the streamer compares in Studio when pairing: the first and last 4 base58 characters. */
export function fingerprint(publicKeyBase58: string): string {
  return publicKeyBase58.slice(0, 4) + "-" + publicKeyBase58.slice(-4);
}

/* ---------------- vault ---------------- */

interface Secrets {
  v: 1;
  seed: string; // hex
  lichessToken?: string;
}

export interface KeychainLike {
  get(account: string): string | null;
  set(account: string, value: string): void;
  delete(account: string): void;
}

const SERVICE = "onair-bridge";
const ACCOUNT = "feed-vault";

/** Load the OS keychain through @napi-rs/keyring, or null when it is missing or unusable here. */
export async function systemKeychain(): Promise<KeychainLike | null> {
  try {
    const m = (await import("@napi-rs/keyring")) as { Entry: new (s: string, a: string) => { getPassword(): string | null; setPassword(p: string): void; deletePassword(): boolean } };
    const probe = new m.Entry(SERVICE, "probe");
    probe.setPassword("ok");
    probe.deletePassword();
    return {
      get: (a) => new m.Entry(SERVICE, a).getPassword() ?? null,
      set: (a, v) => new m.Entry(SERVICE, a).setPassword(v),
      delete: (a) => {
        new m.Entry(SERVICE, a).deletePassword();
      },
    };
  } catch {
    return null;
  }
}

export interface ScryptParams {
  N: number;
  r: number;
  p: number;
}
export const DEFAULT_SCRYPT: ScryptParams = { N: 1 << 17, r: 8, p: 1 };

interface VaultFile {
  v: 1;
  kdf: "scrypt";
  N: number;
  r: number;
  p: number;
  salt: string;
  iv: string;
  tag: string;
  ct: string;
  /** the public key, in clear, so `pubkey` works without the passphrase */
  publicKey: string;
}

function kdf(pass: string, salt: Buffer, s: ScryptParams): Buffer {
  return scryptSync(pass.normalize("NFKC"), salt, 32, { N: s.N, r: s.r, p: s.p, maxmem: 256 * s.N * s.r + 1024 * 1024 });
}

function seal(secrets: Secrets, pass: string, publicKey: string, s: ScryptParams): VaultFile {
  const salt = nodeRandom(16);
  const iv = nodeRandom(12);
  const key = kdf(pass, salt, s);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(`onair-bridge-vault-v1:${publicKey}`));
  const ct = Buffer.concat([c.update(JSON.stringify(secrets), "utf8"), c.final()]);
  key.fill(0);
  return { v: 1, kdf: "scrypt", N: s.N, r: s.r, p: s.p, salt: salt.toString("hex"), iv: iv.toString("hex"), tag: c.getAuthTag().toString("hex"), ct: ct.toString("hex"), publicKey };
}

function open(f: VaultFile, pass: string): Secrets {
  const key = kdf(pass, Buffer.from(f.salt, "hex"), f);
  try {
    const d = createDecipheriv("aes-256-gcm", key, Buffer.from(f.iv, "hex"));
    d.setAAD(Buffer.from(`onair-bridge-vault-v1:${f.publicKey}`));
    d.setAuthTag(Buffer.from(f.tag, "hex"));
    const pt = Buffer.concat([d.update(Buffer.from(f.ct, "hex")), d.final()]).toString("utf8");
    return JSON.parse(pt) as Secrets;
  } catch {
    throw new Error("wrong passphrase or damaged vault file");
  } finally {
    key.fill(0);
  }
}

function writePrivate(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export type Backend = "keychain" | "file";

export interface VaultOptions {
  dir: string;
  /** "auto" tries the OS keychain first, then the encrypted file. */
  store?: "auto" | "keychain" | "file";
  keychain?: KeychainLike | null;
  /** asked only when the encrypted file is used */
  passphrase?: () => Promise<string>;
  scrypt?: ScryptParams;
}

export class Vault {
  readonly key: FeedKey;
  readonly backend: Backend;
  #secrets: Secrets;
  #save: (s: Secrets) => void;

  private constructor(secrets: Secrets, backend: Backend, save: (s: Secrets) => void) {
    this.#secrets = secrets;
    this.key = new SeedKey(hexToBytes(secrets.seed));
    this.backend = backend;
    this.#save = save;
  }

  get lichessToken(): string | undefined {
    return this.#secrets.lichessToken;
  }
  setLichessToken(token: string | undefined): void {
    this.#secrets = { ...this.#secrets, lichessToken: token?.trim() || undefined };
    this.#save(this.#secrets);
  }
  toJSON(): unknown {
    return { backend: this.backend, publicKey: this.key.publicKeyBase58 };
  }
  [inspect.custom](): string {
    return `Vault(${this.backend}, ${this.key.publicKeyBase58})`;
  }

  static filePath(dir: string): string {
    return join(dir, "vault.json");
  }
  static pubPath(dir: string): string {
    return join(dir, "feed-key.pub");
  }

  /** Public key without unlocking anything, from feed-key.pub. */
  static readPublicKey(dir: string): string | null {
    const p = Vault.pubPath(dir);
    return existsSync(p) ? readFileSync(p, "utf8").trim() : null;
  }

  static exists(dir: string, keychain?: KeychainLike | null): boolean {
    return existsSync(Vault.filePath(dir)) || (!!keychain && keychain.get(ACCOUNT) !== null);
  }

  /** Open the vault, or create a new feed key when `create` is set and none exists. */
  static async open(o: VaultOptions & { create?: boolean }): Promise<Vault> {
    const store = o.store ?? "auto";
    const kc = store === "file" ? null : o.keychain === undefined ? await systemKeychain() : o.keychain;
    if (store === "keychain" && !kc) throw new Error("the OS keychain is not available on this machine; use --store file");
    const file = Vault.filePath(o.dir);
    const pubFile = Vault.pubPath(o.dir);

    // An existing key wins, wherever it is.
    if (kc) {
      const raw = kc.get(ACCOUNT);
      if (raw) {
        const s = JSON.parse(raw) as Secrets;
        const v = new Vault(s, "keychain", (n) => kc.set(ACCOUNT, JSON.stringify(n)));
        writePrivate(pubFile, v.key.publicKeyBase58 + "\n");
        return v;
      }
    }
    if (existsSync(file)) {
      if (!o.passphrase) throw new Error("the feed key is in an encrypted file: a passphrase is needed");
      const f = JSON.parse(readFileSync(file, "utf8")) as VaultFile;
      const pass = await o.passphrase();
      const s = open(f, pass);
      const params = { N: f.N, r: f.r, p: f.p };
      const v = new Vault(s, "file", (n) => writePrivate(file, JSON.stringify(seal(n, pass, f.publicKey, params), null, 1)));
      if (v.key.publicKeyBase58 !== f.publicKey) throw new Error("vault public key does not match its seed");
      return v;
    }
    if (!o.create) throw new Error("no feed key yet: run `onair-bridge keygen` first");

    const secrets: Secrets = { v: 1, seed: bytesToHex(nodeRandom(32)) };
    const pub = new SeedKey(hexToBytes(secrets.seed)).publicKeyBase58;
    if (kc && store !== "file") {
      kc.set(ACCOUNT, JSON.stringify(secrets));
      writePrivate(pubFile, pub + "\n");
      return new Vault(secrets, "keychain", (n) => kc.set(ACCOUNT, JSON.stringify(n)));
    }
    if (!o.passphrase) throw new Error("no OS keychain here: a passphrase is needed to encrypt the key file");
    const pass = await o.passphrase();
    if (pass.length < 8) throw new Error("use a passphrase of at least 8 characters");
    const params = o.scrypt ?? DEFAULT_SCRYPT;
    writePrivate(file, JSON.stringify(seal(secrets, pass, pub, params), null, 1));
    writePrivate(pubFile, pub + "\n");
    return new Vault(secrets, "file", (n) => writePrivate(file, JSON.stringify(seal(n, pass, pub, params), null, 1)));
  }
}
