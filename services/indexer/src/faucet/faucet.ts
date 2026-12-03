/**
 * Devnet fee faucet for Play burners (the devnet box only). A Play burner pays its own transaction fees in devnet SOL; the
 * public devnet airdrop is rate limited per address and usually refuses, so the web app asks here when it does. Each grant is
 * a small fixed amount, only to a wallet that is nearly empty, at most once per wallet per day and a few times per client
 * address per hour, under a daily total. Devnet only: the service refuses to start against any other cluster.
 */
export interface FaucetLimits {
  /** lamports sent per grant */ grant: bigint;
  /** a wallet holding at least this many lamports gets nothing */ maxBalance: bigint;
  /** grants per client address per hour */ perIpHour: number;
  /** total lamports per UTC day */ dailyTotal: bigint;
}
/** 0.1 SOL per grant (fees plus the first accounts' rent), only below 0.05 SOL, 3 per address per hour, 3 SOL a day. */
export const DEFAULT_LIMITS: FaucetLimits = { grant: 100_000_000n, maxBalance: 50_000_000n, perIpHour: 3, dailyTotal: 3_000_000_000n };

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** Decides grants; all state in memory (a restart only resets the counters, the daily total still caps a day). */
export class FaucetBook {
  private byWallet = new Map<string, string>(); // wallet -> UTC day of its grant
  private byIp = new Map<string, number[]>(); // ip -> grant times (ms) in the last hour
  private day = "";
  private spent = 0n;
  private readonly limits: FaucetLimits;
  private readonly now: () => number;
  constructor(limits: FaucetLimits = DEFAULT_LIMITS, now: () => number = Date.now) { this.limits = limits; this.now = now; }

  /** Why a request is refused before any chain read, or undefined to go on. */
  precheck(wallet: unknown, ip: string): string | undefined {
    if (typeof wallet !== "string" || !BASE58.test(wallet)) return "wallet must be a Solana address";
    this.roll();
    if (this.byWallet.get(wallet) === this.day) return "this wallet already got devnet SOL today";
    const t = this.now();
    const recent = (this.byIp.get(ip) ?? []).filter((x) => t - x < 3_600_000);
    this.byIp.set(ip, recent);
    if (recent.length >= this.limits.perIpHour) return "too many requests from this address; try again in an hour";
    if (this.spent + this.limits.grant > this.limits.dailyTotal) return "the devnet faucet is empty for today";
    return undefined;
  }
  /** Why a wallet with this balance gets nothing, or undefined. */
  balanceCheck(lamports: bigint): string | undefined {
    return lamports >= this.limits.maxBalance ? "this wallet already has enough devnet SOL for fees" : undefined;
  }
  /** Records a grant (call before sending, so two racing requests cannot both pass). */
  record(wallet: string, ip: string): void {
    this.roll();
    this.byWallet.set(wallet, this.day);
    this.byIp.set(ip, [...(this.byIp.get(ip) ?? []), this.now()]);
    this.spent += this.limits.grant;
  }
  /** Undoes a grant whose transfer failed. */
  release(wallet: string, ip: string): void {
    this.byWallet.delete(wallet);
    const xs = this.byIp.get(ip) ?? []; xs.pop(); this.byIp.set(ip, xs);
    this.spent -= this.limits.grant;
  }
  get grant(): bigint { return this.limits.grant; }
  /** Grants left today and the day's total, for the status route. */
  get status(): { grantsLeftToday: number; spentLamports: string } { this.roll(); const left = this.limits.dailyTotal - this.spent; return { grantsLeftToday: left > 0n ? Number(left / this.limits.grant) : 0, spentLamports: String(this.spent) }; }
  private roll() {
    const d = new Date(this.now()).toISOString().slice(0, 10);
    if (d !== this.day) { this.day = d; this.spent = 0n; this.byWallet.clear(); }
  }
}

/** Limits from the environment (FAUCET_GRANT_LAMPORTS, FAUCET_MAX_BALANCE_LAMPORTS, FAUCET_PER_IP_HOUR, FAUCET_DAILY_LAMPORTS); an unset or unreadable value keeps the default. A venue's phones share one address, so the box raises the per-address count. */
export function limitsFromEnv(env: NodeJS.ProcessEnv = process.env): FaucetLimits {
  const big = (k: string, d: bigint) => (/^\d+$/.test(env[k] ?? "") && BigInt(env[k]!) > 0n ? BigInt(env[k]!) : d);
  const int = (k: string, d: number) => (/^\d+$/.test(env[k] ?? "") && Number(env[k]) > 0 ? Number(env[k]) : d);
  return {
    grant: big("FAUCET_GRANT_LAMPORTS", DEFAULT_LIMITS.grant),
    maxBalance: big("FAUCET_MAX_BALANCE_LAMPORTS", DEFAULT_LIMITS.maxBalance),
    perIpHour: int("FAUCET_PER_IP_HOUR", DEFAULT_LIMITS.perIpHour),
    dailyTotal: big("FAUCET_DAILY_LAMPORTS", DEFAULT_LIMITS.dailyTotal),
  };
}
