import { createServer, type Server, type Socket } from "node:net";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { PassThrough } from "node:stream";
import { inCidrs, netBucket, wideBucket, type Cidr } from "./cidr.js";

/**
 * The RTMP ingest in front of ffmpeg (OFF-PROOF-BRIDGE-11, round 2). ffmpeg's `-listen 1` takes whatever path the first
 * publisher uses and accepts exactly one connection, so it can neither authenticate nor survive a stray connection.
 * This is a small RTMP server of our own instead: it does the handshake and answers connect / createStream itself,
 * compares the `publish` stream name with the expected one (the per-call secret stream key), and only then starts handing
 * the publisher's audio and video on, as an FLV byte stream, to whoever called `onPublish` (ffmpeg reads it from stdin).
 *
 *  - ffmpeg is never touched before a publisher has authenticated, so an unauthenticated or extra connection cannot
 *    disturb a live ingest, and a connect loop only ever occupies cheap pre-auth sockets (capped globally and per address).
 *  - Fail closed: before `publish` only the control messages and AMF0 commands are accepted; anything else (AMF3
 *    commands, shared objects, media, data) drops the connection. A wrong stream name, a second publisher while one
 *    is live, a client that is too slow, or one that sends too much before publishing is dropped, none of them touching the
 *    live publisher.
 *  - One publisher per gate: when it goes away the FLV stream ends (and with it the ffmpeg process).
 */
export interface RtmpGateOptions {
  /** where publishers connect (the public side) */
  host: string;
  port: number;
  /** the only stream name that may publish (the secret) */
  streamName: string;
  /** how long a connection may take to publish, ms */
  publishTimeoutMs?: number;
  onReject?: (why: string) => void;
  /** Called once, with the FLV stream of the authenticated publisher (the FLV header is written first). It ends when the publisher goes. */
  onPublish: (flv: PassThrough) => void;
  /** Pre-publish sockets allowed at once, in all and per remote address. */
  maxPreAuth?: number;
  maxPreAuthPerIp?: number;
  /**
   * Only these address ranges may connect at all (PROOF_RTMP_ALLOW_CIDRS: the LiveKit egress range). Unset or empty: every address
   * (an OBS ingest faces the internet). A connection from outside is closed at accept, before it holds a slot.
   */
  allowCidrs?: Cidr[];
  /**
   * Sockets that finished the handshake but have not published ("protected": never evicted by a plain newcomer): at most this many
   * in all (default 16) and per /24 (IPv4) or /64 (IPv6) (default 2). A newcomer that completes a handshake at the cap takes the slot
   * of the OLDEST protected socket of the heaviest network, so a stall from many addresses cannot lock a real encoder out (RT-D-8).
   */
  maxProtected?: number;
  maxProtectedPerNet?: number;
  /**
   * How long after the publisher drops a reconnect with the same key may resume the same FLV stream, ms (default 0: the stream
   * ends at once). Timestamps continue after the last tag, so the downstream demuxer sees one monotonic timeline (P6-16).
   */
  reconnectGraceMs?: number;
  /** Called when a publisher resumed within the grace (the stream is the one `onPublish` got). */
  onResume?: () => void;
  /** A socket that has not sent a valid RTMP C0/C1 handshake within this time is dropped, ms (default 5000). */
  handshakeTimeoutMs?: number;
  /** A socket that finished the handshake but has not sent `connect` within this time is dropped, ms (default 5000). */
  connectTimeoutMs?: number;
}

const MAX_COMMAND = 64 * 1024;
const MAX_MEDIA = 16 * 1024 * 1024;
const MAX_PRE_PUBLISH_BYTES = 256 * 1024;
const MAX_FLV_BACKLOG = 32 * 1024 * 1024;
const OUT_CHUNK = 4096;

/* ---------------- AMF0 ---------------- */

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

/** Command name and transaction id of an AMF0 command message. */
function commandHead(p: Buffer): { name: string; txn: number } | null {
  const cmd = amfString(p, 0);
  if (!cmd || p[cmd.next] !== 0x00 || cmd.next + 9 > p.length) return null;
  return { name: cmd.s, txn: p.readDoubleBE(cmd.next + 1) };
}

const aStr = (s: string) => Buffer.concat([Buffer.from([0x02, s.length >> 8, s.length & 0xff]), Buffer.from(s, "utf8")]);
const aNum = (n: number) => { const b = Buffer.alloc(9); b[0] = 0x00; b.writeDoubleBE(n, 1); return b; };
const aNull = () => Buffer.from([0x05]);
const aObj = (o: Record<string, string | number>) =>
  Buffer.concat([Buffer.from([0x03]), ...Object.entries(o).flatMap(([k, v]) => [Buffer.from([k.length >> 8, k.length & 0xff]), Buffer.from(k, "utf8"), typeof v === "number" ? aNum(v) : aStr(v)]), Buffer.from([0x00, 0x00, 0x09])]);

/** One RTMP message as chunks (format 0 first, format 3 continuations) at the outbound chunk size. */
function chunked(csid: number, type: number, streamId: number, payload: Buffer): Buffer {
  const out: Buffer[] = [];
  const h = Buffer.alloc(12);
  h[0] = csid & 0x3f; // fmt 0
  h.writeUIntBE(0, 1, 3);
  h.writeUIntBE(payload.length, 4, 3);
  h[7] = type;
  h.writeUInt32LE(streamId, 8);
  out.push(h);
  for (let o = 0; o < payload.length; o += OUT_CHUNK) {
    if (o > 0) out.push(Buffer.from([0xc0 | (csid & 0x3f)]));
    out.push(payload.subarray(o, o + OUT_CHUNK));
  }
  return Buffer.concat(out);
}
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
const control = (type: number, payload: Buffer) => chunked(2, type, 0, payload);

/* ---------------- chunk stream ---------------- */

interface ChunkStream { ts: number; delta: number; len: number; type: number; sid: number; got: number; parts: Buffer[]; ext: boolean }

class Drop extends Error {}

/** Incremental reader of the publisher's chunk stream: whole messages with absolute timestamps. */
class ChunkReader {
  private buf: Buffer = Buffer.alloc(0);
  chunkSize = 128;
  private streams = new Map<number, ChunkStream>();
  constructor(private readonly onMessage: (type: number, sid: number, ts: number, payload: Buffer) => void) {}

  /** Feeds bytes. Throws Drop on a violation. */
  push(data: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, data]) : data;
    while (this.one()) { /* consume whole chunks */ }
  }

  private one(): boolean {
    const b = this.buf;
    if (b.length < 1) return false;
    const fmt = b[0]! >> 6;
    let csid = b[0]! & 0x3f;
    let o = 1;
    if (csid === 0) { if (b.length < 2) return false; csid = 64 + b[1]!; o = 2; }
    else if (csid === 1) { if (b.length < 3) return false; csid = 64 + b[1]! + b[2]! * 256; o = 3; }
    const hdr = [11, 7, 3, 0][fmt]!;
    if (b.length < o + hdr) return false;
    let st = this.streams.get(csid);
    if (fmt !== 0 && !st) throw new Drop("chunk without a header");
    if (fmt !== 3 && st && st.got !== 0) throw new Drop("new message in the middle of one");
    const starting = fmt !== 3 || st!.got === 0; // the first chunk of a message
    const field = hdr >= 3 ? b.readUIntBE(o, 3) : 0;
    let len = st?.len ?? 0;
    let type = st?.type ?? 0;
    let sid = st?.sid ?? 0;
    if (fmt <= 1) {
      len = b.readUIntBE(o + 3, 3);
      type = b[o + 6]!;
      if (len > MAX_MEDIA) throw new Drop("message too large");
    }
    if (fmt === 0) sid = b.readUInt32LE(o + 7);
    let p = o + hdr;
    const hasExt = fmt === 3 ? st!.ext : field === 0xffffff;
    let ext = 0;
    if (hasExt) {
      if (b.length < p + 4) return false;
      ext = b.readUInt32BE(p);
      p += 4;
    }
    const total = starting ? len : st!.len;
    const have = starting ? 0 : st!.got;
    const take = Math.min(this.chunkSize, total - have);
    if (b.length < p + take) return false;
    if (starting) {
      // fmt 0: absolute time; fmt 1 and 2: the last time plus a delta; fmt 3 starting a message repeats the last delta
      let ts: number;
      let delta = 0;
      if (fmt === 0) ts = hasExt ? ext : field;
      else {
        delta = fmt === 3 ? st!.delta : hasExt ? ext : field;
        ts = (st!.ts + delta) >>> 0;
      }
      st = { ts, delta, len, type, sid, got: 0, parts: [], ext: hasExt };
      this.streams.set(csid, st);
    }
    st!.parts.push(Buffer.from(b.subarray(p, p + take)));
    st!.got += take;
    this.buf = b.subarray(p + take);
    if (st!.got >= st!.len) {
      const msg = Buffer.concat(st!.parts);
      st!.parts = [];
      st!.got = 0;
      this.message(st!.type, st!.sid, st!.ts, msg);
    }
    return true;
  }

  private message(type: number, sid: number, ts: number, payload: Buffer): void {
    if (type === 1) {
      if (payload.length < 4) throw new Drop("bad set chunk size");
      const n = payload.readUInt32BE(0) & 0x7fffffff;
      if (n < 1 || n > 1 << 24) throw new Drop("bad chunk size");
      this.chunkSize = n;
      return;
    }
    if (type === 2) {
      if (payload.length >= 4) this.streams.delete(payload.readUInt32BE(0));
      return;
    }
    this.onMessage(type, sid, ts, payload);
  }
}

/* ---------------- FLV ---------------- */

const FLV_HEADER = Buffer.from([0x46, 0x4c, 0x56, 0x01, 0x05, 0x00, 0x00, 0x00, 0x09, 0x00, 0x00, 0x00, 0x00]);
function flvTag(type: number, ts: number, data: Buffer): Buffer {
  const h = Buffer.alloc(11);
  h[0] = type;
  h.writeUIntBE(data.length, 1, 3);
  h.writeUIntBE(ts & 0xffffff, 4, 3);
  h[7] = (ts >>> 24) & 0xff;
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(11 + data.length);
  return Buffer.concat([h, data, tail]);
}
/** Publishers send `@setDataFrame`, `onMetaData`, {..}; an FLV script tag holds `onMetaData`, {..}. */
function scriptData(p: Buffer): Buffer {
  const first = amfString(p, 0);
  return first && first.s === "@setDataFrame" ? p.subarray(first.next) : p;
}

/** Starts the ingest. Resolves once it is listening. */
export function startRtmpGate(o: RtmpGateOptions): Promise<{ server: Server; close(): Promise<void> }> {
  const want = Buffer.from(o.streamName, "utf8");
  const sockets = new Set<Socket>();
  /** Sockets that have not published yet, oldest first (address per socket). */
  const preAuth = new Map<Socket, string>();
  /** Pre-publish sockets that sent a valid RTMP handshake (C0/C1): never evicted to make room for someone else. */
  const handshaken = new Set<Socket>();
  let publisher: Socket | null = null;
  /** The FLV stream of the current publisher, kept open through the reconnect grace. */
  let liveFlv: PassThrough | null = null;
  let graceTimer: NodeJS.Timeout | null = null;
  let lastTs = 0;
  const grace = o.reconnectGraceMs ?? 0;
  const maxProtected = o.maxProtected ?? 16;
  const maxProtectedPerNet = o.maxProtectedPerNet ?? 2;
  const allow = o.allowCidrs?.length ? o.allowCidrs : null;
  const maxPre = o.maxPreAuth ?? 64;
  const maxPerIp = o.maxPreAuthPerIp ?? 16;

  /** Oldest evictable (not handshaken) socket matching the predicate. */
  const oldestEvictable = (pred: (ip: string) => boolean): Socket | null => {
    for (const [s, sip] of preAuth) if (!handshaken.has(s) && pred(sip)) return s;
    return null;
  };
  /**
   * Makes room for `client` among the protected (handshaken, not yet publishing) sockets: its own network never holds more than
   * maxProtectedPerNet, and in all there are at most maxProtected; room is made by dropping the oldest protected socket of the
   * network that holds the most (the newcomer's own network when it is at its cap).
   */
  const admitProtected = (client: Socket, ip: string) => {
    const bucket = netBucket(ip);
    const count = (b: string) => { let n = 0; for (const s of handshaken) if (netBucket(preAuth.get(s) ?? "?") === b) n++; return n; };
    const oldestOf = (b: string): Socket | null => { for (const s of handshaken) if (netBucket(preAuth.get(s) ?? "?") === b) return s; return null; };
    if (count(bucket) >= maxProtectedPerNet) { const v = oldestOf(bucket); if (v) dropOne(v, "too many stalled connections from this network; dropping its oldest"); }
    // a second cap on the wider allocation (/16, /32): many /24s or /48s of one provider are one sender with one budget (P6-20 judge)
    const wide = wideBucket(ip);
    const wideCount = () => { let n = 0; for (const s of handshaken) if (wideBucket(preAuth.get(s) ?? "?") === wide) n++; return n; };
    while (wideCount() >= maxProtectedPerNet * 4) {
      let victim: Socket | null = null;
      for (const s of handshaken) if (wideBucket(preAuth.get(s) ?? "?") === wide) { victim = s; break; }
      if (!victim) break;
      dropOne(victim, "too many stalled connections from this provider; dropping its oldest");
    }
    while (handshaken.size >= maxProtected) {
      const per = new Map<string, number>();
      for (const s of handshaken) { const b = netBucket(preAuth.get(s) ?? "?"); per.set(b, (per.get(b) ?? 0) + 1); }
      let heavy = ""; let n = -1;
      for (const [b, c] of per) if (c > n) { heavy = b; n = c; }
      const v = oldestOf(heavy);
      if (!v) break;
      dropOne(v, "too many stalled connections; dropping the heaviest network's oldest");
    }
  };
  const dropOne = (s: Socket, why: string) => { o.onReject?.(why); s.destroy(); preAuth.delete(s); handshaken.delete(s); };

  const server = createServer((client) => {
    sockets.add(client);
    client.once("close", () => sockets.delete(client));
    client.on("error", () => client.destroy());
    const ip = client.remoteAddress ?? "?";
    if (allow && !inCidrs(ip, allow)) { o.onReject?.("address not allowed"); client.destroy(); return; }
    // Admission is by fairness, never by age: one address cannot push another's socket out, and a socket that has
    // already shown a valid handshake is never the one dropped. A newcomer is refused only when nothing can be evicted.
    const perIp = new Map<string, number>();
    for (const sip of preAuth.values()) perIp.set(sip, (perIp.get(sip) ?? 0) + 1);
    if ((perIp.get(ip) ?? 0) >= maxPerIp) {
      const v = oldestEvictable((x) => x === ip);
      if (!v) { o.onReject?.("too many connections from this address"); client.destroy(); return; }
      dropOne(v, "too many connections from this address; dropping its oldest");
    }
    if (preAuth.size >= maxPre) {
      let heavy = ""; let n = -1;
      for (const [sip, c] of perIp) if (c > n && oldestEvictable((x) => x === sip)) { heavy = sip; n = c; }
      const own = perIp.get(ip) ?? 0;
      // The newcomer's own address is as heavy as the heaviest (or heavier): it pays, not a lighter address.
      const v = n < 0 ? null : own >= n ? oldestEvictable((x) => x === ip) : oldestEvictable((x) => x === heavy);
      if (!v) { o.onReject?.("too many connections waiting to publish"); client.destroy(); return; }
      dropOne(v, "too many connections waiting to publish; dropping the heaviest address's oldest");
    }
    preAuth.set(client, ip);
    const uncount = () => { preAuth.delete(client); handshaken.delete(client); };
    client.once("close", uncount);
    const hsTimer = setTimeout(() => { if (!handshaken.has(client) && !client.destroyed) { o.onReject?.("no handshake before the timeout"); client.destroy(); } }, o.handshakeTimeoutMs ?? 5000);
    hsTimer.unref?.();
    let connTimer: NodeJS.Timeout | null = null;
    client.once("close", () => { clearTimeout(hsTimer); if (connTimer) clearTimeout(connTimer); });

    let state: "c0c1" | "c2" | "chunks" = "c0c1";
    let hs: Buffer = Buffer.alloc(0);
    let published = false;
    let flv: PassThrough | null = null;
    let pre = 0;
    let acked = 0;
    let received = 0;
    const deadline = setTimeout(() => {
      if (!published) { o.onReject?.("no publish before the timeout"); client.destroy(); }
    }, o.publishTimeoutMs ?? 5_000);
    deadline.unref?.();
    let deliberate = false;
    let tsBase = 0;
    client.once("close", () => {
      clearTimeout(deadline);
      if (published) {
        if (publisher === client) publisher = null;
        // A drop (not a deliberate unpublish) keeps the stream open for the reconnect grace: the same key may resume it.
        if (grace > 0 && !deliberate && flv && flv === liveFlv && !flv.writableEnded) {
          if (graceTimer) clearTimeout(graceTimer);
          const f = flv;
          graceTimer = setTimeout(() => { graceTimer = null; if (liveFlv === f && !publisher) { liveFlv = null; f.end(); } }, grace);
          graceTimer.unref?.();
        } else {
          if (flv === liveFlv) liveFlv = null;
          flv?.end();
        }
      }
    });
    const send = (b: Buffer) => { if (!client.destroyed) client.write(b); };
    const drop = (why: string) => { o.onReject?.(why); client.destroy(); };

    const reader = new ChunkReader((type, _sid, ts, payload) => {
      if (!published) {
        // fail closed: before publish only AMF0 commands are accepted (control messages 1 to 6 are handled or ignored)
        if (type >= 1 && type <= 6) return;
        if (type !== 20) throw new Drop(`message type ${type} before publish`);
        if (payload.length > MAX_COMMAND) throw new Drop("command too large");
        const head = commandHead(payload);
        if (!head) throw new Drop("malformed command");
        if (head.name === "connect") {
          if (connTimer) { clearTimeout(connTimer); connTimer = null; }
          send(Buffer.concat([
            control(5, u32(2_500_000)),
            control(6, Buffer.concat([u32(2_500_000), Buffer.from([2])])),
            control(1, u32(OUT_CHUNK)),
            chunked(3, 20, 0, Buffer.concat([aStr("_result"), aNum(head.txn), aObj({ fmsVer: "FMS/3,0,1,123", capabilities: 31 }), aObj({ level: "status", code: "NetConnection.Connect.Success", description: "Connection succeeded." })])),
          ]));
        } else if (head.name === "createStream") {
          send(chunked(3, 20, 0, Buffer.concat([aStr("_result"), aNum(head.txn), aNull(), aNum(1)])));
        } else if (head.name === "publish") {
          const name = publishName(payload);
          if (name === null) throw new Drop("malformed publish");
          const given = Buffer.from(name.split("?")[0]!, "utf8");
          if (given.length !== want.length || !timingSafeEqual(given, want)) throw new Drop("wrong stream name");
          if (publisher) throw new Drop("a publisher is already connected");
          // Authenticated: only now does anything downstream see this connection.
          published = true;
          publisher = client;
          clearTimeout(deadline);
          uncount();
          client.setTimeout(0);
          const resuming = liveFlv !== null && !liveFlv.writableEnded;
          if (resuming) {
            // the same stream continues: the demuxer sees one timeline, so this publisher's times start after the last tag
            if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
            flv = liveFlv!;
            tsBase = lastTs + 40;
          } else {
            flv = new PassThrough();
            flv.write(FLV_HEADER);
            liveFlv = flv;
            lastTs = 0;
            tsBase = 0;
          }
          send(Buffer.concat([
            control(4, Buffer.from([0, 0, 0, 0, 0, 1])), // StreamBegin(1)
            chunked(5, 20, 1, Buffer.concat([aStr("onStatus"), aNum(0), aNull(), aObj({ level: "status", code: "NetStream.Publish.Start", description: "Publishing." })])),
          ]));
          if (resuming) o.onResume?.(); else o.onPublish(flv);
        } else if (head.name === "releaseStream" || head.name === "FCPublish" || head.name === "getStreamLength") {
          if (head.txn > 0) send(chunked(3, 20, 0, Buffer.concat([aStr("_result"), aNum(head.txn), aNull(), aNull()])));
        } else throw new Drop(`command ${head.name.slice(0, 32)} before publish`);
        return;
      }
      // publishing
      if (type === 8 || type === 9) {
        const t = (ts + tsBase) >>> 0;
        if (t > lastTs) lastTs = t;
        if (!flv!.write(flvTag(type, t, payload)) ) { client.pause(); flv!.once("drain", () => client.resume()); }
        if (flv!.writableLength > MAX_FLV_BACKLOG) throw new Drop("ingest consumer too slow");
      } else if (type === 18) {
        // a resumed publisher repeats the stream's metadata; the demuxer already has it
        if (tsBase === 0) flv!.write(flvTag(18, ts, scriptData(payload)));
      } else if (type === 20) {
        const head = commandHead(payload);
        if (head && (head.name === "FCUnpublish" || head.name === "deleteStream" || head.name === "closeStream")) { deliberate = true; client.end(); }
      } else if (type >= 1 && type <= 6) {
        // control messages: nothing to answer for a publisher
      } else throw new Drop(`message type ${type} while publishing`);
    });

    client.on("data", (d: Buffer) => {
      if (client.destroyed) return;
      try {
        received += d.length;
        if (!published) {
          pre += d.length;
          if (pre > MAX_PRE_PUBLISH_BYTES) throw new Drop("too much data before publish");
        } else if (received - acked > 1_250_000) {
          acked = received;
          send(control(3, u32(received)));
        }
        let rest = d;
        while (rest.length && state !== "chunks") {
          if (state === "c0c1") {
            hs = Buffer.concat([hs, rest]);
            rest = Buffer.alloc(0);
            if (hs.length >= 1 && hs[0] !== 0x03) throw new Drop("not RTMP");
            if (hs.length >= 1537) {
              const c1 = hs.subarray(1, 1537);
              const s1 = Buffer.concat([Buffer.alloc(8), randomBytes(1528)]);
              send(Buffer.concat([Buffer.from([0x03]), s1, c1]));
              admitProtected(client, ip);
              handshaken.add(client);
              clearTimeout(hsTimer);
              connTimer = setTimeout(() => { if (!published && !client.destroyed) { o.onReject?.("no connect before the timeout"); client.destroy(); } }, o.connectTimeoutMs ?? 5000);
              connTimer.unref?.();
              rest = hs.subarray(1537);
              hs = Buffer.alloc(0);
              state = "c2";
            }
          } else {
            hs = Buffer.concat([hs, rest]);
            rest = Buffer.alloc(0);
            if (hs.length >= 1536) {
              rest = hs.subarray(1536);
              hs = Buffer.alloc(0);
              state = "chunks";
            }
          }
        }
        if (state === "chunks" && rest.length) reader.push(Buffer.from(rest));
      } catch (e) {
        drop(e instanceof Drop ? e.message : `malformed RTMP: ${(e as Error).message}`);
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port, o.host, () => {
      server.off("error", reject);
      resolve({
        server,
        close: () => new Promise<void>((r) => {
          if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
          if (liveFlv && !liveFlv.writableEnded) liveFlv.end();
          liveFlv = null;
          for (const s of sockets) s.destroy();
          server.close(() => r());
        }),
      });
    });
  });
}
