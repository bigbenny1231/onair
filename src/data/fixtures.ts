/** All names, numbers and handles here are fictional. */
import type { Coin, Creator, Perp, SegmentMarket, Stream, Vault } from "./types";

const m = (n: string) => ({ video: `${import.meta.env.BASE_URL}media/${n}.mp4`, poster: `${import.meta.env.BASE_URL}media/${n}.jpg` });

export const creators: Creator[] = [
  { id: "nova", name: "Nova Kettle", handle: "novakettle", hue: "#ff7a59", verified: true, coin: "NOVA", bondUsdc: 1500, exposureUsdc: 740, exposureCap: 1200 },
  { id: "pulse", name: "Pulse Collective", handle: "pulsecollective", hue: "#c06bff", verified: true, coin: "PULSE", bondUsdc: 4000, exposureUsdc: 1900, exposureCap: 3200 },
  { id: "marrow", name: "PixelMarrow", handle: "pixelmarrow", hue: "#56c2ff", verified: true, coin: "MARROW", bondUsdc: 2200, exposureUsdc: 820, exposureCap: 1760 },
  { id: "velvet", name: "Channel Velvet", handle: "channelvelvet", hue: "#ff5d8f", verified: true, coin: "VELVET", bondUsdc: 6000, exposureUsdc: 2100, exposureCap: 4800 },
  { id: "chance", name: "Chance Studio 01", handle: "chancestudio01", hue: "#ffc43d", verified: true, coin: "FRUIT", bondUsdc: 5000, exposureUsdc: 3100, exposureCap: 4000 },
  { id: "court", name: "Courtside Clash", handle: "courtsideclash", hue: "#3ddc97", verified: false, bondUsdc: 1200, exposureUsdc: 300, exposureCap: 960 },
  { id: "bowl", name: "Rio Bowl Sessions", handle: "riobowl", hue: "#9bd85a", verified: false, bondUsdc: 800, exposureUsdc: 120, exposureCap: 640 },
  { id: "table", name: "Final Table Live", handle: "finaltable", hue: "#e7b75f", verified: true, coin: "TABLE", bondUsdc: 7500, exposureUsdc: 2900, exposureCap: 6000 },
];

export const streams: Stream[] = [
  { id: "pulse-main", title: "Pulse Festival · Main Stage", creatorId: "pulse", category: "Music", ...m("festival-dj"), viewers: 61842, coin: "PULSE", tagline: "Headliner set. Call the drop.", markets: 11, segment: "Set 2 · 38:12" },
  { id: "night-run", title: "Night market run, Neo Harbor", creatorId: "nova", category: "IRL", ...m("night-market"), viewers: 22621, coin: "NOVA", tagline: "Eight stalls, one stomach, zero plan.", markets: 7, segment: "Stall 4 of 8" },
  { id: "fruit-machine", title: "Fruit Machine · Round 212", creatorId: "chance", category: "Chance", ...m("fruit-machine"), viewers: 48215, coin: "FRUIT", tagline: "Verifiable reels. VRF on every spin.", markets: 14, segment: "Spin 37" },
  { id: "velvet-kitchen", title: "Velvet Kitchen Showdown · Finale", creatorId: "velvet", category: "Live TV", ...m("kitchen-grill"), viewers: 31904, coin: "VELVET", tagline: "Three chefs. One grill. Twelve minutes.", markets: 9, segment: "Course 3" },
  { id: "ranked", title: "Ranked to Apex, zero-death run", creatorId: "marrow", category: "Gaming", ...m("ranked-hands"), viewers: 61470, coin: "MARROW", tagline: "Zone 4. One life left on the account.", markets: 16, segment: "Zone 4 · 0:38" },
  { id: "final-table", title: "Final Table · Heads-up", creatorId: "table", category: "Game Shows", ...m("final-table"), viewers: 104512, coin: "TABLE", tagline: "Two stacks left. Every hand is a market.", markets: 22, segment: "Hand 141" },
  { id: "dunk", title: "Courtside Dunk Clash", creatorId: "court", category: "Sports", ...m("dunk"), viewers: 12088, tagline: "Three attempts to land the 360.", markets: 5, segment: "Attempt 2 of 3" },
  { id: "skate", title: "Bowl session, golden hour", creatorId: "bowl", category: "Sports", ...m("skate-bowl"), viewers: 6402, tagline: "First clean frontside air wins the pot.", markets: 4, segment: "Run 6" },
  { id: "city-walk", title: "Midnight city walk", creatorId: "nova", category: "IRL", ...m("city-walk-vertical"), vertical: true, viewers: 9120, coin: "NOVA", tagline: "Chat picks every turn.", markets: 5, segment: "Block 12" },
  { id: "pour-duel", title: "Pour Duel · Round 9", creatorId: "chance", category: "Chance", ...m("pour-duel-vertical"), vertical: true, viewers: 18820, coin: "FRUIT", tagline: "Fill to the line. Don't spill.", markets: 6, segment: "Glass 3" },
  { id: "crosswalk", title: "Shibuya-style crossing cam", creatorId: "nova", category: "IRL", ...m("crosswalk"), viewers: 15233, tagline: "Count the umbrellas before the light turns.", markets: 6, segment: "Cycle 88" },
  { id: "pizza-clock", title: "Pizza Clock · 90 seconds", creatorId: "velvet", category: "Live TV", ...m("pizza-clock"), viewers: 7710, coin: "VELVET", tagline: "Dough to oven in 90. Can she do it?", markets: 3, segment: "Pie 5" },
  { id: "stage-solo", title: "Late set · guitar solos only", creatorId: "pulse", category: "Music", ...m("guitar-vertical"), vertical: true, viewers: 8433, coin: "PULSE", tagline: "Does the solo cross four minutes?", markets: 4, segment: "Song 9" },
  { id: "drop-zone", title: "Drop Zone · Strawberry Run", creatorId: "chance", category: "Chance", ...m("strawberry-drop"), viewers: 11204, coin: "FRUIT", tagline: "Where does the next berry land?", markets: 5, segment: "Drop 18" },
];

export const questions: Record<string, string[]> = {
  "pulse-main": ["Does the drop hit before 0:30 on the clock?", "Confetti cannons fire this minute?", "Crowd chant overtakes the bass line?"],
  "night-run": ["Does Nova finish the volcano noodles in 60s?", "Next stall serves something on a stick?", "Does she ask chat to pick the next stall?"],
  "fruit-machine": ["Three cherries on the next spin?", "Any jackpot symbol in the next 5 spins?", "Reel 2 lands on a bell?"],
  "velvet-kitchen": ["Flames reach the hood in the next 60s?", "Chef Oro plates first this round?", "Judge tastes before the buzzer?"],
  "ranked": ["Third elimination before zone close?", "Survives the next 60 seconds?", "Swaps loadout this round?"],
  "final-table": ["Does the big stack go all in this hand?", "River is a heart?", "Pot crosses 2M chips?"],
  "dunk": ["Lands the 360 on this attempt?", "Rim touches glass?"],
  "skate": ["Clean frontside air this run?", "Run lasts over 40 seconds?"],
  "city-walk": ["Chat picks LEFT at the next corner?", "A street musician appears this minute?"],
  "pour-duel": ["Pour stops within 2mm of the line?", "Foam over the rim?"],
  "crosswalk": ["More than 40 umbrellas this cycle?", "Light changes before 0:45?"],
  "pizza-clock": ["Pie in the oven under 90 seconds?", "Dough tears on the stretch?"],
  "stage-solo": ["Solo goes past four minutes?", "Guitar gets tossed to the tech?"],
  "drop-zone": ["Next berry lands in the left half?", "Two berries collide mid-air?"],
};

export const segmentMarkets: SegmentMarket[] = [
  { id: "s1", streamId: "pulse-main", question: "Headliner plays 'Afterglow' as the closer", yes: 64, volume: 412000, closesIn: "48m", kind: "Stream" },
  { id: "s2", streamId: "pulse-main", question: "Set runs past 1:30 total", yes: 41, volume: 188400, closesIn: "1h 4m", kind: "Segment" },
  { id: "s3", streamId: "pulse-main", question: "Surprise guest appears on stage", yes: 22, volume: 301200, closesIn: "1h 4m", kind: "Stream" },
  { id: "s4", streamId: "night-run", question: "Nova tries all 8 stalls tonight", yes: 37, volume: 98300, closesIn: "2h 10m", kind: "Stream" },
  { id: "s5", streamId: "night-run", question: "Spice level 5 gets ordered", yes: 58, volume: 61200, closesIn: "31m", kind: "Segment" },
  { id: "s6", streamId: "fruit-machine", question: "Jackpot hits before spin 60", yes: 18, volume: 512000, closesIn: "22m", kind: "Segment" },
  { id: "s7", streamId: "ranked", question: "PixelMarrow hits Apex this week", yes: 47, volume: 1220000, closesIn: "4d", kind: "Season" },
  { id: "s8", streamId: "final-table", question: "Big stack wins the final table", yes: 71, volume: 2410000, closesIn: "55m", kind: "Stream" },
  { id: "s9", streamId: "velvet-kitchen", question: "Chef Oro wins the finale", yes: 43, volume: 880000, closesIn: "38m", kind: "Stream" },
  { id: "s10", streamId: "dunk", question: "360 landed in 3 attempts", yes: 52, volume: 40100, closesIn: "6m", kind: "Segment" },
];

function series(seed: number, n: number, start: number, vol: number, drift = 0): { time: number; value: number }[] {
  let s = seed; const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const out: { time: number; value: number }[] = []; let v = start;
  const now = Math.floor(Date.now() / 1000 / 60) * 60;
  for (let i = n; i > 0; i--) { v = Math.min(97, Math.max(3, v + (rnd() - 0.5) * vol + drift)); out.push({ time: now - i * 60, value: +v.toFixed(2) }); }
  return out;
}

export const perps: Perp[] = [
  { sym: "TABLE-BIG", title: "Big stack wins the final table", streamId: "final-table", mark: 0, change24h: 0, oi: 612400, funding: 0.0084, series: series(7, 600, 58, 1.6, 0.02) },
  { sym: "MARROW-APEX", title: "PixelMarrow hits Apex this week", streamId: "ranked", mark: 0, change24h: 0, oi: 428000, funding: -0.0031, series: series(11, 600, 52, 1.8, -0.008) },
  { sym: "VELVET-ORO", title: "Chef Oro wins the Velvet finale", streamId: "velvet-kitchen", mark: 0, change24h: 0, oi: 182400, funding: 0.012, series: series(23, 600, 30, 1.5, 0.02) },
  { sym: "PULSE-AFTER", title: "Headliner closes with 'Afterglow'", streamId: "pulse-main", mark: 0, change24h: 0, oi: 241900, funding: 0.0042, series: series(41, 600, 55, 1.3, 0.01) },
  { sym: "NOVA-EIGHT", title: "Nova tries all 8 stalls tonight", streamId: "night-run", mark: 0, change24h: 0, oi: 94300, funding: -0.006, series: series(53, 600, 44, 1.7, -0.01) },
  { sym: "FRUIT-JACK", title: "Fruit Machine jackpot before spin 60", streamId: "fruit-machine", mark: 0, change24h: 0, oi: 301200, funding: 0.0021, series: series(67, 600, 22, 1.2, -0.004) },
].map((p) => { const last = p.series[p.series.length - 1].value; const first = p.series[p.series.length - 240].value; return { ...p, mark: last, change24h: +(last - first).toFixed(2) }; });

/** Holder ladder. Same five levels for every Show Coin; the Voter rung is written per creator. */
const tiers = (sym: string, vote: string) => [
  { tier: "Fan", name: "Holder badge + emotes", hold: 1000, desc: `A $${sym} badge next to your name and animated emotes in chat`, icon: "chat" as const },
  { tier: "Voter", name: "Vote on what happens next", hold: 10000, desc: vote, icon: "vote" as const },
  { tier: "Insider", name: "Holder-only calls, +10% payouts", hold: 50000, desc: "Extra calls only holders see, with a 10% boost on winning payouts", icon: "spark" as const },
  { tier: "Producer", name: "Propose challenges + first dibs", hold: 150000, desc: "Pitch challenges and markets to the holder vote; first dibs on merch drops", icon: "gift" as const },
  { tier: "Co-host", name: "Co-stream seat + meetups", hold: 500000, desc: "A monthly seat on the stream and invites to holder meetups", icon: "studio" as const },
];

export const coins: Coin[] = [
  { sym: "NOVA", name: "Nova Kettle", creatorId: "nova", pitch: "Pick Nova's next city and dish", hue: "#ff7a59", supply: 546, maxSupply: 800, holders: 6412, change24h: 18.4, perks: tiers("NOVA", "Vote on Nova's next stall, dish and city"),
    votes: [{ id: "v1", q: "Next city stream: Lumen Bay or Coral Springs?", options: ["Lumen Bay", "Coral Springs"], split: 58, endsIn: "6h", spawnsMarket: true }, { id: "v2", q: "Add a spice-level over/under to every food run?", options: ["Yes", "No"], split: 81, endsIn: "1d", spawnsMarket: true }, { id: "v3", q: "Send 10% of perk revenue to the community fund?", options: ["Yes", "No"], split: 73, endsIn: "3d", spawnsMarket: false }],
    fund: { title: "Neo Harbor street vendor fund", raised: 412, goal: 600, backers: 1277 },
    topHolders: [{ name: "drift_owl", amount: 30.8 }, { name: "grainfield", amount: 17.5 }, { name: "hexapod_jo", amount: 12.4 }, { name: "orbit.otter", amount: 9.6 }, { name: "quartzfox", amount: 7.8 }] },
  { sym: "PULSE", name: "Pulse Collective", creatorId: "pulse", pitch: "Pick the encore, live", hue: "#c06bff", supply: 702, maxSupply: 800, holders: 14880, change24h: 6.2, perks: tiers("PULSE", "Vote on the encore and the next set's opener"),
    votes: [{ id: "v4", q: "Encore song: 'Afterglow' or 'Low Tide'?", options: ["Afterglow", "Low Tide"], split: 66, endsIn: "40m", spawnsMarket: true }], fund: { title: "Free tickets for the Harbor youth choir", raised: 188, goal: 250, backers: 940 },
    topHolders: [{ name: "sable.sun", amount: 41.2 }, { name: "mintcondor", amount: 22.1 }, { name: "neonmilo", amount: 14.9 }, { name: "velvet.pilot", amount: 9.2 }, { name: "luma_byte", amount: 6.1 }] },
  { sym: "MARROW", name: "PixelMarrow", creatorId: "marrow", pitch: "Choose PixelMarrow's next challenge", hue: "#56c2ff", supply: 388, maxSupply: 800, holders: 4120, change24h: -4.8, perks: tiers("MARROW", "Vote on the next run's challenge and loadout"),
    votes: [{ id: "v5", q: "Next challenge: pistols only or no-armor run?", options: ["Pistols only", "No armor"], split: 44, endsIn: "2d", spawnsMarket: true }],
    topHolders: [{ name: "quartzfox", amount: 18.2 }, { name: "tiny_vortex", amount: 11.0 }, { name: "drift_owl", amount: 8.4 }, { name: "grainfield", amount: 5.1 }, { name: "orbit.otter", amount: 3.3 }] },
  { sym: "FRUIT", name: "Chance Studio 01", creatorId: "chance", pitch: "Holder-only spins with boosted payouts", pitchAt: 2, hue: "#ffc43d", supply: 612, maxSupply: 800, holders: 9877, change24h: 11.1, perks: tiers("FRUIT", "Vote on new reel symbols and bonus rounds"),
    votes: [{ id: "v6", q: "Add a 'golden melon' reel symbol?", options: ["Add it", "Keep classic"], split: 69, endsIn: "12h", spawnsMarket: true }],
    topHolders: [{ name: "luma_byte", amount: 24.4 }, { name: "hexapod_jo", amount: 19.9 }, { name: "mintcondor", amount: 10.6 }, { name: "sable.sun", amount: 7.7 }, { name: "neonmilo", amount: 5.0 }] },
  { sym: "VELVET", name: "Channel Velvet", creatorId: "velvet", pitch: "Pick the secret ingredient", hue: "#ff5d8f", supply: 455, maxSupply: 800, holders: 7310, change24h: 2.4, perks: tiers("VELVET", "Vote on the secret ingredient and next season's theme"),
    votes: [{ id: "v7", q: "Season 4 theme: street food or fine dining?", options: ["Street food", "Fine dining"], split: 62, endsIn: "4d", spawnsMarket: false }],
    topHolders: [{ name: "velvet.pilot", amount: 28.5 }, { name: "grainfield", amount: 14.2 }, { name: "quartzfox", amount: 9.9 }, { name: "drift_owl", amount: 6.3 }, { name: "tiny_vortex", amount: 4.2 }] },
  { sym: "TABLE", name: "Final Table Live", creatorId: "table", pitch: "Holder-only hands with boosted payouts", pitchAt: 2, hue: "#e7b75f", supply: 744, maxSupply: 800, holders: 21004, change24h: 3.9, perks: tiers("TABLE", "Vote on blind levels and the next guest player"),
    votes: [{ id: "v8", q: "Blind levels: faster or slower next season?", options: ["Faster", "Slower"], split: 55, endsIn: "5d", spawnsMarket: false }],
    topHolders: [{ name: "mintcondor", amount: 52.3 }, { name: "sable.sun", amount: 33.0 }, { name: "orbit.otter", amount: 20.1 }, { name: "luma_byte", amount: 12.8 }, { name: "hexapod_jo", amount: 8.0 }] },
];

const vs = (seed: number, up: number) => { let s = seed; return Array.from({ length: 40 }, (_, i) => { s = (s * 9301 + 49297) % 233280; return 10 + i * up + (s / 233280) * 4; }); };
export const vaults: Vault[] = [
  { id: "sentinel", name: "Quorum Sentinel", tagline: "Market-makes 60-second calls", apr: 21.4, tvl: 12267, agents: 5, risk: "Low", drawdown: 3.2, alloc: [["60-second calls", 78], ["Segment markets", 16], ["Odds perps", 6]], series: vs(3, 0.5), log: [["agent-1", "quoted YES 52¢ / NO 48¢ on call #48214"], ["agent-3", "widened spread: volatility spike on Fruit Machine"], ["agent-2", "harvested 0.84 SOL in fees"]] },
  { id: "oracle", name: "Quorum Oracle", tagline: "Deep liquidity for segment & season markets", apr: 16.8, tvl: 19733, agents: 7, risk: "Low", drawdown: 2.1, alloc: [["Segment markets", 52], ["Season markets", 40], ["Show Coins", 8]], series: vs(5, 0.35), log: [["agent-4", "rebalanced 3% into PULSE-AFTER"], ["agent-6", "paused quoting: dispute opened on #48190"]] },
  { id: "tempo", name: "Quorum Tempo", tagline: "Captures funding on Odds Perps", apr: 34.9, tvl: 6133, agents: 4, risk: "Medium", drawdown: 9.4, alloc: [["Odds perps", 72], ["Segment markets", 15], ["60-second calls", 5], ["Show Coins", 8]], series: vs(9, 0.7), log: [["agent-2", "rebalanced: Team Velvet leads at break"], ["agent-1", "funding captured +0.012%/h on VELVET-ORO"]] },
  { id: "herald", name: "Quorum Herald", tagline: "Deepens Show Coin markets", apr: 41.2, tvl: 4067, agents: 3, risk: "High", drawdown: 14.8, alloc: [["Show Coins", 88], ["Odds perps", 12]], series: vs(13, 0.9), log: [["agent-3", "added liquidity to NOVA curve"], ["agent-1", "skipped TABLE: operator conflict"]] },
];

export const chatNames = ["mintcondor", "tiny_vortex", "hexapod_jo", "orbit.otter", "neonmilo", "sable.sun", "luma_byte", "velvet.pilot", "drift_owl", "grainfield", "quartzfox"];
export const chatLines = ["called it 🔥", "YES all day", "panel never misses", "my points are cooked", "that wobble though", "proof matched, clean", "the streamer bond makes this fair", "longing the season odds", "no way this hits", "holders picked this round", "LETS GOOO", "chat is so locked in", "60s calls are too fun", "I'm in for 50"];
export const hueFor = (s: string) => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360; return `hsl(${h} 70% 66%)`; };
