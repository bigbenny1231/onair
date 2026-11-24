/**
 * Creator bond math for market liquidity (wave 1g). onair_markets adds the Oracle liquidity a market draws to its
 * creator's onair_core exposure at deposit_liquidity and releases it at collect_liquidity; add_exposure refuses
 * past `bond * exposure_cap_bps / 10_000` (ExposureCapExceeded). With the default 80% cap, liquidity needs a bond
 * of 125% of it. The house is a creator like any other here: house markets need a house bond too.
 */
import type { Address } from "@solana/kit";
import type { Reader } from "./accounts";
import { DEFAULT_EXPOSURE_CAP_BPS, modeCode, type ModeCode, type ModeName } from "./constants";
import { fromBase } from "./mode";
import * as pda from "./pda";

const BPS = 10_000n;

/** Smallest bond whose cap covers `exposure` (base units): ceil(exposure * 10_000 / capBps). 125% at the 80% cap. */
export function bondFor(exposure: bigint, capBps: number = DEFAULT_EXPOSURE_CAP_BPS): bigint {
  const cap = BigInt(capBps);
  if (cap === 0n) return exposure === 0n ? 0n : -1n;
  return (exposure * BPS + cap - 1n) / cap;
}

export interface BondCheck {
  mode: ModeCode;
  /** onair_core exposure_cap_bps the check used. */
  capBps: number;
  /** Base units of the mode (PTS or lamports). */
  bond: bigint; exposure: bigint; cap: bigint;
  /** Liquidity (or other exposure) the bond still covers. */
  room: bigint;
  /** What was asked for. */
  amount: bigint;
  /** Bond needed for the current exposure plus `amount`. */
  need: bigint;
  /** More bond to post before `amount` fits (0 when it fits). */
  short: bigint;
  ok: boolean;
  /** False when the creator account does not exist (an unregistered wallet cannot open markets). */
  registered: boolean;
}

/** Pure check on a Creator account's bond and exposure arrays. */
export function bondCheck(c: { bond: readonly bigint[]; exposure: readonly bigint[] } | null | undefined, mode: ModeName | ModeCode, amount: bigint, capBps: number = DEFAULT_EXPOSURE_CAP_BPS): BondCheck {
  const m = modeCode(mode);
  const bond = c?.bond[m] ?? 0n, exposure = c?.exposure[m] ?? 0n;
  const cap = (bond * BigInt(capBps)) / BPS;
  const room = cap > exposure ? cap - exposure : 0n;
  const need = bondFor(exposure + amount, capBps);
  const short = need > bond ? need - bond : 0n;
  return { mode: m, capBps, bond, exposure, cap, room, amount, need, short, ok: !!c && exposure + amount <= cap, registered: !!c };
}

/** Reads the core config (cap) and the creator wallet's Creator account, then checks `amount` of new market liquidity. */
export async function creatorBondCheck(read: Pick<Reader, "coreConfig" | "creator">, i: { creator: Address; mode: ModeName | ModeCode; amount: bigint }): Promise<BondCheck> {
  const [cfg, c] = await Promise.all([read.coreConfig(await pda.core.config()), read.creator(await pda.core.creator(i.creator))]);
  return bondCheck(c, i.mode, i.amount, cfg?.exposureCapBps ?? DEFAULT_EXPOSURE_CAP_BPS);
}

const unit = (m: ModeCode, base: bigint) => (m === 0 ? `${fromBase(0, base).toLocaleString("en-US", { maximumFractionDigits: 2 })} pts` : `${fromBase(1, base).toLocaleString("en-US", { maximumFractionDigits: 4 })} SOL`);

/** Plain-language line for a short bond (empty when it fits). */
export function bondShortMessage(b: BondCheck, who = "The market creator"): string {
  if (b.ok) return "";
  if (!b.registered) return `${who} is not a registered creator, so it cannot hold market liquidity.`;
  return `${who}'s bond covers ${unit(b.mode, b.room)} more market liquidity; adding ${unit(b.mode, b.amount)} needs a bond of ${unit(b.mode, b.need)} (${Math.ceil(1_000_000 / b.capBps)}% of the liquidity at stake). Post ${unit(b.mode, b.short)} more bond first.`;
}
