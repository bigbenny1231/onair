/* Step 1: become a creator. Wallet (or demo creator in Play), then the profile every stream and coin hangs off. */
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { Icon } from "@/components/icons";
import { Button, Chip, Micro } from "@/components/ui";
import { CreatorMark } from "@/components/marks";
import { api, hueFor, onChain, useWallet, validateProfile } from "@/data";
import type { CreatorKind, ProfileInput } from "@/data/types";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { StepRows, inputCls } from "./shared";

const KINDS: { v: CreatorKind; l: string }[] = [
  { v: "IRL", l: "IRL" },
  { v: "Game show", l: "Game show" },
  { v: "Game stream", l: "Game stream" },
];
const SWATCHES = ["#ff4f1a", "#7d9dff", "#23e5a1", "#f2c14e", "#c46bff", "#ff6fa8", "#4fd1ff", "#9bd34a"];
const AVATAR_MAX = 24_576;

/** A solid-colour avatar as an SVG data URL (passes validateProfile's data:image/ check). */
const swatchUrl = (hex: string) => `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect width="128" height="128" fill="${hex}"/></svg>`)}`;

/** Centre-crop an image to 128x128 JPEG, lowering quality until it fits the avatar size limit. */
export async function avatarFromFile(file: File): Promise<string> {
  const img = await new Promise<HTMLImageElement>((res, rej) => {
    const url = URL.createObjectURL(file);
    const i = new Image();
    i.onload = () => { URL.revokeObjectURL(url); res(i); };
    i.onerror = () => { URL.revokeObjectURL(url); rej(new Error("That file is not an image")); };
    i.src = url;
  });
  const canvas = document.createElement("canvas");
  canvas.width = 128; canvas.height = 128;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("This browser cannot resize images");
  const side = Math.min(img.naturalWidth, img.naturalHeight);
  ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, 128, 128);
  for (const q of [0.9, 0.8, 0.7, 0.6, 0.5]) {
    const data = canvas.toDataURL("image/jpeg", q);
    if (data.length <= AVATAR_MAX) return data;
  }
  throw new Error("That photo is too detailed to fit. Try a simpler picture.");
}

export function Become() {
  const nav = useNavigate();
  const toast = useUI((s) => s.toast);
  const w = useWallet();
  const [busy, setBusy] = useState(false);
  const [elig, setElig] = useState<{ step: string; ok: boolean }[]>([]);
  const [checking, setChecking] = useState(false);
  const [name, setName] = useState("");
  const [handle, setHandle] = useState("");
  const [kind, setKind] = useState<CreatorKind>("IRL");
  // "generated" = the portrait drawn from the name; a swatch index = a solid colour; "photo" = an uploaded picture.
  const [look, setLook] = useState<number | "generated" | "photo">("generated");
  const [photo, setPhoto] = useState<string>();
  const [tried, setTried] = useState(false);
  const [eligNote, setEligNote] = useState("");

  const avatar = look === "generated" ? undefined : look === "photo" ? photo : swatchUrl(SWATCHES[look]!);
  const input: ProfileInput = { name: name.trim(), handle: handle.trim(), kind, avatar };
  const check = validateProfile(input);
  const err = (k: "name" | "handle" | "kind" | "avatar") => ((tried || (k === "name" ? name : handle)) ? check.errors[k] : undefined);
  const needsWallet = onChain && !w.address;

  const connect = async () => {
    try { await api.wallet.connect?.(); } catch (e) { toast({ title: (e as Error).message, tone: "no" }); }
  };
  const checkEligibility = async () => {
    setChecking(true); setElig([]); setEligNote("");
    try {
      const it = api.wallet.checkEligibility();
      const rows: { step: string; ok: boolean }[] = [];
      let pass = false;
      for (;;) { const r = await it.next(); if (r.done) { pass = r.value; break; } rows.push(r.value); setElig([...rows]); }
      // A result is always shown: the steps above, and in words what they mean (Play creators need no pass).
      setEligNote(pass ? "This wallet has an eligibility pass." : "No eligibility pass on this wallet. Play mode doesn't need one.");
    } catch (e) { toast({ title: (e as Error).message, tone: "no" }); }
    setChecking(false);
  };
  const leadingOk = (() => { let n = 0; while (n < elig.length && elig[n]!.ok) n++; return n; })();
  const demo = async () => {
    setBusy(true);
    try { await api.studio.startDemo!(); nav("/studio/bond"); } catch (e) { toast({ title: (e as Error).message, tone: "no" }); }
    setBusy(false);
  };
  const pickPhoto = async (file: File | undefined) => {
    if (!file) return;
    try { setPhoto(await avatarFromFile(file)); setLook("photo"); }
    catch (e) { setLook(0); toast({ title: (e as Error).message, body: "Your mark uses the first colour instead.", tone: "no" }); }
  };
  const submit = async () => {
    setTried(true);
    if (!check.ok || needsWallet) return;
    setBusy(true);
    try {
      await api.studio.saveProfile(input);
      toast({ title: "Creator profile saved", body: `${input.name} is ready. Next, post your bond.`, tone: "yes" });
      nav("/studio/bond");
    } catch (e) { toast({ title: (e as Error).message, tone: "no" }); }
    setBusy(false);
  };

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <section className="surface rounded-[24px] p-5 md:p-6">
        <Micro>1 · Wallet</Micro>
        <h2 className="mt-1 text-h3">Connect the wallet you create from</h2>
        {onChain ? (
          <div className="mt-4 space-y-4">
            {w.address
              ? <div className="num break-all rounded-[14px] bg-white/[.04] px-4 py-3 text-[13px] text-fg-2 ring-1 ring-line-1">{w.address}</div>
              : <Button variant="primary" size="lg" className="w-full" onClick={connect}><Icon name="link" size={16} />Connect wallet</Button>}
            {w.address && (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span className="text-[14px] font-semibold">One human per wallet</span>
                  {w.eligible ? <Chip tone="yes"><Icon name="check" size={12} />Verified</Chip> : null}
                </div>
                {!w.eligible && <Button variant="secondary" size="md" className="w-full" disabled={checking} onClick={checkEligibility}>{checking ? "Checking…" : "Check eligibility"}</Button>}
                {elig.length > 0 && <StepRows steps={elig.map((x) => x.step)} done={leadingOk} />}
                {eligNote && !checking && <p role="status" className="text-[13px] leading-relaxed text-fg-3">{eligNote}</p>}
              </div>
            )}
          </div>
        ) : (
          <div className="mt-4 space-y-4">
            <p className="text-[13.5px] leading-relaxed text-fg-3">Sample data: no wallet needed.</p>
            {api.studio.startDemo && <Button variant="primary" size="lg" className="w-full" disabled={busy} onClick={demo}><Icon name="spark" size={16} />Try as demo creator</Button>}
          </div>
        )}
      </section>

      <section className="surface rounded-[24px] p-5 md:p-6">
        <Micro>2 · Profile</Micro>
        <h2 className="mt-1 text-h3">Create your creator profile</h2>
        <div className="mt-5 flex items-center gap-4">
          <CreatorMark name={name.trim() || "Your name"} hue={hueFor(handle.trim() || name.trim() || "creator")} size={72} avatar={avatar} />
          <p className="min-w-0 text-[13px] leading-relaxed text-fg-3">This is the mark viewers see on your streams and markets.</p>
        </div>

        <div className="mt-6 space-y-5">
          <label className="block">
            <span className="text-[12.5px] text-fg-3">Name</span>
            <input value={name} maxLength={32} onChange={(e) => setName(e.target.value)} placeholder="Nova Ruiz" className={cn(inputCls, "mt-1.5")} />
            {err("name") && <span className="mt-1.5 block text-[12.5px] text-no">{err("name")}</span>}
          </label>

          <label className="block">
            <span className="text-[12.5px] text-fg-3">Handle</span>
            <input value={handle} maxLength={20} spellCheck={false} autoCapitalize="none" onChange={(e) => setHandle(e.target.value.toLowerCase())} placeholder="nova_live" className={cn(inputCls, "num mt-1.5")} />
            <span className="mt-1.5 block text-[12px] text-fg-3">3 to 20 letters, numbers or underscores. Lowercase, and unique.</span>
            {err("handle") && <span className="mt-1 block text-[12.5px] text-no">{err("handle")}</span>}
          </label>

          <div>
            <span className="text-[12.5px] text-fg-3">Category</span>
            <div role="radiogroup" aria-label="Category" className="mt-1.5 grid gap-2 sm:grid-cols-3">
              {KINDS.map((k) => (
                <button key={k.v} role="radio" aria-checked={kind === k.v} onClick={() => setKind(k.v)} className={cn("h-11 rounded-[14px] border px-4 text-[14px] font-semibold transition", kind === k.v ? "border-tally/50 bg-tally-soft text-fg-1" : "border-line-1 text-fg-2 hover:border-line-2 hover:text-fg-1")}>{k.l}</button>
              ))}
            </div>
            {err("kind") && <span className="mt-1.5 block text-[12.5px] text-no">{err("kind")}</span>}
          </div>

          <div>
            <span className="text-[12.5px] text-fg-3">Avatar</span>
            <div className="mt-1.5 flex flex-wrap gap-2">
              <button aria-label="Generated portrait" aria-pressed={look === "generated"} onClick={() => setLook("generated")} className={cn("h-11 rounded-[14px] border px-4 text-[13.5px] font-semibold", look === "generated" ? "border-tally/50 bg-tally-soft text-fg-1" : "border-line-1 text-fg-2 hover:text-fg-1")}>Generated</button>
              {SWATCHES.map((hex, i) => (
                <button key={hex} aria-label={`Colour ${i + 1}`} aria-pressed={look === i} onClick={() => setLook(i)} className={cn("h-11 w-11 rounded-full ring-2 ring-offset-2 ring-offset-ink-0 transition", look === i ? "ring-fg-1" : "ring-transparent")} style={{ background: hex }} />
              ))}
            </div>
            <label className="mt-3 inline-flex h-11 cursor-pointer items-center gap-2 rounded-[14px] border border-line-1 px-4 text-[14px] font-semibold text-fg-1 hover:bg-white/[.06]">
              <Icon name="plus" size={15} />{photo ? "Replace photo" : "Upload photo"}
              <input type="file" accept="image/*" className="sr-only" onChange={(e) => { void pickPhoto(e.target.files?.[0]); e.target.value = ""; }} />
            </label>
            {look === "photo" && photo && <span className="ml-3 text-[12.5px] text-fg-3">Cropped to a square.</span>}
            {err("avatar") && <span className="mt-1.5 block text-[12.5px] text-no">{err("avatar")}</span>}
          </div>
        </div>

        {needsWallet && <p className="mt-6 text-[13px] text-fg-3">Connect your wallet first, then create the profile.</p>}
        <div className="mt-6">
          <Button variant="primary" size="lg" className="w-full" disabled={busy || needsWallet} onClick={submit}>{busy ? "Creating…" : "Create creator profile"}</Button>
        </div>
      </section>
    </div>
  );
}
