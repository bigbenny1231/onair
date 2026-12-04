// Media rehearsal: prints a real WebRTC SDP offer (one H.264 video and one Opus audio track, send-only, ICE candidates gathered) as a phone's
// browser would send it to the WHIP endpoint. Uses werift (a pure TypeScript WebRTC stack), installed by the CI job next to this file.
import { RTCPeerConnection, RTCRtpCodecParameters } from "werift";

const pc = new RTCPeerConnection({
  codecs: {
    video: [new RTCRtpCodecParameters({
      mimeType: "video/H264", clockRate: 90000,
      rtcpFeedback: [{ type: "nack" }, { type: "nack", parameter: "pli" }, { type: "goog-remb" }],
      parameters: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
    })],
    audio: [new RTCRtpCodecParameters({ mimeType: "audio/opus", clockRate: 48000, channels: 2 })],
  },
});
pc.addTransceiver("video", { direction: "sendonly" });
pc.addTransceiver("audio", { direction: "sendonly" });
await pc.setLocalDescription(await pc.createOffer());
const until = Date.now() + 8000;
while (pc.iceGatheringState !== "complete" && Date.now() < until) await new Promise((s) => setTimeout(s, 100));
const sdp = pc.localDescription.sdp;
if (!/m=video/.test(sdp) || !/a=fingerprint:/.test(sdp) || !/a=ice-ufrag:/.test(sdp)) { console.error("offer looks wrong:\n" + sdp); process.exit(1); }
process.stdout.write(sdp);
await pc.close();
process.exit(0);
