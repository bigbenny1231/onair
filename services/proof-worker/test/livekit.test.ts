import { StreamProtocol, TrackSource, TrackType, type StreamOutput } from "livekit-server-sdk";
import { describe, expect, it } from "vitest";
import { LiveKitFrameSource, type LiveKitEgress, type LiveKitRooms } from "../src/sources/livekit.js";
import { fakeJpeg, FakeSource } from "./helpers.js";

function fakes(tracks: { sid: string; type: number; source: number; muted?: boolean }[], opts: { failEgress?: boolean } = {}) {
  const started: { room: string; output: StreamOutput; opts: { videoTrackId?: string } }[] = [];
  const stopped: string[] = [];
  const rooms: LiveKitRooms = {
    listParticipants: async () => [
      { identity: "viewer", tracks: [{ sid: "TR_viewer", type: TrackType.VIDEO, source: TrackSource.CAMERA }] },
      { identity: "creator-1", tracks },
    ],
  };
  const egress: LiveKitEgress = {
    startTrackCompositeEgress: async (room, output, o) => {
      if (opts.failEgress) throw new Error("egress quota");
      started.push({ room, output, opts: o });
      return { egressId: "EG_1" };
    },
    stopEgress: async (id) => {
      stopped.push(id);
    },
  };
  return { rooms, egress, started, stopped };
}

describe("LiveKit frame source", () => {
  it("starts egress for the creator's camera track into the ffmpeg listener and relays frames", async () => {
    const f = fakes([
      { sid: "TR_mic", type: TrackType.AUDIO, source: TrackSource.MICROPHONE },
      { sid: "TR_screen", type: TrackType.VIDEO, source: TrackSource.SCREEN_SHARE },
      { sid: "TR_cam", type: TrackType.VIDEO, source: TrackSource.CAMERA },
    ]);
    const listener = new FakeSource("/segs");
    let listenedOn = "";
    const src = new LiveKitFrameSource({
      room: "stream-42",
      identity: "creator-1",
      rooms: f.rooms,
      egress: f.egress,
      listenUrl: "rtmp://0.0.0.0:1935/live/s42",
      pushUrl: "rtmp://proof.example:1935/live/s42",
      makeListener: (u) => {
        listenedOn = u;
        return listener;
      },
    });
    expect(src.segmentsDir).toBe("/segs");
    expect(listenedOn).toBe("rtmp://0.0.0.0:1935/live/s42");
    const got: number[] = [];
    const run = (async () => {
      for await (const fr of src.frames()) {
        got.push(fr.ts);
        if (got.length === 2) await src.close();
      }
    })();
    listener.push({ ts: 1, jpeg: fakeJpeg("a") });
    listener.push({ ts: 2, jpeg: fakeJpeg("b") });
    await run;
    expect(got).toEqual([1, 2]);
    expect(f.started).toHaveLength(1);
    expect(f.started[0]!.room).toBe("stream-42");
    expect(f.started[0]!.opts.videoTrackId).toBe("TR_cam");
    expect(f.started[0]!.output.protocol).toBe(StreamProtocol.RTMP);
    expect(f.started[0]!.output.urls).toEqual(["rtmp://proof.example:1935/live/s42"]);
    expect(f.stopped).toEqual(["EG_1"]);
    expect(listener.closed).toBe(true);
  });

  it("falls back to a screen share, and fails when no video is published in time", async () => {
    const screen = new LiveKitFrameSource({
      room: "r", identity: "creator-1", ...fakes([{ sid: "TR_screen", type: TrackType.VIDEO, source: TrackSource.SCREEN_SHARE }]),
      listenUrl: "l", pushUrl: "p", makeListener: () => new FakeSource(), allowScreenShare: true, // P6-21: only when the creator opted in
    });
    expect(await screen.findVideoTrack()).toBe("TR_screen");
    const none = new LiveKitFrameSource({
      room: "r", identity: "creator-1", ...fakes([{ sid: "TR_cam", type: TrackType.VIDEO, source: TrackSource.CAMERA, muted: true }]),
      listenUrl: "l", pushUrl: "p", makeListener: () => new FakeSource(), trackWaitMs: 50, pollMs: 10,
    });
    await expect(none.findVideoTrack()).rejects.toThrow(/no camera track/);
  });

  it("stops the listener if egress cannot start", async () => {
    const f = fakes([{ sid: "TR_cam", type: TrackType.VIDEO, source: TrackSource.CAMERA }], { failEgress: true });
    const listener = new FakeSource();
    const src = new LiveKitFrameSource({ room: "r", identity: "creator-1", rooms: f.rooms, egress: f.egress, listenUrl: "l", pushUrl: "p", makeListener: () => listener });
    await expect(async () => {
      for await (const _ of src.frames()) void _;
    }).rejects.toThrow(/egress quota/);
    expect(listener.closed).toBe(true);
  });
});
