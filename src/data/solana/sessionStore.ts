/**
 * Remembering the session key so its funds are never stranded by a reload, a closed tab or a disconnect.
 *
 * A session key holds up to SESSION_KEY_LAMPORTS (the fees and Position rent of the user's quick calls) and has a SessionToken
 * PDA on chain. If the page forgets the key, nobody can sweep those lamports or revoke the token before it expires. Two ways to remember:
 *
 *  1. Derived (preferred, when the wallet can sign messages): the key IS the ed25519 seed sha256(signature of a fixed message
 *     naming the owner). Ed25519 signatures are deterministic (RFC 8032), so the same wallet re-derives the same key on demand and
 *     the secret is never written anywhere: storage keeps only a public hint (owner, key address, expiry). Reading the hint
 *     without the wallet yields nothing spendable. Re-deriving costs one signMessage prompt, asked only when a hint exists.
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

/** The fixed message whose signature is the session key's seed. It names the owner so it cannot be replayed for another wallet. */
export const sessionMessage = (owner: string) => new TextEncoder().encode(`Onair quick-call key\nowner: ${owner}\nSigning this lets this page re-create your short-lived quick-call key after a reload. It moves no funds. Never sign it anywhere else.`);

/** The 32-byte ed25519 seed for the derived session key. */
export async function seedFromSignature(signature: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", signature as BufferSource));
}
