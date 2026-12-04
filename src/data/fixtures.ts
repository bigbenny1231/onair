/** All names, numbers and handles here are fictional. Bond, exposure and pool figures are SOL-equivalent (Play shows points). */
import type { Coin, Creator, Perp, SegmentMarket, Stream, Vault } from "./types";

const m = (n: string) => ({ video: `${import.meta.env.BASE_URL}media/${n}.mp4`, poster: `${import.meta.env.BASE_URL}media/${n}.jpg` });
/** House channels have no video: the browser draws them from the house tick feed. The poster is a still of the renderer. */
const house = (n: string) => ({ video: "", poster: `${import.meta.env.BASE_URL}media/${n}.svg` });

export const creators: Creator[] = [
  { id: "nova", name: "Nova Kettle", handle: "novakettle", hue: "#ff7a59", verified: true, coin: "NOVA", bond: 15, exposure: 7.4, exposureCap: 12 },
  { id: "pulse", name: "Pulse Collective", handle: "pulsecollective", hue: "#c06bff", verified: true, coin: "PULSE", bond: 40, exposure: 19, exposureCap: 32 },
  { id: "marrow", name: "PixelMarrow", handle: "pixelmarrow", hue: "#56c2ff", verified: true, coin: "MARROW", bond: 22, exposure: 8.2, exposureCap: 17.6 },
  { id: "velvet", name: "Channel Velvet", handle: "channelvelvet", hue: "#ff5d8f", verified: true, coin: "VELVET", bond: 60, exposure: 21, exposureCap: 48 },
  { id: "studio01", name: "Onair Studio 01", handle: "onairstudio01", hue: "#ffc43d", verified: true, coin: "HILO", bond: 50, exposure: 31, exposureCap: 40, house: true },
  { id: "court", name: "Courtside Clash", handle: "courtsideclash", hue: "#3ddc97", verified: false, bond: 12, exposure: 3, exposureCap: 9.6 },
  { id: "bowl", name: "Rio Bowl Sessions", handle: "riobowl", hue: "#9bd85a", verified: false, bond: 8, exposure: 1.2, exposureCap: 6.4 },
  { id: "studio02", name: "Onair Studio 02", handle: "onairstudio02", hue: "#e7b75f", verified: true, coin: "BOTS", bond: 75, exposure: 29, exposureCap: 60, house: true },
  { id: "studio03", name: "Onair Studio 03", handle: "onairstudio03", hue: "#8fb8ff", verified: true, coin: "MATE", bond: 50, exposure: 12, exposureCap: 40, house: true },
  { id: "trials", name: "Tabletop Trials", handle: "tabletoptrials", hue: "#ff9f43", verified: false, bond: 10, exposure: 2.6, exposureCap: 8 },
];

export const streams: Stream[] = [
  { id: "botball", title: "Botball", creatorId: "studio02", category: "Gaming", kind: "house", renderer: "botball", grade: "R", ...house("botball"), viewers: 104512, coin: "BOTS", tagline: "Two AI coaches (Claude Haiku) pick the tactics for four robot cars while someone watches.", markets: 22, segment: "AI coaches", bust: "Blue concedes in the next 30 s?" },
  { id: "pulse-main", title: "Pulse Festival · Main Stage", creatorId: "pulse", category: "Music", kind: "creator", renderer: "livekit", grade: "M", ...m("festival-dj"), viewers: 61842, coin: "PULSE", tagline: "Headliner set. Call the drop.", markets: 11, segment: "Set 2 · 38:12" },
  { id: "night-run", title: "Night market run, Neo Harbor", creatorId: "nova", category: "IRL", kind: "creator", renderer: "livekit", grade: "M", ...m("night-market"), viewers: 22621, coin: "NOVA", tagline: "Eight stalls, one stomach, zero plan.", markets: 7, segment: "Stall 4 of 8" },
  { id: "hilo", title: "Higher or Lower", creatorId: "studio01", category: "Game Shows", kind: "house", renderer: "show", grade: "C", ...house("hilo"), viewers: 48215, coin: "HILO", tagline: "A fixed pack of facts, committed before air. Call higher or lower on each card.", markets: 14, segment: "Fact pack", bust: "Does the chain break on the next card?" },
  { id: "velvet-kitchen", title: "Velvet Kitchen Showdown · Finale", creatorId: "velvet", category: "Live TV", kind: "creator", renderer: "livekit", grade: "M", ...m("kitchen-grill"), viewers: 31904, coin: "VELVET", tagline: "Three chefs. One grill. Twelve minutes.", markets: 9, segment: "Course 3" },
  { id: "bullet-gauntlet", title: "Bullet Gauntlet · Lichess", creatorId: "marrow", category: "Gaming", kind: "creator", renderer: "livekit", grade: "F", ...m("ranked-streamer"), viewers: 38870, coin: "MARROW", tagline: "One-minute chess, ten games straight, moves signed by the Bridge.", markets: 8, segment: "Game 6 of 10", bust: "PixelMarrow flags in the next 30 s?" },
  { id: "engine-room", title: "Engine Room", creatorId: "studio03", category: "Gaming", kind: "house", renderer: "chess", grade: "R", ...house("engine-room"), viewers: 27140, coin: "MATE", tagline: "Stockfish rounds, plus an all-day Claude Haiku vs Claude Haiku game.", markets: 6, segment: "Stockfish rounds" },
  { id: "ranked", title: "Ranked climb, zero-death run", creatorId: "marrow", category: "Gaming", kind: "creator", renderer: "livekit", grade: "M", ...m("ranked-hands"), viewers: 61470, coin: "MARROW", tagline: "Zone 4. One life left on the account.", markets: 16, segment: "Zone 4 · 0:38" },
  { id: "dunk", title: "Courtside Dunk Clash", creatorId: "court", category: "Sports", kind: "creator", renderer: "livekit", grade: "M", ...m("dunk"), viewers: 12088, tagline: "Three attempts to land the 360.", markets: 5, segment: "Attempt 2 of 3" },
  { id: "skate", title: "Bowl session, golden hour", creatorId: "bowl", category: "Sports", kind: "creator", renderer: "livekit", grade: "M", ...m("skate-bowl"), viewers: 6402, tagline: "First clean frontside air wins the pot.", markets: 4, segment: "Run 6" },
  { id: "city-walk", title: "Midnight city walk", creatorId: "nova", category: "IRL", kind: "creator", renderer: "livekit", grade: "M", ...m("city-walk-vertical"), vertical: true, viewers: 9120, coin: "NOVA", tagline: "Chat picks every turn.", markets: 5, segment: "Block 12" },
  { id: "pour-duel", title: "Pour Duel · Round 9", creatorId: "trials", category: "Game Shows", kind: "creator", renderer: "livekit", grade: "M", ...m("pour-duel-vertical"), vertical: true, viewers: 18820, tagline: "Fill to the line. Don't spill.", markets: 6, segment: "Glass 3" },
  { id: "crosswalk", title: "Shibuya-style crossing cam", creatorId: "nova", category: "IRL", kind: "creator", renderer: "livekit", grade: "M", ...m("crosswalk"), viewers: 15233, tagline: "Count the umbrellas before the light turns.", markets: 6, segment: "Cycle 88" },
  { id: "beat-the-clock", title: "Beat the Clock · Pizza in 90", creatorId: "velvet", category: "Game Shows", kind: "creator", renderer: "livekit", grade: "C", ...m("pizza-clock"), viewers: 7710, coin: "VELVET", tagline: "Timed stunts. The host taps the clock, the answer was sealed before air.", markets: 3, segment: "Stunt 5" },
  { id: "stage-solo", title: "Late set · guitar solos only", creatorId: "pulse", category: "Music", kind: "creator", renderer: "livekit", grade: "M", ...m("guitar-vertical"), vertical: true, viewers: 8433, coin: "PULSE", tagline: "Does the solo cross four minutes?", markets: 4, segment: "Song 9" },
  { id: "target-toss", title: "Target Toss · Strawberry Run", creatorId: "trials", category: "Game Shows", kind: "creator", renderer: "livekit", grade: "M", ...m("strawberry-drop"), viewers: 11204, tagline: "Where does the next berry land?", markets: 5, segment: "Toss 18" },
];

/** "Bring your own game" examples for Studio. Switched on only after the publisher says yes in writing. */
export const creatorExamples = [
  { title: "Bullet Gauntlet", game: "Lichess", coin: "MARROW", creator: "PixelMarrow", feed: "Your own games through a personal API token", cleared: true },
  { title: "Overtime", game: "Rocket League", coin: "BOOST", creator: "Boostline", feed: "Stats API on port 49124", cleared: false },
  { title: "Clutch Hours", game: "CS2", coin: "CLUTCH", creator: "Clutch Hours", feed: "Game state integration", cleared: false },
];

export const questions: Record<string, string[]> = {
  "botball": ["Goal in the next 30 s?", "Does Red's press card score this window?", "Blue concedes in the next 30 s?"],
  "pulse-main": ["Does the drop hit before 0:30 on the clock?", "Confetti cannons fire this minute?", "Crowd chant overtakes the bass line?"],
  "night-run": ["Does Nova finish the volcano noodles in 30 seconds?", "Next stall serves something on a stick?", "Does she ask chat to pick the next stall?"],
  "hilo": ["Is the next price higher than $48?", "Is the next city bigger than Denver?", "Is the next film's opening weekend over $90M?", "Is the next bridge longer than 2 km?"],
  "velvet-kitchen": ["Flames reach the hood in the next 30 s?", "Chef Oro plates first this round?", "Judge tastes before the buzzer?"],
  "bullet-gauntlet": ["PixelMarrow wins this game?", "Queens come off in the next 30 s?", "PixelMarrow flags in the next 30 s?"],
  "engine-room": ["A blunder in the next 30 s?", "A check in the next 30 s?", "Does Claude capture a piece in the next 30 s?"],
  "ranked": ["Third elimination before zone close?", "Survives the next 30 seconds?", "Swaps loadout this round?"],
  "dunk": ["Lands the 360 on this attempt?", "Rim touches glass?"],
  "skate": ["Clean frontside air this run?", "Run lasts over 40 seconds?"],
  "city-walk": ["Chat picks LEFT at the next corner?", "A street musician appears in the next 30 s?"],
  "pour-duel": ["Pour stops within 2mm of the line?", "Foam over the rim?"],
  "crosswalk": ["More than 40 umbrellas this cycle?", "Light changes before 0:45?"],
  "beat-the-clock": ["Pie in the oven under 90 seconds?", "Dough tears on the stretch?"],
  "stage-solo": ["Solo goes past four minutes?", "Guitar gets tossed to the tech?"],
  "target-toss": ["Next berry lands in the left half?", "Two berries collide mid-air?"],
};

export const segmentMarkets: SegmentMarket[] = [
  { id: "s8", streamId: "botball", question: "Blue wins the set", yes: 58, volume: 241000, closesIn: "55m", kind: "Stream" },
  { id: "s1", streamId: "pulse-main", question: "Headliner plays 'Afterglow' as the closer", yes: 64, volume: 41200, closesIn: "48m", kind: "Stream" },
  { id: "s2", streamId: "pulse-main", question: "Set runs past 1:30 total", yes: 41, volume: 18840, closesIn: "1h 4m", kind: "Segment" },
  { id: "s3", streamId: "pulse-main", question: "Surprise guest appears on stage", yes: 22, volume: 30120, closesIn: "1h 4m", kind: "Stream" },
  { id: "s4", streamId: "night-run", question: "Nova tries all 8 stalls tonight", yes: 37, volume: 9830, closesIn: "2h 10m", kind: "Stream" },
  { id: "s5", streamId: "night-run", question: "Spice level 5 gets ordered", yes: 58, volume: 6120, closesIn: "31m", kind: "Segment" },
  { id: "s6", streamId: "hilo", question: "A chain of 8 before card 60", yes: 18, volume: 51200, closesIn: "22m", kind: "Segment" },
  { id: "s11", streamId: "engine-room", question: "Claude wins this game", yes: 46, volume: 88400, closesIn: "38m", kind: "Stream" },
  { id: "s7", streamId: "bullet-gauntlet", question: "PixelMarrow wins 7 of 10 tonight", yes: 47, volume: 122000, closesIn: "1h 20m", kind: "Stream" },
  { id: "s9", streamId: "velvet-kitchen", question: "Chef Oro wins the finale", yes: 43, volume: 88000, closesIn: "38m", kind: "Stream" },
  { id: "s10", streamId: "dunk", question: "360 landed in 3 attempts", yes: 52, volume: 4010, closesIn: "6m", kind: "Segment" },
  { id: "s12", streamId: "botball", question: "Blue wins the season", yes: 33, volume: 412000, closesIn: "4d", kind: "Season" },
];

function series(seed: number, n: number, start: number, vol: number, drift = 0): { time: number; value: number }[] {
  let s = seed; const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const out: { time: number; value: number }[] = []; let v = start;
  const now = Math.floor(Date.now() / 1000 / 60) * 60;
  for (let i = n; i > 0; i--) { v = Math.min(97, Math.max(3, v + (rnd() - 0.5) * vol + drift)); out.push({ time: now - i * 60, value: +v.toFixed(2) }); }
  return out;
}

export const perps: Perp[] = [
  { sym: "BOTS-SWEEP", title: "Blue sweeps the 5-match set", streamId: "botball", mark: 0, change24h: 0, oi: 61240, borrowPerHour: 0.0004, moment: true, series: series(7, 600, 58, 1.6, 0.02) },
  { sym: "CLAUDE-MATCH", title: "Claude wins the best-of-5 weekend", streamId: "engine-room", mark: 0, change24h: 0, oi: 42800, borrowPerHour: 0.0003, moment: false, series: series(11, 600, 52, 1.8, -0.008) },
  { sym: "VELVET-ORO", title: "Chef Oro wins the Velvet finale", streamId: "velvet-kitchen", mark: 0, change24h: 0, oi: 18240, borrowPerHour: 0.0005, moment: true, series: series(23, 600, 30, 1.5, 0.02) },
  { sym: "PULSE-AFTER", title: "Headliner closes with 'Afterglow'", streamId: "pulse-main", mark: 0, change24h: 0, oi: 24190, borrowPerHour: 0.0002, moment: true, series: series(41, 600, 55, 1.3, 0.01) },
  { sym: "MARROW-TEN", title: "PixelMarrow wins 7 of 10 tonight", streamId: "bullet-gauntlet", mark: 0, change24h: 0, oi: 9430, borrowPerHour: 0.0003, moment: false, series: series(53, 600, 44, 1.7, -0.01) },
  { sym: "HILO-TEN", title: "A 10-card chain on Higher or Lower tonight", streamId: "hilo", mark: 0, change24h: 0, oi: 30120, borrowPerHour: 0.0006, moment: true, series: series(67, 600, 22, 1.2, -0.004) },
].map((p) => { const last = p.series[p.series.length - 1].value; const first = p.series[p.series.length - 240].value; return { ...p, mark: last, change24h: +(last - first).toFixed(2) }; });

/** Holder ladder. Same five levels for every Show Coin; the Voter rung is written per creator. */
export const tiers = (sym: string, vote: string) => [
  { tier: "Fan", name: "Holder badge + emotes", hold: 1000, desc: `A $${sym} badge next to your name and animated emotes in chat`, icon: "chat" as const },
  { tier: "Voter", name: "Vote on what happens next", hold: 10000, desc: vote, icon: "vote" as const },
  { tier: "Insider", name: "Holder-only calls, +10% payouts", hold: 50000, desc: "Extra calls only holders see, with a 10% boost on winning payouts paid from the creator's coin fees", icon: "spark" as const },
  { tier: "Producer", name: "Propose challenges + first dibs", hold: 150000, desc: "Pitch challenges and markets to the holder vote; first dibs on merch drops", icon: "gift" as const },
  { tier: "Co-host", name: "Co-stream seat + meetups", hold: 500000, desc: "A monthly seat on the stream and invites to holder meetups", icon: "studio" as const },
];

/** Supply is in millions sold on the curve; every coin graduates at 47M (85 SOL raised, decision 13). */
export const coins: Coin[] = [
  { sym: "NOVA", name: "Nova Kettle", creatorId: "nova", pitch: "Pick Nova's next city and dish", hue: "#ff7a59", supply: 32, maxSupply: 47, holders: 6412, change24h: 18.4, perks: tiers("NOVA", "Vote on Nova's next stall, dish and city"),
    votes: [{ id: "v1", q: "Next city stream: Lumen Bay or Coral Springs?", options: ["Lumen Bay", "Coral Springs"], split: 58, endsIn: "6h", spawnsMarket: true }, { id: "v2", q: "Add a spice-level over/under to every food run?", options: ["Yes", "No"], split: 81, endsIn: "1d", spawnsMarket: true }, { id: "v3", q: "Send 10% of perk revenue to the community fund?", options: ["Yes", "No"], split: 73, endsIn: "3d", spawnsMarket: false }],
    fund: { title: "Neo Harbor street vendor fund", raised: 412, goal: 600, backers: 1277 },
    topHolders: [{ name: "drift_owl", amount: 30.8 }, { name: "grainfield", amount: 17.5 }, { name: "hexapod_jo", amount: 12.4 }, { name: "orbit.otter", amount: 9.6 }, { name: "quartzfox", amount: 7.8 }] },
  { sym: "PULSE", name: "Pulse Collective", creatorId: "pulse", pitch: "Pick the encore, live", hue: "#c06bff", supply: 41, maxSupply: 47, holders: 14880, change24h: 6.2, perks: tiers("PULSE", "Vote on the encore and the next set's opener"),
    votes: [{ id: "v4", q: "Encore song: 'Afterglow' or 'Low Tide'?", options: ["Afterglow", "Low Tide"], split: 66, endsIn: "40m", spawnsMarket: true }], fund: { title: "Free tickets for the Harbor youth choir", raised: 188, goal: 250, backers: 940 },
    topHolders: [{ name: "sable.sun", amount: 41.2 }, { name: "mintcondor", amount: 22.1 }, { name: "neonmilo", amount: 14.9 }, { name: "velvet.pilot", amount: 9.2 }, { name: "luma_byte", amount: 6.1 }] },
  { sym: "MARROW", name: "PixelMarrow", creatorId: "marrow", pitch: "Choose PixelMarrow's next gauntlet", hue: "#56c2ff", supply: 23, maxSupply: 47, holders: 4120, change24h: -4.8, perks: tiers("MARROW", "Vote on the next gauntlet's opening and time control"),
    votes: [{ id: "v5", q: "Next gauntlet: only the King's Gambit or no castling?", options: ["King's Gambit", "No castling"], split: 44, endsIn: "2d", spawnsMarket: true }],
    topHolders: [{ name: "quartzfox", amount: 18.2 }, { name: "tiny_vortex", amount: 11.0 }, { name: "drift_owl", amount: 8.4 }, { name: "grainfield", amount: 5.1 }, { name: "orbit.otter", amount: 3.3 }] },
  { sym: "HILO", name: "Onair Studio 01", creatorId: "studio01", pitch: "Holder-only rounds with boosted payouts", pitchAt: 2, hue: "#ffc43d", supply: 36, maxSupply: 47, holders: 9877, change24h: 11.1, perks: tiers("HILO", "Vote on the next pack's theme and the host's catchphrase"),
    votes: [{ id: "v6", q: "Next pack: box office or city sizes?", options: ["Box office", "City sizes"], split: 69, endsIn: "12h", spawnsMarket: true }],
    topHolders: [{ name: "luma_byte", amount: 24.4 }, { name: "hexapod_jo", amount: 19.9 }, { name: "mintcondor", amount: 10.6 }, { name: "sable.sun", amount: 7.7 }, { name: "neonmilo", amount: 5.0 }] },
  { sym: "VELVET", name: "Channel Velvet", creatorId: "velvet", pitch: "Pick the secret ingredient", hue: "#ff5d8f", supply: 27, maxSupply: 47, holders: 7310, change24h: 2.4, perks: tiers("VELVET", "Vote on the secret ingredient and next season's theme"),
    votes: [{ id: "v7", q: "Season 4 theme: street food or fine dining?", options: ["Street food", "Fine dining"], split: 62, endsIn: "4d", spawnsMarket: false }],
    topHolders: [{ name: "velvet.pilot", amount: 28.5 }, { name: "grainfield", amount: 14.2 }, { name: "quartzfox", amount: 9.9 }, { name: "drift_owl", amount: 6.3 }, { name: "tiny_vortex", amount: 4.2 }] },
  { sym: "BOTS", name: "Onair Studio 02", creatorId: "studio02", pitch: "Holder-only calls with boosted payouts", pitchAt: 2, hue: "#e7b75f", supply: 44, maxSupply: 47, holders: 21004, change24h: 3.9, perks: tiers("BOTS", "Vote on the next arena and the coaches' new tactic card"),
    votes: [{ id: "v8", q: "Next arena: ice pitch or desert pitch?", options: ["Ice pitch", "Desert pitch"], split: 55, endsIn: "5d", spawnsMarket: false }],
    topHolders: [{ name: "mintcondor", amount: 52.3 }, { name: "sable.sun", amount: 33.0 }, { name: "orbit.otter", amount: 20.1 }, { name: "luma_byte", amount: 12.8 }, { name: "hexapod_jo", amount: 8.0 }] },
  { sym: "MATE", name: "Onair Studio 03", creatorId: "studio03", pitch: "Vote on tonight's headline opening", pitchAt: 1, hue: "#8fb8ff", supply: 18, maxSupply: 47, holders: 3312, change24h: 7.7, perks: tiers("MATE", "Vote on the headline game's opening and time control"),
    votes: [{ id: "v9", q: "Headline opening: Sicilian or Queen's Gambit?", options: ["Sicilian", "Queen's Gambit"], split: 51, endsIn: "7h", spawnsMarket: true }],
    topHolders: [{ name: "orbit.otter", amount: 14.1 }, { name: "quartzfox", amount: 9.4 }, { name: "neonmilo", amount: 6.6 }, { name: "drift_owl", amount: 4.0 }, { name: "grainfield", amount: 2.9 }] },
];

const vs = (seed: number, up: number) => { let s = seed; return Array.from({ length: 40 }, (_, i) => { s = (s * 9301 + 49297) % 233280; return 10 + i * up + (s / 233280) * 4; }); };
/** Sample vault figures for the mock. NAV change is the 30-day move of one share, not a promise of anything. */
export const vaults: Vault[] = [
  { id: "sentinel", name: "Quorum Sentinel", tagline: "Seeds both sides of 30-second calls and rides", navChange30d: 1.8, tvl: 12267, agents: 5, quorum: [3, 5], risk: "Low", drawdown: 3.2, alloc: [["30-second call seeds", 70], ["Ride seeds", 30]], series: vs(3, 0.5), log: [["agent-1", "seeded YES 20 / NO 20 on call #48214, both sides equal"], ["agent-3", "paused seeds on Botball while a dispute is open"], ["agent-2", "collected 0.84 SOL from losing-pool fees"]] },
  { id: "oracle", name: "Quorum Oracle", tagline: "Liquidity for segment, stream and season markets on pm-AMM", navChange30d: 1.2, tvl: 19733, agents: 7, quorum: [4, 7], risk: "Low", drawdown: 2.1, alloc: [["Segment markets", 52], ["Season markets", 40], ["Stream markets", 8]], series: vs(5, 0.35), log: [["agent-4", "added 3% liquidity to 'Blue wins the set'"], ["agent-6", "paused quoting: dispute opened on #48190"]] },
  { id: "tempo", name: "Quorum Tempo", tagline: "Takes the other side of Odds Perps, max gain reserved at open", navChange30d: 2.9, tvl: 6133, agents: 4, quorum: [3, 4], risk: "Medium", drawdown: 9.4, alloc: [["Perp gain reserves", 72], ["pm-AMM hedges", 20], ["Free", 8]], series: vs(9, 0.7), log: [["agent-2", "hedged 400 units on BOTS-SWEEP"], ["agent-1", "reserved 200 pts max gain on a 5x long"]] },
  { id: "herald", name: "Quorum Herald", tagline: "Deepens Show Coin pools", navChange30d: 3.4, tvl: 4067, agents: 3, quorum: [2, 3], risk: "High", drawdown: 14.8, alloc: [["Show Coin pools", 88], ["Free", 12]], series: vs(13, 0.9), log: [["agent-3", "added liquidity to the NOVA pool"], ["agent-1", "skipped BOTS: house coin, operator conflict"]] },
];

export const chatNames = ["mintcondor", "tiny_vortex", "hexapod_jo", "orbit.otter", "neonmilo", "sable.sun", "luma_byte", "velvet.pilot", "drift_owl", "grainfield", "quartzfox"];
export const chatLines = ["called it 🔥", "YES all day", "panel never misses", "my points are cooked", "that wobble though", "proof matched, clean", "the streamer bond makes this fair", "longing the season odds", "no way this hits", "holders picked this round", "LETS GOOO", "chat is so locked in", "30-second calls are too fun", "I'm in for 50"];
export const hueFor = (s: string) => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360; return `hsl(${h} 70% 66%)`; };
