#!/usr/bin/env python3
"""Write idls/pm_amm_cpi.json: the subset of the upstream pm-AMM IDL that onair_markets CPIs into.

declare_program! compiles a Borsh deserializer for every account in the IDL. Upstream's
GroupMarket (32 leg pubkeys) needs a 4.3 KB frame and trips the SBF 4 KB stack limit even though
Onair never touches group markets, so the CPI crate is generated from this trimmed copy.
idls/pm_amm.json stays the full upstream IDL for clients. Run after updating idls/pm_amm.json.
"""
import json, pathlib

root = pathlib.Path(__file__).resolve().parents[2]
full = json.loads((root / "idls/pm_amm.json").read_text())
KEEP_IX = {"initialize_market", "deposit_liquidity", "withdraw_liquidity", "swap", "redeem_pair",
           "resolve_market", "claim_winnings", "claim_lp_residuals", "accrue", "suggest_l_zero"}
KEEP_ACC = {"Market", "LpPosition"}

types = {t["name"]: t for t in full.get("types", [])}

def refs(node, out):
    if isinstance(node, dict):
        if "defined" in node:
            d = node["defined"]
            out.add(d["name"] if isinstance(d, dict) else d)
        for v in node.values():
            refs(v, out)
    elif isinstance(node, list):
        for v in node:
            refs(v, out)

ixs = [i for i in full["instructions"] if i["name"] in KEEP_IX]
accs = [a for a in full["accounts"] if a["name"] in KEEP_ACC]
need = set(KEEP_ACC)
refs(ixs, need)
events = []
for e in full.get("events", []):
    deps = set([e["name"]]); refs(types.get(e["name"], {}), deps)
    if "GroupMarket" not in deps:
        events.append(e)
        need |= deps
# transitive closure over types
todo = list(need)
while todo:
    n = todo.pop()
    more = set(); refs(types.get(n, {}), more)
    for m in more - need:
        need.add(m); todo.append(m)
assert "GroupMarket" not in need
errors = full.get("errors", [])
out = dict(full)
out.update(instructions=ixs, accounts=accs, events=events,
           types=[t for t in full["types"] if t["name"] in need], errors=errors)
(root / "idls/pm_amm_cpi.json").write_text(json.dumps(out, indent=2) + "\n")
print(f"pm_amm_cpi.json: {len(ixs)} ix, {len(accs)} accounts, {len(events)} events, {len(out['types'])} types")
