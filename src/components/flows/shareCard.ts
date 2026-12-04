/** Renders a 1080×1350 share card to a PNG blob using Canvas 2D (no server needed). */
import { tokens } from "@/design/tokens";
import { chainName, onChain } from "@/data";

export async function renderShareCard(o: { poster: string; question: string; side: string; outcome: string; won: boolean; payout: string; stake: string; stream: string; callId: string; ride?: { rungs: number; index: number } }) {
  const W = 1080, H = 1350; const c = document.createElement("canvas"); c.width = W; c.height = H; const x = c.getContext("2d")!;
  await document.fonts.ready;
  const img = await new Promise<HTMLImageElement>((res) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => res(i); i.src = o.poster; });
  x.fillStyle = tokens.color.ink[0]; x.fillRect(0, 0, W, H);
  if (img.width) { const s = Math.max(W / img.width, 760 / img.height); const iw = img.width * s, ih = img.height * s; x.drawImage(img, (W - iw) / 2, 0, iw, ih); }
  const g = x.createLinearGradient(0, 300, 0, 900); g.addColorStop(0, "rgba(6,6,8,0)"); g.addColorStop(1, "rgba(6,6,8,1)"); x.fillStyle = g; x.fillRect(0, 0, W, 900);
  x.fillStyle = tokens.color.ink[0]; x.fillRect(0, 900, W, H - 900);
  const accent = o.won ? tokens.color.yes.DEFAULT : tokens.color.no.DEFAULT;
  const rg = x.createRadialGradient(W / 2, 980, 10, W / 2, 980, 620); rg.addColorStop(0, o.won ? "rgba(35,229,161,.22)" : "rgba(255,63,107,.14)"); rg.addColorStop(1, "rgba(0,0,0,0)"); x.fillStyle = rg; x.fillRect(0, 500, W, 850);
  // ON AIR bug
  x.fillStyle = "rgba(0,0,0,.55)"; rr(x, 64, 64, 200, 56, 14); x.fill();
  x.fillStyle = tokens.color.tally.DEFAULT; x.shadowColor = tokens.color.tally.DEFAULT; x.shadowBlur = 24; x.beginPath(); x.arc(98, 92, 11, 0, Math.PI * 2); x.fill(); x.shadowBlur = 0;
  x.fillStyle = "#fff"; x.font = "700 24px 'Geist Variable', sans-serif"; x.fillText("ON AIR", 122, 101);
  x.fillStyle = "rgba(255,255,255,.75)"; x.font = "500 30px 'Geist Variable', sans-serif"; x.fillText(o.stream, 64, 640);
  x.fillStyle = "#fff"; x.font = "650 58px 'Inter Tight Variable', sans-serif"; wrap(x, o.question, 64, 720, W - 128, 66);
  x.fillStyle = accent; x.font = "700 30px 'Geist Variable', sans-serif"; x.fillText(o.ride ? "RODE IT" : o.won ? `CALLED IT · ${o.side}` : `RESULT · ${o.outcome}`, 64, 960);
  x.fillStyle = "#fff"; x.font = "600 170px 'Geist Mono Variable', monospace"; x.fillText(o.payout, 58, 1130);
  x.fillStyle = "rgba(255,255,255,.55)"; x.font = "500 30px 'Geist Mono Variable', monospace"; x.fillText(o.ride ? `Rode ${o.ride.rungs} rungs, ${o.ride.index.toFixed(1)}x, ${o.ride.rungs} proofs` : `stake ${o.stake} · call ${o.callId} · ${onChain ? `proof on ${chainName}` : "demo data"}`, 64, 1190);
  x.fillStyle = "rgba(255,255,255,.1)"; x.fillRect(64, 1236, W - 128, 2);
  x.fillStyle = "#fff"; x.font = "680 46px 'Inter Tight Variable', sans-serif"; x.fillText("onair", 64, 1300);
  x.fillStyle = "rgba(255,255,255,.5)"; x.font = "500 26px 'Geist Variable', sans-serif"; x.textAlign = "right"; x.fillText(onChain ? `Settled on ${chainName}` : "Concept demo · fictional", W - 64, 1296);
  return new Promise<Blob>((res) => c.toBlob((b) => res(b!), "image/png"));
}
function rr(x: CanvasRenderingContext2D, a: number, b: number, w: number, h: number, r: number) { x.beginPath(); x.roundRect(a, b, w, h, r); }
function wrap(x: CanvasRenderingContext2D, t: string, a: number, b: number, mw: number, lh: number) {
  const words = t.split(" "); let line = "", y = b;
  for (const w of words) { const test = line ? `${line} ${w}` : w; if (x.measureText(test).width > mw && line) { x.fillText(line, a, y); line = w; y += lh; } else line = test; }
  x.fillText(line, a, y);
}
