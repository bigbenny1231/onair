import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Icon } from "@/components/icons";
import { api, useOwn, useStudio } from "@/data";
import { Chip, Micro, Segmented, Button } from "@/components/ui";
import { HoldButton } from "@/components/ui/HoldButton";
import { Lamp } from "@/components/brand/Logo";
import { useUI } from "@/state/ui";
import { cn } from "@/lib/cn";
import { cameraSupported, keepScreenOn, letScreenSleep, phoneHold, publishWhip, releasePhone, setPhoneSession, startPhoneCamera, stopPhoneSession, swapPhoneStream, whipConfigured, WhipNoConnection, WhipRefused, type Facing, type PhoneSession } from "@/lib/phoneCamera";
import { Field, StepRows } from "./shared";

/** Go live: encoder details (OBS or Streamlabs), the game feed, the phone camera, and the on-air switch. */
export function GoLive() {
  const st = useStudio();
  const own = useOwn();
  const toast = useUI((s) => s.toast);
  const [busy, setBusy] = useState<"idle" | "pending" | "done">("idle");
  const [screen, setScreen] = useState(false);
  const [previewOnly, setPreviewOnly] = useState(false);
  // Phone camera
  // The camera and any live publish session live in the phone module, so leaving this tab keeps them.
  const [phone, setPhone] = useState<MediaStream | null>(() => phoneHold().stream);
  const [facing, setFacing] = useState<Facing>("environment");
  const [camOn, setCamOn] = useState(true);
  const [camError, setCamError] = useState<string | null>(null);
  const [camBusy, setCamBusy] = useState(false);
  const [phoneLive, setPhoneLive] = useState(() => !!phoneHold().session);
  const [phoneDropped, setPhoneDropped] = useState(false);
  const [sending, setSending] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);

  const sample = st.source !== "chain";
  const ing = st.ingest;
  const hashing = sample || ing?.proof === "running";
  const bondOk = st.bond > 0;
  // The mock's goLive throws without a bond; on chain the bond can follow the go-live (postBond registers the creator).
  const needBond = sample && !bondOk;
  const kind = st.profile?.kind;
  const gameCreator = kind === "Game stream" || kind === "Game show";
  // MediaMTX: the session's key rides in the server URL (MediaMTX's documented OBS form) and the OBS stream key field stays empty.
  const obs = ing?.obs;
  const steps = [obs ? "Paste the server URL into OBS or Streamlabs and leave the stream key empty" : "Paste the server URL and stream key into OBS or Streamlabs", "Start streaming from your encoder", hashing ? "Onair picks up the feed and starts hashing frames every 2 s" : "Onair picks up the feed"];
  const poster = own?.stream.poster;
  // A worker that takes video over RTMP only has no WHIP address, so the phone camera has nowhere to send: that card is not shown.
  // MediaMTX says before a session whether it takes WHIP (GET /studio/config "whip"), so the camera can be started before going live.
  const noPhoneVideo = !sample && !!ing && (ing.kind === "rtmp" || (ing.kind === "mediamtx" && !ing.whip && !ing.whipUrl) || (!!st.streamKey && !ing.whipUrl));

  // Keep the preview in step with the camera stream.
  useEffect(() => {
    const v = videoRef.current;
    if (v && phone) { v.srcObject = phone; void v.play?.().catch(() => {}); }
  }, [phone]);
  const startCamera = async (f: Facing) => {
    setCamError(null);
    setCamBusy(true);
    try {
      const s = await startPhoneCamera({}, f);
      swapPhoneStream(s);
      setFacing(f);
      setCamOn(true);
      setPhone(s);
    } catch (e) {
      setCamError((e as Error).message);
    }
    setCamBusy(false);
  };
  const stopCamera = () => {
    swapPhoneStream(null);
    setPhone(null);
    setCamOn(true);
  };
  // Leaving Studio with the camera on but not sending: stop it, so the camera light does not stay on. A live publish keeps it (End stops it).
  useEffect(() => () => { if (!phoneHold().session) swapPhoneStream(null); }, []);

  /** The phone's publish dropped (connection failed): end that session, keep the camera, offer Reconnect. */
  const onPhoneDrop = () => {
    stopPhoneSession();
    letScreenSleep();
    setPhoneLive(false);
    setPhoneDropped(true);
    toast({ title: "Your phone stopped sending video", body: "Check your connection, then tap Reconnect", tone: "no" });
  };

  /** Publishes the held camera to the session's WHIP address. True only once the stream server took it. */
  const publishPhone = async (): Promise<boolean> => {
    const cur = api.studio.state();
    const url = cur.ingest?.whipUrl;
    const camera = phoneHold().stream;
    if (!url || !camera) return false;
    setSending(true);
    setCamError(null);
    let session: PhoneSession | null = null;
    let dropped = false;
    const onFail = () => {
      dropped = true;
      if (session && phoneHold().session === session) onPhoneDrop(); // a stale session (already replaced or ended) is ignored
    };
    try {
      // MediaMTX takes "publisher:<key>" as the bearer token; LiveKit takes the stream key itself
      session = await publishWhip(url, camera, cur.ingest?.whipToken ?? cur.streamKey, { onFail });
      if (dropped) { session.stop(); throw new Error("the connection failed"); }
      setPhoneSession(session);
      setPhoneLive(true);
      setPhoneDropped(false);
      keepScreenOn();
      return true;
    } catch (e) {
      // OBS already live, or too many phones: the server's own words say what to do
      // refused (OBS live, too many phones) or no media connection (the network blocks the video port): the message says what to do
      setCamError(e instanceof WhipRefused || e instanceof WhipNoConnection ? e.message : `The phone couldn't start sending video: ${(e as Error).message}`);
      return false;
    } finally {
      setSending(false);
    }
  };

  const toggleCam = () => {
    const next = !camOn;
    phoneHold().stream?.getVideoTracks().forEach((t) => { t.enabled = next; });
    setCamOn(next);
  };

  const goLive = async () => {
    setBusy("pending");
    setCamError(null);
    try {
      await api.studio.goLive({ allowScreenShare: screen });
    } catch (e) {
      setBusy("idle");
      toast({ title: (e as Error).message, tone: "no" });
      return;
    }
    // Read after the go-live: the WHIP address only exists once the worker has opened the session (before, the screen could not know it).
    // a phone publish was tried: a camera is on and the session has a WHIP address (the sample build and OBS-only setups have none)
    const withCamera = !!phoneHold().stream && whipConfigured(api.studio.state());
    const sent = await publishPhone();
    const cur = api.studio.state();
    // "Preview only" is the sample build's note; on chain the honest state is "waiting for your encoder" (see the On air section).
    setPreviewOnly(sample && !whipConfigured(cur));
    setBusy("done");
    toast({ title: "Stream key ready", tone: sent || !withCamera ? "tally" : "no", body: sent ? "Your phone is sending video" : withCamera ? "Your phone's video didn't connect: see the note under the camera" : "Start your encoder to go on air" });
    setTimeout(() => setBusy("idle"), 1200);
  };

  const endStream = async () => {
    setBusy("pending");
    try {
      await api.studio.endLive();
      toast({ title: "You're off air", body: "Open calls finish, then markets pause", tone: "neutral" });
    } catch (e) {
      toast({ title: (e as Error).message, tone: "no" });
    }
    releasePhone();
    letScreenSleep();
    setPhoneLive(false);
    setPhoneDropped(false);
    setPreviewOnly(false);
    setPhone(null);
    setCamOn(true);
    setBusy("idle");
  };

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_420px]">
      <div className="min-w-0 space-y-6">
        <div className="surface rounded-[24px] p-5 md:p-6">
          <Micro>1 · OBS or Streamlabs</Micro>
          <div className="mt-3 space-y-4">
            {obs ? <Field label="Server URL" value={obs.server} mono secret /> : st.ingestUrl ? <Field label="Server URL" value={st.ingestUrl} mono /> : null}
            {ing?.whipUrl && <Field label="WHIP URL" value={ing.whipUrl} mono secret={!ing.whipToken} />}
            {ing?.whipUrl && ing.whipToken && <Field label="WHIP bearer token" value={ing.whipToken} mono secret />}
            {obs ? <p className="text-[12.5px] leading-relaxed text-fg-3">Stream key: leave it empty. Your key is already in the server URL, so keep that URL private. It's new every session.</p>
              : st.streamKey ? <Field label="Stream key" value={st.streamKey} mono secret /> : <div className="rounded-[14px] border border-dashed border-line-2 p-4 text-[13px] text-fg-3">{st.ingestUrl ? "Your stream key appears here when you go live. It's new every session." : "Your server URL and stream key appear here when you go live. The key is new every session."}</div>}
          </div>
          {st.encoderBlockedBy === "phone" && <p role="alert" className="mt-4 rounded-[14px] bg-no/10 p-3.5 text-[13px] leading-relaxed text-fg-1 ring-1 ring-no/25">Your phone is live; stop it to stream from OBS.</p>}
          <p className="mt-3 text-[12.5px] leading-relaxed text-fg-3">In OBS: Settings &gt; Stream &gt; Service: Custom{ing?.whipUrl || ing?.whip || ing?.kind === "livekit" ? " (RTMP) or WHIP" : ""}. Nothing is on air until your encoder is sending.</p>
          <Micro className="mt-7">2 · Then</Micro>
          <div className="mt-3"><StepRows steps={steps} done={st.live && st.streamKey ? 3 : st.streamKey ? 1 : 0} /></div>
        </div>

        {gameCreator && (
          <div className="surface rounded-[24px] p-5 md:p-6">
            <Micro>Connect your game</Micro>
            <p className="mt-2 text-[13px] leading-relaxed text-fg-3">Signed game events settle your calls from the feed. Connect the game once, then your calls can use it.</p>
            <div className="mt-4 space-y-4">
              {st.feedKey ? <Field label="Feed key on chain" value={st.feedKey} mono /> : <div className="rounded-[14px] border border-dashed border-line-2 p-4 text-[13px] text-fg-3">No feed key yet.</div>}
            </div>
            <Link to="/studio/game" className="mt-4 inline-flex"><Button variant="secondary" size="sm"><Icon name="link" size={15} />Open Connect your game</Button></Link>
          </div>
        )}

        {!noPhoneVideo && <div className="surface rounded-[24px] p-5 md:p-6">
          <Micro>Go live from this phone</Micro>
          <p className="mt-2 text-[13px] leading-relaxed text-fg-3">Use your phone's camera as the feed. Start the camera, then go live.</p>
          {!cameraSupported() ? (
            <p className="mt-4 text-[13px] text-fg-3">This browser can't open the camera. Use OBS above.</p>
          ) : (
            <div className="mt-4 flex flex-wrap gap-2">
              {!phone
                ? <Button variant="secondary" onClick={() => startCamera("environment")} disabled={camBusy} className="min-h-10"><Icon name="play" size={15} />{camBusy ? "Starting camera…" : "Start camera"}</Button>
                : <>
                    <Button variant="secondary" onClick={toggleCam} className="min-h-10"><Icon name="eye" size={15} />{camOn ? "Camera off" : "Camera on"}</Button>
                    <Button variant="secondary" onClick={() => startCamera(facing === "environment" ? "user" : "environment")} disabled={camBusy || phoneLive} className="min-h-10"><Icon name="scan" size={15} />{facing === "environment" ? "Use front camera" : "Use back camera"}</Button>
                    {!phoneLive && <Button variant="ghost" onClick={stopCamera} className="min-h-10"><Icon name="close" size={15} />Stop camera</Button>}
                  </>}
            </div>
          )}
          {/* Went live first, or the publish dropped: send the held camera to this session (same publish as going live). */}
          {st.streamKey && ing?.whipUrl && phone && !phoneLive && (
            <div className="mt-3">
              <Button onClick={() => void publishPhone()} disabled={sending} className="min-h-10"><Icon name="live" size={15} />{sending ? "Connecting…" : phoneDropped ? "Reconnect" : "Send phone video"}</Button>
            </div>
          )}
          {phone && phoneLive && <p className="mt-2 text-[12px] text-fg-3">Flip the camera after you end the stream.</p>}
          {!camError && st.encoderBlockedBy === "obs" && <p role="alert" className="mt-4 rounded-[14px] bg-no/10 p-3.5 text-[13px] leading-relaxed text-fg-1 ring-1 ring-no/25">Your OBS stream is live; stop it to go live from the phone.</p>}
          {camError && <p role="alert" className="mt-4 rounded-[14px] bg-no/10 p-3.5 text-[13px] leading-relaxed text-fg-1 ring-1 ring-no/25">{camError}</p>}
        </div>}

        <div className="surface rounded-[24px] p-5 md:p-6">
          {st.streamKey || phoneLive || st.live ? (
            <>
              <Micro>3 · On air</Micro>
              {previewOnly && <div className="mt-3"><Chip tone="warn" wrap><Icon name="info" size={12} className="shrink-0" />Preview only (sample data): no video is sent</Chip></div>}
              {!sample && !st.live && <div className="mt-3"><Chip tone="warn" wrap><Icon name="info" size={12} className="shrink-0" />{phoneLive && !phoneDropped ? "Phone connected: your video shows here in about 30 seconds" : "Waiting for your encoder: no video yet"}</Chip></div>}
              {!sample && st.live && <div className="mt-3"><Chip tone="yes"><Icon name="check" size={12} />Video is arriving</Chip></div>}
              <div className="mt-4">
                <HoldButton tone="no" state={busy} onConfirm={endStream}><Icon name="close" size={18} />Hold to end the stream</HoldButton>
              </div>
            </>
          ) : (
            <>
              <Micro>3 · Go live</Micro>
              {st.source === "chain" && (
                <div className="mt-3">
                  <Segmented size="sm" value={screen ? "both" : "camera"} onChange={(v) => setScreen(v === "both")} options={[{ v: "camera", l: "Camera only" }, { v: "both", l: "Camera and screen" }]} />
                  <p className="mt-2 text-[12.5px] leading-relaxed text-fg-3">Without screen share only your camera is used. The frames of your calls are public and are deleted about 30 hours after each call ends.</p>
                </div>
              )}
              <div className="mt-4">
                <HoldButton tone="tally" state={busy} disabled={needBond || busy !== "idle"} onConfirm={goLive}><Icon name="live" size={18} />Hold to go live</HoldButton>
              </div>
              {needBond && <p className="mt-3 text-[13px] text-fg-3"><Link to="/studio/bond" className="font-semibold text-fg-1 underline-offset-4 hover:underline">Post your bond first</Link> before you go live.</p>}
              {!sample && !bondOk && <p className="mt-3 text-[13px] text-fg-3"><Link to="/studio/bond" className="font-semibold text-fg-1 underline-offset-4 hover:underline">Post your bond</Link> before you open markets.</p>}
            </>
          )}
        </div>
      </div>

      <div className="min-w-0">
        <Micro>Preview</Micro>
        <div className="surface mt-3 overflow-hidden rounded-[24px]">
          <div className="vid-shade relative aspect-video bg-ink-0">
            {phone
              ? <video ref={videoRef} muted playsInline autoPlay className={cn("h-full w-full object-cover", !camOn && "opacity-0")} />
              : poster
                ? <img src={poster} alt="" className={cn("h-full w-full object-cover", !st.live && "grayscale-[.6] brightness-75")} />
                : null}
            {phone && !camOn && <div className="absolute inset-0 grid place-items-center text-[13px] font-semibold text-fg-2">Camera off</div>}
            <div className="absolute left-3 top-3 flex items-center gap-1.5 rounded-[8px] bg-black/55 px-2 py-1 backdrop-blur-md"><Lamp size={8} /><span className="text-[10px] font-bold tracking-[.16em]">{st.live ? "ON AIR" : "OFF AIR"}</span></div>
          </div>
          <div className="flex flex-wrap gap-2 p-4">
            {sample || !ing
              ? <><Chip><Icon name="live" size={12} />OBS over RTMP or this phone's camera</Chip><Chip><Icon name="hash" size={12} />Frame hash every 2 s</Chip><Chip tone="yes"><Icon name="proof" size={12} />{sample ? "Grade M proofs" : "Frame-checked calls"}</Chip></>
              : <><Chip><Icon name="live" size={12} />{ing.kind === "livekit" ? `LiveKit ingress · RTMP${ing.whipUrl ? " or WHIP" : ""}` : ing.kind === "mediamtx" ? `RTMP${ing.whip || ing.whipUrl ? " or phone camera" : ""} · viewers watch live` : "Onair RTMP ingest"}</Chip>{ing.proof === "running" && <Chip><Icon name="hash" size={12} />Frame hash every 2 s</Chip>}<Chip tone={ing.frameRoots ? "yes" : "neutral"}><Icon name="proof" size={12} />{ing.frameRoots ? "Frame roots posted on chain" : "Frame roots kept by the proof worker"}</Chip></>}
          </div>
        </div>
        <p className="mt-3 flex items-start gap-1.5 text-[12px] text-fg-3"><Icon name="info" size={13} className="mt-px shrink-0" />Playing a supported game? Connect it for signed-feed (Grade F) calls.</p>
      </div>
    </div>
  );
}
