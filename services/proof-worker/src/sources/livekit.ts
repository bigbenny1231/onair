import { EgressClient, RoomServiceClient, StreamOutput, StreamProtocol, TrackSource, TrackType } from "livekit-server-sdk";
import type { CapturedFrame, FrameSource } from "./types.js";

/** The parts of the LiveKit server SDK this source uses (real clients, or fakes in tests). */
export interface LiveKitRooms {
  listParticipants(room: string): Promise<
    { identity: string; tracks: { sid: string; type: number; source: number; muted?: boolean }[] }[]
  >;
}
export interface LiveKitEgress {
  startTrackCompositeEgress(room: string, output: StreamOutput, opts: { videoTrackId?: string; audioTrackId?: string }): Promise<{ egressId: string }>;
  stopEgress(egressId: string): Promise<unknown>;
}

export interface LiveKitSourceOptions {
  room: string;
  /** Participant identity of the creator whose camera or screen is the stream. */
  identity: string;
  rooms: LiveKitRooms;
  egress: LiveKitEgress;
  /**
   * The ffmpeg listener that LiveKit egress pushes to, in two forms: where ffmpeg listens on this
   * box, and the URL egress (running in LiveKit Cloud or a self-hosted egress) can reach.
   */
  listenUrl: string;
  pushUrl: string;
  /** Builds the listening ffmpeg source (FfmpegFrameSource with listen: true in production). */
  makeListener(listenUrl: string): FrameSource;
  /** Use the creator's screen share when there is no camera. Off by default: a screen can show things the creator never meant to broadcast (P6-21). */
  allowScreenShare?: boolean;
  /** How long to wait for the creator's video track to be published, ms. */
  trackWaitMs?: number;
  pollMs?: number;
}

export function lkClients(url: string, apiKey: string, apiSecret: string): { rooms: LiveKitRooms; egress: LiveKitEgress } {
  const rooms = new RoomServiceClient(url, apiKey, apiSecret);
  const egress = new EgressClient(url, apiKey, apiSecret);
  return {
    rooms: {
      listParticipants: async (room) =>
        (await rooms.listParticipants(room)).map((p) => ({
          identity: p.identity,
          tracks: p.tracks.map((t) => ({ sid: t.sid, type: t.type, source: t.source, muted: t.muted })),
        })),
    },
    egress: {
      startTrackCompositeEgress: async (room, output, opts) => {
        const info = await egress.startTrackCompositeEgress(room, output, opts);
        return { egressId: info.egressId };
      },
      stopEgress: (id) => egress.stopEgress(id),
    },
  };
}

/**
 * A creator's LiveKit video track as a FrameSource. LiveKit has no server-side frame tap, so this
 * starts a track-composite egress for the creator's camera (or screen share) that pushes RTMP into
 * an ffmpeg listener on this box; the listener then grabs frames and clip segments exactly like
 * any other ffmpeg source. close() stops the egress and the listener.
 */
export class LiveKitFrameSource implements FrameSource {
  readonly kind = "livekit";
  readonly segmentsDir?: string;
  private listener: FrameSource;
  private egressId?: string;
  private closed = false;

  constructor(private readonly o: LiveKitSourceOptions) {
    this.listener = o.makeListener(o.listenUrl);
    this.segmentsDir = this.listener.segmentsDir;
  }

  /** The creator's video track sid: camera first, then screen share. */
  async findVideoTrack(): Promise<string> {
    const deadline = Date.now() + (this.o.trackWaitMs ?? 30_000);
    for (;;) {
      const people = await this.o.rooms.listParticipants(this.o.room);
      const me = people.find((p) => p.identity === this.o.identity);
      const video = (me?.tracks ?? []).filter((t) => t.type === TrackType.VIDEO && !t.muted);
      const pick = video.find((t) => t.source === TrackSource.CAMERA) ?? (this.o.allowScreenShare ? video.find((t) => t.source === TrackSource.SCREEN_SHARE) ?? video[0] : undefined);
      if (pick) return pick.sid;
      if (this.closed || Date.now() >= deadline) throw new Error(`no camera track from ${this.o.identity} in room ${this.o.room}${this.o.allowScreenShare ? "" : " (screen share is off unless the creator allows it)"}`);
      await new Promise((r) => setTimeout(r, this.o.pollMs ?? 1000));
    }
  }

  frames(): AsyncIterable<CapturedFrame> {
    let inner: AsyncIterator<CapturedFrame> | null = null;
    let started: Promise<void> | null = null;
    const start = async () => {
      const trackSid = await this.findVideoTrack();
      // The listener's ffmpeg starts now, so it is listening before egress connects.
      inner = this.listener.frames()[Symbol.asyncIterator]();
      try {
        const out = new StreamOutput({ protocol: StreamProtocol.RTMP, urls: [this.o.pushUrl] });
        const { egressId } = await this.o.egress.startTrackCompositeEgress(this.o.room, out, { videoTrackId: trackSid });
        this.egressId = egressId;
      } catch (err) {
        // Nothing will ever publish to the listener: stop it.
        await this.listener.close();
        throw err;
      }
    };
    const cleanup = async () => {
      await this.stopEgress();
      await this.listener.close();
    };
    return {
      [Symbol.asyncIterator]: () => ({
        next: async (): Promise<IteratorResult<CapturedFrame>> => {
          started ??= start();
          try {
            await started;
            const r = await inner!.next();
            if (r.done) await cleanup();
            return r;
          } catch (err) {
            await cleanup();
            throw err;
          }
        },
        return: async (): Promise<IteratorResult<CapturedFrame>> => {
          await cleanup();
          await inner?.return?.();
          return { value: undefined, done: true };
        },
      }),
    };
  }

  private async stopEgress() {
    const id = this.egressId;
    this.egressId = undefined;
    if (id) await this.o.egress.stopEgress(id).catch(() => undefined);
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.stopEgress();
    await this.listener.close();
  }
}
