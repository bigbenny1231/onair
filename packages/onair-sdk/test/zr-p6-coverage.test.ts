/**
 * P6-26: every instruction in a program IDL either has an SDK builder or is on a named list with the reason it has none. When the P1/P2/P3 programs
 * land and the IDLs are regenerated, a new instruction (close_with_limit, cancel_unstake_resolver, close_verdict, claim_seed_dispute, veto_vote ...) is in
 * neither place, and this test fails until someone writes its builder or classifies it.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "..");
const read = (d: string) => readdirSync(join(root, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [] : [readFileSync(join(root, d, e.name), "utf8")])).join("\n");
const SRC = read("src") + "\n" + read("src/actions");
const pascal = (n: string) => n.split("_").map((w) => w[0]!.toUpperCase() + w.slice(1)).join("");

/** Instructions the web app never builds, and who does. */
const NOT_THE_APP: Record<string, string> = {
  // keeper / crank (services/*), the Bridge or admin only
  "onair_calls:record_call_pot": "called by onair_proof through CPI",
  "onair_calls:set_config": "admin",
  "onair_calls:set_stream": "admin / operator",
  "onair_calls:sweep_fees": "keeper",
  "onair_calls:commit_batch": "creator-side batch commit used by the proof worker's own codec",
  "onair_calls:void_forward": "keeper",
  "onair_calls:claim_creator_fees": "creator payout: waits for its UI with the P1 creator-fee changes",
  "onair_coins:set_config": "admin",
  "onair_coins:attest_screening": "agents' own codec (services/agents)",
  "onair_coins:assert_holder_level": "CPI target for perks",
  "onair_coins:deposit_holder_fees": "keeper",
  "onair_coins:claim_pool_fees": "keeper (Herald)",
  "onair_core:add_exposure": "CPI from onair_calls",
  "onair_core:release_exposure": "CPI from onair_calls",
  "onair_core:record_forfeit": "CPI from onair_proof",
  "onair_core:slash_bond": "CPI from onair_proof",
  "onair_core:slash_house_bond": "CPI from onair_calls (house creators only)",
  "onair_core:clear_excluded": "admin",
  "onair_core:revoke_pass": "admin",
  "onair_core:set_dispute_hold": "admin",
  "onair_core:sweep_dispute_pool": "keeper",
  "onair_core:update_config": "admin",
  "onair_markets:route_fees": "keeper",
  "onair_markets:sweep_authority": "admin",
  "onair_perps:freeze_moment": "keeper",
  "onair_perps:knockout": "keeper",
  "onair_perps:settle_cut": "keeper",
  "onair_perps:settle_outcome": "keeper",
  "onair_proof:record_pot": "CPI",
  "onair_proof:reveal_window": "house runner",
  "onair_proof:settle_seat": "keeper",
  "onair_proof:sweep_penalty_pool": "keeper",
  "onair_proof:sweep_penalty_pool_real": "keeper",
  "onair_proof:tally_panel": "keeper",
  "onair_proof:update_params": "admin",
  "quorum_vaults:book_gain": "CPI",
  "quorum_vaults:cancel": "agents' own codec (services/agents)",
  "quorum_vaults:draw": "CPI",
  "quorum_vaults:execute": "agents' own codec",
  "quorum_vaults:execute_transfer": "agents' own codec",
  "quorum_vaults:mark_nav": "agents / keeper",
  "quorum_vaults:pause": "quorum",
  "quorum_vaults:process_withdrawals": "keeper",
  "quorum_vaults:repay": "CPI",
  "quorum_vaults:return_funds": "CPI",
  "quorum_vaults:set_policy": "quorum",
};

describe("P6-26 IDL coverage", () => {
  for (const prog of ["onair_calls", "onair_coins", "onair_core", "onair_markets", "onair_perps", "onair_proof", "quorum_vaults"]) {
    it(`${prog}: every instruction has a builder or a named reason`, () => {
      const idl = JSON.parse(readFileSync(join(root, "../../idls", `${prog}.json`), "utf8")) as { instructions: { name: string }[] };
      const unclassified = idl.instructions.map((i) => i.name).filter((n) => !SRC.includes(`${pascal(n)}Instruction`) && !(`${prog}:${n}` in NOT_THE_APP));
      expect(unclassified, `add a builder or a NOT_THE_APP line for: ${unclassified.join(", ")}`).toEqual([]);
    });
  }
  it("a NOT_THE_APP line is dropped once its instruction gets a builder", () => {
    const stale = Object.keys(NOT_THE_APP).filter((k) => { const [, n] = k.split(":"); return SRC.includes(`${pascal(n!)}Instruction`); });
    expect(stale).toEqual([]);
  });
});
