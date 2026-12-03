import { create } from "zustand";
import type { Mode, Position, Side } from "@/data/types";
import { plainMessage } from "@/lib/rpcErrors";

export type SheetState =
  | { k: "call"; streamId: string; callId: string; side: Side }
  | { k: "proof"; callId: string; streamId: string }
  | { k: "eligibility" }
  | { k: "onboarding"; step?: number }
  | { k: "vault"; id: string }
  | { k: "coin"; sym: string; streamId?: string; focus?: number }
  | { k: "share"; positionId: string }
  | { k: "shortcuts" };

export interface Toast { id: number; title: string; body?: string; tone?: "yes" | "no" | "tally" | "neutral"; icon?: string }
export interface Moment { position: Position; outcome: Side; streamId: string }

interface UI {
  mode: Mode; setMode: (m: Mode) => void;
  sheet: SheetState | null; open: (s: SheetState) => void; close: () => void;
  toasts: Toast[]; toast: (t: Omit<Toast, "id">) => void; dismiss: (id: number) => void;
  moment: Moment | null; setMoment: (m: Moment | null) => void;
  palette: boolean; setPalette: (v: boolean) => void;
  onboarded: boolean; setOnboarded: () => void;
  quickAmount: number; setQuickAmount: (v: number) => void;
  intro: boolean; setIntro: (v: boolean) => void;
}

let tid = 1;
const shouldSting = () => {
  try {
    if (typeof window === "undefined" || sessionStorage.getItem("onair.sting") === "1") return false;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || /[?&]nosting/.test(location.href)) return false;
    return true;
  } catch { return false; }
};
const seen = typeof localStorage !== "undefined" && localStorage.getItem("onair.onboarded") === "1";

export const useUI = create<UI>((set) => ({
  mode: "play", setMode: (mode) => set({ mode }),
  sheet: null, open: (sheet) => set({ sheet }), close: () => set({ sheet: null }),
  toasts: [],
  toast: (t) => { const id = tid++; const shown = { ...t, title: plainMessage(t.title) ?? t.title, ...(t.body !== undefined ? { body: plainMessage(t.body) } : {}) }; set((s) => ({ toasts: [...s.toasts.slice(-2), { ...shown, id }] })); setTimeout(() => set((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) })), 3600); },
  dismiss: (id) => set((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) })),
  moment: null, setMoment: (moment) => set({ moment }),
  palette: false, setPalette: (palette) => set({ palette }),
  onboarded: seen, setOnboarded: () => { try { localStorage.setItem("onair.onboarded", "1"); } catch { /* private mode */ } set({ onboarded: true }); },
  quickAmount: 100, setQuickAmount: (quickAmount) => set({ quickAmount }),
  intro: shouldSting(), setIntro: (intro) => { if (!intro) { try { sessionStorage.setItem("onair.sting", "1"); } catch { /* */ } } set({ intro }); },
}));
