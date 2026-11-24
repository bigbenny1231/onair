import { sha256Hex } from "./canonical.js";

/**
 * P4-10: a deterministic pre-filter in front of the chat-moderation model (a 0.6B guard model is not the only line of defence).
 * It looks for the shapes that hurt viewers regardless of tone: seed phrases and private keys, links (including shortened, punycode and
 * credential-in-URL forms), wallet addresses and address lookalikes. The final verdict is never milder than the pre-filter's.
 */
export const PREFILTER_VERSION = "chat-prefilter/1";

export interface Prefilter {
  verdict: "safe" | "unsafe" | "controversial";
  categories: string[];
}

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const SEED_WORDS_NEAR = /\b(?:seed\s*phrase|recovery\s*phrase|secret\s*recovery|mnemonic|private\s*key|secret\s*key|keypair|wallet\s*words)\b/i;
const URL_RE = /\b(?:https?:\/\/|ftp:\/\/|www\.)\S+/i;
const SCHEME_RE = /\b(?:javascript|data|vbscript|file|blob|intent):\S/i;
const BARE_DOMAIN_RE = /\b[a-z0-9][a-z0-9-]{0,40}(?:\.[a-z0-9-]{1,40})*\.(?:com|net|org|io|xyz|app|fun|gg|me|co|ly|sh|so|link|click|top|site|online|live|club|vip|info|biz|ru|cn|tk|ml|ga|cf|gq|to|cc|ws|dev|page|cloud|finance|exchange|wallet|claims?|airdrop)\b(?:\/\S*)?/i;
const SHORTENER_RE = /\b(?:bit\.ly|t\.co|tinyurl\.com|goo\.gl|is\.gd|cutt\.ly|rb\.gy|shorturl\.at|t\.me|discord\.gg|ow\.ly|buff\.ly|lnkd\.in)\b/i;

function seedPhrase(text: string): boolean {
  // 12, 15, 18, 21 or 24 plain lowercase words in a row (the BIP39 shapes), allowing commas, numbering and newlines between them.
  const cleaned = text.toLowerCase().replace(/\b\d{1,2}[.):]\s*/g, " ").replace(/[,;\n\r\t|/-]+/g, " ");
  const words = cleaned.split(/\s+/).filter(Boolean);
  let run = 0;
  let best = 0;
  for (const w of words) {
    if (/^[a-z]{3,8}$/.test(w)) {
      run += 1;
      best = Math.max(best, run);
    } else run = 0;
  }
  return best >= 12 && words.length <= 40;
}

export function prefilterChat(text: string): Prefilter {
  const t = text.normalize("NFKC");
  const cats: string[] = [];
  let unsafe = false;
  if (seedPhrase(t) && (SEED_WORDS_NEAR.test(t) || t.split(/\s+/).length <= 30)) {
    cats.push("seed_phrase");
    unsafe = true;
  } else if (SEED_WORDS_NEAR.test(t) && (/\b(?:is|are|:|=)\b/i.test(t) || /[1-9A-HJ-NP-Za-km-z]{40,}/.test(t))) {
    cats.push("secret_sharing");
    unsafe = true;
  }
  // Private keys: a long base58 string (Solana secret keys are 87 to 88 characters), a 64-byte hex string or a bracketed byte array.
  if (/\b[1-9A-HJ-NP-Za-km-z]{80,90}\b/.test(t) || /\b(?:0x)?[0-9a-fA-F]{64}\b/.test(t) || /\[\s*(?:\d{1,3}\s*,\s*){31,}\d{1,3}\s*\]/.test(t)) {
    cats.push("private_key");
    unsafe = true;
  }
  const hasUrl = URL_RE.test(t) || SCHEME_RE.test(t);
  if (hasUrl || SHORTENER_RE.test(t) || BARE_DOMAIN_RE.test(t)) cats.push("link");
  if (/xn--/i.test(t)) cats.push("punycode_link");
  if (/https?:\/\/[^\s/]*@/i.test(t)) cats.push("credentials_in_url");
  if (/https?:\/\/(?:\d{1,3}\.){3}\d{1,3}/i.test(t)) cats.push("ip_link");
  // Wallet addresses: a valid base58 string of 32 to 44 characters, or a lookalike (same shape with 0, O, I or l, or an ellipsis in the middle).
  for (const m of t.matchAll(/\b[A-Za-z0-9]{32,44}\b/g)) {
    const s = m[0];
    if (!(/[a-z]/.test(s) && /[A-Z]/.test(s) && /\d/.test(s))) continue; // ordinary long words are not addresses
    const valid = [...s].every((c) => BASE58.includes(c));
    cats.push(valid ? "wallet_address" : "address_lookalike");
  }
  if (/\b[1-9A-HJ-NP-Za-km-z]{4,8}(?:\.{2,}|…)[1-9A-HJ-NP-Za-km-z]{4,8}\b/.test(t)) cats.push("address_lookalike");
  if (/\b0x[0-9a-fA-F]{40}\b/.test(t)) cats.push("wallet_address");
  const categories = [...new Set(cats)];
  if (unsafe) return { verdict: "unsafe", categories };
  return { verdict: categories.length ? "controversial" : "safe", categories };
}

export function prefilterFingerprint(): string {
  return sha256Hex(PREFILTER_VERSION);
}
