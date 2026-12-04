import { createReadStream, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import type { Logger } from "./log.js";
import type { BlobStore, CallRecord } from "./store.js";
import { MEDIA_REFUSALS, type StudioSessions } from "./studio.js";
import { clientIp, RateLimiter } from "./clientip.js";
import { InputError, type ProofWorker } from "./worker.js";
import { isAuthorityAddress } from "./feedkey.js";

function json(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) {
  const text = JSON.stringify(body ?? null);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), "access-control-allow-origin": "*", ...extra });
  res.end(text);
}

function authorized(req: IncomingMessage, token: string | null) {
  if (!token) return true;
  const h = req.headers.authorization ?? "";
  const given = Buffer.from(h.startsWith("Bearer ") ? h.slice(7) : "");
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

async function body(req: IncomingMessage, max = 64 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > max) throw new InputError("body too large");
    chunks.push(c as Buffer);
  }
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error();
    return v as Record<string, unknown>;
  } catch {
    throw new InputError("body must be a JSON object");
  }
}

/** Public view of a call: everything a viewer needs to check the root. */
export function callView(rec: CallRecord, base = "") {
  return {
    callId: rec.callId,
    streamId: rec.streamId,
    openAt: rec.openAt,
    lockAt: rec.lockAt,
    watchEndsAt: rec.watchEndsAt,
    status: rec.status,
    root: rec.root ? { kind: "frame", hash: rec.root } : null,
    frameCount: rec.frames.length,
    firstTs: rec.firstTs ?? null,
    lastTs: rec.lastTs ?? null,
    tx: rec.tx ?? null,
    clip: rec.clip ? { url: `${base}/calls/${rec.callId}/clip`, sha256: rec.clip.sha256, seconds: rec.clip.seconds, bytes: rec.clip.bytes } : null,
    frames: rec.frames.map((f) => ({ index: f.index, ts: f.ts, hash: f.hash, bytes: f.bytes, url: `${base}/frames/${f.hash}` })),
  };
}

/**
 * HTTP API.
 * Public (read-only, CORS open; the front end's Proof sheet and "Verify clip"):
 *   GET  /healthz
 *   GET  /calls/:callId/frames          call summary, root, frame list in tree order
 *   GET  /frames/:hash                  the exact JPEG bytes (re-hashed before sending)
 *   GET  /calls/:callId/proof/:hash     inclusion proof for one frame (or /proof?index=N)
 *   GET  /calls/:callId/clip            the 12 s clip cut at window close (video/mp4)
 * Studio (PROOF_STUDIO=on; wallet-signed requests from the creator's browser, see studio.ts):
 *   GET /studio/config, POST /studio/streams, GET /studio/streams/:key, POST /studio/streams/stop, POST /studio/calls, POST /studio/credit (prepaid frame fees of a creator without a bond)
 * MediaMTX (internal network only, never proxied):
 *   POST /mediamtx/auth          MediaMTX's HTTP authentication: 200 allows the publish/read, 401 refuses it (StudioSessions.authorizeMedia)
 * Internal (Bearer PROOF_WORKER_TOKEN; indexer and Studio backend):
 *   POST   /streams          {streamId, creator?, source: {kind:"url", url} | {kind:"livekit", room, identity}}
 *   GET    /streams/:id
 *   DELETE /streams/:id
 *   POST   /calls            {callId, streamId, openAt, lockAt?, watchEndsAt?}   (unix ms)
 *   POST   /calls/:id/close  close now (tests and operators)
 */
export function createProofServer(worker: ProofWorker, store: BlobStore, token: string | null, logger?: Logger, opts: { allowedSources?: (s: unknown) => void; publicBase?: string; studio?: StudioSessions; trustProxy?: boolean; studioIpLimit?: { burst: number; refillS: number }; /** GET /studio/config?authority= (one key derivation per call): its own per-address bucket */ studioConfigLimit?: { burst: number; refillS: number }; now?: () => number } = {}): Server {
  // Studio POSTs are cheap to send and costly to serve (signature check, chain reads, ingest ports): bound them per client address.
  const ipBucket = new RateLimiter(opts.studioIpLimit?.burst ?? 30, opts.studioIpLimit?.refillS ?? 2);
  // GET /studio/config?authority= is public and derives a feed key per call: bounded per client address in a bucket of its own (a venue's phones each ask once).
  const configBucket = new RateLimiter(opts.studioConfigLimit?.burst ?? 60, opts.studioConfigLimit?.refillS ?? 1);
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://proof");
      const path = url.pathname;
      const method = req.method ?? "GET";
      if (method === "OPTIONS") {
        res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-methods": opts.studio ? "GET, POST" : "GET", "access-control-allow-headers": "content-type" });
        return res.end();
      }
      if (method === "GET" && path === "/healthz") return json(res, 200, { ok: true });

      // ---- public reads
      let m = /^\/calls\/([1-9A-HJ-NP-Za-km-z]{32,44})\/frames$/.exec(path);
      if (method === "GET" && m) {
        const rec = worker.call(m[1]!);
        return rec ? json(res, 200, callView(rec, opts.publicBase)) : json(res, 404, { error: "unknown call" });
      }
      m = /^\/frames\/([0-9a-f]{64})$/.exec(path);
      if (method === "GET" && m) {
        const bytes = await store.getFrame(m[1]!);
        if (!bytes) return json(res, 404, { error: "unknown frame" });
        res.writeHead(200, {
          "content-type": "image/jpeg",
          "content-length": bytes.length,
          "cache-control": "public, max-age=31536000, immutable",
          etag: `"${m[1]}"`,
          "access-control-allow-origin": "*",
        });
        return res.end(bytes);
      }
      m = /^\/calls\/([1-9A-HJ-NP-Za-km-z]{32,44})\/proof(?:\/([0-9a-f]{64}))?$/.exec(path);
      if (method === "GET" && m) {
        const idx = url.searchParams.get("index");
        if (!m[2] && idx === null) return json(res, 400, { error: "give a frame hash or ?index=" });
        const index = idx === null ? undefined : Number(idx);
        if (index !== undefined && !Number.isInteger(index)) return json(res, 400, { error: "index must be an integer" });
        const proof = worker.proof(m[1]!, m[2] ? { hash: m[2] } : { index });
        if (!proof) return json(res, 404, { error: "no such frame in a closed call" });
        const rec = worker.call(m[1]!)!;
        return json(res, 200, { callId: rec.callId, status: rec.status, tx: rec.tx ?? null, ...proof });
      }
      m = /^\/calls\/([1-9A-HJ-NP-Za-km-z]{32,44})\/clip$/.exec(path);
      if (method === "GET" && m) {
        const rec = worker.call(m[1]!);
        if (!rec?.clip) return json(res, 404, { error: "no clip for this call" });
        const local = store.localPath?.(rec.clip.key) ?? null;
        const headers = { "content-type": "video/mp4", "cache-control": "public, max-age=31536000, immutable", "access-control-allow-origin": "*", "x-clip-sha256": rec.clip.sha256 };
        if (local) {
          res.writeHead(200, { ...headers, "content-length": statSync(local).size });
          return createReadStream(local).pipe(res);
        }
        const bytes = await store.getObject(rec.clip.key);
        if (!bytes) return json(res, 404, { error: "clip missing from storage" });
        res.writeHead(200, { ...headers, "content-length": bytes.length });
        return res.end(bytes);
      }

      // ---- MediaMTX's publish/read check (authHTTPAddress). Called by MediaMTX over the internal network only: Caddy never forwards it (only
      // GET and four Studio POSTs reach this service) and a request that came through a proxy (X-Forwarded-For) is refused outright.
      if (opts.studio && method === "POST" && path === "/mediamtx/auth") {
        if (req.headers["x-forwarded-for"] !== undefined) return json(res, 403, { error: "internal route" });
        const r = opts.studio.authorizeMediaDetail((await body(req, 16 * 1024)) as Parameters<StudioSessions["authorizeMedia"]>[0]);
        // MediaMTX hands this body to a refused WHIP client: the reason code leads, then the words the app shows
        return r.ok ? json(res, 200, { ok: true }) : json(res, 401, { error: r.reason ? `${r.reason}: ${MEDIA_REFUSALS[r.reason]}` : "not allowed" });
      }

      // ---- Studio (wallet-signed; see studio.ts)
      if (opts.studio && path.startsWith("/studio/")) {
        const st = opts.studio;
        if (method === "POST") {
          const wait = ipBucket.take(clientIp(req.socket.remoteAddress, req.headers["x-forwarded-for"], opts.trustProxy ?? false), opts.now?.() ?? Date.now());
          if (wait) return json(res, 429, { error: "too many requests" }, { "retry-after": String(wait) });
        }
        if (method === "GET" && path === "/studio/config") {
          const who = url.searchParams.get("authority");
          if (who !== null && !isAuthorityAddress(who)) throw new InputError("authority must be a base58 wallet address");
          if (who !== null) {
            const wait = configBucket.take(clientIp(req.socket.remoteAddress, req.headers["x-forwarded-for"], opts.trustProxy ?? false), opts.now?.() ?? Date.now());
            if (wait) return json(res, 429, { error: "too many requests" }, { "retry-after": String(wait) });
          }
          return json(res, 200, who === null ? st.config() : await st.configFor(who));
        }
        if (method === "POST" && path === "/studio/streams") return json(res, 200, await st.start(await body(req)));
        if (method === "POST" && path === "/studio/streams/stop") return json(res, 200, await st.stop(await body(req)));
        if (method === "POST" && path === "/studio/credit") return json(res, 200, await st.addCredit(await body(req)));
        if (method === "POST" && path === "/studio/calls") return json(res, 200, callView((await st.openCall(await body(req))) as CallRecord, opts.publicBase));
        const k = /^\/studio\/streams\/([A-Za-z0-9_-]{8,128})$/.exec(path);
        if (method === "GET" && k) {
          const info = st.info(k[1]!);
          return info ? json(res, 200, info) : json(res, 404, { error: "unknown stream key" });
        }
        return json(res, 404, { error: "not found" });
      }

      // ---- internal
      if (!authorized(req, token)) return json(res, 401, { error: "unauthorized" });
      if (method === "POST" && path === "/streams") {
        const b = await body(req);
        const src = b.source as Record<string, unknown> | undefined;
        if (!src || (src.kind !== "url" && src.kind !== "livekit")) throw new InputError("source.kind must be url or livekit");
        if (src.kind === "url" && (typeof src.url !== "string" || !src.url)) throw new InputError("source.url is required");
        if (src.kind === "livekit" && (typeof src.room !== "string" || typeof src.identity !== "string")) throw new InputError("source.room and source.identity are required");
        opts.allowedSources?.(src);
        const info = worker.startStream({
          streamId: String(b.streamId ?? ""),
          creator: typeof b.creator === "string" ? b.creator : undefined,
          source: src.kind === "url" ? { kind: "url", url: src.url as string } : { kind: "livekit", room: src.room as string, identity: src.identity as string, ...(src.allowScreenShare === true ? { allowScreenShare: true } : {}) },
        });
        return json(res, 200, info);
      }
      m = /^\/streams\/([A-Za-z0-9_-]{1,64})$/.exec(path);
      if (m && method === "GET") {
        const info = worker.streamInfo(m[1]!);
        return info ? json(res, 200, info) : json(res, 404, { error: "unknown stream" });
      }
      if (m && method === "DELETE") return json(res, (await worker.stopStream(m[1]!)) ? 200 : 404, { stopped: m[1] });
      if (method === "POST" && path === "/calls") {
        const b = await body(req);
        const num = (k: string) => (b[k] === undefined ? undefined : Number(b[k]));
        const rec = worker.openCall({ callId: String(b.callId ?? ""), streamId: String(b.streamId ?? ""), openAt: num("openAt") ?? NaN, lockAt: num("lockAt"), watchEndsAt: num("watchEndsAt"), verified: true });
        return json(res, 200, callView(rec, opts.publicBase));
      }
      m = /^\/calls\/([1-9A-HJ-NP-Za-km-z]{32,44})\/close$/.exec(path);
      if (method === "POST" && m) return json(res, 200, callView(await worker.closeCall(m[1]!), opts.publicBase));
      return json(res, 404, { error: "not found" });
    } catch (err) {
      if (err instanceof InputError) return json(res, 400, { error: err.message });
      logger?.log("error", "proof worker request failed", { error: err instanceof Error ? err.message : String(err) });
      if (!res.headersSent) return json(res, 500, { error: "internal error" });
      res.destroy();
    }
  });
}
