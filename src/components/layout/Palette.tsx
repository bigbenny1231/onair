import type { ReactNode } from "react";
import { Command } from "cmdk";
import { AnimatePresence, motion } from "framer-motion";
import { useNavigate } from "react-router-dom";
import { Icon } from "@/components/icons";
import { coins, perps, streams } from "@/data";
import { useUI } from "@/state/ui";
import { spring } from "@/design/tokens";

export function Palette() {
  const { palette, setPalette, setMode, open, mode } = useUI();
  const nav = useNavigate();
  const go = (to: string) => { setPalette(false); nav(to); };
  return (
    <AnimatePresence>
      {palette && (
        <motion.div className="fixed inset-0 z-[120] flex items-start justify-center bg-black/55 px-4 pt-[12vh] backdrop-blur-sm" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => setPalette(false)}>
          <motion.div initial={{ y: -12, scale: 0.97, opacity: 0 }} animate={{ y: 0, scale: 1, opacity: 1 }} exit={{ y: -8, scale: 0.98, opacity: 0 }} transition={spring.snappy} onClick={(e) => e.stopPropagation()} className="w-full max-w-[620px]">
            <Command label="Command palette" className="glass-strong overflow-hidden rounded-[22px] shadow-float" loop>
              <div className="flex items-center gap-3 border-b border-line-1 px-4"><Icon name="search" size={18} className="text-fg-3" /><Command.Input autoFocus placeholder="Search streams, markets, coins, actions…" className="h-14 w-full bg-transparent text-[16px] outline-none placeholder:text-fg-3" onKeyDown={(e) => e.key === "Escape" && setPalette(false)} /></div>
              <Command.List className="thin-scroll max-h-[52vh] overflow-y-auto p-2 [&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:pt-3 [&_[cmdk-group-heading]]:text-micro [&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:text-fg-3">
                <Command.Empty className="px-3 py-8 text-center text-[14px] text-fg-3">Nothing on air by that name.</Command.Empty>
                <Command.Group heading="Live streams">{streams.slice(0, 8).map((s) => <Item key={s.id} onSelect={() => go(`/live/${s.id}`)} icon={<Icon name="live" size={16} className="text-tally" />} label={s.title} hint={s.category} />)}</Command.Group>
                <Command.Group heading="Odds perps">{perps.map((p) => <Item key={p.sym} onSelect={() => go(`/markets/${p.sym}`)} icon={<Icon name="markets" size={16} />} label={p.sym} hint={p.title} />)}</Command.Group>
                <Command.Group heading="Show Coins">{coins.map((c) => <Item key={c.sym} onSelect={() => go(`/coins/${c.sym}`)} icon={<Icon name="showcoin" size={16} />} label={`$${c.sym}`} hint={c.name} />)}</Command.Group>
                <Command.Group heading="Actions">
                  <Item onSelect={() => { setPalette(false); if (mode === "play") open({ k: "eligibility" }); else setMode("play"); }} icon={<Icon name="wallet" size={16} />} label={mode === "play" ? "Switch to Real mode" : "Switch to Play mode"} />
                  <Item onSelect={() => go("/studio")} icon={<Icon name="studio" size={16} />} label="Open Creator Studio" />
                  <Item onSelect={() => { setPalette(false); open({ k: "shortcuts" }); }} icon={<Icon name="keyboard" size={16} />} label="Keyboard shortcuts" hint="?" />
                </Command.Group>
              </Command.List>
            </Command>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
function Item({ onSelect, icon, label, hint }: { onSelect: () => void; icon: ReactNode; label: string; hint?: string }) {
  return <Command.Item onSelect={onSelect} value={`${label} ${hint ?? ""}`} className="flex cursor-pointer items-center gap-3 rounded-[12px] px-3 py-2.5 text-[14px] text-fg-2 data-[selected=true]:bg-white/[.08] data-[selected=true]:text-fg-1"><span className="text-fg-3">{icon}</span><span className="flex-1 truncate">{label}</span>{hint && <span className="truncate text-[12px] text-fg-3">{hint}</span>}</Command.Item>;
}
