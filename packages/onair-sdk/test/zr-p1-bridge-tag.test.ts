import { it, expect } from "vitest";
import { proof } from "../src/pda";
import { proofConfigAddress, PROOF_CONFIG_TAG_OFFSET } from "../../../apps/bridge/src/chain.ts";
import { getProofConfigEncoder } from "../src/generated/proof/accounts/proofConfig";
it("the Bridge reads cluster_tag at the SDK account layout offset and derives the proof config PDA like the SDK", async () => {
  expect(proofConfigAddress("EaCa2Luz5atGdun6x7AawpwP7Z6zoMEDoYFfjKxywKJ")).toBe(await proof.config());
  const enc: any = getProofConfigEncoder();
  const bytes = enc.encode({ admin: "11111111111111111111111111111111", verdictKey: "11111111111111111111111111111111", ptsMint: "11111111111111111111111111111111", disputeUnit: [1n,2n], resolverStake: 1n, panelSize: 1, disputePanelSize: 1, voteWindow: 1n, disputeWindow: 1n, minConfidenceBps: 1, penaltyPool: 1n, bump: 1, authBump: 1, callerBump: 1, disputableUntil: 0n, realResolverStake: 1n, penaltyPoolReal: 1n, noticeSecs: 1n, aiFastMaxPot: [1n,1n], clusterTag: new Uint8Array(32).fill(7), marketVerdictSecs: 0n });
  expect(bytes.length).toBe(PROOF_CONFIG_TAG_OFFSET + 32 + 8); // the encoder writes the discriminator; R3-9 appended the market verdict bound (i64) after the tag
  expect([...bytes.slice(PROOF_CONFIG_TAG_OFFSET, PROOF_CONFIG_TAG_OFFSET + 32)]).toEqual(new Array(32).fill(7));
});
