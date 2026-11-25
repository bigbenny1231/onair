/* Creator Studio shell: one Studio for whoever the current creator is. Hero, tabs, and the screen for the tab in the URL. */
import { useEffect, useRef } from "react";
import { Link, Navigate, useLocation, useNavigate } from "react-router-dom";
import { AnimatePresence, motion } from "framer-motion";
import { Icon } from "@/components/icons";
import { Button, Chip, LiveBadge, Micro, Tabs } from "@/components/ui";
import { Page } from "@/components/layout/Shell";
import { StreamVideo } from "@/components/media/StreamVideo";
import { CreatorMark } from "@/components/marks";
import { fmt, useOwn, useStudio } from "@/data";
import { ease } from "@/design/tokens";
import { Become } from "./studio/Become";
import { Overview } from "./studio/Overview";
import { GoLive } from "./studio/GoLive";
import { ConnectGame } from "./studio/ConnectGame";
import { PostBond } from "./studio/Bond";
import { Launch } from "./studio/Launch";
import { CoinScreen } from "./studio/CoinScreen";
import { Earnings } from "./studio/Earnings";
import { ShowPackScreen } from "./studio/ShowPack";
import { HostConsole } from "./studio/HostConsole";

type Tab = "overview" | "live" | "game" | "bond" | "launch" | "coin" | "earnings" | "show" | "host";
const TABS: { v: Tab; l: string }[] = [
  { v: "overview", l: "Overview" }, { v: "live", l: "Go live" }, { v: "game", l: "Connect game" }, { v: "bond", l: "Bond" }, { v: "launch", l: "Markets" },
  { v: "coin", l: "Show Coin" }, { v: "earnings", l: "Earnings" }, { v: "show", l: "Show pack" }, { v: "host", l: "Host console" },
];
const SCREENS: Record<Tab, () => JSX.Element | null> = {
  overview: Overview, live: GoLive, game: ConnectGame, bond: PostBond, launch: Launch, coin: CoinScreen, earnings: Earnings, show: ShowPackScreen, host: HostConsole,
};

export default function Studio() {
  const { pathname } = useLocation();
  const nav = useNavigate();
  const own = useOwn();
  const st = useStudio();
  const seg = pathname.replace(/^\/studio\/?/, "").split("/")[0] ?? "";
  const tabsWrap = useRef<HTMLDivElement>(null);
  const hasOwn = !!own;
  // Keep the selected tab in view in the phone tab strip on mount and on every route change (tab clicks, the bottom tab bar, deep links).
  // The strip may mount after the profile loads, so the effect also keys on hasOwn, and runs again after the first paint.
  useEffect(() => {
    const show = () => tabsWrap.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ inline: "center", block: "nearest" });
    show();
    const frame = requestAnimationFrame(show);
    return () => cancelAnimationFrame(frame);
  }, [pathname, hasOwn]);

  // No profile yet: only the step 1 screen exists. Every other Studio address goes there.
  if (!own) {
    if (seg !== "start") return <Navigate to="/studio/start" replace />;
    return (
      <Page className="pt-8">
        <div className="mb-8">
          <Micro>Creator</Micro>
          <h1 className="mt-1 text-[30px] font-semibold tracking-[-0.03em]">Creator Studio</h1>
        </div>
        <Become />
      </Page>
    );
  }

  // Profile exists: step 1 is done, and the old and renamed tab addresses still land on a screen.
  if (seg === "start") return <Navigate to={st.bond > 0 ? "/studio" : "/studio/bond"} replace />;
  if (seg === "new-coin") return <Navigate to="/studio/coin" replace />;
  const tab: Tab = TABS.some((t) => t.v === seg) ? (seg as Tab) : "overview";
  const Screen = SCREENS[tab];
  const c = own.creator;
  return (
    <Page className="pt-8">
      <section className="relative overflow-hidden rounded-[28px] border border-tally/20">
        {own.stream.video && <div className="absolute inset-0 opacity-40"><StreamVideo src={own.stream.video} poster={own.stream.poster} /></div>}
        <div className="absolute inset-0 bg-gradient-to-r from-ink-0 via-ink-0/85 to-ink-0/40" />
        <div className="relative flex flex-wrap items-center gap-5 p-6 md:p-8">
          <CreatorMark name={c.name} hue={c.hue} size={64} live={st.live} verified={c.verified} avatar={st.profile?.avatar} />
          <div className="min-w-0 flex-1 basis-[12rem]">
            <div className="flex flex-wrap items-center gap-2"><span className="text-micro uppercase text-fg-3">Creator Studio</span>{st.live ? <LiveBadge label="ON AIR" /> : <Chip>Off air</Chip>}<Chip>{own.stream.category}</Chip></div>
            <h1 className="mt-1 break-words text-[30px] font-semibold tracking-[-0.03em]">{c.name}</h1>
            <div className="break-words text-[13.5px] text-fg-2">{own.stream.title} · {fmt(own.stream.viewers)} watching</div>
          </div>
          <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row">
            <Link to={`/live/${own.stream.id}`} className="w-full sm:w-auto"><Button variant="glass" size="lg" className="w-full px-4 sm:px-5"><Icon name="eye" size={16} />View as viewer</Button></Link>
            <Link to="/studio/launch" className="w-full sm:w-auto"><Button variant="tally" size="lg" className="w-full px-4 sm:px-5"><Icon name="plus" size={16} />New market</Button></Link>
          </div>
        </div>
      </section>
      <div ref={tabsWrap} className="scrollbar-none -mx-4 mt-6 overflow-x-auto px-4 md:mx-0 md:px-0">
        <Tabs className="w-max min-w-full" value={tab} onChange={(v) => nav(v === "overview" ? "/studio" : `/studio/${v}`)} options={TABS} />
      </div>
      <AnimatePresence mode="wait">
        <motion.div key={tab} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: 0.3, ease: ease.out }} className="mt-8">
          <Screen />
        </motion.div>
      </AnimatePresence>
    </Page>
  );
}
