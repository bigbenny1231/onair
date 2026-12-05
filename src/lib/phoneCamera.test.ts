import { beforeEach, describe, expect, it, vi } from "vitest";
import { cameraSupported, keepScreenOn, letScreenSleep, phoneHold, preferH264, publishWhip, releasePhone, setPhoneSession, startPhoneCamera, stopPhoneSession, stopStream, swapPhoneStream, whipConfigured, whipRefusal, WhipRefused, WhipNoConnection, describeCandidates } from "./phoneCamera";

const fakeStream = (tracks: { stop: () => void; kind: string }[] = []) => ({ getTracks: () => tracks }) as unknown as MediaStream;

describe("cameraSupported", () => {
  it("is true only when getUserMedia exists", () => {
    expect(cameraSupported({ mediaDevices: { getUserMedia: async () => fakeStream() } })).toBe(true);
    expect(cameraSupported({})).toBe(false);
    expect(cameraSupported(undefined)).toBe(false);
  });
});

describe("startPhoneCamera", () => {
  it("asks for the rear camera with audio and returns the stream", async () => {
    const s = fakeStream();
    const gum = vi.fn(async () => s);
    const out = await startPhoneCamera({ nav: { mediaDevices: { getUserMedia: gum } }, secure: true });
    expect(out).toBe(s);
    expect(gum).toHaveBeenCalledWith({ video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } }, audio: true });
  });
  it("uses the requested facing for the flip control", async () => {
    const gum = vi.fn(async () => fakeStream());
    await startPhoneCamera({ nav: { mediaDevices: { getUserMedia: gum } }, secure: true }, "user");
    expect((gum.mock.calls[0] as unknown as [MediaStreamConstraints])[0].video).toMatchObject({ facingMode: "user" });
  });
  it("maps NotAllowedError to a permission message", async () => {
    const err = Object.assign(new Error("nope"), { name: "NotAllowedError" });
    await expect(startPhoneCamera({ nav: { mediaDevices: { getUserMedia: async () => { throw err; } } }, secure: true })).rejects.toThrow("Camera permission was denied");
  });
  it("maps NotFoundError to a no-camera message", async () => {
    const err = Object.assign(new Error("none"), { name: "NotFoundError" });
    await expect(startPhoneCamera({ nav: { mediaDevices: { getUserMedia: async () => { throw err; } } }, secure: true })).rejects.toThrow("No camera found");
  });
  it("refuses an insecure context and an unsupported browser", async () => {
    await expect(startPhoneCamera({ nav: { mediaDevices: { getUserMedia: async () => fakeStream() } }, secure: false })).rejects.toThrow("Camera needs https");
    await expect(startPhoneCamera({ nav: {}, secure: true })).rejects.toThrow("This browser can't open the camera");
  });
});

describe("stopStream", () => {
  it("stops every track and tolerates no stream", () => {
    const a = vi.fn(); const b = vi.fn();
    stopStream(fakeStream([{ stop: a, kind: "video" }, { stop: b, kind: "audio" }]));
    expect(a).toHaveBeenCalled(); expect(b).toHaveBeenCalled();
    expect(() => stopStream(null)).not.toThrow();
  });
});

class FakePC {
  static last: FakePC;
  tracks: unknown[] = [];
  inits: unknown[] = [];
  closed = false;
  localDescription = { sdp: "v=0 local" };
  iceGatheringState = "complete";
  connectionState = "new";
  remote: unknown;
  listeners = new Map<string, Set<() => void>>();
  constructor() { FakePC.last = this; }
  addTransceiver(t: unknown, init: unknown) { this.tracks.push(t); this.inits.push(init); }
  addEventListener(t: string, fn: () => void) { if (!this.listeners.has(t)) this.listeners.set(t, new Set()); this.listeners.get(t)!.add(fn); }
  removeEventListener(t: string, fn: () => void) { this.listeners.get(t)?.delete(fn); }
  setConn(c: string) { this.connectionState = c; for (const fn of [...(this.listeners.get("connectionstatechange") ?? [])]) fn(); }
  async createOffer() { return { type: "offer", sdp: "v=0 offer" }; }
  async setLocalDescription() {}
  /** The state the peer reaches once the answer is set ("connected" unless a test says otherwise). */
  static afterAnswer: string | null = "connected";
  async setRemoteDescription(d: unknown) { this.remote = d; if (FakePC.afterAnswer) queueMicrotask(() => this.setConn(FakePC.afterAnswer!)); }
  close() { this.closed = true; }
}

describe("publishWhip", () => {
  beforeEach(() => { FakePC.afterAnswer = "connected"; });
  it("posts the SDP offer with the bearer token and stop() DELETEs the Location", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (init?.method === "DELETE") return { status: 200, text: async (): Promise<string> => "" };
      return { status: 201, headers: { get: (n: string) => (n === "Location" ? "/whip/resource/42" : null) }, text: async (): Promise<string> => "v=0 answer" };
    });
    const track = { kind: "video" };
    const stream = fakeStream([{ stop() {}, kind: "video" }]);
    (stream as unknown as { getTracks: () => unknown[] }).getTracks = () => [track];
    const session = await publishWhip("https://ingest.example/whip", stream, "k3y", { RTCPeerConnection: FakePC as never, fetch: fetch as never, iceTimeoutMs: 10 });
    expect(FakePC.last.tracks).toEqual([track]);
    expect(FakePC.last.inits).toEqual([{ direction: "sendonly", streams: [stream] }]);
    expect(calls[0]!.url).toBe("https://ingest.example/whip");
    expect(calls[0]!.init?.method).toBe("POST");
    expect(calls[0]!.init?.body).toBe("v=0 local");
    expect(calls[0]!.init?.headers).toMatchObject({ "Content-Type": "application/sdp", Authorization: "Bearer k3y" });
    expect(FakePC.last.remote).toEqual({ type: "answer", sdp: "v=0 answer" });
    expect(session.resource).toBe("https://ingest.example/whip/resource/42");
    session.stop();
    expect(FakePC.last.closed).toBe(true);
    expect(calls[1]!.url).toBe("https://ingest.example/whip/resource/42");
    expect(calls[1]!.init?.method).toBe("DELETE");
    session.stop();
    expect(calls.length).toBe(2);
  });
  it("closes the peer and throws when the server refuses the offer", async () => {
    const fetch = async () => ({ status: 401, text: async (): Promise<string> => "" });
    await expect(publishWhip("https://ingest.example/whip", fakeStream(), undefined, { RTCPeerConnection: FakePC as never, fetch: fetch as never, iceTimeoutMs: 10 })).rejects.toThrow("401");
    expect(FakePC.last.closed).toBe(true);
  });
  it("closes the peer when any setup step fails (offer, local description, network), not only the POST answer", async () => {
    const ok = async () => ({ status: 201, headers: { get: () => null }, text: async (): Promise<string> => "v=0 answer" });
    class BadOffer extends FakePC { async createOffer(): Promise<{ type: string; sdp: string }> { throw new Error("no codecs"); } }
    await expect(publishWhip("https://x/whip", fakeStream(), undefined, { RTCPeerConnection: BadOffer as never, fetch: ok as never, iceTimeoutMs: 10 })).rejects.toThrow("no codecs");
    expect(FakePC.last.closed).toBe(true);
    class BadLocal extends FakePC { async setLocalDescription() { throw new Error("bad sdp"); } }
    await expect(publishWhip("https://x/whip", fakeStream(), undefined, { RTCPeerConnection: BadLocal as never, fetch: ok as never, iceTimeoutMs: 10 })).rejects.toThrow("bad sdp");
    expect(FakePC.last.closed).toBe(true);
    const offline = async () => { throw new Error("offline"); };
    await expect(publishWhip("https://x/whip", fakeStream(), undefined, { RTCPeerConnection: FakePC as never, fetch: offline as never, iceTimeoutMs: 10 })).rejects.toThrow("offline");
    expect(FakePC.last.closed).toBe(true);
  });
  it("a refusal with the stream server's words (OBS already live, too many phones) throws them as they are; anything else names the status", async () => {
    const body = '{"error":"authentication failed: server replied with code 401: {\\"error\\":\\"obs_live: Your OBS stream is live; stop it to go live from the phone\\"}"}';
    const fetch = async () => ({ status: 400, headers: { get: () => null }, text: async (): Promise<string> => body });
    const err = await publishWhip("https://x/whip", fakeStream(), "publisher:k", { RTCPeerConnection: FakePC as never, fetch: fetch as never, iceTimeoutMs: 10 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WhipRefused);
    expect(err).toMatchObject({ reason: "obs_live", message: "Your OBS stream is live; stop it to go live from the phone" });
    expect(FakePC.last.closed).toBe(true);
    expect(whipRefusal(401, '{"error":"phone_cap: Too many phones are live on this server right now; try again in a few minutes, or stream from OBS"}')).toMatchObject({ reason: "phone_cap", message: expect.stringMatching(/^Too many phones/) });
    const plain = whipRefusal(400, '{"error":"authentication failed: server replied with code 401: {\\"error\\":\\"not allowed\\"}"}');
    expect(plain).not.toBeInstanceOf(WhipRefused);
    expect(plain.message).toBe("The stream server answered 400");
  });
  it("a bad answer closes the peer and DELETEs the session the server already made", async () => {
    const calls: string[] = [];
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method} ${url}`);
      return { status: 201, headers: { get: (n: string) => (n === "Location" ? "/whip/r/1" : null) }, text: async (): Promise<string> => "garbage" };
    };
    class BadRemote extends FakePC { async setRemoteDescription() { throw new Error("bad answer"); } }
    await expect(publishWhip("https://x/whip", fakeStream(), undefined, { RTCPeerConnection: BadRemote as never, fetch: fetch as never, iceTimeoutMs: 10 })).rejects.toThrow("bad answer");
    expect(FakePC.last.closed).toBe(true);
    expect(calls).toEqual(["POST https://x/whip", "DELETE https://x/whip/r/1"]);
  });
  it("resolves only once the media connection is up; a connection that fails or never comes up throws, closes the peer and DELETEs the session", async () => {
    const calls: string[] = [];
    const fetch = async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method} ${url}`);
      return { status: 201, headers: { get: (n: string) => (n === "Location" ? "/whip/r/9" : null) }, text: async (): Promise<string> => "v=0 answer" };
    };
    class V6 extends FakePC { localDescription = { sdp: "v=0\r\na=candidate:1 1 udp 2122 2001:db8::5 40000 typ host\r\na=candidate:2 1 tcp 1518 2001:db8::5 9 typ host tcptype active\r\n" }; }
    FakePC.afterAnswer = "failed";
    const err = await publishWhip("https://x/whip", fakeStream(), "publisher:k", { RTCPeerConnection: V6 as never, fetch: fetch as never, iceTimeoutMs: 10, connectTimeoutMs: 60_000 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WhipNoConnection);
    expect((err as WhipNoConnection).state).toBe("connection failed");
    expect((err as WhipNoConnection).network).toBe("TCP and UDP, IPv6 only");
    expect((err as Error).message).toMatch(/try Wi-Fi/);
    expect(FakePC.last.closed).toBe(true);
    expect(calls).toEqual(["POST https://x/whip", "DELETE https://x/whip/r/9"]);

    FakePC.afterAnswer = "connecting";
    const slow = await publishWhip("https://x/whip", fakeStream(), "publisher:k", { RTCPeerConnection: FakePC as never, fetch: fetch as never, iceTimeoutMs: 10, connectTimeoutMs: 1500 }).catch((e: unknown) => e);
    expect(slow).toBeInstanceOf(WhipNoConnection);
    expect((slow as WhipNoConnection).state).toBe("still connecting after 2 s");
    expect(FakePC.last.closed).toBe(true);
  });
  it("describes the phone's candidates in plain words", () => {
    expect(describeCandidates("a=candidate:1 1 udp 1 192.168.1.4 5000 typ host\na=candidate:2 1 udp 1 abc-123.local 5001 typ host\n")).toBe("UDP, IPv4 and hidden address");
    expect(describeCandidates("a=candidate:1 1 UDP 1 10.0.0.2 5000 typ host\r\n")).toBe("UDP, IPv4 only");
    expect(describeCandidates("v=0")).toBe("no network candidates");
  });
  it("reports a drop once: 'failed' at once, 'disconnected' only after the grace, and never after stop()", async () => {
    vi.useFakeTimers();
    try {
      const fetch = async () => ({ status: 201, headers: { get: () => null }, text: async (): Promise<string> => "v=0 answer" });
      const onFail = vi.fn();
      const deps = { RTCPeerConnection: FakePC as never, fetch: fetch as never, iceTimeoutMs: 10, onFail, disconnectGraceMs: 5000 };
      const s1 = await publishWhip("https://x/whip", fakeStream(), undefined, deps);
      const pc1 = FakePC.last;
      pc1.setConn("connected");
      pc1.setConn("disconnected");
      vi.advanceTimersByTime(4000);
      pc1.setConn("connected"); // a short blip recovers
      vi.advanceTimersByTime(5000);
      expect(onFail).not.toHaveBeenCalled();
      pc1.setConn("disconnected");
      vi.advanceTimersByTime(5001);
      expect(onFail).toHaveBeenCalledTimes(1);
      pc1.setConn("failed");
      expect(onFail).toHaveBeenCalledTimes(1);
      s1.stop();

      const s2 = await publishWhip("https://x/whip", fakeStream(), undefined, deps);
      FakePC.last.setConn("failed");
      expect(onFail).toHaveBeenCalledTimes(2);
      s2.stop();

      const s3 = await publishWhip("https://x/whip", fakeStream(), undefined, deps);
      const pc3 = FakePC.last;
      pc3.setConn("disconnected");
      s3.stop(); // End: closing is not a drop
      vi.advanceTimersByTime(10_000);
      pc3.setConn("failed");
      expect(onFail).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("whipConfigured", () => {
  it("is true only with a WHIP url", () => {
    expect(whipConfigured({ ingest: { whipUrl: "https://x/whip" } })).toBe(true);
    expect(whipConfigured({ ingest: {} })).toBe(false);
    expect(whipConfigured({})).toBe(false);
  });
});

describe("phone hold", () => {
  beforeEach(() => releasePhone());

  it("keeps the camera and the publish session when the screen unmounts (nothing is called)", () => {
    const stop = vi.fn();
    const tracks = { stop: vi.fn(), kind: "video" };
    swapPhoneStream(fakeStream([tracks]));
    setPhoneSession({ stop });
    // The Go live screen leaving the tab does not call anything here.
    expect(phoneHold().stream).not.toBeNull();
    expect(phoneHold().session).not.toBeNull();
    expect(tracks.stop).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });

  it("releasePhone stops the session and every camera track, and clears the hold", () => {
    const stop = vi.fn();
    const tracks = { stop: vi.fn(), kind: "video" };
    swapPhoneStream(fakeStream([tracks]));
    setPhoneSession({ stop });
    releasePhone();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(tracks.stop).toHaveBeenCalledTimes(1);
    expect(phoneHold()).toEqual({ stream: null, session: null });
  });

  it("swapping the stream stops the previous camera but not the new one", () => {
    const oldTrack = { stop: vi.fn(), kind: "video" };
    const newTrack = { stop: vi.fn(), kind: "video" };
    const a = fakeStream([oldTrack]);
    const b = fakeStream([newTrack]);
    swapPhoneStream(a);
    swapPhoneStream(b);
    expect(oldTrack.stop).toHaveBeenCalledTimes(1);
    expect(newTrack.stop).not.toHaveBeenCalled();
    expect(phoneHold().stream).toBe(b);
  });

  it("stopPhoneSession ends a dropped publish but keeps the camera for Reconnect", () => {
    const stop = vi.fn();
    const tracks = { stop: vi.fn(), kind: "video" };
    swapPhoneStream(fakeStream([tracks]));
    setPhoneSession({ stop });
    stopPhoneSession();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(tracks.stop).not.toHaveBeenCalled();
    expect(phoneHold().session).toBeNull();
    expect(phoneHold().stream).not.toBeNull();
  });

  it("releasing twice is harmless", () => {
    expect(() => { releasePhone(); releasePhone(); }).not.toThrow();
  });
});

describe("H.264 for the phone's WHIP publish (MediaMTX does not transcode; Safari's native HLS needs H.264)", () => {
  const caps = [
    { mimeType: "video/VP8" },
    { mimeType: "video/rtx", sdpFmtpLine: "apt=96" },
    { mimeType: "video/H264", sdpFmtpLine: "level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42e01f" },
    { mimeType: "video/VP9", sdpFmtpLine: "profile-id=0" },
    { mimeType: "video/H264", sdpFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f" },
    { mimeType: "video/H264", sdpFmtpLine: "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640c1f" },
    { mimeType: "video/red" },
    { mimeType: "video/ulpfec" },
  ];
  it("offers H.264 only, constrained baseline with packetization-mode=1 first, keeping the repair codecs", () => {
    const out = preferH264(caps);
    expect(out.map((c) => c.mimeType)).toEqual(["video/H264", "video/H264", "video/H264", "video/rtx", "video/red", "video/ulpfec"]);
    expect(out[0]!.sdpFmtpLine).toContain("packetization-mode=1;profile-level-id=42e01f");
    expect(preferH264([{ mimeType: "video/VP8" }])).toEqual([{ mimeType: "video/VP8" }]);
  });
  it("sets the codec preferences on the video transceiver before the offer", async () => {
    const set = vi.fn();
    const audioSet = vi.fn();
    class PC extends FakePC {
      getTransceivers() { return [{ sender: { track: { kind: "audio" } }, setCodecPreferences: audioSet }, { sender: { track: { kind: "video" } }, setCodecPreferences: set }]; }
    }
    const fetch = async () => ({ status: 201, headers: { get: () => null }, text: async (): Promise<string> => "v=0 answer" });
    await publishWhip("https://box.test/whip/x/whip", fakeStream(), "publisher:k", { RTCPeerConnection: PC as never, fetch: fetch as never, iceTimeoutMs: 10, videoCodecs: caps });
    expect(set).toHaveBeenCalledTimes(1);
    expect(set.mock.calls[0]![0].every((c: { mimeType: string }) => /H264|rtx|red|ulpfec/.test(c.mimeType))).toBe(true);
    expect(audioSet).not.toHaveBeenCalled();
  });
});

describe("screen wake lock while the phone sends", () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));
  function fakes() {
    const sentinels: { released: boolean; release: () => void }[] = [];
    const nav = { wakeLock: { request: vi.fn(async () => { const s = { released: false, release() { s.released = true; } }; sentinels.push(s); return s; }) } };
    const listeners = new Set<() => void>();
    const doc = { visibilityState: "visible", addEventListener: (_t: string, fn: () => void) => listeners.add(fn), removeEventListener: (_t: string, fn: () => void) => listeners.delete(fn), fire() { for (const fn of [...listeners]) fn(); }, listeners };
    return { nav, doc, sentinels };
  }

  it("holds the lock, asks again when the page comes back (the browser drops it when hidden), and releases it on letScreenSleep", async () => {
    const { nav, doc, sentinels } = fakes();
    keepScreenOn({ nav, doc });
    keepScreenOn({ nav, doc }); // idempotent
    await tick();
    expect(nav.wakeLock.request).toHaveBeenCalledTimes(1);
    expect(nav.wakeLock.request).toHaveBeenCalledWith("screen");
    doc.fire(); // visible, lock still held: nothing to do
    await tick();
    expect(nav.wakeLock.request).toHaveBeenCalledTimes(1);
    sentinels[0]!.released = true; // page hidden: the browser released it
    doc.visibilityState = "hidden"; doc.fire(); await tick();
    expect(nav.wakeLock.request).toHaveBeenCalledTimes(1);
    doc.visibilityState = "visible"; doc.fire(); await tick();
    expect(nav.wakeLock.request).toHaveBeenCalledTimes(2);
    letScreenSleep();
    await tick();
    expect(sentinels[1]!.released).toBe(true);
    expect(doc.listeners.size).toBe(0);
    letScreenSleep(); // harmless twice
  });

  it("ignores a browser without wake lock or one that refuses", async () => {
    const { doc } = fakes();
    expect(() => keepScreenOn({ nav: {}, doc })).not.toThrow();
    letScreenSleep();
    keepScreenOn({ nav: { wakeLock: { request: async () => { throw new Error("NotAllowedError"); } } }, doc });
    await tick();
    letScreenSleep();
  });
});
