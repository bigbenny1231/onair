import { Palette } from "@/components/layout/Palette";
import { CallSheet } from "./CallSheet";
import { EligibilitySheet, OnboardingSheet, ProofSheet, ShortcutsSheet, VaultSheet } from "./Sheets";
import { CoinSheet } from "@/components/coins/sheet";
import { MomentOverlay, useSettlementWatcher } from "./Moment";

/** Every modal surface, split into its own chunk and mounted after first paint. */
export default function Overlays() {
  useSettlementWatcher();
  return (
    <>
      <CallSheet /><ProofSheet /><EligibilitySheet /><OnboardingSheet /><VaultSheet /><ShortcutsSheet /><CoinSheet />
      <MomentOverlay />
      <Palette />
    </>
  );
}
