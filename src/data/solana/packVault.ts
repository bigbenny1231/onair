/**
 * Show pack secrets (RT-E-11, P6-05). A pack's answers and salts used to live only in localStorage: lose it and the pack could never be revealed
 * (and a script on the page could read the answers). Now:
 *   - the pack has a random 32-byte seed; each question's salt is HKDF(seed, index), so the seed is the only secret besides the answers;
 *   - a master key comes from the creator's wallet: HKDF over its Ed25519 signature of the pack key message (deterministic, so signing again on
 *     another device gives the same key; the pack root in it is what the chain holds as the Commitment hash, so it can be found again). The message
 *     is domain separated (v2): it names the app and its origin and warns that it must never be signed for another site, because anyone holding the
 *     signature and the ciphertext reads the answers before the reveal. The ciphertext itself is served only to its owner's session (indexer GET).
 *     A wallet whose signatures are not deterministic (multi-party, some smart-contract wallets) cannot be used: the first save signs twice and refuses.
 *   - seed, answers and what was opened are sealed with AES-GCM under that key. The sealed blob is what localStorage keeps and what the
 *     indexer's backup store (PUT /v1/pack-backups/:commitment) holds: the service only ever sees ciphertext.
 */
/** The first version's message (packs sealed before the domain separation open with it; nothing new is sealed with it). */
export const PACK_KEY_MESSAGE = "Onair pack key v1:";
/** The text of the v2 message, one line per fact; `origin` is the page's own origin. */
export const PACK_KEY_HEADER_V2 = "Onair pack key v2";
export const PACK_BACKUP_DOMAIN = "onair-pack-backup-v1";
const enc = new TextEncoder();
const te = (s: string) => enc.encode(s);
const subtle = () => globalThis.crypto.subtle;
const hexOf = (b: ArrayLike<number>) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const b64 = (b: Uint8Array) => { let s = ""; for (const x of b) s += String.fromCharCode(x); return btoa(s); };
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

const originOf = () => String((globalThis as { location?: { origin?: string } }).location?.origin ?? "onair");
/**
 * The v2 pack key message. A signature of anything else (a login challenge, another app's text) cannot be turned into this key, and the wallet shows
 * a human reading what it is for and that it must not be signed for another site.
 */
export const packKeyMessage = (rootHex: string, origin: string = originOf()) =>
  te([PACK_KEY_HEADER_V2, "This only unlocks the answers of your own question pack on this device. It sends nothing and costs nothing.", "Never sign it for another site: with this signature anyone can read your answers before you reveal them.", `app: ${origin}`, `pack: ${rootHex}`].join("\n"));
/** The v1 message (see PACK_KEY_MESSAGE): only to open a pack that was sealed before v2. */
export const legacyPackKeyMessage = (rootHex: string) => te(`${PACK_KEY_MESSAGE}${rootHex}`);

async function hkdf(ikm: Uint8Array, info: string, bits: number): Promise<Uint8Array> {
  const key = await subtle().importKey("raw", ikm as BufferSource, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await subtle().deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: te(info) }, key, bits));
}

/** Question i's salt: HKDF-SHA256(seed, info "onair-pack-salt-v1:<i>"), 32 bytes. */
export const deriveSalt = (seed: Uint8Array, i: number) => hkdf(seed, `onair-pack-salt-v1:${i}`, 256);

/** The AES-GCM key a wallet's signature of the pack key message gives. */
export async function masterKey(signature: Uint8Array): Promise<CryptoKey> {
  const raw = await hkdf(signature, "onair-pack-master-v1", 256);
  return subtle().importKey("raw", raw as BufferSource, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** base64(iv | ciphertext) of the JSON of `v`. */
export async function seal(key: CryptoKey, v: unknown): Promise<string> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv }, key, te(JSON.stringify(v))));
  const out = new Uint8Array(iv.length + ct.length); out.set(iv); out.set(ct, iv.length);
  return b64(out);
}
/** Throws when the key is not the one that sealed it (AES-GCM refuses a wrong key or a changed byte). */
export async function unseal<T>(key: CryptoKey, sealed: string): Promise<T> {
  const raw = unb64(sealed);
  if (raw.length < 13) throw new Error("This backup is damaged");
  try {
    const pt = await subtle().decrypt({ name: "AES-GCM", iv: raw.subarray(0, 12) }, key, raw.subarray(12));
    return JSON.parse(new TextDecoder().decode(pt)) as T;
  } catch { throw new Error("This backup could not be opened with this wallet"); }
}
export const sha256Hex = async (b: Uint8Array) => hexOf(new Uint8Array(await subtle().digest("SHA-256", b as BufferSource)));
export { b64 as toBase64, unb64 as fromBase64, hexOf as toHexString };
