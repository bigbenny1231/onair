import { useEffect, useId, type ReactNode } from "react";
import { Link, NavLink, useLocation, useNavigate } from "react-router-dom";
import { motion } from "framer-motion";
import { Icon } from "@/components/icons";
import { Logo } from "../brand/Logo";
import { Kbd } from "../ui";
import { Ticker } from "../ui/Ticker";
import { api, demoFallback, money, onChain, useServerStatus, useWallet } from "@/data";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { plainError } from "@/lib/rpcErrors";
import { spring } from "@/design/tokens";
import { haptic } from "@/hooks";
import { Identicon } from "@/components/marks";

export const NAV = [
  { to: "/", l: "Home", icon: "home" as const, k: "h" },
  { to: "/live", l: "Live", icon: "live" as const, k: "l" },
  { to: "/markets", l: "Markets", icon: "markets" as const, k: "m" },
  { to: "/coins", l: "Coins", icon: "coin" as const, k: "c" },
  { to: "/portfolio", l: "Portfolio", icon: "portfolio" as const, k: "p" },
] as const;
const STUDIO = [{ to: "/studio", l: "Overview" }, { to: "/studio/live", l: "Go live" }, { to: "/studio/launch", l: "Launch a market" }, { to: "/studio/coin", l: "Show Coin" }, { to: "/studio/earnings", l: "Earnings" }];

const isActive = (path: string, to: string) => (to === "/" ? path === "/" : path.startsWith(to));

export function ModeSwitch({ className }: { className?: string }) {
  const { mode, setMode, open } = useUI();
  const w = useWallet();
  const uid = useId();
  return (
    <div className={cn("relative flex rounded-full border border-line-1 bg-white/[.03] p-[3px]", className)} role="radiogroup" aria-label="Money mode">
      {(["play", "real"] as const).map((m) => (
        <button key={m} role="radio" aria-checked={mode === m} onClick={() => { haptic(5); if (m === "real" && !w.eligible) open({ k: "eligibility" }); else setMode(m); }}
          className={cn("relative z-10 h-7 rounded-full px-3 text-[12.5px] font-semibold transition-colors", mode === m ? (m === "play" ? "text-play" : "text-real") : "text-fg-3 hover:text-fg-2")}>
          {mode === m && <motion.span layoutId={`mode-pill-${uid}`} transition={spring.snappy} className={cn("absolute inset-0 -z-10 rounded-full", m === "play" ? "bg-play-soft ring-1 ring-play/30" : "bg-real-soft ring-1 ring-real/30")} />}
          {m === "play" ? "Play" : "Real"}
        </button>
      ))}
    </div>
  );
}

function Balance() {
  const mode = useUI((s) => s.mode); const w = useWallet();
  return (
    <Link to="/portfolio" onClick={(e) => { if (onChain && !w.address) { e.preventDefault(); void api.wallet.connect?.()?.catch((err: unknown) => useUI.getState().toast({ title: "Couldn't connect", body: plainError(err), tone: "no" })); } }} className="flex h-9 min-w-0 items-center gap-2 rounded-full border border-line-1 bg-white/[.03] pl-1 pr-3.5 transition hover:bg-white/[.06]">
      <span className="hidden shrink-0 xl:block"><Identicon seed="you" kind="you" tone={mode === "play" ? "#7d9dff" : "#f2c14e"} size={27} /></span>
      <Ticker value={w.balance[mode]} format={(n) => money(n, mode)} className="min-w-0 overflow-hidden text-[13px] font-semibold" flash />
    </Link>
  );
}

/** Shown above the header only when the solana build could not reach its indexer and runs on demo data. */
export function DemoNotice() {
  const server = useServerStatus();
  if (server === "retrying") return (
    <div role="status" className="border-b border-line-1 bg-white/[.04] px-4 py-2 text-center text-[13px] leading-snug text-fg-2 md:px-8">
      Can't reach the Onair server, retrying. Streams and numbers fill in once it answers.
    </div>
  );
  if (!demoFallback) return null;
  return (
    <div role="status" className="border-b border-line-1 bg-white/[.04] px-4 py-2 text-center text-[13px] leading-snug text-fg-2 md:px-8">
      Devnet servers can't be reached right now, so you're seeing demo data. Nothing here is on chain.
    </div>
  );
}

export function Header() {
  const { pathname } = useLocation();
  const studio = pathname.startsWith("/studio");
  const setPalette = useUI((s) => s.setPalette);
  const nav = useNavigate();
  return (
    <>
    <DemoNotice />
    <header className="sticky top-0 z-50 pt-[var(--safe-t)]">
      <div className="absolute inset-0 border-b border-line-1 bg-ink-0/90 backdrop-blur-2xl md:bg-ink-0/70 backdrop-saturate-150" />
      <div className="relative mx-auto flex h-16 max-w-[1440px] items-center gap-3 px-4 md:gap-3 xl:gap-6 md:px-8">
        <Link to="/" aria-label="Onair home" className="shrink-0"><Logo /></Link>
        {studio ? (
          <>
            <span title="Creator Studio" className="hidden h-8 shrink-0 items-center gap-2 rounded-full bg-tally-soft px-2.5 text-[12.5px] font-semibold text-tally xl:flex xl:px-3"><Icon name="studio" size={14} /><span className="hidden whitespace-nowrap xl:inline">Creator Studio</span></span>
            <nav className="hidden shrink-0 items-center gap-1 md:flex">{STUDIO.map((s) => <HeaderLink key={s.to} to={s.to} active={s.to === "/studio" ? pathname === "/studio" : pathname.startsWith(s.to)} label={s.l} group="studio" />)}</nav>
          </>
        ) : (
          <nav className="hidden shrink-0 items-center gap-1 md:flex" aria-label="Primary">{NAV.map((n) => <HeaderLink key={n.to} to={n.to} active={isActive(pathname, n.to)} label={n.l} live={n.to === "/live"} group="main" />)}</nav>
        )}
        <div className="ml-auto flex items-center gap-2 md:gap-3">
          <button onClick={() => setPalette(true)} className="hidden h-9 shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-full border border-line-1 bg-white/[.03] px-2.5 text-[13px] text-fg-3 transition hover:text-fg-1 lg:flex xl:justify-start xl:pl-3 xl:pr-2" aria-label="Search (Command K)"><Icon name="command" size={14} /><span className="hidden items-center gap-2 xl:flex"><span>Search streams, markets…</span><Kbd>⌘K</Kbd></span></button>
          {!studio && <Link to="/studio" aria-label="Go live" className="flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-tally-soft px-2.5 text-[13px] font-semibold text-tally transition hover:bg-tally/15 md:hidden"><Icon name="live" size={14} /><span>Go live</span></Link>}
          <button onClick={() => setPalette(true)} className="hidden h-9 w-9 place-items-center rounded-full text-fg-2 hover:bg-white/[.06] min-[400px]:grid lg:hidden" aria-label="Search"><Icon name="command" size={17} /></button>
          {studio ? <button onClick={() => nav("/")} aria-label="Viewer" className="hidden h-9 shrink-0 items-center md:flex gap-1.5 rounded-full border border-line-1 px-2.5 text-[13px] font-semibold text-fg-2 hover:text-fg-1 xl:px-3"><Icon name="arrowLeft" size={14} /><span className="hidden xl:inline">Viewer</span></button>
            : <Link to="/studio" className="hidden h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-tally-soft px-3 text-[13px] font-semibold text-tally transition hover:bg-tally/15 md:flex"><Icon name="live" size={14} />Go live</Link>}
          <ModeSwitch />
          <span className="hidden sm:block"><Balance /></span>
        </div>
      </div>
    </header>
    </>
  );
}

function HeaderLink({ to, active, label, live, group }: { to: string; active: boolean; label: string; live?: boolean; group: string }) {
  return (
    <NavLink to={to} className={cn("relative flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 text-[14px] font-semibold transition-colors xl:px-3.5", active ? "text-fg-1" : "text-fg-3 hover:text-fg-1")}>
      {active && <motion.span layoutId={`nav-${group}`} transition={spring.snappy} className="absolute inset-0 -z-0 rounded-full bg-white/[.08]" />}
      {live && <span className="live-dot relative h-1.5 w-1.5 rounded-full bg-tally" />}
      <span className="relative">{label}</span>
    </NavLink>
  );
}

export function TabBar() {
  const { pathname } = useLocation();
  const studio = pathname.startsWith("/studio");
  const sheet = useUI((s) => s.sheet);
  const items = studio ? [{ to: "/studio", l: "Overview", icon: "studio" as const }, { to: "/studio/live", l: "Live", icon: "live" as const }, { to: "/studio/launch", l: "Launch", icon: "markets" as const }, { to: "/studio/coin", l: "Coin", icon: "showcoin" as const }, { to: "/", l: "Viewer", icon: "arrowLeft" as const }] : NAV;
  const immersive = pathname === "/live" ;
  return (
    <motion.nav aria-label="Tabs" initial={false} animate={{ y: sheet ? 120 : 0 }} transition={spring.smooth}
      className={cn("fixed inset-x-0 bottom-0 z-[60] px-3 pb-[calc(8px+var(--safe-b))] md:hidden")}>
      <div className={cn("mx-auto flex max-w-[480px] rounded-[24px] p-1.5 shadow-float", immersive ? "bg-black/40 backdrop-blur-xl ring-1 ring-white/10" : "glass-strong !bg-[rgb(12,12,16)]")}>
        {items.map((n) => {
          const active = n.to === "/studio" ? pathname === "/studio" : isActive(pathname, n.to) && !(studio && n.to === "/");
          return (
            <NavLink key={n.to} to={n.to} onClick={() => haptic(4)} className={cn("relative flex flex-1 flex-col items-center gap-1 rounded-[18px] py-2 text-[10.5px] font-semibold transition-colors", active ? "text-fg-1" : "text-fg-3")}>
              {active && <motion.span layoutId="tab-pill" transition={spring.snappy} className="absolute inset-0 rounded-[18px] bg-white/[.09]" />}
              <span className="relative"><Icon name={n.icon} size={22} strokeWidth={active ? 2 : 1.6} />{n.to === "/live" && <span className="live-dot absolute -right-1 -top-0.5 h-1.5 w-1.5 rounded-full bg-tally" />}</span>
              <span className="relative whitespace-nowrap">{n.l}</span>
            </NavLink>
          );
        })}
      </div>
    </motion.nav>
  );
}

export function ModeRibbon() {
  const mode = useUI((s) => s.mode);
  return <div aria-hidden className={cn("h-[2px] w-full transition-colors duration-500", mode === "play" ? "bg-gradient-to-r from-transparent via-play/70 to-transparent" : "bg-gradient-to-r from-transparent via-real to-transparent")} />;
}

export function Footer() {
  return (
    <footer className="mx-auto mt-24 max-w-[1440px] border-t border-line-1 px-4 pb-32 pt-10 md:px-8 md:pb-14">
      <div className="flex flex-col justify-between gap-6 md:flex-row md:items-end">
        <div><Logo /><p className="mt-3 max-w-[380px] text-[13px] leading-relaxed text-fg-3">Watch live. Call the moment. Get paid when it's proven.{onChain ? "" : " Concept build; all names and numbers are fictional."}</p></div>
        <div className="flex flex-wrap gap-x-6 gap-y-2 text-[12.5px] text-fg-3"><span>Built on Solana</span><span>Calls settle on chain</span><span>Proof of Moment</span>{!onChain && <span>Video: Mixkit</span>}<a href="https://www.tradingview.com/" target="_blank" rel="noopener noreferrer" className="underline-offset-4 hover:text-fg-1 hover:underline">Charts by TradingView</a><Link to="/resolvers" className="underline-offset-4 hover:text-fg-1 hover:underline">Resolvers</Link>{!onChain && <Link to="/kit" className="underline-offset-4 hover:text-fg-1 hover:underline">Design kit</Link>}<Link to="/how-it-works" className="underline-offset-4 hover:text-fg-1 hover:underline">How the rooms work</Link></div>
      </div>
    </footer>
  );
}

/** global nav hotkeys (g then key) */
/** Solana mode: a toast when a stream this wallet follows goes live (indexer push). Nothing runs in the demo. */
export function useFollowPings() {
  const toast = useUI((s) => s.toast);
  useEffect(() => {
    if (!api.streams.subscribeLive) return;
    return api.streams.subscribeLive((id) => { void api.streams.get(id).then((s) => toast({ title: `${s?.title ?? "A stream you follow"} is live`, body: "Tap Live to jump in", tone: "tally" }), () => undefined); });
  }, [toast]);
}

export function useGlobalHotkeys() {
  const nav = useNavigate();
  const { setPalette, open } = useUI();
  useEffect(() => {
    let g = 0;
    const h = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement; if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setPalette(true); return; }
      if (e.key === "?") { open({ k: "shortcuts" }); return; }
      if (e.key.toLowerCase() === "g") { g = Date.now(); return; }
      if (Date.now() - g < 900) { const n = NAV.find((x) => x.k === e.key.toLowerCase()); if (n) { nav(n.to); g = 0; } }
    };
    window.addEventListener("keydown", h); return () => window.removeEventListener("keydown", h);
  }, [nav, setPalette, open]);
}
export const Page = ({ children, className }: { children: ReactNode; className?: string }) => <div className={cn("mx-auto w-full max-w-[1440px] px-4 md:px-8", className)}>{children}</div>;

/** One page header for every top-level route: kicker, display title, one-line sub, optional controls. */
export function PageHead({ kicker, title, sub, right }: { kicker: ReactNode; title: ReactNode; sub?: ReactNode; right?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-x-8 gap-y-5">
      <div className="min-w-0">
        <div className="flex items-center gap-2.5 text-micro uppercase text-fg-3"><span className="h-px w-6 bg-tally" />{kicker}</div>
        <h1 className="display mt-3 text-[40px] leading-[0.95] tracking-[-0.045em] md:text-[56px]">{title}</h1>
        {sub && <p className="mt-3 max-w-[560px] text-[15px] leading-relaxed text-fg-2">{sub}</p>}
      </div>
      {right}
    </header>
  );
}
