import type { IconName } from "@/components/icons";
import type { CreatorKind } from "@/data/types";
import type { LaunchTemplate } from "@/data/services/contracts";

export type LaunchDur = "30s" | "5m" | "Segment" | "Stream";
export type LaunchNeed = "coin" | "pack" | "bond";

export interface LaunchTemplateDef {
  k: LaunchTemplate;
  l: string;
  icon: IconName;
  defaultQuestion: (name: string, kind: CreatorKind) => string;
  dur: LaunchDur;
  exposure: number;
  needs?: LaunchNeed;
}

/** The default question for a creator kind; `name` is the creator's display name. */
export function kindQuestion(name: string, kind: CreatorKind): string {
  if (kind === "Game show") return "Does the contestant answer in 10 s?";
  if (kind === "Game stream") return `Does ${name} win the next round?`;
  return `Does ${name} finish the dish in 30 s?`;
}

const q = (name: string, kind: CreatorKind) => kindQuestion(name, kind);

export const LAUNCH_TEMPLATES: LaunchTemplateDef[] = [
  { k: "call", l: "30-second call", icon: "call", defaultQuestion: q, dur: "30s", exposure: 1.5, needs: "bond" },
  { k: "seg", l: "Segment", icon: "clock", defaultQuestion: q, dur: "Segment", exposure: 3, needs: "bond" },
  { k: "ou", l: "Over / under", icon: "sliders", defaultQuestion: q, dur: "5m", exposure: 2, needs: "bond" },
  { k: "h2h", l: "Head to head", icon: "versus", defaultQuestion: q, dur: "5m", exposure: 2, needs: "bond" },
  { k: "show", l: "Game show", icon: "gameshow", defaultQuestion: q, dur: "30s", exposure: 1.5, needs: "pack" },
  { k: "perp", l: "Season perp", icon: "perps", defaultQuestion: q, dur: "Stream", exposure: 5, needs: "bond" },
  { k: "chal", l: "Viewer challenge", icon: "streak", defaultQuestion: q, dur: "Stream", exposure: 0.5, needs: "coin" },
  { k: "vote", l: "Holder vote", icon: "vote", defaultQuestion: q, dur: "Stream", exposure: 0.2, needs: "coin" },
];

export interface LaunchDraft { t: LaunchTemplate; q: string; dur: LaunchDur; exp: number }

/** Picking a template sets its question, length and exposure together, so the picker really changes what goes on air. */
export function applyTemplate(_prev: LaunchDraft | undefined, k: LaunchTemplate, name: string, kind: CreatorKind): LaunchDraft {
  const def = LAUNCH_TEMPLATES.find((x) => x.k === k) ?? LAUNCH_TEMPLATES[0]!;
  return { t: def.k, q: def.defaultQuestion(name, kind), dur: def.dur, exp: def.exposure };
}

/** Why a template cannot go on air yet, or undefined when it can. */
export function templateBlockReason(k: LaunchTemplate, have: { coin?: string; pack: boolean; bond: number }): string | undefined {
  const def = LAUNCH_TEMPLATES.find((x) => x.k === k);
  if (def?.needs === "coin" && !have.coin) return "Launch your Show Coin first";
  if (def?.needs === "pack" && !have.pack) return "Commit a Show pack first";
  if (!(have.bond > 0)) return "Post your bond first";
  return undefined;
}
