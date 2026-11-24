import { createServer, connect, type Server, type Socket } from "node:net";
import { timingSafeEqual } from "node:crypto";

/**
 * A TCP gate in front of `ffmpeg -listen 1` for RTMP ingest (OFF-PROOF-BRIDGE-11). ffmpeg's listener takes
 * whatever path the first publisher uses, so the path is no credential. The gate reads the publisher's RTMP
 * chunk stream just far enough to find the `publish` command, compares its stream name with the expected one
 * (the per-call secret stream key) and only then lets the `publish` reach ffmpeg. A wrong name, a second
 * simultaneous publisher, a client that is too slow, or one that sends too much before publishing is dropped.
 */
export interface RtmpGateOptions {
  /** where publishers connect (the public side) */
  host: string;
  port: number;
  /** the ffmpeg listener this gate fronts (loopback) */
  upstreamPort: number;
  /** the only stream name that may publish (the secret) */
  streamName: string;
  /** how long a connection may take to publish, ms */
  publishTimeoutMs?: number;
  onReject?: (why: string) => void;
}

const HANDSHAKE = 1 + 1536 + 1536;
const MAX_MESSAGE = 64 * 1024;
const MAX_PRE_PUBLISH_BYTES = 256 * 1024;

function amfString(b: Buffer, o: number): { s: string; next: number } | null {
  if (o + 3 > b.length || b[o] !== 0x02) return null;
  const n = b.readUInt16BE(o + 1);
  if (o + 3 + n > b.length) return null;
  return { s: b.toString("utf8", o + 3, o + 3 + n), next: o + 3 + n };
}

/** The stream name of an AMF0 `publish` command, null for any other command or malformed bytes. */
export function publishName(payload: Buffer): string | null {
  const cmd = amfString(payload, 0);
  if (!cmd || cmd.s !== "publish") return null;
  let o = cmd.next;
  if (payload[o] !== 0x00) return null; // transaction id (number)
  o += 9;
  if (payload[o] !== 0x05) return null; // command object (null)
  o += 1;
  return amfString(payload, o)?.s ?? null;
}

interface ChunkStream { len: number; type: number; got: number; parts: Buffer[]; ext: boolean }

/** Incremental reader of the publisher's chunks. Calls onMessage for each complete message. */
class ChunkReader {
  private buf = Buffer.alloc(0);
  private chunkSize = 128;
  private streams = new Map<number, ChunkStream>();
  /** bytes consumed into whole chunks, ready to forward */
  constructor(private readonly onMessage: (type: number, payload: Buffer) => "ok" | "stop") {}

  /** Feeds bytes; returns the bytes that may be forwarded, or null when the connection must be dropped. */
  push(data: Buffer): Buffer | null {
    this.buf = Buffer.concat([this.buf, data]);
    const out: Buffer[] = [];
    for (;;) {
      const r = this.one();
      if (r === "more") break;
      if (r === "bad") return null;
      out.push(r.bytes);
      if (r.stop) {
        out.push(this.buf);
        this.buf = Buffer.alloc(0);
        break;
      }
    }
    return Buffer.concat(out);
  }

  private one(): "more" | "bad" | { bytes: Buffer; stop: boolean } {
    const b = this.buf;
    if (b.length < 1) return "more";
    const fmt = b[0]! >> 6;
    let csid = b[0]! & 0x3f;
    let o = 1;
    if (csid === 0) { if (b.length < 2) return "more"; csid = 64 + b[1]!; o = 2; }
    else if (csid === 1) { if (b.length < 3) return "more"; csid = 64 + b[1]! + b[2]! * 256; o = 3; }
    const hdr = [11, 7, 3, 0][fmt]!;
    if (b.length < o + hdr) return "more";
    let st = this.streams.get(csid);
    let ts = 0;
    if (hdr >= 3) ts = b.readUIntBE(o, 3);
    if (fmt === 0 || fmt === 1) {
      const len = b.readUIntBE(o + 3, 3);
      const type = b[o + 6]!;
      if (len > MAX_MESSAGE) return "bad";
      st = { len, type, got: 0, parts: [], ext: ts === 0xffffff };
      this.streams.set(csid, st);
    } else if (fmt === 2) {
      if (!st) return "bad";
      st.ext = ts === 0xffffff;
    }
    if (!st) return "bad";
    if (fmt === 0 && st.got !== 0) return "bad";
    o += hdr;
    if (st.ext) { if (b.length < o + 4) return "more"; o += 4; }
    const take = Math.min(this.chunkSize, st.len - st.got);
    if (b.length < o + take) return "more";
    const payload = b.subarray(o, o + take);
    const whole = Buffer.from(b.subarray(0, o + take));
    this.buf = b.subarray(o + take);
    st.parts.push(Buffer.from(payload));
    st.got += take;
    if (st.got >= st.len) {
      const msg = Buffer.concat(st.parts);
      st.parts = [];
      st.got = 0;
      if (st.type === 1 && msg.length >= 4) this.chunkSize = Math.max(1, Math.min(msg.readUInt32BE(0) & 0x7fffffff, MAX_MESSAGE));
      const r = this.onMessage(st.type, msg);
      if (r === "stop") return { bytes: whole, stop: true };
    }
    return { bytes: whole, stop: false };
  }
}

/** Starts a gate. Resolves once it is listening. */
export function startRtmpGate(o: RtmpGateOptions): Promise<{ server: Server; close(): Promise<void>; setUpstream(port: number): void }> {
  const want = Buffer.from(o.streamName, "utf8");
  const sockets = new Set<Socket>();
  let active = false;
  const server = createServer((client) => {
    sockets.add(client);
    client.once("close", () => sockets.delete(client));
    client.on("error", () => client.destroy());
    if (active) {
      o.onReject?.("a publisher is already connected");
      client.destroy();
      return;
    }
    active = true;
    const up = connect({ host: "127.0.0.1", port: o.upstreamPort });
    up.setNoDelay(true);
    sockets.add(up);
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      active = false;
      client.destroy();
      up.destroy();
      sockets.delete(up);
    };
    client.once("close", end);
    up.once("close", end);
    up.on("error", end);
    up.on("data", (d) => client.write(d)); // server -> publisher: untouched
    client.setTimeout(o.publishTimeoutMs ?? 10_000, () => {
      if (!published) { o.onReject?.("no publish before the timeout"); end(); }
    });
    let published = false;
    let handshake = 0;
    let pre = 0;
    const reader = new ChunkReader((type, payload) => {
      if (type !== 20) return "ok"; // AMF0 commands only; AMF3 command messages (17) are not used by encoders for publish
      const name = publishName(payload);
      if (name === null) return "ok";
      const given = Buffer.from(name.split("?")[0]!, "utf8");
      if (given.length !== want.length || !timingSafeEqual(given, want)) throw new Error("wrong stream name");
      published = true;
      client.setTimeout(0);
      return "stop";
    });
    client.on("data", (d: Buffer) => {
      if (done) return;
      if (published) { up.write(d); return; }
      pre += d.length;
      if (pre > MAX_PRE_PUBLISH_BYTES) { o.onReject?.("too much data before publish"); end(); return; }
      let rest = d;
      if (handshake < HANDSHAKE) {
        const n = Math.min(HANDSHAKE - handshake, rest.length);
        up.write(rest.subarray(0, n));
        handshake += n;
        rest = rest.subarray(n);
        if (!rest.length) return;
      }
      let fwd: Buffer | null;
      try {
        fwd = reader.push(Buffer.from(rest));
      } catch (e) {
        o.onReject?.((e as Error).message);
        end();
        return;
      }
      if (fwd === null) { o.onReject?.("malformed RTMP before publish"); end(); return; }
      if (fwd.length) up.write(fwd);
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port, o.host, () => {
      server.off("error", reject);
      resolve({
        server,
        setUpstream: (port: number) => { o.upstreamPort = port; },
        close: () => new Promise<void>((r) => {
          for (const s of sockets) s.destroy();
          server.close(() => r());
        }),
      });
    });
  });
}
