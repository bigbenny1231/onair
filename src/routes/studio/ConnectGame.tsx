/* Connect your game: the Bridge key that lets a game's own events settle calls. Moved from the original Studio, behaviour unchanged. */
import { useState } from "react";
import { Icon } from "@/components/icons";
import { Button, Chip, Micro } from "@/components/ui";
import { Coin } from "@/components/marks/bound";
import { api, creatorExamples, useStudio } from "@/data";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { Field, inputCls } from "./shared";

const B58_KEY = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
function bridgeLine(b: NonNullable<ReturnType<typeof api.studio.state>["bridgeStatus"]>) {
  if (b.state === "connected") return { tone: "yes" as const, text: `Bridge online${b.game ? ` · ${b.game}` : ""}${b.via === "sample" ? " (sample)" : ""}` };
  if (b.state === "offline") return { tone: "warn" as const, text: "Bridge offline" };
  if (b.state === "key-on-chain") return { tone: "neutral" as const, text: "Key set on chain · start the Bridge to sign events" };
  return { tone: "neutral" as const, text: "No Bridge key yet" };
}

export function ConnectGame() {
  const st = useStudio();
  const toast = useUI((s) => s.toast);
  const cleared = creatorExamples.filter((g) => g.cleared);
  const [game, setGame] = useState(st.bridge?.game ?? cleared[0]?.game ?? "");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const valid = B58_KEY.test(key.trim());
  const save = async () => {
    setBusy(true);
    try { await api.studio.connectGame({ game, key: key.trim() }); setKey(""); toast({ title: `${game} connected`, body: "Bridge key saved as your feed key. Your next calls can use the signed feed.", tone: "yes" }); }
    catch (e) { toast({ title: (e as Error).message, tone: "no" }); }
    setBusy(false);
  };
  const status = st.bridgeStatus && bridgeLine(st.bridgeStatus);
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_380px]">
      <div className="surface min-w-0 rounded-[24px] p-5 md:p-6">
        <h2 className="text-h3">Connect your game</h2>
        <p className="mt-1 text-[13px] text-fg-3">The Onair Bridge runs on your PC, reads your game's own events and signs each one with a key that never leaves your PC. You paste its public key here; calls on those events settle from the signed feed.</p>
        <div className="mt-5 space-y-2">
          {creatorExamples.map((g) => {
            const on = st.bridge?.game === g.game; const picked = game === g.game;
            return (
              <div key={g.title} className={cn("grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-2.5 rounded-[16px] border p-4 sm:grid-cols-[auto_minmax(0,1fr)_auto_auto]", on ? "border-yes/30 bg-yes-soft" : picked ? "border-line-2 bg-white/[.04]" : "border-line-1 bg-white/[.02]")}>
                <div className="row-span-3 self-start sm:row-span-1 sm:self-center"><Coin sym={g.coin} size={36} /></div>
                <div className="col-start-2 row-start-1 min-w-0"><div className="break-words text-[14.5px] font-semibold">{g.game}<span className="ml-2 text-[12px] font-normal text-fg-3">· {g.title}</span></div><div className="mt-0.5 break-words text-[12.5px] text-fg-3">{g.feed}</div></div>
                <div className="col-start-2 row-start-2 justify-self-start sm:col-start-3 sm:row-start-1">{g.cleared ? <Chip tone="yes">Cleared</Chip> : <Chip tone="warn">Not yet cleared</Chip>}</div>
                <Button size="md" className="col-start-2 row-start-3 w-full sm:col-start-4 sm:row-start-1 sm:w-auto" variant={on || picked ? "ghost" : "secondary"} disabled={!g.cleared || busy} onClick={() => setGame(g.game)}>{on ? <><Icon name="check" size={14} />Connected</> : picked ? "Selected" : "Select"}</Button>
              </div>
            );
          })}
        </div>
      </div>
      <div className="min-w-0 space-y-4">
        <div className="surface rounded-[24px] p-5">
          <Micro>Bridge key</Micro>
          <ol className="mt-3 list-decimal space-y-1.5 pl-5 text-[12.5px] leading-relaxed text-fg-3">
            <li>On the PC that runs your game, open the Bridge folder (apps/bridge, steps in its README) and run <span className="num break-all text-fg-2">npm run bridge -- keygen</span>.</li>
            <li>Run <span className="num break-all text-fg-2">npm run bridge -- pubkey</span> and paste the public key below. Never paste anything else.</li>
            <li>Save. Your wallet signs once and the key becomes your feed key on chain.</li>
            <li>Start it with <span className="num break-all text-fg-2">npm run bridge -- run --game {game ? game.toLowerCase().replace(/\s+/g, "-") : "lichess"}</span>.</li>
          </ol>
          <input value={key} onChange={(e) => setKey(e.target.value)} placeholder="Bridge public key" spellCheck={false} className={cn(inputCls, "num mt-4 text-[13.5px]")} />
          <Button variant="primary" className="mt-3 w-full" disabled={!valid || !game || busy} onClick={save}>{busy ? "Saving…" : st.bridge ? "Replace key" : "Save key"}</Button>
          {st.bridge && <div className="mt-4"><Field label={`${st.bridge.game} · feed key`} value={st.bridge.key} mono /></div>}
          {!st.bridge && st.feedKey && st.bridgeStatus?.state !== "no-key" && <div className="mt-4"><Field label="Feed key on chain" value={st.feedKey} mono /></div>}
          {status && <div className="mt-3"><Chip tone={status.tone}>{status.tone === "yes" && <Icon name="check" size={12} />}{status.text}</Chip></div>}
          {st.bridgeStatus?.lastEventAt ? <p className="mt-2 text-[12px] text-fg-3">Last signed event {Math.max(0, Math.round((Date.now() - st.bridgeStatus.lastEventAt) / 1000))} s ago</p> : null}
        </div>
        <div className="surface rounded-[24px] p-5 text-[13px] leading-relaxed text-fg-3"><div className="mb-1.5 flex items-center gap-2 font-semibold text-fg-1"><Icon name="proof" size={15} className="text-yes" />Why "cleared"</div>A game is cleared once its publisher's terms allow third-party stats tools and its feed can't be edited by the player. Games that aren't cleared can still stream with frame-checked calls.</div>
      </div>
    </div>
  );
}
