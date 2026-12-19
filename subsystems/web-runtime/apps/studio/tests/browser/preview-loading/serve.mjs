// Loading/caching harness server (Studio UI spec §6.10): a synthetic film (make-media.sh) served at two link roots,
// /old/ (the player at BASE, extracted by run.sh) and /new/ (the working tree), the way the live route serves it:
// plan.json, the event stream, content-named proxies and take sound, overlay pages, ranges and immutable headers.
// One shared token bucket paces every response (the link's bandwidth), each response starts one RTT late, and a
// profile may strip Range (a proxy that does) or refuse the event stream (a proxy that buffers it). GET
// /<root>/__edit switches that root to revision 2 (EDITED takes re-made); /<root>/__stats reports the bytes served.
import http from "node:http";
import { readFile, stat, open } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../../../src/client/preview/", import.meta.url));
const WORK = process.env.WORK ?? path.join(tmpdir(), "studio-preview-loading");
const TAKES = Number(process.env.TAKES ?? 30), LEN = Number(process.env.LEN ?? 10), EDITED = Number(process.env.EDITED ?? 3);
const RATE = Number(process.env.RATE_MBIT ?? 100) * 1e6 / 8;   // bytes/s, shared by every response
const VARY = Number(process.env.VARY ?? 0);                    // 0..1: the rate swings by this fraction every 10 s
const RTT = Number(process.env.RTT_MS ?? 2);
const STRIP_RANGE = process.env.STRIP_RANGE === "1";
const NO_SSE = process.env.NO_SSE === "1";
const PORT = Number(process.env.PORT ?? 47911);
const { SEEK_RELAY } = await import("../../../src/server/services/StudioPreview.js").catch(() => ({}));

const fps = 30, duration = TAKES * LEN;
const EDIT_AT = [7, 15, 25].slice(0, EDITED).map(k => k % TAKES);

function manifestFor(rev) {
  const layers = [], media = {}, hd = {}, sources = {}, overlays = {}, ids = {};
  for (let k = 0; k < TAKES; k++) {
    const e = rev === 2 ? EDIT_AT.indexOf(k) : -1;
    const name = e >= 0 ? `edit${e}` : `take${k}`;
    const rel = `media/${name}.mp4`;
    layers.push({ clipId: `v${k}`, trackId: "video", trackIndex: 0, type: "media", mediaKind: "video", media: rel, at: k * LEN, duration: LEN, in: 0,
      fit: "cover", filters: [], handlesScale: 1, hasAudio: true, volume: 1 });
    media[rel] = `proxies/${name}-540.mp4`;
    hd[rel] = `proxies/${name}-1080.mp4`;
    sources[rel] = `audio/take${k}.m4a`;
  }
  const titles = [];
  for (let at = 3; at < duration; at += 30) titles.push(at);
  titles.forEach((at, i) => {
    layers.push({ clipId: `o${i}`, trackId: "gfx", trackIndex: 1, type: "overlay", template: "title", at, duration: 3, params: {} });
    overlays[`o${i}`] = { url: `compositions/ov-o${i}.html`, key: `o${i}` };
  });
  sources["media/bed.m4a"] = "media/bed.m4a";
  const audio = [{ clipId: "bed", trackId: "music", media: "media/bed.m4a", at: 0, duration, in: 0, volume: 0.2 }];
  const scenes = Array.from({ length: Math.ceil(TAKES / 3) }, (_, i) => ({ id: `s${i}`, title: `Scene ${i}`, start: i * 3 * LEN }));
  const plan = { documentId: "loading", title: "Loading proof", fps, duration, format: { id: "wide", width: 1920, height: 1080 }, layers, audio, scenes, cues: [] };
  const all = [...Object.values(media), ...Object.values(hd), ...Object.values(sources), ...Object.values(overlays).map(o => o.url)];
  for (const u of all) ids[u] = u.startsWith("media/") ? `doc-${path.basename(u)}-1` : path.basename(u);
  return { schemaVersion: 2, kind: "studio-preview", live: true, title: plan.title, revision: `r${rev}`, planKey: `p${rev}`, tier: "final", range: { from: 0, to: duration },
    plan, overlays, media, pending: [], quality: process.env.QUALITY ?? "1080p", qualities: { "1080p": hd },
    audio: { mix: null, sources, envelopes: {}, gainDb: 0 }, fidelity: [], pageFiles: {}, sizes: {}, ids };
}

const fileOf = u => {
  if (u.startsWith("proxies/")) return path.join(WORK, "media", path.basename(u));
  if (u.startsWith("audio/") || u.startsWith("media/")) return path.join(WORK, "media", path.basename(u));
  return null;
};
async function withSizes(m) {
  for (const u of [...Object.values(m.media), ...Object.values(m.qualities["1080p"]), ...Object.values(m.audio.sources)]) m.sizes[u] = (await stat(fileOf(u))).size;
  for (const o of Object.values(m.overlays)) m.sizes[o.url] = Buffer.byteLength(page(o.url));
  return m;
}
const page = u => `<!doctype html><html><body style="margin:0;background:transparent"><div id="b" style="position:absolute;left:1500px;top:40px;width:360px;height:120px;background:#ff00ff;font:700 40px system-ui;color:#fff;display:grid;place-items:center">${path.basename(u)}</div>
<script>window.__seek = async t => { document.getElementById("b").style.opacity = String(Math.min(1, 0.6 + t)); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); };</script>${SEEK_RELAY ?? ""}</body></html>`;

const roots = { old: { dir: path.join(WORK, "old-player") }, new: { dir: SRC } };
for (const r of Object.values(roots)) { r.rev = 1; r.manifests = { 1: await withSizes(manifestFor(1)), 2: await withSizes(manifestFor(2)) }; r.log = []; r.listeners = new Set(); r.editAt = null; }

// the link: one bucket, chunks reserved in order (fair across connections)
let nextFree = 0;
const rateNow = () => RATE * (1 + VARY * Math.sin(Date.now() / 10000 * Math.PI)); // swings slowly
async function pace(n) {
  const now = Date.now();
  const start = Math.max(now, nextFree);
  nextFree = start + n / rateNow() * 1000;
  if (nextFree - now > 1) await new Promise(r => setTimeout(r, nextFree - now));
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function sendFile(req, res, root, u, file, headers) {
  const st = await stat(file);
  const etag = `"${st.size}-${Math.round(st.mtimeMs)}"`;
  const h = { ...headers, ETag: etag, "Accept-Ranges": STRIP_RANGE ? "none" : "bytes" };
  if (req.headers["if-none-match"] === etag) { root.log.push({ u, bytes: 0, at: Date.now(), status: 304 }); return res.writeHead(304, h).end(); }
  const m = STRIP_RANGE ? null : /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  let start = 0, end = st.size - 1;
  if (m) { start = m[1] ? Number(m[1]) : st.size - Number(m[2]); end = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1; }
  res.writeHead(m ? 206 : 200, { ...h, "Content-Length": end - start + 1, ...(m ? { "Content-Range": `bytes ${start}-${end}/${st.size}` } : {}) });
  const entry = { u, bytes: 0, at: Date.now(), status: m ? 206 : 200, range: req.headers.range ?? null };
  root.log.push(entry);
  if (req.method === "HEAD") return res.end();
  const fh = await open(file, "r");
  try {
    for (let pos = start; pos <= end && !res.destroyed;) {
      const n = Math.min(16384, end - pos + 1);
      await pace(n);
      const { bytesRead, buffer } = await fh.read(Buffer.alloc(n), 0, n, pos);
      pos += bytesRead; entry.bytes += bytesRead;
      if (!res.write(buffer.subarray(0, bytesRead)) && !res.destroyed) await new Promise(r => { res.once("drain", r); res.once("close", r); if (res.destroyed) r(); });
    }
  } finally { entry.complete = entry.bytes === end - start + 1; await fh.close(); res.end(); }
}

http.createServer(async (req, res) => {
  const p = new URL(req.url, "http://x").pathname.slice(1);
  const [name, ...rest] = p.split("/");
  const root = roots[name];
  const u = rest.join("/");
  try {
    if (!root) return res.writeHead(404).end();
    if (u === "__stats") return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ editAt: root.editAt, log: root.log }));
    if (u === "__edit") {
      root.rev = 2; root.editAt = Date.now();
      for (const fn of root.listeners) fn();
      return res.writeHead(200).end("ok");
    }
    if (u === "__reset") { root.rev = 1; root.editAt = null; root.log = []; return res.writeHead(200).end("ok"); }
    await sleep(RTT); // the request's round trip
    if (u === "" || u === "index.html") {
      const html = (await readFile(path.join(root.dir, "player.html"), "utf8")).replaceAll('src="./', 'src="./player/').replaceAll('href="./', 'href="./player/');
      return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" }).end(html);
    }
    if (u === "plan.json") {
      const body = JSON.stringify(root.manifests[root.rev]);
      root.log.push({ u, bytes: body.length, at: Date.now(), status: 200 });
      return res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(body);
    }
    if (u === "events") {
      if (NO_SSE) return res.writeHead(404).end();
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
      const send = () => { const m = root.manifests[root.rev]; res.write(`event: plan\ndata: ${JSON.stringify({ revision: m.revision, planKey: m.planKey, error: null })}\n\n`); };
      res.write("retry: 2000\n\n"); send();
      const beat = setInterval(() => res.write(`event: ping\ndata: {}\n\n`), 5000);
      root.listeners.add(send);
      req.on("close", () => { clearInterval(beat); root.listeners.delete(send); });
      return;
    }
    if (u === "sw.js" || u.startsWith("player/")) {
      const file = path.join(root.dir, path.basename(u));
      const type = file.endsWith(".css") ? "text/css" : "text/javascript";
      return res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache" }).end(await readFile(file));
    }
    if (u.startsWith("compositions/")) {
      const body = page(u);
      root.log.push({ u, bytes: body.length, at: Date.now(), status: 200 });
      return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, max-age=31536000, immutable", "Access-Control-Allow-Origin": "*" }).end(body);
    }
    const file = fileOf(u);
    if (!file) return res.writeHead(404).end();
    const type = file.endsWith(".mp4") ? "video/mp4" : "audio/mp4";
    const immutable = u.startsWith("proxies/") || u.startsWith("audio/");
    return await sendFile(req, res, root, u, file, { "Content-Type": type, "Cache-Control": immutable ? "private, max-age=31536000, immutable" : "no-cache", "Access-Control-Allow-Origin": "*" });
  } catch (err) {
    if (!res.headersSent) res.writeHead(500).end(String(err.message)); else res.destroy();
  }
}).listen(PORT, "127.0.0.1", () => process.stdout.write(`serving on ${PORT}: ${RATE * 8 / 1e6} Mbit/s, RTT ${RTT} ms, vary ${VARY}, strip range ${STRIP_RANGE}, sse ${!NO_SSE}\n`));
