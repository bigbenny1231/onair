/**
 * Tiny local web UI on http://127.0.0.1:<port> for pairing and status. It binds to loopback only, refuses
 * any other Host header (DNS rebinding), and every POST needs the per-run token embedded in the page.
 * It never shows or sends back the private key or the Lichess token.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { toBase58 } from "./bytes.ts";
import type { Bridge } from "./bridge.ts";
import { TEMPLATES } from "./calls.ts";
import { fingerprint } from "./keystore.ts";
import type { MemoryLog } from "./log.ts";
import type { GameSource } from "./sources/source.ts";
import type { Transport } from "./transport.ts";

export interface UiDeps {
  bridge: Bridge;
  source: GameSource;
  transport: Transport;
  feedKey: string;
  keyBackend: string;
  logs: MemoryLog;
  sessionFile?: string;
  /** store a Lichess token in the vault (the Bridge needs a restart to use it) */
  saveLichessToken?: (t: string) => void;
  /** test calls only when no relay is configured */
  allowTestCalls: boolean;
}

export class LocalUi {
  readonly token = randomBytes(16).toString("hex");
  private server: Server | null = null;
  private d: UiDeps;
  constructor(d: UiDeps) {
    this.d = d;
  }

  get port(): number {
    const a = this.server?.address();
    return typeof a === "object" && a ? a.port : 0;
  }

  status(): Record<string, unknown> {
    const b = this.d.bridge;
    return {
      feedKey: this.d.feedKey,
      fingerprint: fingerprint(this.d.feedKey),
      keyBackend: this.d.keyBackend,
      game: b.game,
      session: b.sessionHex,
      sessionFile: this.d.sessionFile ?? null,
      lastSeq: b.lastSeq,
      source: this.d.source.status(),
      relay: this.d.transport.status(),
      calls: b.openCalls(),
      settles: b.settles.slice(-20).map((s) => ({ subject: s.subject, outcome: s.outcome, reason: s.reason, seq: s.seq, evidenceRoot: s.frame.evidenceRoot })),
      recent: b.recent.slice(-40),
      log: this.d.logs.lines.slice(-80),
      templates: TEMPLATES.filter((t) => t.game === b.game).map((t) => ({ id: t.id, question: t.question({}), scope: t.scope })),
      allowTestCalls: this.d.allowTestCalls,
    };
  }

  private hostOk(req: IncomingMessage): boolean {
    const h = req.headers.host ?? "";
    const p = this.port;
    return h === `127.0.0.1:${p}` || h === `localhost:${p}`;
  }

  private tokenOk(req: IncomingMessage): boolean {
    const t = req.headers["x-bridge-token"];
    if (typeof t !== "string" || t.length !== this.token.length) return false;
    if (req.headers.origin && !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(req.headers.origin)) return false;
    return timingSafeEqual(Buffer.from(t), Buffer.from(this.token));
  }

  private json(res: ServerResponse, code: number, body: unknown): void {
    res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(body));
  }

  private async body(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of req) {
      n += (c as Buffer).length;
      if (n > 16_384) throw new Error("body too large");
      chunks.push(c as Buffer);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
  }

  async start(port: number): Promise<void> {
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch((e: Error) => this.json(res, 400, { error: e.message }));
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(port, "127.0.0.1", () => resolve());
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.hostOk(req)) {
      res.writeHead(421).end("wrong host");
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'", "X-Frame-Options": "DENY" }).end(page(this.token));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/status") return this.json(res, 200, this.status());
    if (req.method !== "POST") return this.json(res, 404, { error: "not found" });
    if (!this.tokenOk(req)) return this.json(res, 403, { error: "missing or wrong page token" });
    const b = await this.body(req);
    if (url.pathname === "/api/lichess-token") {
      if (!this.d.saveLichessToken) return this.json(res, 400, { error: "not available" });
      const t = String(b.token ?? "").trim();
      if (!/^lip_[A-Za-z0-9]{8,}$/.test(t)) return this.json(res, 400, { error: "that does not look like a Lichess personal API token (lip_...)" });
      this.d.saveLichessToken(t);
      return this.json(res, 200, { ok: true, note: "Saved in the vault. Restart the Bridge to use it." });
    }
    if (url.pathname === "/api/test-call") {
      if (!this.d.allowTestCalls) return this.json(res, 400, { error: "test calls only run when no relay is configured" });
      const now = this.d.bridge.now();
      const secs = Math.min(Math.max(Number(b.seconds ?? 30), 5), 300);
      const r = this.d.bridge.openCall(
        { subject: toBase58(randomBytes(32)), mode: 0, template: String(b.template ?? ""), params: (b.params as Record<string, unknown>) ?? {}, watchAt: now + 2000, watchEndsAt: now + 2000 + secs * 1000 },
        "local",
      );
      return this.json(res, r.ok ? 200 : 400, r);
    }
    return this.json(res, 404, { error: "not found" });
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (s) await new Promise<void>((r) => s.close(() => r()));
  }
}

function page(token: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Onair Bridge</title>
<style>
:root{--bg:#0d0f14;--card:#161a22;--line:#262c38;--fg:#e8ebf2;--mute:#8d95a6;--yes:#3ddc97;--no:#ff6b6b;--warn:#ffc35a}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 system-ui,sans-serif;padding:24px 16px}
main{max-width:980px;margin:0 auto;display:grid;gap:16px}h1{font-size:20px;margin:0}h2{font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:var(--mute);margin:0 0 10px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:16px}.grid{display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(280px,1fr))}
code,.mono{font-family:ui-monospace,monospace;font-size:12.5px;word-break:break-all}.key{font-size:15px;padding:10px;border-radius:10px;background:#0b0d12;border:1px solid var(--line);margin:6px 0}
button,select,input{font:inherit;color:var(--fg);background:#222836;border:1px solid var(--line);border-radius:10px;padding:7px 12px}button{cursor:pointer}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:6px;background:var(--mute)}.up{background:var(--yes)}.down{background:var(--no)}.connecting,.logging{background:var(--warn)}
ol{padding-left:18px;margin:6px 0}li{margin:4px 0}.mute{color:var(--mute)}pre{margin:0;max-height:260px;overflow:auto;white-space:pre-wrap}
table{width:100%;border-collapse:collapse}td{padding:4px 6px;border-top:1px solid var(--line);vertical-align:top}.Y{color:var(--yes)}.N{color:var(--no)}.V{color:var(--warn)}
</style></head><body><main>
<h1>Onair Bridge</h1>
<div class="grid">
 <section class="card"><h2>Pair with Onair Studio</h2>
  <div class="mono key" id="key">...</div>
  <div class="mute">Fingerprint <b id="fp"></b> · stored in <span id="backend"></span></div>
  <ol><li>Copy this feed key. <button id="copy">Copy</button></li>
  <li>In Onair Studio, open <b>Connect your game</b>, paste it and hold to register. It becomes your creator feed key.</li>
  <li>Check Studio shows the same fingerprint, then <b>Post bond</b>. Calls on your game settle from this Bridge.</li></ol>
  <div class="mute">The private key never leaves this computer.</div>
 </section>
 <section class="card"><h2>Status</h2>
  <div><span class="dot" id="srcdot"></span><b id="game"></b> <span id="src" class="mute"></span></div>
  <div><span class="dot" id="reldot"></span>Relay <span id="rel" class="mute"></span></div>
  <div class="mute">Session <code id="sess"></code> · events <b id="seq"></b></div>
  <div class="mute" id="file"></div>
  <div id="tokenbox" style="margin-top:10px;display:none"><input id="tok" type="password" placeholder="Lichess token lip_..." autocomplete="off"> <button id="savetok">Save</button> <span id="tokmsg" class="mute"></span></div>
 </section>
</div>
<section class="card" id="testbox" style="display:none"><h2>Practice call (no relay configured)</h2>
 <select id="tpl"></select> <button id="test">Open a 30 s call</button> <span id="testmsg" class="mute"></span></section>
<div class="grid">
 <section class="card"><h2>Open calls</h2><table id="calls"></table></section>
 <section class="card"><h2>Settled</h2><table id="settles"></table></section>
</div>
<section class="card"><h2>Signed events</h2><table id="events"></table></section>
<section class="card"><h2>Log</h2><pre id="log" class="mono"></pre></section>
</main><script>
const T=${JSON.stringify(token)};const $=(i)=>document.getElementById(i);
const esc=(s)=>String(s).replace(/[&<>"]/g,(c)=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const post=(p,b)=>fetch(p,{method:"POST",headers:{"Content-Type":"application/json","X-Bridge-Token":T},body:JSON.stringify(b)}).then(r=>r.json());
const OUT={1:["YES","Y"],2:["NO","N"],3:["VOID","V"]};let tplDone=false;
async function tick(){try{const s=await (await fetch("/api/status")).json();
$("key").textContent=s.feedKey;$("fp").textContent=s.fingerprint;$("backend").textContent=s.keyBackend==="keychain"?"the OS keychain":"an encrypted file";
$("game").textContent=s.game;$("src").textContent=s.source.state+" · "+s.source.detail;$("srcdot").className="dot "+s.source.state;
$("rel").textContent=s.relay.state+" · "+s.relay.detail+(s.relay.queued?" · "+s.relay.queued+" queued":"");$("reldot").className="dot "+s.relay.state;
$("sess").textContent=s.session.slice(0,12)+"…";$("seq").textContent=s.lastSeq;$("file").textContent=s.sessionFile?"Recording to "+s.sessionFile:"";
$("tokenbox").style.display=s.game==="lichess"?"block":"none";$("testbox").style.display=s.allowTestCalls?"block":"none";
if(!tplDone){$("tpl").innerHTML=s.templates.map(t=>'<option value="'+esc(t.id)+'">'+esc(t.question)+"</option>").join("");tplDone=true}
$("calls").innerHTML=s.calls.map(c=>"<tr><td>"+esc(c.question)+'</td><td class="mono">'+esc(c.subject.slice(0,8))+"…</td><td>"+Math.max(0,Math.round((c.watchEndsAt-Date.now())/1000))+" s</td></tr>").join("")||'<tr><td class="mute">none</td></tr>';
$("settles").innerHTML=s.settles.slice().reverse().map(x=>'<tr><td class="'+OUT[x.outcome][1]+'">'+OUT[x.outcome][0]+'</td><td class="mono">'+esc(x.subject.slice(0,8))+"…</td><td>"+esc(x.reason)+"</td></tr>").join("")||'<tr><td class="mute">none yet</td></tr>';
$("events").innerHTML=s.recent.slice().reverse().slice(0,25).map(e=>"<tr><td>#"+e.seq+"</td><td>"+esc(e.kind)+'</td><td class="mono">'+esc(JSON.stringify(e.payload).slice(0,140))+"</td></tr>").join("");
$("log").textContent=s.log.join("\\n");}catch(e){$("src").textContent="Bridge not reachable"}}
$("copy").onclick=()=>navigator.clipboard.writeText($("key").textContent);
$("savetok").onclick=async()=>{const r=await post("/api/lichess-token",{token:$("tok").value});$("tok").value="";$("tokmsg").textContent=r.note||r.error};
$("test").onclick=async()=>{const r=await post("/api/test-call",{template:$("tpl").value,seconds:30});$("testmsg").textContent=r.ok?"call open":r.error};
tick();setInterval(tick,1000);
</script></body></html>`;
}
