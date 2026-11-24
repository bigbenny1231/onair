/**
 * Remembering the session key so its funds are never stranded by a reload, a closed tab or a disconnect.
 *
 * A session key holds up to SESSION_KEY_LAMPORTS (the fees and Position rent of the user's quick calls) and has a SessionToken
 * PDA on chain. If the page forgets the key, nobody can sweep those lamports or revoke the token before it expires. Two ways to remember:
 *
 *  1. Derived (preferred, when the wallet can sign messages and this origin can keep a salt): the key IS the ed25519 seed
 *     sha256(signature of a message naming Onair, this site, the owner and this device's random salt || salt). Ed25519 signatures are
 *     deterministic (RFC 8032), so the same wallet re-derives the same key on demand on this device, and the secret is never written
 *     anywhere: storage keeps only a public hint (owner, key address, expiry) and the salt, which is useless without the wallet's
 *     signature. Another site cannot reproduce the key (no salt), and another device derives its own key. Re-deriving costs one
 *     signMessage prompt, asked only when a hint exists.
 *  2. Fallback (wallets without signMessage): a random key whose 32 secret bytes sit in sessionStorage (this tab only) beside the hint.
 *     It survives a reload but not a closed tab; the key is capped (spend cap, expiry <= 7 days, 0.08 SOL of fees) and the UI's
 *     Withdraw still ends it. This is the weaker path and only used when the wallet cannot sign messages.
 *
 * On the next connect (see recoverSession in sdkPort) a stored hint is either resumed (token live) or swept to the owner.
 * Every storage access is wrapped: private windows and blocked storage make the hint simply absent.
 */
const PREFIX = "onair.session.";

export interface SessionHint { owner: string; signer: string; expiresAt: number; cap: string; derived: boolean }

const ls = (): Storage | undefined => { try { return typeof localStorage === "undefined" ? undefined : localStorage; } catch { return undefined; } };
const ss = (): Storage | undefined => { try { return typeof sessionStorage === "undefined" ? undefined : sessionStorage; } catch { return undefined; } };

export function saveHint(h: SessionHint, secret?: Uint8Array) {
  try { ls()?.setItem(PREFIX + h.owner, JSON.stringify(h)); } catch { /* storage blocked */ }
  try {
    if (!h.derived && secret) ss()?.setItem(PREFIX + "secret." + h.owner, Array.from(secret, (x) => x.toString(16).padStart(2, "0")).join(""));
  } catch { /* storage blocked */ }
}
export function loadHint(owner: string): SessionHint | undefined {
  try {
    const raw = ls()?.getItem(PREFIX + owner); if (!raw) return undefined;
    const h = JSON.parse(raw) as SessionHint;
    return h && h.owner === owner && typeof h.signer === "string" && typeof h.expiresAt === "number" ? h : undefined;
  } catch { return undefined; }
}
export function loadSecret(owner: string): Uint8Array | undefined {
  try {
    const hex = ss()?.getItem(PREFIX + "secret." + owner); if (!hex || hex.length !== 64) return undefined;
    return Uint8Array.from(hex.match(/../g)!.map((b) => parseInt(b, 16)));
  } catch { return undefined; }
}
export function clearHint(owner: string) {
  try { ls()?.removeItem(PREFIX + owner); } catch { /* storage blocked */ }
  try { ss()?.removeItem(PREFIX + "secret." + owner); } catch { /* storage blocked */ }
}

/** This page's origin: the wallet shows it beside the request, and it is part of the signed text. */
export const pageOrigin = (): string => { try { return typeof location !== "undefined" && location.origin && location.origin !== "null" ? location.origin : "unknown origin"; } catch { return "unknown origin"; } };

/**
 * A random per-device salt kept in THIS origin's storage (RT-E-1). The key seed is sha256(signature || salt), so a signature obtained by
 * another site for the same public text is useless: nobody else has the salt. The salt is also inside the signed text, so the wallet
 * signs a different message on every device and a replayed signature from another page can never match. Without writable storage there is
 * no salt, and the session key is random (held for this tab only) instead of derived.
 */
const saltKey = (owner: string) => PREFIX + "salt." + owner;
export function loadSalt(owner: string): string | undefined {
  try { const v = ls()?.getItem(saltKey(owner)); return v && /^[0-9a-f]{64}$/.test(v) ? v : undefined; } catch { return undefined; }
}
export function ensureSalt(owner: string): string | undefined {
  const have = loadSalt(owner); if (have) return have;
  try {
    const st = ls(); if (!st) return undefined;
    const salt = Array.from(crypto.getRandomValues(new Uint8Array(32)), (x) => x.toString(16).padStart(2, "0")).join("");
    st.setItem(saltKey(owner), salt);
    return loadSalt(owner); // read back: a blocked or full store must not give a salt that was never kept
  } catch { return undefined; }
}

/**
 * The message the wallet signs to derive the quick-call key. It names Onair, this site, the owner and the purpose, and carries this
 * device's salt, so the wallet popup is recognisably Onair's and the signature is only useful to this origin on this device.
 */
export const sessionMessage = (owner: string, salt: string, origin: string = pageOrigin()) =>
  new TextEncoder().encode(`Onair quick-call key\nsite: ${origin}\nowner: ${owner}\ndevice: ${salt}\nSigning this lets the Onair page above re-create your short-lived quick-call key after a reload. It moves no funds and approves no trade. Only sign it if the site above is Onair.`);

/** The 32-byte ed25519 seed for the derived session key: sha256(signature || salt). */
export async function seedFromSignature(signature: Uint8Array, salt: string): Promise<Uint8Array> {
  const s = new TextEncoder().encode(salt);
  const buf = new Uint8Array(signature.length + s.length); buf.set(signature); buf.set(s, signature.length);
  return new Uint8Array(await crypto.subtle.digest("SHA-256", buf as BufferSource));
}
