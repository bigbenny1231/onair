// Media rehearsal: polls an HLS stream until its multivariant playlist answers, then follows it to each media playlist and checks
// that segments are listed and the init section and the newest segment download. Env:
//   HLS_BASE      e.g. http://mediamtx:8888/<addr> (inside the compose network) or https://localhost/hls/<addr> (through Caddy)
//   HLS_WAIT_S    how long to wait for the first 200 (default 25)
//   EXPECT_CACHE  if set, every playlist answer must carry exactly this Cache-Control value
//   EXPECT_ACAO   if set, every answer must carry exactly one Access-Control-Allow-Origin with this value
//   ORIGIN        Origin header to send (default none)
// Runs with node 22 (fetch built in). Exit code 0 only when everything holds.
const base = process.env.HLS_BASE.replace(/\/+$/, "");
const waitS = Number(process.env.HLS_WAIT_S ?? 25);
const headers = process.env.ORIGIN ? { origin: process.env.ORIGIN } : {};
const fail = (m) => { console.error(`FAIL: ${m}`); process.exit(1); };

function checkHeaders(url, r) {
  const cc = r.headers.get("cache-control");
  const acao = r.headers.get("access-control-allow-origin");
  console.log(`  ${r.status} ${url}  content-type=${r.headers.get("content-type")} cache-control=${cc} acao=${acao}`);
  if (process.env.EXPECT_CACHE && cc !== process.env.EXPECT_CACHE) fail(`${url}: cache-control is ${JSON.stringify(cc)}, want ${JSON.stringify(process.env.EXPECT_CACHE)}`);
  // fetch joins repeated headers with ", ": exactly one value means no comma
  if (process.env.EXPECT_ACAO && acao !== process.env.EXPECT_ACAO) fail(`${url}: access-control-allow-origin is ${JSON.stringify(acao)}, want exactly ${JSON.stringify(process.env.EXPECT_ACAO)}`);
}
const uris = (text) => text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));

const deadline = Date.now() + waitS * 1000;
let idx;
for (;;) {
  try {
    const r = await fetch(`${base}/index.m3u8`, { headers, signal: AbortSignal.timeout(10_000) });
    if (r.status === 200) { checkHeaders(`${base}/index.m3u8`, r); idx = await r.text(); break; }
    console.log(`  index.m3u8: ${r.status}, waiting`);
  } catch (e) { console.log(`  index.m3u8: ${e.message}, waiting`); }
  if (Date.now() > deadline) fail(`no 200 for ${base}/index.m3u8 within ${waitS}s`);
  await new Promise((s) => setTimeout(s, 1000));
}
if (!idx.startsWith("#EXTM3U")) fail("index.m3u8 is not a playlist:\n" + idx);
console.log(idx.trim().split("\n").map((l) => "    | " + l).join("\n"));
// MediaMTX answers index.m3u8 with a multivariant playlist; a plain media playlist is taken as is.
const media = idx.includes("#EXTINF") ? [["index.m3u8", idx]] : [];
for (const u of uris(idx)) {
  const r = await fetch(`${base}/${u}`, { headers, signal: AbortSignal.timeout(10_000) });
  checkHeaders(`${base}/${u}`, r);
  if (r.status !== 200) fail(`media playlist ${u}: ${r.status}`);
  media.push([u, await r.text()]);
}
if (!media.length) fail("no media playlist found");
for (const [name, text] of media) {
  const segs = uris(text);
  const extinf = text.split("\n").filter((l) => l.startsWith("#EXTINF")).length;
  console.log(`  ${name}: ${extinf} #EXTINF, ${segs.length} segment URIs`);
  console.log(text.trim().split("\n").map((l) => "    | " + l).join("\n"));
  if (extinf < 1 || segs.length < 1) fail(`${name} lists no segments`);
  const init = /#EXT-X-MAP:URI="([^"]+)"/.exec(text)?.[1];
  for (const u of [init, segs.at(-1)].filter(Boolean)) {
    const r = await fetch(`${base}/${u}`, { headers, signal: AbortSignal.timeout(10_000) });
    const n = (await r.arrayBuffer()).byteLength;
    console.log(`  ${r.status} ${u} ${n} bytes cache-control=${r.headers.get("cache-control")} acao=${r.headers.get("access-control-allow-origin")}`);
    if (r.status !== 200 || n === 0) fail(`${u}: ${r.status}, ${n} bytes`);
    if (process.env.EXPECT_ACAO && r.headers.get("access-control-allow-origin") !== process.env.EXPECT_ACAO) fail(`${u}: wrong or duplicated access-control-allow-origin`);
  }
}
console.log(`OK: ${base} serves a live HLS stream`);
