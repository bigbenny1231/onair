// Probe: real Google Chrome publishes a fake camera (H.264 + Opus) over WHIP the way src/lib/phoneCamera.ts does
// (no iceServers, send-only, H.264 preferred), and reports ICE progress and the selected candidate pair.
// Env: WHIP_URL, WHIP_TOKEN, HOLD_S, LABEL
import { chromium } from "playwright-core";
import http from "node:http";
const { WHIP_URL, WHIP_TOKEN, LABEL = "" } = process.env;
const HOLD_S = Number(process.env.HOLD_S ?? 20);
const srv = http.createServer((_q, r) => { r.setHeader("content-type", "text/html"); r.end("<!doctype html><title>p</title>"); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome", args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] });
const page = await browser.newPage();
let resource;
await page.exposeFunction("whipPost", async (sdp) => {
  const r = await fetch(WHIP_URL, { method: "POST", headers: { "content-type": "application/sdp", authorization: `Bearer ${WHIP_TOKEN}` }, body: sdp });
  const loc = r.headers.get("location"); resource = loc ? new URL(loc, WHIP_URL).href : undefined;
  return { status: r.status, body: await r.text() };
});
await page.exposeFunction("log", (m) => console.log(`[${LABEL}] ${m}`));
await page.goto(`http://127.0.0.1:${srv.address().port}/`);
const result = await page.evaluate(async (holdS) => {
  const t0 = performance.now(); const ts = () => ((performance.now() - t0) / 1000).toFixed(1) + "s";
  const s = await navigator.mediaDevices.getUserMedia({ video: { width: 1280, height: 720 }, audio: true });
  const pc = new RTCPeerConnection(); log(`${ts()} start`);
  pc.addEventListener("connectionstatechange", () => log(`${ts()} connection ${pc.connectionState}`));
  pc.addEventListener("iceconnectionstatechange", () => log(`${ts()} ice ${pc.iceConnectionState}`));
  for (const t of s.getTracks()) pc.addTransceiver(t, { direction: "sendonly", streams: [s] });
  const codecs = RTCRtpReceiver.getCapabilities("video").codecs;
  const h264 = codecs.filter((c) => c.mimeType === "video/H264");
  log(`H.264 codecs in this Chrome: ${h264.length}`);
  const vt = pc.getTransceivers().find((t) => t.sender.track?.kind === "video");
  if (h264.length) vt.setCodecPreferences([...h264, ...codecs.filter((c) => /rtx|red|ulpfec/.test(c.mimeType))]);
  await pc.setLocalDescription(await pc.createOffer());
  await new Promise((r) => { if (pc.iceGatheringState === "complete") r(); pc.addEventListener("icegatheringstatechange", () => pc.iceGatheringState === "complete" && r()); setTimeout(r, 2000); });
  const cands = (pc.localDescription.sdp.match(/a=candidate:.*/g) || []).map((c) => c.split(" ").slice(2, 8).join(" "));
  log(`offer candidates: ${cands.join(" | ") || "none"}`);
  const r = await whipPost(pc.localDescription.sdp);
  log(`WHIP POST ${r.status}`);
  if (r.status !== 201) return { ok: false, why: r.body.slice(0, 200) };
  await pc.setRemoteDescription({ type: "answer", sdp: r.body });
  const until = performance.now() + 20000;
  while (pc.connectionState !== "connected" && performance.now() < until && pc.connectionState !== "failed") await new Promise((z) => setTimeout(z, 200));
  if (pc.connectionState !== "connected") return { ok: false, why: `never connected: ${pc.connectionState}` };
  await new Promise((z) => setTimeout(z, holdS * 1000));
  const st = await pc.getStats(); let pair, out = {};
  st.forEach((x) => { if (x.type === "candidate-pair" && x.nominated && x.state === "succeeded") pair = x; if (x.type === "outbound-rtp") out[x.kind] = x.bytesSent; });
  const lc = pair && st.get(pair.localCandidateId), rc = pair && st.get(pair.remoteCandidateId);
  const sel = pair ? `${lc.protocol}/${lc.candidateType} -> ${rc.protocol}/${rc.address}:${rc.port}` : "?";
  pc.close();
  return { ok: true, sel, out };
}, HOLD_S);
console.log(`[${LABEL}] RESULT ${JSON.stringify(result)}`);
if (resource) await fetch(resource, { method: "DELETE", headers: { authorization: `Bearer ${WHIP_TOKEN}` } }).catch(() => {});
await browser.close(); srv.close();
