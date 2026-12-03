/**
 * Wallets for the Solana data layer.
 *  - Wallet Standard: Phantom, Solflare, Backpack and any wallet that registers standard:connect and
 *    solana:signTransaction. Its signTransaction feature becomes a @solana/kit TransactionModifyingSigner,
 *    so the SDK's send() signs through the extension.
 *  - Play burner (devnet / localnet only): a key funded by faucet / airdrop for fees that plays with free points from claim_daily.
 *    Its 32-byte seed is kept in this browser's localStorage (devnet / localnet Play only, never mainnet, never a Wallet Standard
 *    wallet) so a reload keeps the points and positions. It holds play points and devnet SOL only; clearing site data drops it.
 *  - Session keys: after one approval (create_session, which also funds the key's fees), place_call,
 *    join_ride and cash_out are signed by an in-memory session key up to a spend cap and an expiry.
 */
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";
import { StandardConnect, type StandardConnectFeature } from "@wallet-standard/features";
import { SolanaSignTransaction, type SolanaSignTransactionFeature } from "@solana/wallet-standard-features";
import { address, createKeyPairSignerFromPrivateKeyBytes, signBytes, getTransactionDecoder, getTransactionEncoder, type Address, type KeyPairSigner, type Transaction, type TransactionModifyingSigner, type TransactionSigner } from "@solana/kit";
import type { SolanaConfig } from "./config";

export const PREFERRED_WALLETS = ["Phantom", "Solflare", "Backpack"];
type Chain = `solana:${string}`;
export const chainOf = (c: SolanaConfig["cluster"]): Chain => (c === "mainnet" ? "solana:mainnet" : c === "devnet" ? "solana:devnet" : "solana:localnet");

const hasFeatures = (w: Wallet) => StandardConnect in w.features && SolanaSignTransaction in w.features;

/** Solana wallets that registered through Wallet Standard, preferred ones first. */
export function standardWallets(list: readonly Wallet[] = getWallets().get()): Wallet[] {
  const rank = (w: Wallet) => { const i = PREFERRED_WALLETS.indexOf(w.name); return i < 0 ? 99 : i; };
  return list.filter(hasFeatures).sort((a, b) => rank(a) - rank(b));
}

/** Kit signer over a Wallet Standard account: the wallet signs (and may modify) the wire transaction. */
export function walletStandardSigner(wallet: Wallet, account: WalletAccount, chain: Chain): TransactionModifyingSigner {
  const feature = (wallet.features as unknown as SolanaSignTransactionFeature)[SolanaSignTransaction];
  const enc = getTransactionEncoder(); const dec = getTransactionDecoder();
  const signer: TransactionModifyingSigner = {
    address: address(account.address),
    modifyAndSignTransactions: (async (txs: readonly Transaction[]) => {
      const out = await feature.signTransaction(...txs.map((t) => ({ account, chain, transaction: new Uint8Array(enc.encode(t)) })));
      // Keep the lifetime the SDK set; take the wallet's bytes and signatures.
      return out.map((o, i) => ({ ...txs[i], ...dec.decode(o.signedTransaction) }));
    }) as unknown as TransactionModifyingSigner["modifyAndSignTransactions"],
  };
  return signer;
}

const BURNER_KEY = "onair.play.burner.v1.";
const store = (): Storage | undefined => { try { return typeof localStorage === "undefined" ? undefined : localStorage; } catch { return undefined; } };
const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
/** The stored Play burner for this cluster, else a new one that is stored (storage blocked: a session-only key, as before). Devnet / localnet only. */
export async function playBurner(cluster: SolanaConfig["cluster"], persist = true): Promise<KeyPairSigner> {
  // Only Play on devnet / localnet keeps its key; in any other mode the key lives for this page alone.
  const ls = cluster === "mainnet" || !persist ? undefined : store();
  try {
    const hex = ls?.getItem(BURNER_KEY + cluster);
    if (hex && /^[0-9a-f]{64}$/.test(hex)) return await createKeyPairSignerFromPrivateKeyBytes(Uint8Array.from(hex.match(/../g)!.map((b) => parseInt(b, 16))));
  } catch { /* unreadable: make a new one */ }
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const signer = await createKeyPairSignerFromPrivateKeyBytes(seed);
  try { ls?.setItem(BURNER_KEY + cluster, toHex(seed)); } catch { /* storage blocked: this tab only */ }
  return signer;
}
/** Forget the stored Play burner (a fresh one on the next connect). */
export function forgetPlayBurner(cluster: SolanaConfig["cluster"]) { try { store()?.removeItem(BURNER_KEY + cluster); } catch { /* storage blocked */ } }

export interface Session { key: KeyPairSigner; expiresAt: number; cap: bigint; spent: bigint }

export class WalletManager {
  signer?: TransactionSigner;
  kind?: "standard" | "burner";
  name?: string;
  session?: Session;
  /** The Wallet Standard wallet and account behind `signer` (for solana:signMessage). */
  private std?: { wallet: Wallet; account: WalletAccount };
  private subs = new Set<() => void>();
  constructor(readonly cfg: SolanaConfig, private readonly listWallets: () => readonly Wallet[] = () => getWallets().get()) {}

  /** Whether a new Play burner may be kept in storage (the app says yes only in Play mode). */
  persistBurner: () => boolean = () => true;
  hasStandardWallet(): boolean { return standardWallets(this.listWallets()).length > 0; }
  get owner(): Address | undefined { return this.signer?.address; }
  on(cb: () => void) { this.subs.add(cb); return () => { this.subs.delete(cb); }; }
  private emit() { this.subs.forEach((cb) => cb()); }

  /** Connect the first preferred Wallet Standard wallet; with none, a Play burner off mainnet. */
  async connect(prefer?: string): Promise<Address> {
    if (this.signer) return this.signer.address;
    const ws = standardWallets(this.listWallets());
    const w = (prefer && ws.find((x) => x.name === prefer)) || ws[0];
    if (w) {
      const { accounts } = await (w.features as unknown as StandardConnectFeature)[StandardConnect].connect();
      const account = accounts[0];
      if (!account) throw new Error(`${w.name} did not share an account`);
      this.signer = walletStandardSigner(w, account, chainOf(this.cfg.cluster));
      this.kind = "standard"; this.name = w.name; this.std = { wallet: w, account };
    } else {
      if (this.cfg.cluster === "mainnet") throw new Error("No Solana wallet found. Install Phantom, Solflare or Backpack.");
      this.signer = await playBurner(this.cfg.cluster, this.persistBurner());
      this.kind = "burner"; this.name = "Play burner"; this.std = undefined;
    }
    this.session = undefined;
    this.emit();
    return this.signer.address;
  }

  /**
   * Sign a UTF-8 message (not a transaction) with the connected key: Studio requests to the proof worker and
   * the screening service prove they come from the creator this way. Burners sign locally; Wallet Standard
   * wallets through solana:signMessage.
   */
  async signMessage(message: Uint8Array): Promise<Uint8Array> {
    const s = this.signer as (TransactionSigner & { keyPair?: CryptoKeyPair }) | undefined;
    if (!s) throw new Error("Connect a wallet first");
    if (s.keyPair) return new Uint8Array(await signBytes(s.keyPair.privateKey, message));
    const f = this.std && (this.std.wallet.features as Record<string, { signMessage?: (...i: { account: WalletAccount; message: Uint8Array }[]) => Promise<{ signature: Uint8Array }[]> }>)["solana:signMessage"];
    if (!f?.signMessage || !this.std) throw new Error(`${this.name ?? "This wallet"} cannot sign messages`);
    const [out] = await f.signMessage({ account: this.std.account, message });
    if (!out) throw new Error("The wallet did not sign");
    return out.signature;
  }

  /** Set by the port: revokes the session key and sweeps its lamports back to the owner while the wallet is still connected (P6-19). */
  beforeDisconnect?: () => Promise<void>;
  /**
   * Drop the wallet. A live session key is revoked first (the owner's signature is still available then); if that cannot be done the
   * stored hint stays, so the next connect sweeps the key (recoverSession) and the disconnect still happens.
   */
  async disconnect(): Promise<void> {
    const s = this.session;
    if (s && this.beforeDisconnect) await this.beforeDisconnect().catch(() => undefined);
    this.std = undefined; this.signer = undefined; this.kind = undefined; this.name = undefined; this.session = undefined; this.emit(); }

  /** True when this wallet can sign an arbitrary message (burners always can; Wallet Standard wallets through solana:signMessage). */
  get canSignMessage(): boolean {
    const s = this.signer as (TransactionSigner & { keyPair?: CryptoKeyPair }) | undefined;
    if (!s) return false;
    if (s.keyPair) return true;
    const f = this.std && (this.std.wallet.features as Record<string, unknown>)["solana:signMessage"];
    return !!f;
  }

  /** Sessions only make sense for an extension wallet (a burner already signs locally). */
  get wantsSession() { return this.cfg.sessionKeys && this.kind === "standard"; }
  liveSession(nowSecs: number, amount: bigint): Session | undefined {
    const s = this.session;
    return s && nowSecs < s.expiresAt - 30 && s.spent + amount <= s.cap ? s : undefined;
  }
}
