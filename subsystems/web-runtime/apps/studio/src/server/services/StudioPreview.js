// The preview operations of StudioService (Studio UI spec §5.2, §5.3, phase 1): the compiled plan a preview plays
// (`previewPlan`, the same compile and OfflineRenderer.prepare() a render runs, so plan and overlay pages are
// byte-identical) and the preview bundle (`previewPrepare`): a folder holding exactly the files that plan needs —
// the plan, the overlay pages (wrapped as the renderer wraps them, plus a 10-line seek relay), the takes' draft
// proxies, the images and page assets the pages use, the render's cached master mix, and the player. Nothing else:
// no raw takes, no event logs, no history. The Studio window plays a bundle through the scoped route
// /api/studio/preview/<grant>/…, and `just studio-preview` pulls one to the workstation and serves it on 127.0.0.1.
import path from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { access, copyFile, link, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { ensureDir, writeJsonAtomic } from "@appmage/app-sdk/server";
import { CompileError } from "../engine/Compiler.js";
import { DRAFT, draftState, engineVersion, proxyFileName, audioMixKey } from "../render/OfflineRenderer.js";
import { runProcess } from "../render/MediaProbe.js";
// (the bed envelopes come from the compiled plan: AudioDesign.applySoundDesign stores them on each audio entry)
import { mediaFidelity } from "../../client/preview/FrameState.js";
import { withDocumentSettings, changedSettings } from "../render/RenderSettings.js";
import { parsePreviewPath, contentType, CONTENT_TYPES } from "./PreviewLive.js";
import { fileEtag } from "./PreviewLan.js";

const PREVIEW_DIR = fileURLToPath(new URL("../../client/preview/", import.meta.url));
const APPS_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const BUNDLE_VERSION = 1;
const KEEP_BUNDLES = 4;
const sha = v => createHash("sha256").update(v).digest("hex");
const exists = p => access(p).then(() => true, () => false);
const round3 = v => Math.round(v * 1000) / 1000;

/**
 * The relay added to every overlay page in a preview (spec §6.3): the player posts {seek: t} and the page answers
 * once `await __seek(t)` has drawn that frame. Pages run sandboxed (scripts, no same origin), so this is their only
 * channel; the page's own code and the composition runtime are unchanged.
 */
export const SEEK_RELAY = `<script>(() => {
  const post = m => parent.postMessage({ studioPreview: 1, ...m }, "*");
  addEventListener("error", e => post({ error: String(e.message || e.error || "error") }));
  // The first frame waits for the page's fonts and images (at most 3 s) and is drawn again: a page that answered
  // before its webfonts arrived showed an empty card for about a second (STUDIO-preview, diagram pages).
  let first = true;
  const settle = () => Promise.race([Promise.all([document.fonts && document.fonts.ready,
    ...Array.from(document.images, i => (i.decode ? i.decode().catch(() => {}) : null))]), new Promise(r => setTimeout(r, 3000))]);
  addEventListener("message", async e => {
    const d = e.data;
    if (!d || d.studioPreview !== 1 || typeof d.seek !== "number") return;
    try {
      await window.__seek(d.seek);
      if (first) { first = false; await settle(); await window.__seek(d.seek); }
      post({ id: d.id, seeked: d.seek });
    }
    catch (err) { post({ id: d.id, error: String(err && err.message || err) }); }
  });
  post({ hello: true });
})();</script>`;

/** An overlay page with the seek relay: after the page's own content, before </body> when there is one. */
export function withRelay(html) {
  const i = html.toLowerCase().lastIndexOf("</body>");
  return i >= 0 ? `${html.slice(0, i)}${SEEK_RELAY}\n${html.slice(i)}` : `${html}\n${SEEK_RELAY}`;
}

/** The time range a preview covers: whole timeline, given seconds, or the span of named timeline scenes. */
export function previewRange(plan, { from, to, scenes } = {}) {
  let start = 0, end = plan.duration;
  if (scenes?.length) {
    const all = plan.scenes ?? [];
    const picked = all.filter(s => scenes.includes(s.id));
    const missing = scenes.filter(id => !all.some(s => s.id === id));
    if (missing.length) return { problem: `no timeline scene ${missing.join(", ")} (scenes: ${all.map(s => s.id).join(", ") || "none"})` };
    start = Math.min(...picked.map(s => s.start));
    const last = picked.reduce((a, b) => (b.start > a.start ? b : a));
    end = all.find(s => s.start > last.start)?.start ?? plan.duration;
  }
  if (Number.isFinite(from)) start = Math.max(0, from);
  if (Number.isFinite(to)) end = Math.min(plan.duration, to);
  if (!(end > start)) return { problem: `empty preview range ${start}..${end}` };
  return { from: round3(start), to: round3(end) };
}

const overlaps = (l, r) => l.at < r.to && l.at + l.duration > r.from;

/** The music bed's gain terms (AudioDesign.bedTerms) of each bed clip, for the player's approximate mix. */
export function bedEnvelopes(plan) {
  // the exact gain terms the render's volume filters were built from (AudioDesign.applySoundDesign): bed duck, swells,
  // hushes, own-music silence and every track region; so the live mix and the render agree by construction
  const out = {};
  for (const a of plan.audio) if (a.envelope?.length) out[a.clipId] = a.envelope;
  return out;
}

/**
 * Everything that determines a preview, compiled exactly as a render would: the plan, each overlay page and key,
 * the plan key, and the master mix key. Compile problems come back as data (`problems`), not as a failure.
 */
export async function compilePreview(service, StudioError, { project, format, tier = "final" }) {
  const doc = await service.open(project);
  await service.libraryReady?.(doc); // library sounds a clip names, imported before the compile
  const raw = await doc.state(service.registry);
  if (raw.errors.length) return { doc, state: raw, problems: raw.errors };
  const draft = tier === "draft";
  const state = draft ? draftState(raw, format) : raw;
  const sources = await service.renderer.loadCompositions(doc, state);
  const engine = await engineVersion();
  // The audio pass's key is the same for a draft and a final of this plan; the exporter's audio settings are the
  // defaults, with the document's render settings (presentation.render): the preview finds the mix its renders make
  const exporter = service.registry.parseParams("mp4", withDocumentSettings(state, draft ? { ...DRAFT.exporter } : {}));
  let prepared;
  try {
    // the plan as the render draws it (motion blur off, envelope ducking: RenderSettings); only the settings that
    // differ from the defaults go in, so a document without any keeps its plan key
    prepared = service.renderer.prepare(state, { formatId: format, sources, engine, variant: { draft }, exporter: changedSettings(exporter) });
  } catch (err) {
    if (err instanceof CompileError) return { doc, state, problems: err.problems };
    throw err;
  }
  const mediaShas = new Map(state.assets.assets.filter(a => a.media).map(a => [a.media, a.sha256 ?? `path:${a.media}`]));
  // the voices levelled exactly as the render levels them, so the live mix plays the same per-clip gains
  await service.renderer.levelDialogue?.(doc, state, prepared.plan, { exporter });
  const audioKey = audioMixKey(prepared.plan, { engine, exporter, mediaShas });
  return { doc, state, ...prepared, engine, exporter, mediaShas, audioKey, draft };
}

/** What a preview of the document needs and what is ready (StudioRpc.previewPlan): the plan, without rendering. */
export async function previewPlan(service, StudioError, { project, format, tier = "final", scenes, from, to }) {
  const c = await compilePreview(service, StudioError, { project, format, tier });
  if (c.problems) return { ok: false, revision: c.state.revision, problems: c.problems };
  const range = previewRange(c.plan, { scenes, from, to });
  if (range.problem) throw new StudioError("STUDIO_INVALID_INPUT", range.problem);
  const cache = service.renderer.sceneCache(c.doc);
  const assets = new Map(c.state.assets.assets.filter(a => a.media).map(a => [a.media, a]));
  const media = [];
  for (const rel of new Set(c.plan.layers.filter(l => l.type === "media" && overlaps(l, range)).map(l => l.media))) {
    const asset = assets.get(rel);
    const proxy = asset?.kind === "video" ? path.join(cache.dir("proxies"), proxyFileName(c.mediaShas.get(rel), asset)) : null;
    media.push({ media: rel, asset: asset?.id ?? null, kind: asset?.kind ?? null, proxy: proxy ? path.basename(proxy) : null, proxyReady: proxy ? await exists(proxy) : true });
  }
  const mix = path.join(cache.dir("audio"), `${c.audioKey}.m4a`);
  return {
    ok: true, revision: c.state.revision, planKey: c.key, audioKey: c.audioKey, tier, range,
    format: c.plan.format, fps: c.plan.fps, duration: c.plan.duration, scenes: c.plan.scenes,
    plan: c.plan,
    overlays: c.overlays.filter(o => overlaps(o.layer, range)).map(o => ({ clipId: o.layer.clipId, key: o.key, at: o.layer.at, duration: o.layer.duration, template: o.layer.template ?? null, heavy: o.layer.template === "spark" })),
    media, audio: { mixReady: await exists(mix), clips: c.plan.audio.filter(a => overlaps(a, range)).length },
    fidelity: c.plan.layers.filter(l => l.type === "media" && overlaps(l, range)).flatMap(l => mediaFidelity(l).map(f => ({ clipId: l.clipId, ...f }))),
  };
}

// ── the bundle ──

/** Hard-link a file into the bundle (instant, no space), or copy it across filesystems. */
async function place(src, dest) {
  await ensureDir(path.dirname(dest));
  await rm(dest, { force: true });
  try { await link(src, dest); } catch { await copyFile(src, dest); }
}

/**
 * Local files an overlay page loads by file:// URL (the spark page's three.js, its modules and models, all under the
 * apps folder): rewritten to `../files/<absolute path>` in the bundle, and the module graph they import copied along. Import-map
 * prefixes ("three/") are followed through the imports that use them; a URL outside the apps folder is left alone
 * (the page shows a placeholder for it).
 */
export function localReferences(html) {
  const urls = new Set();
  for (const m of html.matchAll(/file:\/\/[^"'\s)<>]+/g)) urls.add(m[0].replace(/\\u002f/gi, "/"));
  const importmap = /<script type="importmap">([\s\S]*?)<\/script>/.exec(html);
  let imports = {};
  try { imports = importmap ? JSON.parse(importmap[1]).imports ?? {} : {}; } catch { imports = {}; }
  return { urls: [...urls], imports };
}

const IMPORT_RE = /(?:import|export)\s[^"'`;]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s*["']([^"']+)["']/g;

async function copyModuleGraph(entries, imports, bundleDir, files) {
  const todo = [...entries];
  const seen = new Set();
  const resolveBare = spec => {
    if (imports[spec]) return imports[spec];
    const prefix = Object.keys(imports).filter(k => k.endsWith("/") && spec.startsWith(k)).sort((a, b) => b.length - a.length)[0];
    return prefix ? imports[prefix] + spec.slice(prefix.length) : null;
  };
  while (todo.length) {
    const url = todo.pop();
    if (seen.has(url) || !url.startsWith("file://") || url.endsWith("/")) continue;
    seen.add(url);
    const file = fileURLToPath(url);
    if (!publicLocalFile(file) || !(await exists(file))) continue;
    const rel = `files${file}`;
    await place(file, path.join(bundleDir, rel));
    files.add(rel);
    if (!/\.m?js$/.test(file)) continue;
    const text = await readFile(file, "utf8");
    for (const m of text.matchAll(IMPORT_RE)) {
      const spec = m[1] ?? m[2] ?? m[3];
      if (!spec) continue;
      const target = spec.startsWith(".") || spec.startsWith("/") ? new URL(spec, url).href : resolveBare(spec);
      if (target) todo.push(target);
    }
  }
}

/**
 * Local files a page may load: the OS's own read-only files (the apps folder, /usr/share: brand logo, three.js, the
 * Spark models). Never anything in a home folder: document media reaches a page only through its asset map.
 */
export function publicLocalFile(file, appsRoot = APPS_ROOT) {
  const f = path.resolve(file);
  return [path.resolve(appsRoot), "/usr/share"].some(root => f.startsWith(root + path.sep));
}

/** Rewrite file:// URLs of public local files to the bundle's files/<absolute path> copy (relative to compositions/). */
export function rewriteLocalUrls(html, appsRoot = APPS_ROOT) {
  return html.replace(/file:\/\/(\/[^"'\s)<>]+)/g, (whole, p) => {
    let file;
    try { file = decodeURIComponent(p); } catch { return whole; }
    return publicLocalFile(file, appsRoot) ? `../files${p}` : whole;
  });
}

/** The audio of a take for the approximate mix: its sound alone, copied out of the recording once. */
async function audioOnly(service, src, out, { signal }) {
  if (await exists(out)) return out;
  await ensureDir(path.dirname(out));
  const tmp = `${out}.partial-${process.pid}.m4a`;
  try {
    const r = await runProcess(service.renderer.ffmpeg, ["-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-i", src, "-vn", "-c:a", "aac", "-b:a", "160k", tmp], { signal });
    if (r.code !== 0) throw new Error(`audio copy failed: ${r.stderr.trim().slice(-300)}`);
    await rename(tmp, out);
  } finally { await rm(tmp, { force: true }); }
  return out;
}

/** The player files copied into every bundle (framework-free modules from client/preview). */
async function copyPlayer(bundleDir) {
  const names = (await readdir(PREVIEW_DIR)).filter(f => /\.(m?js|css|html)$/.test(f));
  for (const name of names) await place(path.join(PREVIEW_DIR, name), path.join(bundleDir, "player", name));
  // The bundle opens at index.html: the player page with its modules one folder down.
  const page = await readFile(path.join(PREVIEW_DIR, "player.html"), "utf8");
  await writeFile(path.join(bundleDir, "index.html"), page.replaceAll('src="./', 'src="./player/').replaceAll('href="./', 'href="./player/'));
  return names.map(n => `player/${n}`).concat("index.html");
}

/**
 * Build (or refresh) the preview bundle of a document's plan over a range. Makes what is missing: draft proxies of
 * the takes, and with `exactMix` the render's master mix (the audio pass alone, the same cached file a render
 * writes). Returns where it is and what it holds.
 */
export async function buildBundle(service, StudioError, { project, format, tier = "final", scenes, from, to, exactMix = true, approximate = null, signal, onProgress = () => {} }) {
  const c = await compilePreview(service, StudioError, { project, format, tier });
  if (c.problems) throw new StudioError("STUDIO_COMPILE_FAILED", "the document does not compile", { problems: c.problems });
  const range = previewRange(c.plan, { scenes, from, to });
  if (range.problem) throw new StudioError("STUDIO_INVALID_INPUT", range.problem);
  const { doc, plan } = c;
  const cache = service.renderer.sceneCache(doc);
  const bundleId = `${c.key}-${sha(JSON.stringify(range)).slice(0, 8)}`;
  const root = path.join(doc.dir, "renders", "preview");
  const dir = path.join(root, bundleId);
  const tmp = path.join(root, `.${bundleId}.partial-${process.pid}`);
  await rm(tmp, { recursive: true, force: true });
  await ensureDir(tmp);
  const files = new Set();
  const assetsByMedia = new Map(c.state.assets.assets.filter(a => a.media).map(a => [a.media, a]));
  const cancelled = () => { if (signal?.aborted) throw Object.assign(new Error("cancelled"), { code: "CANCELLED" }); };
  try {
    // 1. overlay pages, exactly as prepare() made them, with the seek relay
    const overlays = c.overlays.filter(o => overlaps(o.layer, range));
    const pageText = [];
    for (const [i, o] of overlays.entries()) {
      cancelled();
      const refs = localReferences(o.html);
      if (refs.urls.length) await copyModuleGraph(refs.urls, refs.imports, tmp, files);
      const html = withRelay(rewriteLocalUrls(o.html));
      const rel = `compositions/ov-${o.key}.html`;
      await ensureDir(path.join(tmp, "compositions"));
      await writeFile(path.join(tmp, rel), html);
      files.add(rel);
      pageText.push(o.html);
      if (i % 10 === 0) onProgress({ phase: "overlays", fraction: 0.2 * i / Math.max(1, overlays.length) });
    }
    // 2. assets the pages use (images, fonts, data, voices: named by id or file in a page), at their document paths
    const allText = pageText.join("\n");
    for (const a of c.state.assets.assets) {
      if (!a.media || a.kind === "video" || a.kind === "composition") continue;
      if (!allText.includes(a.media) && !allText.includes(JSON.stringify(a.id))) continue;
      await place(doc.resolveMedia(a.media), path.join(tmp, a.media));
      files.add(a.media);
    }
    // 3. the takes' proxies (made when missing) and still images
    const mediaMap = {};
    const mediaLayers = plan.layers.filter(l => l.type === "media" && overlaps(l, range));
    const wanted = [...new Set(mediaLayers.map(l => l.media))];
    for (const [i, rel] of wanted.entries()) {
      cancelled();
      const asset = assetsByMedia.get(rel);
      if (asset?.kind === "video") {
        const proxy = path.join(cache.dir("proxies"), proxyFileName(c.mediaShas.get(rel), asset));
        if (!(await exists(proxy))) {
          onProgress({ phase: "proxies", fraction: 0.2 + 0.5 * i / wanted.length });
          await service.renderer.makeProxy(doc.resolveMedia(rel), proxy, asset.facts ?? {}, { signal });
        }
        await place(proxy, path.join(tmp, "proxies", path.basename(proxy)));
        mediaMap[rel] = `proxies/${path.basename(proxy)}`;
      } else {
        await place(doc.resolveMedia(rel), path.join(tmp, rel));
        mediaMap[rel] = rel;
      }
      files.add(mediaMap[rel]);
    }
    // 4. sound: the render's own master mix (made with exactMix when missing), else the sources for an approximate mix
    onProgress({ phase: "audio", fraction: 0.75 });
    const mixFile = path.join(cache.dir("audio"), `${c.audioKey}.m4a`);
    let mix = null;
    if (!(await exists(mixFile)) && exactMix) {
      cancelled();
      await ensureDir(cache.dir("audio"));
      const partial = `${mixFile}.partial-${process.pid}.m4a`;
      try {
        await service.renderer.mixAudio(plan, { exporter: c.exporter, out: partial, paths: { mediaPath: r => doc.resolveMedia(r), overlayPath: () => "" }, signal });
        await service.renderer.checkAudioTimeline(partial, plan.duration);
        await rename(partial, mixFile);
      } finally { await rm(partial, { force: true }); }
    }
    if (await exists(mixFile)) {
      await place(mixFile, path.join(tmp, "audio", `mix-${c.audioKey}.m4a`));
      mix = `audio/mix-${c.audioKey}.m4a`;
      files.add(mix);
    }
    const sources = {};
    const audioClips = plan.audio.filter(a => overlaps(a, range));
    const takeAudio = mediaLayers.filter(l => l.hasAudio && l.volume > 0);
    if (!mix || approximate) {
      for (const a of [...audioClips, ...takeAudio]) {
        if (sources[a.media]) continue;
        cancelled();
        const asset = assetsByMedia.get(a.media);
        if (asset?.kind === "video") {
          const out = path.join(doc.dir, "renders", "cache", "preview-audio", `${String(c.mediaShas.get(a.media)).replace(/[^A-Za-z0-9]/g, "").slice(0, 24)}.m4a`);
          await audioOnly(service, doc.resolveMedia(a.media), out, { signal });
          await place(out, path.join(tmp, "audio", path.basename(out)));
          sources[a.media] = `audio/${path.basename(out)}`;
        } else {
          await place(doc.resolveMedia(a.media), path.join(tmp, a.media));
          sources[a.media] = a.media;
        }
        files.add(sources[a.media]);
      }
    }
    // 5. the plan, as the render executes it, plus what the player needs to find each file
    const manifest = {
      schemaVersion: BUNDLE_VERSION, kind: "studio-preview", documentId: plan.documentId, title: plan.title, project,
      revision: c.state.revision, planKey: c.key, audioKey: c.audioKey, tier, range, createdAt: new Date().toISOString(),
      plan,
      overlays: Object.fromEntries(overlays.map(o => [o.layer.clipId, { url: `compositions/ov-${o.key}.html`, key: o.key, heavy: o.layer.template === "spark" }])),
      media: mediaMap,
      audio: { mix, sources, envelopes: bedEnvelopes(plan) },
      fidelity: mediaLayers.flatMap(l => mediaFidelity(l).map(f => ({ clipId: l.clipId, ...f }))),
    };
    await writeJsonAtomic(path.join(tmp, "plan.json"), manifest);
    files.add("plan.json");
    for (const f of await copyPlayer(tmp)) files.add(f);
    // swap in atomically: a player reading the old bundle keeps its files (hard links) until it reloads
    await rm(dir, { recursive: true, force: true });
    await rename(tmp, dir);
  } catch (err) {
    await rm(tmp, { recursive: true, force: true });
    throw err;
  }
  await pruneBundles(root, KEEP_BUNDLES, bundleId);
  let bytes = 0;
  for (const f of files) bytes += await stat(path.join(dir, f)).then(s => s.size, () => 0);
  onProgress({ phase: "done", fraction: 1 });
  return {
    dir, bundle: bundleId, planKey: c.key, revision: c.state.revision, range, files: files.size, bytes,
    audio: files.has(`audio/mix-${c.audioKey}.m4a`) ? "exact" : "approximate", overlays: c.overlays.filter(o => overlaps(o.layer, range)).length,
  };
}

/** Keep the newest `keep` bundles (the one just made always survives). */
async function pruneBundles(root, keep, current) {
  const entries = [];
  for (const name of await readdir(root).catch(() => [])) {
    if (name.startsWith(".")) continue;
    const s = await stat(path.join(root, name)).catch(() => null);
    if (s?.isDirectory()) entries.push({ name, mtime: s.mtimeMs });
  }
  entries.sort((a, b) => b.mtime - a.mtime);
  for (const e of entries.slice(keep)) if (e.name !== current) await rm(path.join(root, e.name), { recursive: true, force: true });
}

// ── the scoped route (spec §5.3) ──

/** An unguessable grant for one bundle folder; the route serves only files inside it. */
export function issueGrant(service, dir) {
  service.previewGrants ??= new Map();
  for (const [g, d] of service.previewGrants) if (d === dir) return g;
  const grant = randomBytes(18).toString("base64url");
  service.previewGrants.set(grant, dir);
  // a session holds a few previews; the oldest grant goes first
  while (service.previewGrants.size > 16) service.previewGrants.delete(service.previewGrants.keys().next().value);
  return grant;
}

/**
 * Resolve a request path to a bundle file, or null: the grant must be known, the path relative and inside the
 * bundle after symlinks are resolved (hard links are plain files). Nothing outside the plan's file set is reachable.
 */
export async function resolveBundleFile(grants, grant, relative) {
  const dir = grants?.get(grant);
  if (!dir || typeof relative !== "string" || !relative || relative.includes("\0") || relative.includes("\\")) return null;
  const parts = relative.split("/");
  if (parts.some(p => p === ".." || p === "." || p === "") || relative.startsWith("/")) return null;
  try {
    const root = await realpath(dir);
    const file = await realpath(path.join(root, relative));
    if (!file.startsWith(root + path.sep)) return null;
    return (await stat(file)).isFile() ? file : null;
  } catch { return null; }
}

export const PREVIEW_ROUTE = "/api/studio/preview";

/** A new live link to a document's preview (in this session; links are kept by Studio, spec §6 step 3). */
export function issueLiveLink(service, { project, format = null, tier = "final" }) {
  service.previewLiveLinks ??= new Map();
  for (const [l, v] of service.previewLiveLinks) if (v.project === project && v.format === format && v.tier === tier) return l;
  const link = randomBytes(18).toString("base64url");
  service.previewLiveLinks.set(link, { project, format, tier, createdAt: new Date().toISOString() });
  while (service.previewLiveLinks.size > 32) service.previewLiveLinks.delete(service.previewLiveLinks.keys().next().value);
  return link;
}

// The player page is ours. A page made from a project runs like the overlay frame that shows it: scripts, but never
// the system origin.
const PLAYER_CSP = "default-src 'self' 'unsafe-inline' blob: data:; connect-src 'self' blob: data:; img-src 'self' blob: data:; media-src 'self' blob:; frame-src 'self'";
const PROJECT_CSP = `sandbox allow-scripts; ${PLAYER_CSP}`;

/**
 * Register GET /api/studio/preview/<link>/<path> on the session file server. A live link (issueLiveLink) serves the
 * document's current plan through PreviewLive; a bundle grant (issueGrant) serves a prepared bundle's files.
 * The session server matches whole paths, so the pattern names both parts (a bare prefix never matched: the
 * in-app 404 of 2026-12-10).
 */
export function registerPreviewRoute(service, live) {
  const fileServer = service.appServer?.getFileServer?.();
  if (!fileServer || typeof fileServer.registerHandler !== "function") return false;
  service.previewGrants ??= new Map();
  service.previewLiveLinks ??= new Map();
  // A live link's player (its page and modules) comes from Studio's own folder; everything else under a link, and
  // every file of a prepared bundle, is project data.
  const player = async (req, res, next) => {
    const parts = previewRequest(req);
    const known = parts && /^(?:index\.html|player\/[^/]+)$/u.test(parts.relative) && (service.previewLiveLinks.has(parts.link) || await service.previewShares?.resolve(parts.link));
    return known && live ? serve(req, res, PLAYER_CSP) : next();
  };
  fileServer.registerHandler(`${PREVIEW_ROUTE}/:link/index.html`, { access: "link", bytes: "system" }, player);
  fileServer.registerHandler(`${PREVIEW_ROUTE}/:link/player/:name`, { access: "link", bytes: "system" }, player);
  fileServer.registerHandler(`${PREVIEW_ROUTE}/:link/:path(*)`, { access: "link", bytes: "user" }, (req, res) => serve(req, res, PROJECT_CSP));

  async function serve(req, res, pagePolicy) {
    if (!["GET", "HEAD"].includes(req.method)) return res.status(405).send("");
    const parts = previewRequest(req);
    if (!parts) return res.status(404).send("");
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Referrer-Policy", "no-referrer");
    // overlay pages run sandboxed (opaque origin): their module scripts and fonts are cross-origin requests
    res.set("Access-Control-Allow-Origin", "*");
    const spec = service.previewLiveLinks.get(parts.link) ?? await service.previewShares?.resolve(parts.link) ?? null;
    if (spec && live) {
      let out;
      try { out = await live.resolve(spec, parts.relative); } catch (err) {
        service.log?.warn?.("live preview request failed", { path: parts.relative, error: err.message });
        return res.status(err.code === "STUDIO_NOT_FOUND" ? 404 : 500).send("");
      }
      if (!out) return res.status(404).send("");
      res.set("Cache-Control", out.cache ?? "no-cache");
      if (out.retryAfter) res.set("Retry-After", String(out.retryAfter));
      if (out.json !== undefined) { res.set("Content-Type", CONTENT_TYPES[".json"]); return res.status(out.status ?? 200).send(JSON.stringify(out.json)); }
      if (out.events) {
        // the push: a server-sent event stream (the session server answers with the web stream as the body)
        if (req.method === "HEAD") return res.status(200).send("");
        res.set({ "Content-Type": "text/event-stream; charset=utf-8", "X-Accel-Buffering": "no" });
        return res.status(200).send(live.eventStream(spec));
      }
      if (out.text !== undefined) {
        res.set("Content-Type", out.type);
        if (out.type.startsWith("text/html")) res.set("Content-Security-Policy", pagePolicy);
        return res.status(out.status ?? 200).send(out.text);
      }
      res.set("Content-Type", contentType(out.file));
      res.set("Accept-Ranges", "bytes");
      const st = await stat(out.file).catch(() => null);
      if (st) { res.set("ETag", fileEtag(st.size, st.mtimeMs)); res.set("Last-Modified", new Date(Math.floor(st.mtimeMs / 1000) * 1000).toUTCString()); }
      if (out.file.endsWith(".html")) res.set("Content-Security-Policy", pagePolicy);
      return res.sendFile(out.file, error => { if (error && !res.headersSent) res.status(404).send(""); });
    }
    const file = await resolveBundleFile(service.previewGrants, parts.link, parts.relative);
    if (!file) return res.status(404).send("");
    res.set("Cache-Control", "private, max-age=300");
    res.set("Content-Type", contentType(file));
    res.set("Accept-Ranges", "bytes");
    if (file.endsWith(".html")) res.set("Content-Security-Policy", pagePolicy);
    return res.sendFile(file, error => { if (error && !res.headersSent) res.status(404).send(""); });
  }
  return true;
}

function previewRequest(req) {
  try { return parsePreviewPath(decodeURIComponent(new URL(req.originalUrl || req.url, "http://localhost").pathname), PREVIEW_ROUTE); } catch { return null; }
}
