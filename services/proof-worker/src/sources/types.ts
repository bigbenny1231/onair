/** One grabbed frame: the exact JPEG bytes that get stored and hashed. */
export interface CapturedFrame {
  /** Unix time in milliseconds when the frame was taken (wall clock, or stream time for files). */
  ts: number;
  jpeg: Uint8Array;
}

/**
 * Where frames come from. Implementations: FfmpegFrameSource (any URL or file ffmpeg can read:
 * RTMP, HLS, SRT, mp4) and LiveKitFrameSource (a LiveKit track, pushed by LiveKit egress into an
 * ffmpeg listener). Both hand out one 1280-wide JPEG every 2 s.
 */
export interface FrameSource {
  readonly kind: string;
  /** Directory of rolling 2 s segments for the Verify clip, if this source records them. */
  readonly segmentsDir?: string;
  /** Hands out frames until the stream ends or close() is called; throws if the source fails. */
  frames(): AsyncIterable<CapturedFrame>;
  close(): Promise<void>;
}
