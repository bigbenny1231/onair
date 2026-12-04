import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { HashRouter, Route, Routes, useLocation } from "react-router-dom";
import { LayoutGroup, MotionConfig, motion } from "framer-motion";
import { Footer, Header, ModeRibbon, TabBar, useFollowPings, useGlobalHotkeys } from "@/components/layout/Shell";
import { Toaster } from "@/components/ui/Toaster";
import { useUI } from "@/state/ui";
import { ErrorBoundary } from "@/components/layout/ErrorBoundary";
import { useIsMobile } from "@/hooks";
import { onChain } from "@/data/source";
import Home from "@/routes/Home";
const Live = lazy(() => import("@/routes/Live"));
const StreamRoom = lazy(() => import("@/routes/StreamRoom"));
const Markets = lazy(() => import("@/routes/Markets"));
const PerpDetail = lazy(() => import("@/routes/Markets").then((m) => ({ default: m.PerpDetail })));

const Coins = lazy(() => import("@/routes/Coins"));
const CoinDetail = lazy(() => import("@/routes/Coins").then((m) => ({ default: m.CoinDetail })));
const Portfolio = lazy(() => import("@/routes/Portfolio"));
const Studio = lazy(() => import("@/routes/Studio"));
const Resolvers = lazy(() => import("@/routes/Resolvers"));
const Kit = lazy(() => import("@/routes/Kit"));
const HowItWorks = lazy(() => import("@/routes/HowItWorks"));
const IntroSting = lazy(() => import("@/components/brand/IntroSting"));
const Overlays = lazy(() => import("@/components/flows/Overlays"));

/** Fire `fn` once: on first interaction, or after the page has settled (keeps the boot path lean). */
function whenSettled(fn: () => void, ms = 3500) {
  let done = false;
  const go = () => { if (done) return; done = true; ["pointerdown", "keydown", "touchstart", "wheel"].forEach((e) => window.removeEventListener(e, go)); fn(); };
  ["pointerdown", "keydown", "touchstart", "wheel"].forEach((e) => window.addEventListener(e, go, { once: true, passive: true }));
  const arm = () => setTimeout(go, ms);
  if (document.readyState === "complete") arm(); else window.addEventListener("load", arm, { once: true });
}
function useSettled(ms?: number) {
  const [ok, set] = useState(false);
  useEffect(() => whenSettled(() => set(true), ms), [ms]);
  return ok;
}

function Sting() {
  const { intro, setIntro } = useUI();
  const done = useCallback(() => setIntro(false), [setIntro]);
  if (!intro) return null;
  return <Suspense fallback={<div className="fixed inset-0 z-[400] bg-ink-0" />}><IntroSting onDone={done} /></Suspense>;
}

// Warm route chunks after first paint so shared-element transitions never hit a Suspense fallback.
if (typeof window !== "undefined") {
  const warm = () => { void import("@/routes/StreamRoom"); void import("@/routes/Live"); void import("@/routes/Markets"); void import("@/routes/Coins"); void import("@/routes/Portfolio"); void import("@/routes/Studio"); };
  whenSettled(warm, 5000);
}

let firstPaint = true;

function RouteProgress() {
  const { pathname } = useLocation();
  const [k, setK] = useState(0);
  useEffect(() => setK((x) => x + 1), [pathname]);
  return <motion.div key={k} aria-hidden className="fixed left-0 top-0 z-[200] h-[2px] bg-tally shadow-[0_0_12px_rgba(255,79,26,.9)]" initial={{ width: "0%", opacity: 1 }} animate={{ width: "100%", opacity: 0 }} transition={{ width: { duration: 0.5, ease: [0.16, 1, 0.3, 1] }, opacity: { delay: 0.45, duration: 0.25 } }} />;
}

function PageSkeleton() {
  return <div className="mx-auto max-w-[1440px] space-y-6 px-4 pt-10 md:px-8"><div className="skeleton h-12 w-64" /><div className="grid gap-4 md:grid-cols-3"><div className="skeleton h-56" /><div className="skeleton h-56" /><div className="skeleton h-56" /></div></div>;
}

function Frame() {
  const location = useLocation();
  const mobile = useIsMobile();
  const mode = useUI((s) => s.mode);
  const { onboarded, open, intro } = useUI();
  useGlobalHotkeys();
  useFollowPings();
  const settled = useSettled(6000);
  const sheet = useUI((s) => s.sheet); const palette = useUI((s) => s.palette);
  useEffect(() => { window.scrollTo({ top: 0 }); }, [location.pathname]);
  useEffect(() => { if (!onboarded && !intro) { const t = setTimeout(() => open({ k: "onboarding" }), 500); return () => clearTimeout(t); } }, [intro]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { document.documentElement.dataset.mode = mode; }, [mode]);
  useEffect(() => { firstPaint = false; }, []);
  const immersive = mobile && location.pathname === "/live";
  return (
    <>
      <RouteProgress />
      {!immersive && <Header />}
      {!immersive && <ModeRibbon />}
      <LayoutGroup>
        <motion.main key={location.pathname} id="main" initial={firstPaint ? false : { opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }} className="min-h-[70vh]">
          <ErrorBoundary key={location.pathname}><Suspense fallback={<PageSkeleton />}>
            <Routes location={location}>
              <Route path="/" element={<Home />} />
              <Route path="/live" element={<Live />} />
              <Route path="/live/:id" element={<StreamRoom />} />
              <Route path="/markets" element={<Markets />} />
              <Route path="/markets/:sym" element={<PerpDetail />} />
              <Route path="/coins" element={<Coins />} />
              <Route path="/coins/:sym" element={<CoinDetail />} />
              <Route path="/portfolio" element={<Portfolio />} />
              <Route path="/studio/*" element={<Studio />} />
              <Route path="/resolvers" element={<Resolvers />} />
              {/* The design-system sheet draws sample marks and a random ticker: demo builds only, never a chain build. */}
              {!onChain && <Route path="/kit" element={<Kit />} />}
              <Route path="/how-it-works" element={<HowItWorks />} />
              <Route path="*" element={<Home />} />
            </Routes>
          </Suspense></ErrorBoundary>
        </motion.main>
      </LayoutGroup>
      {!immersive && <Footer />}
      <TabBar />
      {(settled || sheet || palette) && <Suspense fallback={null}><Overlays /></Suspense>}
      <Toaster />
      <div className="grain" aria-hidden />
      <Sting />
    </>
  );
}

export default function App() {
  return (
    <MotionConfig reducedMotion="user">
      <HashRouter>
        <a href="#main" onClick={(e) => { e.preventDefault(); const m = document.getElementById("main"); m?.setAttribute("tabindex", "-1"); m?.focus(); }} className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[300] focus:rounded-lg focus:bg-fg-1 focus:px-4 focus:py-2 focus:text-ink-0">Skip to content</a>
        <Frame />
      </HashRouter>
    </MotionConfig>
  );
}
