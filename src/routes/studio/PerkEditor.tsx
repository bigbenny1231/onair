import { useState } from "react";
import { Icon } from "@/components/icons";
import { api } from "@/data";
import type { Coin, PerkTier } from "@/data/types";
import { Button } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { validatePerk } from "@/lib/coinLaunch";
import { inputCls } from "./shared";

const ICONS: { v: PerkTier["icon"]; l: string }[] = [
  { v: "chat", l: "Chat" }, { v: "vote", l: "Vote" }, { v: "spark", l: "Spark" }, { v: "gift", l: "Gift" }, { v: "studio", l: "Studio" },
];

/** Adds a holder level (index undefined) or edits the one at `index`. Opens as a sheet on mobile and a dialog on desktop. */
export function PerkEditor({ coin, index, onClose }: { coin: Coin; index?: number; onClose: () => void }) {
  const mode = useUI((s) => s.mode);
  const toast = useUI((s) => s.toast);
  const base = index !== undefined ? coin.perks[index] : undefined;
  const [tier, setTier] = useState(base?.tier ?? "");
  const [name, setName] = useState(base?.name ?? "");
  const [hold, setHold] = useState(base ? String(base.hold) : "");
  const [desc, setDesc] = useState(base?.desc ?? "");
  const [icon, setIcon] = useState<PerkTier["icon"]>(base?.icon ?? "chat");
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);

  const perk: PerkTier = { tier: tier.trim(), name: name.trim(), hold: Number(hold.replace(/,/g, "")), desc: desc.trim(), icon };
  const others = coin.perks.filter((_, i) => i !== index);
  const problem = !perk.tier ? "Tier name is required" : validatePerk(perk, others);

  const save = async () => {
    setTried(true);
    if (problem || busy) return;
    if (!api.coins.savePerk) { toast({ title: "Perks are edited in the full build", tone: "neutral" }); return; }
    setBusy(true);
    try {
      await api.coins.savePerk({ sym: coin.sym, index, perk, mode });
      toast({ title: index === undefined ? "Perk added" : "Perk saved", tone: "neutral" });
      onClose();
    } catch (e) {
      toast({ title: (e as Error).message, tone: "no" });
    }
    setBusy(false);
  };

  return (
    <Sheet open title={index === undefined ? "Add a perk" : "Edit perk"} onClose={onClose} className="max-w-[480px]">
      <h2 className="text-h3">{index === undefined ? "Add a holder level" : "Edit holder level"}</h2>
      <p className="mt-1 text-[13px] text-fg-3">Holders unlock this automatically at the holder amount you set.</p>
      <div className="mt-5 grid gap-3">
        <div className="grid grid-cols-2 gap-3">
          <label className="block">
            <span className="text-[12.5px] text-fg-3">Tier name</span>
            <input value={tier} maxLength={16} onChange={(e) => setTier(e.target.value)} placeholder="Bronze" className={cn(inputCls, "mt-1.5")} />
          </label>
          <label className="block">
            <span className="text-[12.5px] text-fg-3">Holder level (tokens)</span>
            <input value={hold} inputMode="numeric" onChange={(e) => setHold(e.target.value.replace(/[^0-9]/g, ""))} placeholder="1000" className={cn(inputCls, "num mt-1.5")} />
          </label>
        </div>
        <label className="block">
          <span className="text-[12.5px] text-fg-3">Perk name</span>
          <input value={name} maxLength={24} onChange={(e) => setName(e.target.value)} placeholder="Holder-only calls" className={cn(inputCls, "mt-1.5")} />
        </label>
        <label className="block">
          <span className="text-[12.5px] text-fg-3">Description</span>
          <input value={desc} maxLength={80} onChange={(e) => setDesc(e.target.value)} placeholder="What holders get" className={cn(inputCls, "mt-1.5")} />
        </label>
        <div>
          <span className="text-[12.5px] text-fg-3">Icon</span>
          <div className="mt-1.5 grid grid-cols-5 gap-1.5">
            {ICONS.map((o) => (
              <button key={o.v} type="button" aria-pressed={icon === o.v} onClick={() => setIcon(o.v)}
                className={cn("flex h-14 min-w-0 flex-col items-center justify-center gap-1 rounded-[12px] border text-[11px] font-semibold transition",
                  icon === o.v ? "border-fg-1/40 bg-white/[.09] text-fg-1" : "border-line-1 text-fg-3 hover:text-fg-2")}>
                <Icon name={o.v} size={16} />{o.l}
              </button>
            ))}
          </div>
        </div>
      </div>
      {tried && problem && <p className="mt-4 text-[13px] text-no">{problem}</p>}
      <div className="mt-6 grid grid-cols-2 gap-2">
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={busy} onClick={() => void save()}>{index === undefined ? "Add perk" : "Save perk"}</Button>
      </div>
    </Sheet>
  );
}
