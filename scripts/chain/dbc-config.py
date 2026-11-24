#!/usr/bin/env python3
"""Fit Meteora DBC's 16 constant-product segments to the Show Coin curve p(s) = 1e-8 * max(1, s)^1.6.

s is tokens sold in millions, p is SOL per token. The same prices are quoted in each mode's unit:
Play in PTS (1 SOL = 100 points, 6 decimals), Real in lamports (wrapped devnet SOL).

Each DBC segment i runs from sqrt price a to b with liquidity L:
    base sold   = L * (1/a - 1/b)        quote raised = L * (b - a)
so its average price is a * b. Walking up the curve we pick b so that a * b equals the curve's true
average price over that slice of supply, and L so the quote matches. Then the tokens sold and the
quote raised agree with the curve's exact integral at every breakpoint, so what a buy costs (and so
every level cost the UI shows) matches the curve within 0.04% past the first 1M tokens. Only the
start price is free; it is chosen to minimise the worst spot-price error. A constant-product segment
is more convex than s^1.6, so with 16 segments the spot price inside a segment can sit up to about
1.6% off the curve (the error equioscillates across segments); more accuracy would need more points
than DBC allows.

The result is checked by replaying DBC's own integer swap math (Q64.64 sqrt prices, liquidity scaled
by 2^64, rounding as in dynamic-bonding-curve/src/curve.rs) against the exact integral.

Usage: python3 scripts/chain/dbc-config.py [--out scripts/chain/dbc-config.json]
"""
import argparse
import json
from decimal import Decimal, getcontext

getcontext().prec = 80
D = Decimal

TOKEN_DECIMALS = 6
TOKEN_UNIT = 10**TOKEN_DECIMALS
MILLION = 10**6 * TOKEN_UNIT  # base units in 1M tokens
SEGMENTS = 16
Q64 = 2**64
MIN_SQRT_PRICE = 4295048016
MAX_SQRT_PRICE = 79226673521066979257578248091

MODES = {
    # Play pool: quoted in points, graduates at 8,500 points (85 SOL equivalent) near 47M sold.
    "play": {"quote_per_sol": 10**8, "quote_decimals": 6, "raise": 8_500 * 10**6, "label": "points (PTS)"},
    # Real devnet pool: wrapped devnet SOL, graduates early at 2 SOL (about 11M) so faucet SOL can fill it.
    "real": {"quote_per_sol": 10**9, "quote_decimals": 9, "raise": 2 * 10**9, "label": "devnet test SOL, no value"},
    # Full-size Real curve (85 SOL, about 47M), kept for reference and for a later mainnet-shaped config.
    "real_full": {"quote_per_sol": 10**9, "quote_decimals": 9, "raise": 85 * 10**9, "label": "SOL, full curve"},
}

# DBC pool settings shared by every mode (see the README block in the output for what each means).
POOL = {
    "token_type": 1,                 # Token-2022 mint (metadata in the mint; no Metaplex, no transfer hook)
    "token_decimal": TOKEN_DECIMALS,
    "activation_type": 1,            # timestamp
    "collect_fee_mode": 0,           # trading fees in the quote token
    "migration_option": 1,           # DAMM v2
    "migration_fee_option": 2,       # FixedBps100: the graduated DAMM v2 pool charges 1% (migrated_pool_fee stays zero)
    "migration_fee": {"fee_percentage": 0, "creator_fee_percentage": 0},
    "token_update_authority": 1,     # Immutable metadata
    "base_fee_mode": 0,              # flat fee (scheduler with no periods)
    "base_fee_bps": 100,             # 1% curve trading fee
    "creator_trading_fee_percentage": 50,  # creator gets half of the partner's share of fees
    # 100% of the graduated LP is permanently locked (split between partner and creator positions).
    # The UI says "liquidity locked forever", never "burned".
    "partner_permanent_locked_liquidity_percentage": 50,
    "creator_permanent_locked_liquidity_percentage": 50,
    "partner_liquidity_percentage": 0,
    "creator_liquidity_percentage": 0,
}


def price(s: Decimal) -> Decimal:
    """SOL per token at s million sold."""
    return D("1e-8") * (max(D(1), s) ** D("1.6"))


def area(s: Decimal) -> Decimal:
    """Integral of max(1, x)^1.6 from 0 to s."""
    if s <= 1:
        return s
    return 1 + (s ** D("2.6") - 1) / D("2.6")


def cost_sol(s0: Decimal, s1: Decimal) -> Decimal:
    """SOL to move supply from s0 to s1 million (exact integral)."""
    return D("0.01") * (area(s1) - area(s0))


def supply_at_raise_sol(raise_sol: Decimal) -> Decimal:
    lo, hi = D(0), D(600)
    for _ in range(200):
        mid = (lo + hi) / 2
        if cost_sol(0, mid) >= raise_sol:
            hi = mid
        else:
            lo = mid
    return hi


def to_raw_price(p_sol_per_token: Decimal, qps: int) -> Decimal:
    """Quote atoms per base atom."""
    return p_sol_per_token * qps / TOKEN_UNIT


def breakpoints(s_end: Decimal):
    """17 supply points: [0, 1] is the flat segment, then 15 segments with equal price ratios up to s_end."""
    pts = [D(0), D(1)]
    ratio = (price(s_end) / price(D(1))) ** (D(1) / D(SEGMENTS - 1))
    for i in range(1, SEGMENTS):
        target_p = price(D(1)) * ratio**i
        pts.append((target_p / D("1e-8")) ** (D(1) / D("1.6")))
    pts[-1] = s_end
    return pts


def fit(mode: str):
    m = MODES[mode]
    qps = m["quote_per_sol"]
    raise_sol = D(m["raise"]) / qps
    s_grad = supply_at_raise_sol(raise_sol)
    # extend the curve 3% past graduation so DBC's threshold price lands inside the last segment
    s_end = s_grad * D("1.03")
    pts = breakpoints(s_end)

    def build(eps0: Decimal):
        a = (to_raw_price(price(D(0)), qps) * eps0).sqrt()
        start = a
        segs = []
        worst = D(0)
        for i in range(SEGMENTS):
            s0, s1 = pts[i], pts[i + 1]
            base = (s1 - s0) * MILLION
            quote = cost_sol(s0, s1) * qps
            avg = quote / base
            b = avg / a
            if b <= a:
                return None, None, D(99)
            L = quote / (b - a)
            segs.append((b, L))
            true_b = to_raw_price(price(s1), qps).sqrt()
            worst = max(worst, abs(b / true_b - 1))
            a = b
        return start, segs, worst

    lo, hi = D("0.90"), D("0.9999")
    # golden-section search on the start-price factor to minimise the worst breakpoint price error
    for _ in range(80):
        m1 = lo + (hi - lo) * D("0.382")
        m2 = lo + (hi - lo) * D("0.618")
        w1 = build(m1)[2]
        w2 = build(m2)[2]
        if w1 < w2:
            hi = m2
        else:
            lo = m1
    eps = (lo + hi) / 2
    start, segs, worst = build(eps)
    sqrt_start = int(start * Q64)
    curve = [{"sqrt_price": int(b * Q64), "liquidity": int(L * Q64)} for (b, L) in segs]
    assert MIN_SQRT_PRICE <= sqrt_start < curve[0]["sqrt_price"] <= MAX_SQRT_PRICE
    for i in range(1, len(curve)):
        assert curve[i]["sqrt_price"] > curve[i - 1]["sqrt_price"] and curve[i]["liquidity"] > 0
    return {
        "mode": mode,
        "quote_label": m["label"],
        "quote_per_sol": qps,
        "quote_decimals": m["quote_decimals"],
        "migration_quote_threshold": m["raise"],
        "sqrt_start_price": str(sqrt_start),
        "curve": [{"sqrt_price": str(c["sqrt_price"]), "liquidity": str(c["liquidity"])} for c in curve],
        "breakpoints_m": [float(p) for p in pts],
        "graduation_supply_m": float(s_grad),
        "lp_tokens_m": float(D(m["raise"]) / qps / price(s_grad) / 10**6),
        "max_breakpoint_price_error": float(worst * 2),  # sqrt error doubled = price error
        "_ints": (sqrt_start, curve),
    }


# ---------------------------------------------------------------- DBC integer swap replay

def div_up(a, b):
    return -(-a // b)


def dbc_buy(sqrt_price, curve, quote_in):
    """Quote -> base through the curve the way DBC does it. Gives (base_out, new_sqrt_price)."""
    total_out = 0
    left = quote_in
    s = sqrt_price
    for pt in curve:
        nxt, L = pt["sqrt_price"], pt["liquidity"]
        if nxt <= s:
            continue
        max_in = div_up(L * (nxt - s), 2**128)
        if left < max_in:
            s_new = s + (left * 2**128) // L
            total_out += (L * (s_new - s)) // (s * s_new)
            return total_out, s_new
        total_out += (L * (nxt - s)) // (s * nxt)
        left -= max_in
        s = nxt
        if left == 0:
            return total_out, s
    return total_out, s


def check(fit_out):
    sqrt_start, curve = fit_out["_ints"]
    qps = fit_out["quote_per_sol"]
    worst = 0.0
    rows = []
    for frac in [0.0005, 0.001, 0.01, 0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.99]:
        q = int(fit_out["migration_quote_threshold"] * frac)
        out, _ = dbc_buy(sqrt_start, curve, q)
        # exact curve: supply reached with that much quote
        target = D(q) / qps
        lo, hi = D(0), D(600)
        for _ in range(120):
            mid = (lo + hi) / 2
            if cost_sol(0, mid) >= target:
                hi = mid
            else:
                lo = mid
        want = float(hi) * MILLION
        err = abs(out - want) / want
        worst = max(worst, err)
        rows.append((frac, q, out / MILLION, want / MILLION, err))
    # cumulative quote to graduation
    out_grad, s_grad = dbc_buy(sqrt_start, curve, fit_out["migration_quote_threshold"])
    return worst, rows, out_grad / MILLION


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="scripts/chain/dbc-config.json")
    args = ap.parse_args()
    result = {
        "_about": "Meteora DBC config per mode, fitted to p = 1e-8 * max(1,s)^1.6 SOL/token (s in millions). "
        "Generated by scripts/chain/dbc-config.py; u128 values are decimal strings. "
        "Graduated LP is 100% permanently locked (never burned).",
        "dbc_program": "dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN",
        "pool": POOL,
        "modes": {},
    }
    for mode in MODES:
        f = fit(mode)
        worst, rows, grad_tokens = check(f)
        f["dbc_replay_max_token_error"] = worst
        f["dbc_replay_tokens_at_graduation_m"] = grad_tokens
        print(f"== {mode}: graduates at {f['graduation_supply_m']:.2f}M sold, "
              f"LP {f['lp_tokens_m']:.2f}M locked, mint about {f['graduation_supply_m'] + f['lp_tokens_m']:.1f}M")
        print(f"   max breakpoint price error {f['max_breakpoint_price_error'] * 100:.3f}%, "
              f"DBC replay max token error {worst * 100:.4f}%, replay tokens at graduation {grad_tokens:.3f}M")
        for frac, q, got, want, err in rows:
            print(f"   buy {frac:>7.2%} of raise ({q:>14} units): DBC {got:10.4f}M  curve {want:10.4f}M  err {err * 100:.4f}%")
        # the flat first 1M cannot be exactly flat in a constant-product segment; it stays within 1%
        assert worst < 0.01, f"{mode}: DBC fit off by {worst}"
        del f["_ints"]
        result["modes"][mode] = f
    with open(args.out, "w") as fh:
        json.dump(result, fh, indent=2)
        fh.write("\n")
    print(f"wrote {args.out}")


if __name__ == "__main__":
    main()
