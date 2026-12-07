// Labels that are not on chain, written into the indexer by deploy/indexer/remote-setup.sh: the app ids (slugs) and titles of the
// three house streams, the house creator's name and, after devnet-bootstrap --seed-markets, the seeded house markets' slugs, questions and rules
// (a retired market or perp, still on chain, marked hidden so the catalog leaves it out). Without a slug a stream is left out of /v1/catalog and the app shows nothing.
// Runs INSIDE the indexer container (it has node and INDEXER_ADMIN_TOKEN): the script comes on stdin and devnet/bootstrap.json in
// the ONAIR_BOOTSTRAP_JSON variable (see remote-setup.sh for the exact call). Idempotent: the admin write replaces each item.
const BOOTSTRAP = process.env.ONAIR_BOOTSTRAP_JSON;
const token = process.env.INDEXER_ADMIN_TOKEN || process.env.INDEXER_INTERNAL_TOKEN;
if (!BOOTSTRAP) { console.error("ONAIR_BOOTSTRAP_JSON is not set"); process.exit(1); }
if (!token) { console.error("the indexer has no admin token"); process.exit(1); }
const b = JSON.parse(BOOTSTRAP);
const LABELS = {
  botball: { title: "Botball", renderer: "botball", category: "Gaming", tagline: "Two AI coaches, four robot cars, a goal every minute." },
  "engine-room": { title: "Engine Room", renderer: "chess", category: "Gaming", tagline: "Chess around the clock." },
  hilo: { title: "Higher or Lower Live", renderer: "show", category: "Game Shows", tagline: "A committed pack of real facts, around the clock." },
};
const items = [];
for (const [slug, id] of Object.entries(b.houseStreams ?? {})) {
  const l = LABELS[slug];
  if (!l || typeof id !== "string") { console.error(`unknown house stream ${slug}`); process.exit(1); }
  items.push({ kind: "stream", id, data: { slug, ...l } });
}
if (items.length !== 3) { console.error(`expected 3 house streams in bootstrap.json, found ${items.length}`); process.exit(1); }
if (typeof b.houseCreator === "string") items.push({ kind: "creator", id: b.houseCreator, data: { name: "Onair House", handle: "@onair" } });
// The house markets devnet-bootstrap --seed-markets opened (their app ids and questions are not on chain): seeded.markets, or the older single seeded.market.
const seededMarkets = Array.isArray(b.seeded?.markets) ? b.seeded.markets : b.seeded?.market ? [b.seeded.market] : [];
for (const m of seededMarkets) {
  if (!(m && typeof m.link === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(m.link) && typeof m.slug === "string" && typeof m.question === "string")) continue;
  // The rule the house runner decides the market's verdict by goes with it, so /v1/markets shows what the question means.
  const rule = m.rule && typeof m.rule.id === "string" && typeof m.rule.text === "string" ? { rule: { id: m.rule.id, text: m.rule.text } } : {};
  // A retired market (hidden: still open on chain and decided by its rule, replaced in its room) stays out of the app's catalog (views.ts catalog()).
  items.push({ kind: "market", id: m.link, data: { slug: m.slug, question: m.question, ...rule, ...(m.hidden === true ? { hidden: true } : {}) } });
}
// A retired perp that is still on chain (it was traded, so delist_market refused it) stays out of the catalog too; a delisted one is gone already.
for (const p of Array.isArray(b.seeded?.perps) ? b.seeded.perps : []) {
  if (!(p && p.hidden === true && p.delisted !== true && typeof p.address === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(p.address))) continue;
  items.push({ kind: "perp", id: p.address, data: { hidden: true } });
}
const port = process.env.PORT || "8080";
const r = await fetch(`http://127.0.0.1:${port}/v1/admin/meta`, {
  method: "POST",
  headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
  body: JSON.stringify({ items }),
});
const text = await r.text();
if (!r.ok) { console.error(`meta write failed: HTTP ${r.status} ${text.slice(0, 200)}`); process.exit(1); }
const cat = await (await fetch(`http://127.0.0.1:${port}/v1/catalog`)).json();
const slugs = (cat.streams ?? []).map((s) => s.id).sort().join(",");
console.log(`meta: ${items.length} items written; catalog streams: ${slugs || "(none yet)"}`);
