import type { ReactNode } from "react";
import { Command } from "cmdk";
import { AnimatePresence, motion } from "framer-motion";
import { useNavigate } from "react-router-dom";
import { Icon } from "@/components/icons";
import { api, useApiList, useCatalogVersion, coins, onChain, perps, segmentMarkets, listedStreams as streams } from "@/data";
import { useUI } from "@/state/ui";
import { spring } from "@/design/tokens";
import { IconTile } from "@/components/marks";
import { Coin, Creator } from "@/components/marks/bound";

export function Palette() {
  useCatalogVersion();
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
                <Lists go={go} />
                <Command.Group heading="Actions">
                  <Item onSelect={() => { setPalette(false); if (mode === "play") open({ k: "eligibility" }); else setMode("play"); }} icon={<IconTile name="wallet" size={26} tone="#a6a6b2" />} label={mode === "play" ? "Switch to Real mode" : "Switch to Play mode"} />
                  <Item onSelect={() => go("/studio")} icon={<IconTile name="studio" size={26} tone="#a6a6b2" />} label="Open Creator Studio" />
                  <Item onSelect={() => go("/resolvers")} icon={<IconTile name="resolver" size={26} tone="#a6a6b2" />} label="Resolvers and disputes" />
                  <Item onSelect={() => { setPalette(false); open({ k: "shortcuts" }); }} icon={<IconTile name="keyboard" size={26} tone="#a6a6b2" />} label="Keyboard shortcuts" hint="?" />
                </Command.Group>
              </Command.List>
            </Command>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
/** Streams, perps, markets and coins. Mounted only while the palette is open, so its lists load (and refresh) only then. */
function Lists({ go }: { go: (to: string) => void }) {
  const mode = useUI((s) => s.mode);
  // Mock: the samples. On chain: what the data layer lists (the same lists, and caches, the Markets and Coins pages read): only real things.
  const perpList = useApiList(`perps:${mode}`, () => api.perps.list(), perps).items;
  const marketList = useApiList(`markets:${mode}`, () => api.markets.list(), segmentMarkets).items;
  const coinList = useApiList(`coins:${mode}`, () => api.coins.list(), coins).items;
  // The live ring only where something says the stream is on air: a house channel's feed (api.house.online). A creator stream has no cheap
  // signal here (an open call needs a subscription per stream), so it gets no ring on chain.
  const isLive = (s: (typeof streams)[number]) => !onChain || (s.kind === "house" && (!api.house.online || api.house.online(s.id)));
  const titleOf = (sid: string) => streams.find((s) => s.id === sid)?.title;
  return (
    <>
                <Command.Group heading={onChain ? "Streams" : "Live streams"}>{streams.slice(0, 8).map((s) => <Item key={s.id} onSelect={() => go(`/live/${s.id}`)} icon={<Creator id={s.creatorId} size={26} live={isLive(s)} />} label={s.title} hint={s.category} />)}</Command.Group>
                {perpList.length > 0 && <Command.Group heading="Odds perps">{perpList.map((p) => <Item key={p.sym} onSelect={() => go(`/markets/${p.sym}`)} icon={<IconTile name="perps" size={26} tone="#7d9dff" />} label={p.sym} hint={p.title} />)}</Command.Group>}
                {marketList.length > 0 && <Command.Group heading="Markets">{marketList.slice(0, 8).map((m) => <Item key={m.id} onSelect={() => go(`/live/${m.streamId}`)} icon={<IconTile name="markets" size={26} tone="#23e5a1" />} label={m.question} hint={titleOf(m.streamId) ?? m.kind} />)}</Command.Group>}
                {coinList.length > 0 && <Command.Group heading="Show Coins">{coinList.filter((c) => coins.some((x) => x.sym === c.sym)).map((c) => <Item key={c.sym} onSelect={() => go(`/coins/${c.sym}`)} icon={<Coin sym={c.sym} size={26} />} label={`$${c.sym}`} hint={c.name} />)}</Command.Group>}
    </>
  );
}
function Item({ onSelect, icon, label, hint }: { onSelect: () => void; icon: ReactNode; label: string; hint?: string }) {
  return <Command.Item onSelect={onSelect} value={`${label} ${hint ?? ""}`} className="flex cursor-pointer items-center gap-3 rounded-[12px] px-2.5 py-2 text-[14px] text-fg-2 data-[selected=true]:bg-white/[.08] data-[selected=true]:text-fg-1"><span className="grid shrink-0 place-items-center">{icon}</span><span className="flex-1 truncate">{label}</span>{hint && <span className="truncate text-[12px] text-fg-3">{hint}</span>}</Command.Item>;
}
