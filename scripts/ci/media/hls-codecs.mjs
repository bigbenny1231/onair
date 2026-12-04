// Media rehearsal: what codecs an HLS stream actually carries. Waits for the multivariant playlist, reads its CODECS, downloads the init
// section (#EXT-X-MAP) and the newest segment of every media playlist and runs ffprobe on each init section, then on init + segment
// (the init section alone does not tell AAC's profile). Exit 0 only when the init sections hold an H.264 video track (avc1)
// and an AAC audio track (mp4a, AAC-LC) and no Opus anywhere: what Safari before iOS 17 can play.
// Env:
//   HLS_BASE    e.g. https://localhost/hls/<addr> (NODE_TLS_REJECT_UNAUTHORIZED=0 for Caddy's local certificate)
//   HLS_WAIT_S  how long to wait for a playlist that lists segments (default 30)
//   FFPROBE     the ffprobe binary (default "ffprobe")
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.env.HLS_BASE.replace(/\/+$/, "");
const waitS = Number(process.env.HLS_WAIT_S ?? 30);
const fail = (m) => { console.error(`FAIL: ${m}`); process.exit(1); };
const get = async (u) => { const r = await fetch(`${base}/${u}`, { signal: AbortSignal.timeout(10_000) }); return { status: r.status, body: Buffer.from(await r.arrayBuffer()) }; };
const uris = (t) => t.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));

const deadline = Date.now() + waitS * 1000;
let idx = "";
let media = [];
for (;;) {
  try {
    const r = await get("index.m3u8");
    if (r.status === 200) {
      idx = r.body.toString();
      const listed = [...uris(idx), ...[...idx.matchAll(/URI="([^"]+)"/g)].map((m) => m[1])];
      media = [];
      for (const u of new Set(listed)) {
        const m = await get(u);
        if (m.status === 200 && m.body.toString().includes("#EXTINF")) media.push([u, m.body.toString()]);
      }
      if (media.length && media.length === new Set(listed).size) break;
    }
  } catch { /* not up yet */ }
  if (Date.now() > deadline) fail(`no playable HLS at ${base} within ${waitS}s`);
  await new Promise((s) => setTimeout(s, 1000));
}
console.log(idx.trim().split("\n").map((l) => "    | " + l).join("\n"));
const codecs = /CODECS="([^"]+)"/.exec(idx)?.[1] ?? "";
console.log(`multivariant CODECS="${codecs}"`);
if (!/avc1\./.test(codecs)) fail("the multivariant playlist names no avc1 (H.264) video");
if (!/mp4a\.40\.2/.test(codecs)) fail("the multivariant playlist names no mp4a.40.2 (AAC-LC) audio");
if (/opus/i.test(codecs)) fail("the multivariant playlist names Opus");

const dir = mkdtempSync(join(tmpdir(), "hls-init-"));
const tracks = [];
for (const [name, text] of media) {
  const init = /#EXT-X-MAP:URI="([^"]+)"/.exec(text)?.[1];
  if (!init) fail(`${name} has no init section`);
  const r = await get(init);
  if (r.status !== 200 || !r.body.length) fail(`${init}: ${r.status}, ${r.body.length} bytes`);
  const seg = uris(text).at(-1);
  const sr = await get(seg);
  if (sr.status !== 200 || !sr.body.length) fail(`${seg}: ${sr.status}, ${sr.body.length} bytes`);
  const file = join(dir, init.replace(/[^A-Za-z0-9_.-]/g, "_"));
  writeFileSync(file, r.body);
  writeFileSync(`${file}.seg.mp4`, Buffer.concat([r.body, sr.body]));
  const probe = (f) => JSON.parse(execFileSync(process.env.FFPROBE ?? "ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,codec_tag_string,profile,sample_rate,channels", "-of", "json", f]).toString()).streams ?? [];
  const initTracks = probe(file);
  const segTracks = probe(`${file}.seg.mp4`);
  if (!initTracks.length) fail(`${init} has no track`);
  for (const s of initTracks) {
    const withSeg = segTracks.find((t) => t.codec_type === s.codec_type) ?? {};
    s.profile = withSeg.profile ?? s.profile;
    console.log(`  ${name} init ${init}: ${s.codec_type} ${s.codec_name} tag=${s.codec_tag_string} profile=${s.profile ?? ""}${s.sample_rate ? ` ${s.sample_rate} Hz ${s.channels} ch` : ""}`);
    tracks.push(s);
  }
}
const video = tracks.filter((s) => s.codec_type === "video");
const audio = tracks.filter((s) => s.codec_type === "audio");
if (!video.some((s) => s.codec_name === "h264" && s.codec_tag_string === "avc1")) fail("no avc1 (H.264) video track in the init sections");
if (!audio.some((s) => s.codec_name === "aac" && s.codec_tag_string === "mp4a" && s.profile === "LC")) fail("no mp4a (AAC-LC) audio track in the init sections");
if (tracks.some((s) => /opus/i.test(s.codec_name ?? "") || /opus/i.test(s.codec_tag_string ?? ""))) fail("an Opus track is still served");
console.log("HLS carries avc1 video and mp4a (AAC-LC) audio, no Opus");
