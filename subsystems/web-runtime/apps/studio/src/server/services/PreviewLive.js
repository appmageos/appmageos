// The live preview (Studio UI spec §6, 2026-12-10): Studio serves a document's preview itself, on the
// session's own route, compiled on demand from the live document. No bundle step: an edit made in Studio (by hand or
// by the Assistant) is in the next plan the page fetches. The route serves only what that plan needs:
//
//   <link>/index.html, player/*        the player (client/preview)
//   <link>/plan.json                   the compiled plan + where each file is (compiled when the document changed)
//   <link>/events                      server-sent events: "plan" when a new revision compiled or the error changed
//   <link>/compositions/ov-<key>.html  an overlay page exactly as prepare() made it, plus the seek relay
//   <link>/proxies/<file>              a take's 540p draft proxy (made in the background when missing), or its 1080p one
//   <link>/quality/1080p/<t>.json      a page at 1080p: which 1080p proxies are made; the rest are made from t (the fill)
//   <link>/audio/<file>                the render's master mix, or a take's sound for the approximate mix
//   <link>/timeline/<file>             the timeline's filmstrip sprites and waveform peaks (made when first asked for)
//   <link>/files/<abs path>            OS read-only files a page loads (apps folder, /usr/share)
//   <link>/<asset media path>          a non-video asset the plan or a page uses (never a raw take)
//
// A plan that does not compile never replaces the last good one: the page keeps playing that and shows the error.
import { encodeGate } from "../render/EncodeGate.js";
import path from "node:path";
import { createHash } from "node:crypto";
import { open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { ensureDir } from "@appmage/app-sdk/server";
import { proxyFileName, PROXY_QUALITIES } from "../render/OfflineRenderer.js";
import { runProcess } from "../render/MediaProbe.js";
import { DIALOGUE } from "../render/DialogueLevel.js";
import { compilePreview, previewRange, withRelay, rewriteLocalUrls, publicLocalFile, bedEnvelopes } from "./StudioPreview.js";
import { mediaFidelity, stateAt } from "../../client/preview/FrameState.js";
import { takesFrom } from "../../client/preview/PreviewEngine.js";
import { auditCaptions } from "../engine/CaptionAudit.js";
import { timelineInfo, timelineMedia } from "./PreviewTimeline.js";

const PREVIEW_DIR = fileURLToPath(new URL("../../client/preview/", import.meta.url));
const LIVE_VERSION = 2;
const exists = p => stat(p).then(() => true, () => false);

export const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".mp4": "video/mp4", ".m4a": "audio/mp4", ".webm": "video/webm",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".flac": "audio/flac", ".ogg": "audio/ogg", ".opus": "audio/ogg",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml",
  ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".otf": "font/otf", ".glb": "model/gltf-binary", ".gltf": "model/gltf+json",
  ".vrm": "model/gltf-binary", ".wasm": "application/wasm", ".txt": "text/plain; charset=utf-8",
};
export const contentType = file => CONTENT_TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream";

/** Split a request path under the route into its parts, or null. Relative, no "..", no empty or dot segments. */
export function parsePreviewPath(pathname, route) {
  if (!pathname.startsWith(`${route}/`)) return null;
  const rest = pathname.slice(route.length + 1);
  const slash = rest.indexOf("/");
  if (slash < 0) return null;
  const link = rest.slice(0, slash), relative = rest.slice(slash + 1);
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(link) || !relative || relative.includes("\0") || relative.includes("\\")) return null;
  if (relative.split("/").some(p => p === ".." || p === "." || p === "")) return null;
  return { link, relative };
}

/** What makes a compiled plan stale: the document's own files (state and compositions), by size and mtime. */
export async function documentStamp(dir) {
  const parts = [];
  for (const f of ["document.json", "assets.json", "structure.json", "timeline.json"]) {
    const s = await stat(path.join(dir, f)).catch(() => null);
    parts.push(s ? `${f}:${s.size}:${s.mtimeMs}` : `${f}:-`);
  }
  const walk = async (d, depth) => {
    let entries = [];
    try { entries = await readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory() && depth < 3) await walk(p, depth + 1);
      else if (e.isFile()) { const s = await stat(p).catch(() => null); if (s) parts.push(`${path.relative(dir, p)}:${s.size}:${s.mtimeMs}`); }
    }
  };
  await walk(path.join(dir, "compositions"), 0);
  return createHash("sha1").update(parts.join("|")).digest("hex");
}

/**
 * The live preview of the documents a session's links point at. One instance per StudioService; compiled plans are
 * kept per (project, format, tier) and recompiled only when the document's files changed.
 */
const failingCaptions = audit => new Set(audit.rows.filter(r => !r.pass).map(r => `${r.clip}|${r.cue}`));

/**
 * The checks a newly compiled plan passes before a preview switches to it (Studio UI spec §6.7, "Never break"):
 * - media: every file the plan plays exists (take sources, stills, sound; proxies may still be in the making);
 * - scenes: a seek to the middle of every scene resolves, and every visible layer has its file or page;
 * - captions: the caption audit adds no failing line the plan shown now does not already have (an existing failure,
 *   being worked on, never freezes the preview on an older plan).
 * Returns { problems, error: {stage, problems} | null, summary }.
 */
export async function validatePreview(built, c, good) {
  const { manifest } = built;
  const { plan, state, doc } = c;
  const problems = [];
  let stage = null;
  const fail = (st, msg) => { stage ??= st; if (problems.length < 20) problems.push(msg); };
  // media present
  const files = new Map();
  for (const [rel, url] of Object.entries(manifest.media ?? {})) files.set(rel, url.startsWith("proxies/") ? doc.resolveMedia(rel) : doc.resolveMedia(url));
  for (const rel of Object.keys(manifest.audio?.sources ?? {})) files.set(rel, doc.resolveMedia(rel));
  for (const [rel, file] of files) if (!(await exists(file))) fail("media", `media missing: ${rel}`);
  // a seek to every scene
  const scenes = !plan ? [] : plan.scenes?.length ? plan.scenes : [{ id: "all", start: 0, end: plan.duration }];
  for (const sc of scenes) {
    const t = sc.start + Math.max(0, Math.min(sc.end, plan.duration) - sc.start) / 2;
    try {
      for (const l of stateAt(plan, t).layers) {
        const layer = plan.layers.find(x => x.clipId === l.clipId);
        if (l.type === "overlay" ? !manifest.overlays?.[l.clipId] : !manifest.media?.[layer?.media]) fail("scenes", `scene ${sc.id}: ${l.clipId} has nothing to show`);
      }
    } catch (err) { fail("scenes", `scene ${sc.id}: a seek failed (${err.message})`); }
  }
  // captions: no new failures
  const audit = plan?.captionAudit ? auditCaptions(plan, state, manifest.range ?? {}) : null;
  if (audit) {
    const before = good?.validation?.captionFailures ?? null;
    const known = new Set(before ?? []);
    const now = [...failingCaptions(audit)];
    const added = before ? now.filter(k => !known.has(k)) : [];
    for (const k of added) fail("captions", `caption fails its audit: ${k.split("|").slice(1).join("|")}`);
    built.captionFailureKeys = now;
  }
  const summary = { checkedAt: new Date().toISOString(), media: files.size, scenes: scenes.length,
    captions: audit ? { lines: audit.rows.length, failures: audit.failures } : null, passed: problems.length === 0,
    captionFailures: built.captionFailureKeys ?? [] };
  return { problems, error: problems.length ? { stage, at: summary.checkedAt, revision: state?.revision ?? null, problems } : null, summary };
}

/** A failed compile is tried again after these delays even when the document did not change (a server or library
 * fix, or a file that appeared since, then clears the error), longest last. */
export const RETRY_MS = [5_000, 10_000, 20_000, 40_000, 60_000];
export const WATCH_MS = 1_000;
export const STAMP_MS = 400;        // a document's stamp is looked at most this often (requests in parallel share it)      // how often a watched document's stamp is looked at (the push to open pages)
export const HEARTBEAT_MS = 8_000;  // a "ping" event: under Bun's 10 s idle timeout (gateway and session server), and the page sees the stream alive

/** A quality's fill stops when no page has asked for it this long (a page at 1080p asks every few seconds). */
export const FILL_IDLE_MS = 60_000;
/** A proxy that failed to make is tried again by the fill after this long. */
export const FILL_RETRY_MS = 60_000;

/** What the event stream tells a page about its link: the plan it would get now, and the newest error. */
export function planEvent(e) {
  const m = e?.good?.manifest ?? null;
  return { revision: m?.revision ?? null, planKey: m?.planKey ?? null, error: e?.error ?? null };
}

/** One server-sent event. */
export const sseFrame = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

export class PreviewLive {
  constructor(service, StudioError, { compile = compilePreview, now = () => Date.now(), watchMs = WATCH_MS, heartbeatMs = HEARTBEAT_MS } = {}) {
    this.service = service;
    this.StudioError = StudioError;
    this.compile = compile;
    this.now = now;
    this.watchMs = watchMs;
    this.heartbeatMs = heartbeatMs;
    this.entries = new Map();   // "project|format|tier" -> { stamp, good, error, compiling, failures, retryAt }
    this.work = new Map();      // output file -> Promise (proxies and take audio made in the background)
    this.watchers = new Map();  // "project|format|tier" -> { spec, listeners, last, timer, beat, busy }
    this.fills = new Map();     // "project|format|tier|quality" -> { at, askedAt, making, failed, running }
  }

  get log() { return this.service.log; }

  key({ project, format, tier }) { return `${project}|${format ?? ""}|${tier ?? "final"}`; }

  /**
   * The current plan of a link's document: the cached compile when the document did not change, else a new compile.
   * A failed compile keeps the last good plan and records the error (what failed, where) next to it.
   */
  async current(spec, { fresh = true } = {}) {
    const k = this.key(spec);
    let e = this.entries.get(k);
    if (!e) { e = { stamp: null, good: null, error: null, compiling: null, failures: 0, retryAt: 0 }; this.entries.set(k, e); }
    // the plugin registry's generation is part of the stamp: a reloaded template recompiles (and retries a failed compile)
    const stamp = `${await this.stampOf(spec.project, { fresh })}|plugins:${this.service.registry?.generation ?? 0}`;
    // unchanged: the cached result, except that a failure is tried again once its delay has passed (2026-12-11: an
    // error stayed up after its cause was fixed on the server, because only a document change recompiled)
    if (stamp === e.stamp && (e.good || e.error) && !(e.error && this.now() >= e.retryAt)) return e;
    if (e.compiling) { await e.compiling; return e; }
    if (stamp !== e.stamp) e.failures = 0;
    e.compiling = (async () => {
      const started = performance.now();
      try {
        const c = await this.compile(this.service, this.StudioError, { project: spec.project, format: spec.format, tier: spec.tier ?? "final" });
        if (c.problems) {
          e.error = { stage: "compile", at: new Date().toISOString(), revision: c.state?.revision ?? null, problems: c.problems.slice(0, 20).map(p => (typeof p === "string" ? p : p.message ?? JSON.stringify(p))) };
        } else {
          const next = await this.manifest(spec, c);
          next.compileMs = Math.round(performance.now() - started);
          const failed = await validatePreview(next, c, e.good);
          next.validation = failed.summary;
          // switch only to a plan that passed; with no good plan yet, show this one with its problems (better than nothing)
          if (!failed.problems.length || !e.good) { e.good = next; e.error = failed.problems.length ? failed.error : null; }
          else e.error = failed.error;
        }
      } catch (err) {
        e.error = { stage: "compile", at: new Date().toISOString(), problems: [err.message] };
        this.log?.warn?.("live preview compile failed", { project: spec.project, error: err.message });
      }
      e.stamp = stamp;
      if (e.error) { e.failures = (e.failures ?? 0) + 1; e.retryAt = this.now() + RETRY_MS[Math.min(e.failures, RETRY_MS.length) - 1]; }
      else { e.failures = 0; e.retryAt = 0; }
    })();
    try { await e.compiling; } finally { e.compiling = null; }
    return e;
  }

  /**
   * The document's stamp (documentStamp). Concurrent asks share one walk of the document's folder; a file request
   * (`fresh` false: a page fetching its files on several connections, or the whole film in the background) reuses a
   * stamp up to STAMP_MS old. plan.json, the event stream and the 1080p status always look again.
   */
  async stampOf(project, { fresh = true } = {}) {
    this.stamps ??= new Map();
    const now = this.now();
    const s = this.stamps.get(project);
    if (s?.pending) return s.pending;
    if (s && !fresh && now - s.at < STAMP_MS) return s.value;
    const entry = { at: now, value: s?.value ?? null, pending: null };
    entry.pending = (async () => { const doc = await this.service.open(project); return documentStamp(doc.dir); })()
      .then(v => { entry.value = v; entry.at = this.now(); return v; })
      .finally(() => { entry.pending = null; });
    this.stamps.set(project, entry);
    return entry.pending;
  }

  /** The manifest the player reads (the bundle's plan.json shape), and the server-side file map behind it. */
  async manifest(spec, c) {
    const { doc, plan, state } = c;
    const cache = this.service.renderer.sceneCache(doc);
    const range = previewRange(plan, {});
    const assetsByMedia = new Map(state.assets.assets.filter(a => a.media).map(a => [a.media, a]));
    const serve = new Map(); // relative path -> { file } | { html } | { make: () => Promise }
    // overlay pages, and the OS files they load
    const overlays = {};
    const pageText = [];
    for (const o of c.overlays) {
      const rel = `compositions/ov-${o.key}.html`;
      overlays[o.layer.clipId] = { url: rel, key: o.key, heavy: o.layer.template === "spark" };
      serve.set(rel, { html: o.html });
      pageText.push(o.html);
    }
    // assets the pages name (images, fonts, data, voices), at their document paths
    const allText = pageText.join("\n");
    const pageFiles = {}; // clip -> the document files its page loads (the preload gate fetches them before Play)
    for (const a of state.assets.assets) {
      if (!a.media || a.kind === "video" || a.kind === "composition") continue;
      if (!(allText.includes(a.media) || allText.includes(JSON.stringify(a.id)))) continue;
      serve.set(a.media, { file: doc.resolveMedia(a.media) });
      for (const o of c.overlays) if (o.html.includes(a.media) || o.html.includes(JSON.stringify(a.id))) (pageFiles[o.layer.clipId] ??= []).push(a.media);
    }
    // media layers: takes through their 540p proxies (never the raw take), stills as they are
    // 540p is `media` and made at once; 1080p (`qualities["1080p"]`) once a page plays at 1080p, for the whole cut from
    // its playhead (qualityStatus, the fill), each take on its 540p proxy in the page until its 1080p one is made
    const media = {}, pending = [], hd = {};
    const mediaLayers = plan.layers.filter(l => l.type === "media");
    for (const rel of new Set(mediaLayers.map(l => l.media))) {
      const asset = assetsByMedia.get(rel);
      if (asset?.kind === "video") {
        for (const [name, quality] of Object.entries(PROXY_QUALITIES)) {
          const proxy = path.join(cache.dir("proxies"), proxyFileName(c.mediaShas.get(rel), asset, quality));
          const url = `proxies/${path.basename(proxy)}`;
          serve.set(url, { file: proxy, make: () => this.service.renderer.makeProxy(doc.resolveMedia(rel), proxy, asset.facts ?? {}, { quality }) });
          if (name === "540p") { media[rel] = url; if (!(await exists(proxy))) pending.push(url); }
          else hd[rel] = url;
        }
      } else {
        media[rel] = rel;
        serve.set(rel, { file: doc.resolveMedia(rel) });
      }
    }
    // sound: the render's own master mix when it is cached for this plan, else each source for the approximate mix
    const mixFile = path.join(cache.dir("audio"), `${c.audioKey}.m4a`);
    let mix = null;
    if (await exists(mixFile)) { mix = `audio/mix-${c.audioKey}.m4a`; serve.set(mix, { file: mixFile }); }
    const sources = {};
    for (const a of [...plan.audio, ...mediaLayers.filter(l => l.hasAudio && l.volume > 0)]) {
      if (sources[a.media]) continue;
      const asset = assetsByMedia.get(a.media);
      if (asset?.kind === "video") {
        const out = path.join(doc.dir, "renders", "cache", "preview-audio", `${String(c.mediaShas.get(a.media)).replace(/[^A-Za-z0-9]/g, "").slice(0, 24)}.m4a`);
        const url = `audio/${path.basename(out)}`;
        sources[a.media] = url;
        serve.set(url, { file: out, make: () => takeAudio(this.service, doc.resolveMedia(a.media), out) });
        if (!(await exists(out))) pending.push(url); // the live mix is the default: every take's sound is wanted
      } else {
        sources[a.media] = a.media;
        serve.set(a.media, { file: doc.resolveMedia(a.media) });
      }
    }
    // the read-only timeline (PreviewTimeline.js): lanes come from the tracks, pictures are made only when asked for
    const tm = timelineMedia({ plan, assetsByMedia, mediaShas: c.mediaShas, cacheDir: path.join(doc.dir, "renders", "cache"), resolveMedia: rel => doc.resolveMedia(rel), ffmpeg: this.service.renderer.ffmpeg });
    for (const [url, entry] of tm.serve) serve.set(url, entry);
    const timeline = { ...timelineInfo(state, plan), sprites: tm.sprites, peaks: tm.peaks };
    const manifest = {
      schemaVersion: LIVE_VERSION, kind: "studio-preview", live: true, documentId: plan.documentId, title: plan.title, project: spec.project,
      revision: state.revision, planKey: c.key, audioKey: c.audioKey, tier: spec.tier ?? "final", range, createdAt: new Date().toISOString(),
      plan, overlays, media, pending, qualities: { "1080p": hd },
      audio: { mix, sources, envelopes: bedEnvelopes(plan), gainDb: liveGainDb(c.exporter) },
      fidelity: mediaLayers.flatMap(l => mediaFidelity(l).map(f => ({ clipId: l.clipId, ...f }))), timeline, pageFiles,
      ...(await fileFacts(serve)),
    };
    // make what is missing in the background, takes first in timeline order; the page shows "Loading…" meanwhile
    for (const url of pending) this.ensure(serve.get(url));
    return { manifest, serve, doc };
  }

  /** Start making a missing file once (proxies and take sound); resolves when it exists. */
  ensure(entry) {
    if (!entry?.make) return Promise.resolve(false);
    const running = this.work.get(entry.file);
    if (running) return running;
    const p = (async () => {
      if (await exists(entry.file)) return true;
      try { await entry.make(); return true; }
      catch (err) { this.log?.warn?.("live preview: could not make a file", { file: path.basename(entry.file), error: err.message }); return false; }
      finally { this.work.delete(entry.file); }
    })();
    this.work.set(entry.file, p);
    return p;
  }

  /**
   * A page at `quality` (1080p) asks where its playhead is (`at`, s): the answer says which of the plan's proxies at
   * that quality are made ({made: {url: bytes}, total, making}), and the missing ones are made in the background, one
   * at a time, in the order the playhead reaches them (fill). Until a take's file is made the page plays its 540p one.
   */
  async qualityStatus(spec, quality, at) {
    (this.service?.renderer?.encodeGate ?? encodeGate).noteViewer();
    const e = await this.current(spec);
    const hd = e.good?.manifest.qualities?.[quality] ?? {};
    const made = {};
    for (const url of Object.values(hd)) {
      const st = await stat(e.good.serve.get(url)?.file ?? "").catch(() => null);
      if (st) made[url] = st.size;
    }
    const total = Object.keys(hd).length;
    const f = this.fill(spec, quality, at, Object.keys(made).length < total);
    return { quality, at, total, made, making: f.making ? path.basename(f.making) : null };
  }

  /** Note a page's playhead at `quality`; start the fill when files are missing and it is not running. */
  fill(spec, quality, at, missing) {
    const k = `${this.key(spec)}|${quality}`;
    let f = this.fills.get(k);
    if (!f) { f = { at, askedAt: 0, making: null, failed: new Map(), running: null }; this.fills.set(k, f); }
    f.at = at;
    f.askedAt = this.now();
    if (missing && !f.running) f.running = this.runFill(spec, quality, f).catch(err => this.log?.warn?.("live preview: the 1080p fill stopped", { error: err.message }))
      .finally(() => { f.running = null; f.making = null; });
    return f;
  }

  /**
   * Make a quality's missing proxies for the current plan, one at a time, from the latest playhead a page reported,
   * while a page keeps asking. Each is a background encode (makeProxy): it waits while a foreground encode (a render,
   * a ramp, sound) wants a slot and runs within the EncodeGate's memory slots, so it never starves them.
   */
  async runFill(spec, quality, f) {
    while (this.now() - f.askedAt < FILL_IDLE_MS) {
      const e = await this.current(spec);
      const m = e.good?.manifest;
      if (!m) return;
      const hd = m.qualities?.[quality] ?? {};
      const missing = new Set();
      for (const [rel, url] of Object.entries(hd)) {
        const entry = e.good.serve.get(url);
        if (!entry?.make || this.now() - (f.failed.get(url) ?? -Infinity) < FILL_RETRY_MS) continue;
        if (!(await exists(entry.file))) missing.add(rel);
      }
      const rel = takesFrom(m.plan, missing, f.at)[0];
      if (!rel) return;
      const entry = e.good.serve.get(hd[rel]);
      f.making = entry.file;
      const ok = await this.ensure(entry);
      f.making = null;
      if (!ok || !(await exists(entry.file))) f.failed.set(hd[rel], this.now());
    }
  }

  /**
   * A proxy made before proxies were written index-first (moov after the media data) is moved to index-first once,
   * in place (a stream copy, same frames). WebKit's player refused such files over the session route (error 4).
   */
  fastStart(file) {
    this.fast ??= new Map();
    if (!this.fast.has(file)) this.fast.set(file, (async () => {
      if (!(await moovAfterData(file))) return;
      const tmp = `${file}.faststart-${process.pid}.mp4`;
      try {
        const r = await runProcess(this.service.renderer.ffmpeg, ["-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-i", file, "-map", "0", "-c", "copy", "-movflags", "+faststart", tmp], {});
        if (r.code !== 0) throw new Error(r.stderr.trim().slice(-300));
        await rename(tmp, file);
      } catch (err) { this.log?.warn?.("live preview: could not move a proxy's index first", { file: path.basename(file), error: err.message }); }
      finally { await rm(tmp, { force: true }); }
    })());
    return this.fast.get(file);
  }

  /**
   * Follow a link's document (the push behind <link>/events): `send(event, data)` gets a "plan" event with
   * planEvent() at once and again whenever the plan a page would load or the newest error changes, and a "ping"
   * every heartbeat. One watcher per document however many pages are open; it compiles a changed document right
   * away, so the page fetches a plan that is already made. Returns the unsubscribe function.
   */
  subscribe(spec, send) {
    const k = this.key(spec);
    let w = this.watchers.get(k);
    if (!w) {
      w = { spec, listeners: new Set(), last: null, busy: false };
      w.timer = setInterval(() => this.watchTick(w), this.watchMs);
      w.beat = setInterval(() => { for (const fn of [...w.listeners]) this.deliver(w, fn, "ping", { at: new Date(this.now()).toISOString() }); }, this.heartbeatMs);
      w.timer.unref?.(); w.beat.unref?.();
      this.watchers.set(k, w);
    }
    w.listeners.add(send);
    if (w.last !== null) this.deliver(w, send, "plan", JSON.parse(w.last));
    this.watchTick(w);
    return () => {
      w.listeners.delete(send);
      if (w.listeners.size || this.watchers.get(k) !== w) return;
      clearInterval(w.timer); clearInterval(w.beat);
      this.watchers.delete(k);
    };
  }

  deliver(w, fn, event, data) {
    try { fn(event, data); } catch (err) { w.listeners.delete(fn); this.log?.debug?.("preview event listener dropped", { error: err.message }); }
  }

  async watchTick(w) {
    if (w.busy || !w.listeners.size) return;
    w.busy = true;
    try {
      (this.service?.renderer?.encodeGate ?? encodeGate).noteViewer(); // an open page is a viewer, as a poll was
      const ev = planEvent(await this.current(w.spec));
      const text = JSON.stringify(ev);
      if (text !== w.last) { w.last = text; for (const fn of [...w.listeners]) this.deliver(w, fn, "plan", ev); }
    } catch (err) {
      this.log?.warn?.("live preview watch failed", { project: w.spec.project, error: err.message });
    } finally { w.busy = false; }
  }

  /** The event stream of a link as a web stream (the session route answers with it; the LAN listener writes it). */
  eventStream(spec) {
    let off = null;
    const enc = new TextEncoder();
    return new ReadableStream({
      start: controller => {
        controller.enqueue(enc.encode("retry: 2000\n\n"));
        off = this.subscribe(spec, (event, data) => controller.enqueue(enc.encode(sseFrame(event, data))));
      },
      cancel: () => { off?.(); off = null; },
    });
  }

  /** plan.json for a link: the last good manifest, with the newest error (if any) and what is still being made. */
  async planJson(spec) {
    // a page polls its plan while it is open: a preview is being watched on this machine, so encodes leave it memory
    (this.service?.renderer?.encodeGate ?? encodeGate).noteViewer();
    const e = await this.current(spec);
    if (!e.good) return { status: 503, body: { kind: "studio-preview", live: true, error: e.error ?? { stage: "compile", problems: ["not compiled yet"] } } };
    const m = e.good.manifest;
    const pending = [];
    for (const url of m.pending) if (!(await exists(e.good.serve.get(url).file))) pending.push(url);
    m.pending = pending;
    // sizes of files made since the compile (proxies, take sound), for the preload gate's progress
    for (const [url, entry] of e.good.serve) if (entry.file && m.sizes[url] === undefined) { const st = await stat(entry.file).catch(() => null); if (st) m.sizes[url] = st.size; }
    const { captionFailures, ...validation } = e.good.validation ?? {};
    // the link's starting quality (the page and Studio can switch); one compile serves both
    return { status: 200, body: { ...m, quality: spec.quality === "1080p" ? "1080p" : "540p", error: e.error, compileMs: e.good.compileMs, validation: e.good.validation ? validation : null } };
  }

  /**
   * Resolve one request under a link to what to send: { file } (sent with ranges), { text } (generated), or null.
   * Only paths the link's current (or last good) plan names are reachable.
   */
  async resolve(spec, relative) {
    if (relative === "index.html") return { text: await playerPage(), type: CONTENT_TYPES[".html"], cache: "no-cache" };
    if (relative === "sw.js") return { file: path.join(PREVIEW_DIR, "sw.js"), cache: "no-cache" }; // scope: the link
    if (relative.startsWith("player/")) {
      const name = relative.slice(7);
      if (!/^[A-Za-z0-9_.-]+\.(m?js|css|html)$/.test(name)) return null;
      const file = path.join(PREVIEW_DIR, name);
      return (await exists(file)) ? { file, cache: "no-cache" } : null;
    }
    if (relative === "plan.json") { const r = await this.planJson(spec); return { json: r.body, status: r.status, cache: "no-store" }; }
    if (relative === "events") return { events: true, cache: "no-store" }; // the push (subscribe); the page falls back to polling plan.json
    const q = /^quality\/(1080p)\/(\d{1,6}(?:\.\d{1,3})?)\.json$/.exec(relative);
    if (q) return { json: await this.qualityStatus(spec, q[1], Number(q[2])), cache: "no-store" };
    if (relative.startsWith("quality/")) return null;
    const e = await this.current(spec, { fresh: false });
    if (relative.startsWith("files/")) {
      const file = `/${relative.slice(6)}`;
      // the OS's own read-only files only (publicLocalFile: apps folder, /usr/share), never a home folder
      if (!publicLocalFile(file) || !e.good) return null;
      return (await exists(file)) ? { file, cache: "public, max-age=3600" } : null;
    }
    const entry = e.good?.serve.get(relative);
    if (!entry) return null;
    if (entry.html !== undefined) return { text: withRelay(rewriteLocalUrls(entry.html)), type: CONTENT_TYPES[".html"], cache: "private, max-age=31536000, immutable" };
    if (!(await exists(entry.file))) {
      if (!entry.make) return null;
      this.ensure(entry);
      return { status: 503, text: "being made", type: CONTENT_TYPES[".txt"], cache: "no-store", retryAfter: 2 };
    }
    if (relative.startsWith("proxies/")) await this.fastStart(entry.file);
    // content-addressed names (proxies, mixes, take sound) never change; document paths may
    const immutable = relative.startsWith("proxies/") || relative.startsWith("audio/") || relative.startsWith("timeline/");
    return { file: entry.file, cache: immutable ? "private, max-age=31536000, immutable" : "no-cache" };
  }
}

/** Served paths whose names are their content's (a take's hash, a mix's key, a page's key): their id is the name. */
export const contentNamed = url => /^(proxies|audio|timeline)\//.test(url) || /^compositions\/ov-[^/]+\.html$/.test(url);

/**
 * The id of a served file's content (the player's store keeps files by it, PreviewLoader/MediaStore): a content-named
 * file's own name; a page's text hash; a document file's path, size and modification time (a changed file gets a new
 * id, an unchanged one keeps it across revisions and links). Null for a document file that does not exist.
 */
export function fileId(url, entry, st) {
  if (entry.html !== undefined) return `h-${createHash("sha1").update(entry.html).digest("hex").slice(0, 24)}`;
  if (contentNamed(url)) return url;
  if (!st) return null;
  return `f-${createHash("sha1").update(`${entry.file}|${st.size}|${Math.floor(st.mtimeMs)}`).digest("hex").slice(0, 24)}`;
}

/**
 * Bytes of every served file that exists now (by served path; pages and files still being made are left out), and
 * the id of each file's content (fileId): what the player keeps, and what an edit has to fetch again.
 */
export async function fileFacts(serve) {
  const sizes = {}, ids = {};
  await Promise.all([...serve].map(async ([url, entry]) => {
    if (entry.html !== undefined) { sizes[url] = Buffer.byteLength(entry.html); ids[url] = fileId(url, entry); return; }
    if (url.startsWith("timeline/")) return; // the timeline's pictures are not part of playing
    const st = await stat(entry.file).catch(() => null);
    if (st) sizes[url] = st.size;
    const id = fileId(url, entry, st);
    if (id) ids[url] = id;
  }));
  return { sizes, ids };
}

/** Whether an MP4's index (moov) comes after its media data (mdat): read the top-level box headers only. */
export async function moovAfterData(file) {
  const fh = await open(file, "r");
  try {
    const { size } = await fh.stat();
    const head = Buffer.alloc(16);
    for (let off = 0; off + 8 <= size;) {
      await fh.read(head, 0, 16, off);
      let box = head.readUInt32BE(0);
      const type = head.toString("latin1", 4, 8);
      if (box === 1) box = Number(head.readBigUInt64BE(8));
      if (type === "moov") return false;
      if (type === "mdat") return true;
      if (box < 8) return false;
      off += box;
    }
    return false;
  } finally { await fh.close(); }
}

/** The player page at the link's root, with its modules under player/. */
async function playerPage() {
  const page = await readFile(path.join(PREVIEW_DIR, "player.html"), "utf8");
  return page.replaceAll('src="./', 'src="./player/').replaceAll('href="./', 'href="./player/');
}

/**
 * The live mix's one static gain: the render normalises its master to the exporter's loudness target (-14 LUFS by
 * default) and every voice is levelled to the dialogue loudness, -18 LUFS (render/DialogueLevel.js), so the browser lifts the sum by the
 * difference; a limiter after it keeps peaks under 0 dBFS. Deliberately simple.
 */
export function liveGainDb(exporter = {}) {
  const target = Number.isFinite(exporter.loudnessLufs) ? exporter.loudnessLufs : -14;
  const voice = Number.isFinite(exporter.dialogueLufs) ? exporter.dialogueLufs : DIALOGUE.lufs;
  return Math.max(-12, Math.min(12, target - voice));
}

/** A take's sound alone, for the live mix (copied out once, cached by the take's hash): a stream copy when it can. */
async function takeAudio(service, src, out) {
  if (await exists(out)) return;
  await ensureDir(path.dirname(out));
  const tmp = `${out}.partial-${process.pid}.m4a`;
  const base = ["-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-i", src, "-vn", "-map", "0:a:0", "-movflags", "+faststart"];
  try {
    let r = await runProcess(service.renderer.ffmpeg, [...base, "-c:a", "copy", tmp], {});
    if (r.code !== 0) r = await runProcess(service.renderer.ffmpeg, [...base, "-c:a", "aac", "-b:a", "160k", tmp], {});
    if (r.code !== 0) throw new Error(`audio copy failed: ${r.stderr.trim().slice(-300)}`);
    await rename(tmp, out);
  } finally { await rm(tmp, { force: true }); }
}
