/**
 * Phone camera helpers. Pure where it can be, and every browser API is injectable so the
 * logic runs in node tests (the vitest environment has no DOM).
 */

export type Facing = "environment" | "user";

export interface NavLike {
  mediaDevices?: { getUserMedia?: (c: MediaStreamConstraints) => Promise<MediaStream> };
}

export interface PhoneCameraDeps {
  nav?: NavLike;
  /** Undefined means "unknown": not blocked. False means an insecure context. */
  secure?: boolean;
}

interface CodecLike { mimeType: string; sdpFmtpLine?: string; clockRate?: number }
interface TransceiverLike { sender?: { track?: { kind?: string } | null } | null; setCodecPreferences?(codecs: CodecLike[]): void }
interface PeerLike {
  addTransceiver(track: MediaStreamTrack, init: { direction: "sendonly"; streams: MediaStream[] }): unknown;
  getTransceivers?(): TransceiverLike[];
  createOffer(): Promise<{ sdp?: string; type: string }>;
  setLocalDescription(d: unknown): Promise<void>;
  setRemoteDescription(d: { type: "answer"; sdp: string }): Promise<void>;
  iceGatheringState?: string;
  connectionState?: string;
  localDescription?: { sdp?: string } | null;
  addEventListener?(type: string, fn: () => void): void;
  removeEventListener?(type: string, fn: () => void): void;
  close(): void;
}

export interface WhipDeps {
  RTCPeerConnection?: new () => PeerLike;
  fetch?: (url: string, init?: RequestInit) => Promise<{ status: number; headers?: { get(name: string): string | null }; text(): Promise<string> }>;
  /** Max wait for ICE gathering before the offer is sent. */
  iceTimeoutMs?: number;
  /** The browser's video codecs (default RTCRtpReceiver.getCapabilities("video").codecs), reordered so H.264 is offered alone. */
  videoCodecs?: CodecLike[];
  /** Called once when a live publish drops: the connection "failed", or stayed "disconnected" longer than `disconnectGraceMs`. */
  onFail?: () => void;
  /** How long "disconnected" may last before it counts as dropped (default 5 s; WebRTC often recovers from a short one). */
  disconnectGraceMs?: number;
}

/**
 * The codec list for the video transceiver: H.264 only (constrained baseline with packetization-mode=1 first, the profile every phone and
 * every HLS player decodes), plus the repair streams (rtx, red, fec). MediaMTX copies the video as it is (only the Opus audio is re-encoded to
 * AAC), so the phone's codec is what HLS viewers get: VP8/VP9 would not play in Safari's native HLS. A browser without H.264 keeps its own list
 * (the publish still works; iOS viewers may not see it).
 */
export function preferH264<T extends CodecLike>(codecs: T[]): T[] {
  const h264 = codecs.filter((c) => /^video\/h264$/i.test(c.mimeType));
  if (!h264.length) return codecs;
  const score = (c: CodecLike) => {
    const f = c.sdpFmtpLine ?? "";
    return (/packetization-mode=1/.test(f) ? 2 : 0) + (/profile-level-id=42e0/i.test(f) ? 1 : 0);
  };
  const repair = codecs.filter((c) => /\/(rtx|red|ulpfec|flexfec-03)$/i.test(c.mimeType));
  return [...h264.sort((a, b) => score(b) - score(a)), ...repair];
}

function forceH264(pc: PeerLike, codecs: CodecLike[] | undefined): void {
  if (!codecs?.length || !pc.getTransceivers) return;
  const list = preferH264(codecs);
  for (const t of pc.getTransceivers()) {
    if (t.sender?.track?.kind !== "video" || typeof t.setCodecPreferences !== "function") continue;
    try { t.setCodecPreferences(list); } catch { /* an older browser: it offers its own order */ }
  }
}

export function cameraSupported(nav: NavLike | undefined = globalThis.navigator): boolean {
  return typeof nav?.mediaDevices?.getUserMedia === "function";
}

export async function startPhoneCamera(deps: PhoneCameraDeps = {}, facing: Facing = "environment"): Promise<MediaStream> {
  const nav = deps.nav ?? (globalThis.navigator as NavLike | undefined);
  const secure = deps.secure ?? (globalThis as { isSecureContext?: boolean }).isSecureContext;
  if (secure === false) throw new Error("Camera needs https");
  const md = nav?.mediaDevices;
  if (!md || typeof md.getUserMedia !== "function") throw new Error("This browser can't open the camera");
  try {
    return await md.getUserMedia({ video: { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: true });
  } catch (e) {
    const name = (e as { name?: string })?.name;
    if (name === "NotAllowedError" || name === "PermissionDeniedError") throw new Error("Camera permission was denied");
    if (name === "NotFoundError" || name === "DevicesNotFoundError") throw new Error("No camera found");
    throw new Error((e as Error)?.message || "Camera couldn't start");
  }
}

export function stopStream(s: MediaStream | null | undefined): void {
  s?.getTracks().forEach((t) => t.stop());
}

function waitForIce(pc: PeerLike, ms: number): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      if (timer !== undefined) clearTimeout(timer);
      pc.removeEventListener?.("icegatheringstatechange", check);
      resolve();
    };
    const check = () => { if (pc.iceGatheringState === "complete") done(); };
    timer = setTimeout(done, ms);
    pc.addEventListener?.("icegatheringstatechange", check);
  });
}

function resolveLocation(base: string, loc: string): string {
  try { return new URL(loc, base).href; } catch { return loc; }
}

/**
 * Publishes a MediaStream to a WHIP endpoint (RFC 9725). `stop()` closes the peer and DELETEs the session resource. A setup failure closes
 * the peer and throws; a drop after that (see `deps.onFail`) is reported, and the caller decides whether to stop and publish again.
 */
export async function publishWhip(url: string, stream: MediaStream, token?: string, deps: WhipDeps = {}): Promise<{ stop(): void; resource?: string }> {
  const Ctor = deps.RTCPeerConnection ?? (globalThis as { RTCPeerConnection?: new () => PeerLike }).RTCPeerConnection;
  if (!Ctor) throw new Error("This browser can't stream from the phone");
  const doFetch = deps.fetch ?? (globalThis.fetch as unknown as NonNullable<WhipDeps["fetch"]>);
  const auth: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  const pc = new Ctor();
  let resource: string | undefined;
  try {
    // send-only: the phone never receives media back
    for (const track of stream.getTracks()) pc.addTransceiver(track, { direction: "sendonly", streams: [stream] });
    const caps = deps.videoCodecs ?? (globalThis as { RTCRtpReceiver?: { getCapabilities?(k: string): { codecs: CodecLike[] } | null } }).RTCRtpReceiver?.getCapabilities?.("video")?.codecs;
    forceH264(pc, caps);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIce(pc, deps.iceTimeoutMs ?? 2000);
    const sdp = pc.localDescription?.sdp ?? offer.sdp ?? "";
    const res = await doFetch(url, { method: "POST", headers: { "Content-Type": "application/sdp", ...auth }, body: sdp });
    if (res.status !== 201) throw whipRefusal(res.status, await res.text().catch(() => ""));
    const answer = await res.text();
    const loc = res.headers?.get("Location") ?? null;
    resource = loc ? resolveLocation(url, loc) : undefined;
    await pc.setRemoteDescription({ type: "answer", sdp: answer });
  } catch (e) {
    // any failure in setup: the peer (and the camera's senders on it) is closed, never left half open
    try { pc.close(); } catch { /* already closed */ }
    if (resource) void doFetch(resource, { method: "DELETE", headers: auth }).catch(() => {});
    throw e;
  }
  let stopped = false;
  let failed = false;
  let grace: ReturnType<typeof setTimeout> | undefined;
  const clearGrace = () => { if (grace !== undefined) clearTimeout(grace); grace = undefined; };
  const fail = () => {
    clearGrace();
    if (stopped || failed) return;
    failed = true;
    deps.onFail?.();
  };
  const onConn = () => {
    const c = pc.connectionState;
    if (c === "failed") fail();
    else if (c === "disconnected") { if (grace === undefined) grace = setTimeout(fail, deps.disconnectGraceMs ?? 5000); }
    else clearGrace();
  };
  pc.addEventListener?.("connectionstatechange", onConn);
  onConn();
  return {
    resource,
    stop() {
      if (stopped) return;
      stopped = true;
      clearGrace();
      pc.removeEventListener?.("connectionstatechange", onConn);
      try { pc.close(); } catch { /* already closed */ }
      if (resource) void doFetch(resource, { method: "DELETE", headers: auth }).catch(() => {});
    },
  };
}

/** A WHIP publish the stream server refused with words for the creator (OBS already live, too many phones): `message` is shown as it is. */
export class WhipRefused extends Error {
  constructor(readonly reason: "obs_live" | "phone_live" | "phone_cap", message: string) { super(message); this.name = "WhipRefused"; }
}
const REFUSAL = /\b(obs_live|phone_live|phone_cap): ([^"\\]{1,200})/;
/** The proof worker's refusal reaches the phone inside MediaMTX's answer (`authentication failed: server replied with code 401: {"error":"obs_live: ..."}`). */
export function whipRefusal(status: number, body: string): Error {
  const m = REFUSAL.exec(body);
  return m ? new WhipRefused(m[1] as WhipRefused["reason"], m[2]!.trim()) : new Error(`The stream server answered ${status}`);
}

/** True when the sample or real state has a WHIP endpoint to publish to. */
export function whipConfigured(state: { ingest?: { whipUrl?: string } }): boolean {
  return !!state.ingest?.whipUrl;
}

/**
 * The phone's camera and its publish session are held here, not in the Go live screen, so leaving
 * that tab does not cut the video. Only releasePhone() (End, or Stop camera) stops them.
 */
export interface PhoneSession { stop(): void }
export interface PhoneHold { stream: MediaStream | null; session: PhoneSession | null }

const held: PhoneHold = { stream: null, session: null };

/** The live hold: read it to adopt the camera and session on mount. */
export function phoneHold(): PhoneHold {
  return held;
}

/** Replaces the camera stream, stopping the previous one. Pass null to stop the camera. */
export function swapPhoneStream(next: MediaStream | null): void {
  if (held.stream && held.stream !== next) stopStream(held.stream);
  held.stream = next;
}

export function setPhoneSession(session: PhoneSession | null): void {
  held.session = session;
}

/** Ends the publish session only, keeping the camera (a dropped publish, before Reconnect). */
export function stopPhoneSession(): void {
  const session = held.session;
  held.session = null;
  session?.stop();
}

/** Ends the publish session and stops the camera. Called only by End (and Stop camera). */
export function releasePhone(): void {
  stopPhoneSession();
  swapPhoneStream(null);
}

/**
 * Screen wake lock while the phone is sending video (a phone that locks stops its camera). Held here with the session, so leaving the Go live
 * tab keeps it. The browser drops the lock whenever the page is hidden; it is asked for again when the page is visible. Errors (no support,
 * low battery, not allowed) are ignored: it is a convenience.
 */
interface WakeSentinelLike { released?: boolean; release(): Promise<void> | void }
export interface WakeDeps {
  nav?: { wakeLock?: { request(type: "screen"): Promise<WakeSentinelLike> } };
  doc?: { visibilityState?: string; addEventListener(t: string, fn: () => void): void; removeEventListener(t: string, fn: () => void): void };
}
const wake: { want: boolean; pending: boolean; sentinel: WakeSentinelLike | null; onVis: (() => void) | null; doc: WakeDeps["doc"] | undefined } = { want: false, pending: false, sentinel: null, onVis: null, doc: undefined };

const dropSentinel = (s: WakeSentinelLike | null) => { if (s) void Promise.resolve().then(() => s.release()).catch(() => {}); };

export function keepScreenOn(deps: WakeDeps = {}): void {
  if (wake.want) return;
  wake.want = true;
  const nav = deps.nav ?? (globalThis.navigator as WakeDeps["nav"]);
  const doc = deps.doc ?? (globalThis as { document?: WakeDeps["doc"] }).document;
  const ask = async () => {
    if (!wake.want || wake.pending || !nav?.wakeLock?.request || (wake.sentinel && !wake.sentinel.released)) return;
    wake.pending = true;
    try {
      const s = await nav.wakeLock.request("screen");
      if (wake.want) wake.sentinel = s; else dropSentinel(s);
    } catch { /* not supported or not allowed now */ }
    wake.pending = false;
  };
  wake.onVis = () => { if (doc?.visibilityState === "visible") void ask(); };
  wake.doc = doc;
  doc?.addEventListener?.("visibilitychange", wake.onVis);
  void ask();
}

export function letScreenSleep(): void {
  if (!wake.want) return;
  wake.want = false;
  if (wake.onVis) wake.doc?.removeEventListener?.("visibilitychange", wake.onVis);
  wake.onVis = null;
  wake.doc = undefined;
  dropSentinel(wake.sentinel);
  wake.sentinel = null;
}
