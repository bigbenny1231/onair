// Media rehearsal: a phone's WHIP publish with real media, as the web app does it (src/lib/phoneCamera.ts): one H.264 video and one Opus audio
// track, send-only, offered to the WHIP endpoint with a bearer token; then FFmpeg encodes a test pattern and a tone (libx264 constrained baseline,
// libopus 48 kHz stereo) to RTP on two local UDP ports, and every packet is written into the WebRTC tracks (werift rewrites SSRC, payload type
// and timestamps to the negotiated ones). Uses werift (a pure TypeScript WebRTC stack), installed by the CI job next to this file.
// Env:
//   WHIP_URL     the session's whipUrl (through Caddy)
//   WHIP_TOKEN   the session's whipToken (sent as "Authorization: Bearer <token>")
//   DURATION_S   seconds of media (default 30)
//   FFMPEG       the ffmpeg binary (default "ffmpeg")
//   NO_DELETE    if "1", the WHIP session is not DELETEd at the end (the publisher just vanishes)
// Prints "WHIP connected <location>" once ICE/DTLS are up, "WHIP media done" when FFmpeg finished, and exits 0 only when it all worked.
// SIGTERM ends it early (FFmpeg stopped, session DELETEd unless NO_DELETE), exit 0.
import { spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { MediaStreamTrack, RTCPeerConnection, RTCRtpCodecParameters } from "werift";

const url = process.env.WHIP_URL;
const token = process.env.WHIP_TOKEN;
const durationS = Number(process.env.DURATION_S ?? 30);
const fail = (m) => { console.error(`FAIL: ${m}`); process.exit(1); };
if (!url || !token) fail("WHIP_URL and WHIP_TOKEN are required");

const bind = () => new Promise((res) => { const s = createSocket("udp4"); s.bind(0, "127.0.0.1", () => res(s)); });
const [vSock, aSock] = await Promise.all([bind(), bind()]);

const pc = new RTCPeerConnection({
  codecs: {
    video: [new RTCRtpCodecParameters({
      mimeType: "video/H264", clockRate: 90000,
      rtcpFeedback: [{ type: "nack" }, { type: "nack", parameter: "pli" }],
      parameters: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
    })],
    audio: [new RTCRtpCodecParameters({ mimeType: "audio/opus", clockRate: 48000, channels: 2 })],
  },
});
const video = new MediaStreamTrack({ kind: "video" });
const audio = new MediaStreamTrack({ kind: "audio" });
pc.addTransceiver(video, { direction: "sendonly" });
pc.addTransceiver(audio, { direction: "sendonly" });
await pc.setLocalDescription(await pc.createOffer());
const gatherUntil = Date.now() + 8000;
while (pc.iceGatheringState !== "complete" && Date.now() < gatherUntil) await new Promise((s) => setTimeout(s, 100));

const r = await fetch(url, { method: "POST", headers: { "content-type": "application/sdp", authorization: `Bearer ${token}` }, body: pc.localDescription.sdp });
const body = await r.text();
if (r.status !== 201) fail(`WHIP POST answered ${r.status}: ${body.slice(0, 300)}`);
const loc = r.headers.get("location");
const resource = loc ? new URL(loc, url).toString() : undefined;
await pc.setRemoteDescription({ type: "answer", sdp: body });

const connectedBy = Date.now() + 20_000;
while (pc.connectionState !== "connected") {
  if (pc.connectionState === "failed" || pc.connectionState === "closed" || Date.now() > connectedBy) fail(`WebRTC never connected (state ${pc.connectionState})`);
  await new Promise((s) => setTimeout(s, 100));
}
console.log(`WHIP connected ${loc}`);

const sent = { video: 0, audio: 0 };
vSock.on("message", (m) => { sent.video++; video.writeRtp(m); });
aSock.on("message", (m) => { sent.audio++; audio.writeRtp(m); });

// x264 without a global header repeats SPS/PPS before every IDR (one a second here), as a phone's encoder does on each keyframe
const ff = spawn(process.env.FFMPEG ?? "ffmpeg", [
  // -re and -t on each input: both are read in real time and end together
  "-hide_banner", "-loglevel", "warning", "-nostdin",
  "-re", "-t", String(durationS), "-f", "lavfi", "-i", "testsrc=size=640x360:rate=30",
  "-re", "-t", String(durationS), "-f", "lavfi", "-i", "sine=frequency=1000:sample_rate=48000",
  "-map", "0:v", "-c:v", "libx264", "-profile:v", "baseline", "-level", "3.1", "-preset", "veryfast", "-tune", "zerolatency", "-pix_fmt", "yuv420p",
  "-g", "30", "-keyint_min", "30", "-b:v", "800k", "-f", "rtp", "-payload_type", "96", "-pkt_size", "1100", `rtp://127.0.0.1:${vSock.address().port}`,
  "-map", "1:a", "-c:a", "libopus", "-b:a", "64k", "-ar", "48000", "-ac", "2", "-f", "rtp", "-payload_type", "111", `rtp://127.0.0.1:${aSock.address().port}`,
], { stdio: ["ignore", "ignore", "inherit"] });

let ending = false;
async function end(code) {
  if (ending) return;
  ending = true;
  ff.kill("SIGTERM");
  if (resource && process.env.NO_DELETE !== "1") {
    const d = await fetch(resource, { method: "DELETE", headers: { authorization: `Bearer ${token}` } }).catch((e) => ({ status: e.message }));
    console.log(`DELETE ${loc} -> ${d.status}`);
  }
  await pc.close().catch(() => undefined);
  vSock.close(); aSock.close();
  console.log(`RTP packets written: video ${sent.video}, audio ${sent.audio}`);
  process.exit(code);
}
process.on("SIGTERM", () => void end(0));
process.on("SIGINT", () => void end(0));
pc.connectionStateChange.subscribe((s) => { if ((s === "failed" || s === "closed") && !ending) { console.error(`FAIL: WebRTC ${s} during the publish`); void end(1); } });
ff.on("exit", (c) => {
  if (ending) return;
  if (c !== 0) { console.error(`FAIL: ffmpeg exited ${c}`); void end(1); return; }
  if (sent.video < 100 || sent.audio < 100) { console.error(`FAIL: too few RTP packets (video ${sent.video}, audio ${sent.audio})`); void end(1); return; }
  console.log("WHIP media done");
  void end(0);
});
