/**
 * Show pack secrets (RT-E-11, P6-05). A pack's answers and salts used to live only in localStorage: lose it and the pack could never be revealed
 * (and a script on the page could read the answers). Now:
 *   - the pack has a random 32-byte seed; each question's salt is HKDF(seed, index), so the seed is the only secret besides the answers;
 *   - a master key comes from the creator's wallet: HKDF over its Ed25519 signature of the pack key message (deterministic, so signing again on
 *     another device gives the same key; the pack root in it is what the chain holds as the Commitment hash, so it can be found again). The message
 *     is domain separated (v3): it names the app (a stable app id, not the page's origin) and warns that it must never be signed for another site, because anyone holding the
 *     signature and the ciphertext reads the answers before the reveal. The ciphertext itself is served only to its owner's session (indexer GET).
 *     A wallet whose signatures are not deterministic (multi-party, some smart-contract wallets) cannot be used: the first save signs twice and refuses.
 *   - seed, answers and what was opened are sealed with AES-GCM under that key. The sealed blob is what localStorage keeps and what the
 *     indexer's backup store (PUT /v1/pack-backups/:commitment) holds: the service only ever sees ciphertext.
 */
/** The first version's message (packs sealed before the domain separation open with it; nothing new is sealed with it). */
export const PACK_KEY_MESSAGE = "Onair pack key v1:";
/** The text of the v2 message, one line per fact; `origin` is the page's own origin (packs sealed with it open only where it can be reproduced: see the v3 note). */
export const PACK_KEY_HEADER_V2 = "Onair pack key v2";
/**
 * v3 (what new packs are sealed with): the same domain separation and warning, but the app line is a STABLE app id (VITE_PACK_APP_ID, default "onair"),
 * not the page's origin. v2 tied the key to one origin, so a pack sealed on a preview or localhost URL could not be opened on the production domain
 * (or www vs apex), and the answers exist nowhere else. The origin line never added protection (a phishing page can print the real origin in the text it
 * asks you to sign); the warning text and the pack root in the message are what separate it from a login challenge. Keep the app id fixed after launch.
 */
export const PACK_KEY_HEADER_V3 = "Onair pack key v3";
export const PACK_APP_ID = "onair";
/** First byte of a v3 sealed blob (a marker, so opening one never needs a trial of the older keys; a 1-in-256 older blob that starts with it just falls back). */
export const SEALED_V3 = 3;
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
/** The v3 pack key message (stable app id): what a new pack is sealed with. */
export const packKeyMessageV3 = (rootHex: string, appId: string = PACK_APP_ID) =>
  te([PACK_KEY_HEADER_V3, "This only unlocks the answers of your own question pack. It sends nothing and costs nothing.", "Never sign it for another site: with this signature anyone can read your answers before you reveal them.", `app: ${appId}`, `pack: ${rootHex}`].join("\n"));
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

/** base64(iv | ciphertext) of the JSON of `v`; with `versioned` a SEALED_V3 marker byte comes first. */
export async function seal(key: CryptoKey, v: unknown, versioned = false): Promise<string> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv }, key, te(JSON.stringify(v))));
  const lead = versioned ? 1 : 0;
  const out = new Uint8Array(lead + iv.length + ct.length); if (versioned) out[0] = SEALED_V3; out.set(iv, lead); out.set(ct, lead + iv.length);
  return b64(out);
}
/** True when the blob starts with the v3 marker. */
export function isSealedV3(sealed: string): boolean {
  try { const raw = unb64(sealed); return raw.length >= 14 && raw[0] === SEALED_V3; } catch { return false; }
}
/** Throws when the key is not the one that sealed it (AES-GCM refuses a wrong key or a changed byte). `versioned` skips the v3 marker byte. */
export async function unseal<T>(key: CryptoKey, sealed: string, versioned = false): Promise<T> {
  const full = unb64(sealed);
  const raw = versioned ? full.subarray(1) : full;
  if (raw.length < 13) throw new Error("This backup is damaged");
  try {
    const pt = await subtle().decrypt({ name: "AES-GCM", iv: raw.subarray(0, 12) }, key, raw.subarray(12));
    return JSON.parse(new TextDecoder().decode(pt)) as T;
  } catch { throw new Error("This backup could not be opened with this wallet"); }
}
export const sha256Hex = async (b: Uint8Array) => hexOf(new Uint8Array(await subtle().digest("SHA-256", b as BufferSource)));
export { b64 as toBase64, unb64 as fromBase64, hexOf as toHexString };
