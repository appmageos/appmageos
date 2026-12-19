// Proof harness server: a cut-heavy plan over six real 540p takes and four overlay pages, served with HTTP ranges and
// immutable caching like the live route, throttled to a LAN-ish rate so a cold cache really has to load.
import http from "node:http";
import { readFile, stat, open } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
const SRC = fileURLToPath(new URL("../../../src/client/preview/", import.meta.url));
const HERE = process.env.WORK ?? path.join(tmpdir(), "studio-blank-frames"); // media/ (made by run.mjs) and old/PreviewEngine.js
const RATE = Number(process.env.RATE ?? 8) * 1024 * 1024; // bytes/s per response
const LATENCY = Number(process.env.LATENCY ?? 0);          // ms before a media response starts (Wi-Fi, a busy server)
const { SEEK_RELAY } = await import("../../../src/server/services/StudioPreview.js").catch(() => ({}));
const fps = 30, duration = 36, cut = 1.5;
const layers = [];
for (let k = 0; k * cut < duration; k++) layers.push({ clipId: `v${k}`, trackId: "video", trackIndex: 0, type: "media", mediaKind: "video", media: `media/take${k % 6}.mp4`,
  at: k * cut, duration: cut, in: Math.round(((k * 3.7) % 18) * fps) / fps, fit: "cover", filters: [], handlesScale: 1, hasAudio: false, volume: 0 });
const titles = [[3, 3], [12, 3], [20.5, 3], [29, 3]];
titles.forEach(([at, d], i) => layers.push({ clipId: `o${i}`, trackId: "gfx", trackIndex: 1, type: "overlay", template: "title", at, duration: d, params: {} }));
const page = i => `<!doctype html><html><body style="margin:0;background:transparent"><div id="b" style="position:absolute;left:1500px;top:40px;width:360px;height:120px;background:#ff00ff;font:700 40px system-ui;color:#fff;display:grid;place-items:center">Title ${i}</div>
<script>window.__seek = async t => { document.getElementById("b").style.opacity = String(Math.min(1, 0.6 + t)); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); };</script></body></html>`;
const pages = Object.fromEntries(titles.map((_, i) => [`compositions/ov-o${i}.html`, page(i).replace("</body>", `${SEEK_RELAY}</body>`)]));
const scenes = [0, 9, 18, 27].map((start, i) => ({ id: `s${i}`, title: `Scene ${i}`, start }));
const plan = { documentId: "blank", title: "Blank-frame proof", fps, duration, format: { id: "wide", width: 1920, height: 1080 }, layers, audio: [], scenes, cues: [] };
const sizes = {};
for (let i = 0; i < 6; i++) sizes[`media/take${i}.mp4`] = (await stat(path.join(HERE, `media/take${i}.mp4`))).size;
for (const [u, h] of Object.entries(pages)) sizes[u] = Buffer.byteLength(h);
const manifest = { schemaVersion: 2, kind: "studio-preview", live: true, title: plan.title, revision: "r1", planKey: "p1", tier: "final", range: { from: 0, to: duration }, plan,
  overlays: Object.fromEntries(titles.map((_, i) => [`o${i}`, { url: `compositions/ov-o${i}.html`, key: `o${i}` }])), media: Object.fromEntries([0, 1, 2, 3, 4, 5].map(i => [`media/take${i}.mp4`, `media/take${i}.mp4`])),
  pending: [], quality: "540p", qualities: { "1080p": {} }, audio: { mix: null, sources: {}, envelopes: {}, gainDb: 0 }, fidelity: [], sizes, pageFiles: {} };
const harness = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#000}#v{width:960px;height:540px;position:relative}</style></head><body><div id="v"></div>
<script type="module">
const which = new URL(location.href).searchParams.get("engine");
const { PreviewEngine } = await import(\`/\${which}/PreviewEngine.js\`);
const engine = new PreviewEngine({ container: document.getElementById("v"), baseUrl: location.origin + "/" });
window.engine = engine;
window.loadStarted = performance.now();
await engine.load();
window.loaded = performance.now();
</script></body></html>`;
const types = { ".js": "text/javascript", ".html": "text/html; charset=utf-8", ".json": "application/json", ".mp4": "video/mp4" };
async function sendThrottled(res, fh, start, end) {
  const chunk = 64 * 1024;
  let pos = start;
  const t0 = Date.now();
  while (pos <= end && !res.destroyed) {
    const n = Math.min(chunk, end - pos + 1);
    const { bytesRead, buffer } = await fh.read(Buffer.alloc(n), 0, n, pos);
    pos += bytesRead;
    if (!res.write(buffer.subarray(0, bytesRead))) await new Promise(r => res.once("drain", r));
    const ahead = (pos - start) / RATE * 1000 - (Date.now() - t0);
    if (ahead > 0) await new Promise(r => setTimeout(r, ahead));
  }
  res.end();
}
http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x").pathname.slice(1);
  try {
    if (u === "" || u === "index.html") return res.writeHead(200, { "Content-Type": types[".html"], "Cache-Control": "no-store" }).end(harness);
    if (u === "plan.json") return res.writeHead(200, { "Content-Type": types[".json"], "Cache-Control": "no-store" }).end(JSON.stringify(manifest));
    if (pages[u]) return res.writeHead(200, { "Content-Type": types[".html"], "Cache-Control": "private, max-age=31536000, immutable" }).end(pages[u]);
    let file;
    if (u.startsWith("new/")) file = path.join(SRC, path.basename(u));
    else if (u === "old/PreviewEngine.js") file = path.join(HERE, "old/PreviewEngine.js");
    else if (u.startsWith("old/")) file = path.join(SRC, path.basename(u));
    else if (u.startsWith("media/")) file = path.join(HERE, "media", path.basename(u));
    else return res.writeHead(404).end();
    const st = await stat(file);
    const type = types[path.extname(file)] ?? "application/octet-stream";
    if (!file.endsWith(".mp4")) return res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" }).end(await readFile(file));
    const etag = `"${st.size}-${Math.round(st.mtimeMs)}"`;
    const headers = { "Content-Type": type, "Accept-Ranges": "bytes", "Cache-Control": "private, max-age=31536000, immutable", ETag: etag };
    if (req.headers["if-none-match"] === etag) return res.writeHead(304, headers).end();
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    if (LATENCY) await new Promise(r => setTimeout(r, LATENCY));
    const fh = await open(file, "r");
    try {
      if (range) {
        const start = range[1] ? Number(range[1]) : st.size - Number(range[2]);
        const end = range[1] && range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
        res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${st.size}`, "Content-Length": end - start + 1 });
        await sendThrottled(res, fh, start, end);
      } else {
        res.writeHead(200, { ...headers, "Content-Length": st.size });
        await sendThrottled(res, fh, 0, st.size - 1);
      }
    } finally { await fh.close(); }
  } catch (err) { if (!res.headersSent) res.writeHead(500).end(String(err)); }
}).listen(Number(process.env.PORT ?? 47831), "127.0.0.1");
