// Offline executor (spec §8.1): compile -> overlay pass (WebKitGTK on a
// private headless display) -> media/encode pass (ffmpeg) -> captions.
// Every pass is cached by content: an unchanged overlay or an unchanged
// whole render is reused, so editing one beat only re-renders what changed.
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { access, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { ensureDir, writeJsonAtomic, readJsonSafe, Logger } from "@appmage/app-sdk/server";
import { compile, toSrt, toVtt } from "../engine/Compiler.js";
import { wrapComposition } from "../engine/compositions/runtime.js";
import { buildFfmpegArgs } from "./FfmpegGraph.js";
import { HeadlessDisplay } from "./HeadlessDisplay.js";
import { runProcess, measureLoudness, probeMedia } from "./MediaProbe.js";
import { planParts, partsOfScene, snapLayers, OVERLAP_SECONDS } from "./ScenePlan.js";
import { SceneCache, DEFAULT_DOCUMENT_CACHE_BYTES, DEFAULT_SHARED_CACHE_BYTES } from "./SceneCache.js";
import { checkParts, checkJoined } from "./JoinCheck.js";
import { masterMix } from "./AudioDesign.js";
import { applyRenderSettings, renderSettings } from "./RenderSettings.js";
import { encodeGate, killedForMemory, memInfo } from "./EncodeGate.js";
import { cachedMeasure, dialogueOptions, levelDialogue } from "./DialogueLevel.js";
import { assembleOverlay, overlayFile, overlayWorkers, planPieces } from "./OverlayPass.js";
import { encoderArgs, resolveEncoder } from "./EncoderProbe.js";

const log = Logger.fromComponent("studio:offline-renderer");
const RENDERER_VERSION = 1;
// The whole-render key also covers this directory's code (the ffmpeg graph, the encoder), so a fix to the renderer
// re-renders instead of returning a cached file made by the old code.
let engineVersionPromise = null;
export function engineVersion() {
  engineVersionPromise ??= (async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const files = (await readdir(dir)).filter(f => /\.m?js$/.test(f)).sort();
    const hash = createHash("sha256");
    for (const f of files) hash.update(f).update(await readFile(path.join(dir, f)));
    // the curves the graph samples live with the preview player (client/preview/curves.js); a change there re-renders too
    hash.update(await readFile(path.join(dir, "../../client/preview/curves.js")));
    return hash.digest("hex").slice(0, 12);
  })().catch(() => String(RENDERER_VERSION));
  return engineVersionPromise;
}
const OVERLAY_SCRIPT = fileURLToPath(new URL("./overlay-render.py", import.meta.url));
const sha = value => createHash("sha256").update(value).digest("hex");
const even = v => Math.max(2, Math.round(v / 2) * 2);
// Scene part and audio mix cache keys: bump to drop every cached part.
const PART_VERSION = 2;

/**
 * The encoder a part key depends on: the ffmpeg build. A part is exactly what its ffmpeg arguments make (every input
 * named by its content), so the key covers the arguments and the encoder, not the renderer's source: an edit to the
 * sound design or review code once changed every part key and re-encoded every scene (showcase chapters, 2026-12-10).
 * A change to how parts are encoded that the arguments do not show bumps PART_VERSION.
 */
let encoderVersionPromise = null;
export function encoderVersion(ffmpeg = "ffmpeg") {
  encoderVersionPromise ??= runProcess(ffmpeg, ["-hide_banner", "-version"])
    .then(r => (r.stdout.split("\n")[0] || "ffmpeg").trim())
    .catch(() => "ffmpeg");
  return encoderVersionPromise;
}

/** The cache key of one scene part: its exact video arguments with symbolic inputs, and the encoder. */
export function partKey(args, encoder) {
  return sha(JSON.stringify({ v: PART_VERSION, encoder, args })).slice(0, 24);
}
/** Unit names must be unique: two encodes started in the same millisecond once failed with "already loaded" (2026-12-11). */
let unitSeq = 0;
const BACKGROUND_PRIORITY = ["--property=Nice=10", "--property=CPUWeight=20", "--property=IOWeight=20"];

/**
 * The draft tier: the same timeline at 540 on the short side, takes read from low-resolution proxies, a fast
 * encoder and a corner "DRAFT" label. For checking timing in minutes; the final render reads the full sources.
 */
export const DRAFT = Object.freeze({
  shortSide: 540,
  // CRF 28 left dark screen recordings at about 90 kbps and unreadable (review 2026-12-09); 20 keeps UI text sharp.
  exporter: Object.freeze({ preset: "veryfast", crf: 20, tune: "animation" }),
  // The proxy is encoded once and read by every draft, so it is kept near-lossless: the draft encode is the only visible loss.
  proxy: Object.freeze({ preset: "veryfast", crf: 14 }),
  watermark: "DRAFT",
});

/** The document state with the chosen format scaled to the draft size (overlays, motion and effects follow it). */
export function draftState(state, formatId) {
  const formats = state.document.formats;
  const target = formatId ? formats.find(f => f.id === formatId) : formats[0];
  if (!target) return state; // the compiler reports the unknown format
  const f = Math.min(1, DRAFT.shortSide / Math.min(target.width, target.height));
  const scaled = { ...target, width: even(target.width * f), height: even(target.height * f) };
  return { ...state, document: { ...state.document, formats: formats.map(x => (x === target ? scaled : x)) } };
}
/** The file name of a take's draft proxy (made once per take, read by drafts and by the preview). */
/**
 * The proxy sizes the preview can play (never the raw take). 540p is the draft render's own proxy (fast to make, to
 * load and to seek); 1080p is for judging sharpness, made on first request. Both index-first with
 * a short GOP.
 */
export const PROXY_QUALITIES = Object.freeze({
  "540p": Object.freeze({ shortSide: DRAFT.shortSide, crf: DRAFT.proxy.crf }),
  "1080p": Object.freeze({ shortSide: 1080, crf: 18 }),
});

export function proxyFileName(mediaSha, asset, quality = PROXY_QUALITIES["540p"]) {
  return `${String(mediaSha).replace(/[^A-Za-z0-9]/g, "").slice(0, 24) || asset.id}-p${quality.shortSide}q${quality.crf}.mp4`;
}

/**
 * The cache key of a plan's master audio mix (renders/cache/audio/<key>.m4a): the audio pass's exact arguments with
 * symbolic inputs, the engine and the mastering. The same for a draft and a final of one plan, and read by the preview
 * to play the render's own mix. `mediaShas` maps a media path to its content hash.
 */
export function audioMixKey(plan, { engine, exporter = {}, mediaShas }) {
  const args = buildFfmpegArgs(plan, { mediaPath: rel => `media:${mediaShas.get(rel) ?? rel}`, overlayPath: () => "", out: "OUT", exporter, streams: "a" });
  return sha(JSON.stringify({ v: PART_VERSION, engine, master: exporter.master ?? "two-pass", args })).slice(0, 24);
}

/** Runs at most `n` of the functions given to it at once. */
function limiter(n) {
  let active = 0;
  const queue = [];
  const next = () => { if (active < n && queue.length) { active++; const { fn, resolve, reject } = queue.shift(); fn().then(resolve, reject).finally(() => { active--; next(); }); } };
  return fn => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
}

const exists = async p => { try { await access(p); return true; } catch { return false; } };

/** The title a render's file carries: the project's title, marked when it is a draft or one scene. */
export function renderTitle(plan, { draft = false, scene = null } = {}) {
  const title = String(plan?.title || plan?.documentId || "Video").replace(/[\r\n]+/g, " ").trim();
  return `${title}${draft ? " (draft)" : ""}${scene ? ` (scene ${scene})` : ""}`;
}

/**
 * Wall time per render phase, and the ETA of a render from its progress. Phases run one after another, so their
 * seconds add up to the total; `lap(name)` closes the running phase.
 */
export class PhaseClock {
  constructor(now = () => Date.now()) { this.now = now; this.started = now(); this.mark = this.started; this.phases = {}; }
  lap(name) {
    const t = this.now();
    this.phases[name] = Math.round(((this.phases[name] ?? 0) + (t - this.mark) / 1000) * 1000) / 1000;
    this.mark = t;
  }
  elapsed() { return (this.now() - this.started) / 1000; }
  /** Seconds left at `fraction` done (null until there is enough to go on: 2 % and 3 s). */
  eta(fraction) {
    const e = this.elapsed();
    if (!(fraction > 0.02) || e < 3) return null;
    return Math.max(0, Math.round(e * (1 - fraction) / fraction));
  }
}

export class OfflineRenderer {
  constructor({ registry, python = "python3", ffmpeg = "ffmpeg", displayFactory, isolate, windowSeconds = 10, overlapSeconds = OVERLAP_SECONDS,
    sharedSceneDir = null, sceneCacheBytes = DEFAULT_DOCUMENT_CACHE_BYTES, sharedSceneCacheBytes = DEFAULT_SHARED_CACHE_BYTES, encodeGate: encodeGateOption = null,
    overlayWorkers: overlayWorkersOption = null, displayRefreshHz = 240, meminfo = null, partsAtOnce = null, encoder = "auto" } = {}) {
    this.registry = registry;
    this.windowSeconds = windowSeconds;
    this.overlapSeconds = overlapSeconds;
    this.sharedSceneDir = sharedSceneDir;
    this.sceneCacheBytes = sceneCacheBytes;
    this.sharedSceneCacheBytes = sharedSceneCacheBytes;
    this.isolate = isolate;
    this.python = python;
    this.ffmpeg = ffmpeg;
    this.displayFactory = displayFactory ?? (opts => new HeadlessDisplay(opts));
    this.encodeGate = encodeGateOption ?? null; // null: the process's one gate (EncodeGate.js)
    this.overlayWorkers = overlayWorkersOption; // null: as many as memory and CPUs hold (OverlayPass.overlayWorkers)
    // The private display's refresh: a page's animation frame waits for it, and the overlay renderer waits two per
    // drawn frame (at 30 Hz that was about half of the overlay pass)
    this.displayRefreshHz = displayRefreshHz;
    this.meminfo = meminfo;
    this.partsAtOnce = partsAtOnce; // at most this many parts at once (null: the encode gate decides; 1: one after another)
    this.defaultEncoder = encoder; // "auto" | "cpu" | a hardware id, when the exporter names none (EncoderProbe.resolveEncoder)
  }

  /**
   * @param {import("../engine/StudioDocument.js").StudioDocument} doc
   * @param {object} state validated document state
   * @param {{formatId?: string, exporter?: object, signal?: AbortSignal, onProgress?: Function, force?: boolean}} options
   */
  /**
   * Everything that determines the output, without doing any rendering:
   * the plan, each overlay's page and content key, and the whole-render key.
   * The render key covers the overlay pages themselves, so a template change
   * (not only a document change) invalidates cached renders.
   */
  prepare(state, { formatId, exporter = {}, sources = {}, engine = RENDERER_VERSION, variant = {} } = {}) {
    // on each scene's own frame grid, so a scene's parts do not depend on where the scene sits (ScenePlan.snapLayers)
    const plan = applyRenderSettings(snapLayers(compile(state, this.registry, { formatId })), exporter);
    // Composition pages load document assets by relative path from compositions/.
    const assetUrls = Object.fromEntries(state.assets.assets.filter(a => a.media).map(a => [a.id, `../${a.media}`]));
    const overlays = plan.layers.filter(l => l.type === "overlay").map(layer => {
      const frames = Math.max(1, Math.round(layer.duration * plan.fps));
      const page = { params: layer.params, width: plan.format.width, height: plan.format.height, duration: layer.duration, locale: plan.locale, fps: plan.fps, assets: assetUrls,
        ...(plan.brand ? { brand: plan.brand } : {}), ...(layer.safe ? { safe: layer.safe } : {}) };
      let html;
      if (layer.composition) {
        if (sources[layer.composition] === undefined) throw new Error(`composition source not loaded: ${layer.composition}`);
        html = wrapComposition(sources[layer.composition], { ...page, fps: plan.fps, assets: assetUrls });
      } else {
        html = this.registry.get(layer.template).impl.html(page);
      }
      return { layer, frames, html, key: sha(JSON.stringify({ v: RENDERER_VERSION, html, frames, fps: plan.fps })).slice(0, 20) };
    });
    const mediaShas = Object.fromEntries(state.assets.assets.map(a => [a.id, a.sha256 ?? null]));
    const tier = variant.draft || variant.scene ? { draft: Boolean(variant.draft), scene: variant.scene ?? null } : undefined;
    const key = sha(JSON.stringify({ v: RENDERER_VERSION, engine, plan, overlays: overlays.map(o => o.key), mediaShas, exporter, tier })).slice(0, 16);
    return { plan, overlays, key };
  }

  async render(doc, state, { formatId, exporter = {}, signal, onProgress: report = () => {}, force = false, draft = false, scene = null, onText = null, onSound = null } = {}) {
    const started = Date.now();
    const clock = new PhaseClock();
    // every progress event carries the elapsed time and an ETA from the weighted fraction
    const onProgress = p => report({ ...p, elapsedSeconds: Math.round(clock.elapsed()), etaSeconds: p.phase === "done" ? 0 : clock.eta(p.fraction) });
    if (draft) { state = draftState(state, formatId); exporter = { ...DRAFT.exporter, ...exporter }; } // the caller's draft settings win
    const sources = await this.loadCompositions(doc, state);
    const engine = await engineVersion();
    const { plan, overlays, key } = this.prepare(state, { formatId, exporter, sources, engine, variant: { draft, scene } });
    clock.lap("compile");
    // every voice at one loudness before the mix (measured once per content; the audio key covers the gains)
    await this.levelDialogue(doc, state, plan, { exporter, signal });
    clock.lap("dialogue");
    const rendersDir = path.join(doc.dir, "renders");
    const cacheDir = path.join(rendersDir, "cache");
    // A single scene is a check, not the video: it is kept apart so it never becomes "the latest render".
    const outDir = scene ? path.join(rendersDir, "scenes") : rendersDir;
    await ensureDir(cacheDir);
    await ensureDir(outDir);
    const base = `${plan.documentId}-${plan.format.id}${draft ? "-draft" : ""}${scene ? `-scene-${scene}` : ""}-${key}`;
    const outFile = path.join(outDir, `${base}.mp4`);
    const recordFile = path.join(outDir, `${base}.json`);

    if (!force && await exists(outFile)) {
      const record = await readJsonSafe(recordFile, null);
      if (record) { onProgress({ phase: "done", fraction: 1 }); return { ...record, cached: true }; }
    }

    // ── scene parts: each keyed by exactly what it encodes, so an unchanged scene is reused wherever it now sits ──
    const cache = new SceneCache({ documentCacheDir: cacheDir, sharedDir: this.sharedSceneDir, documentBytes: this.sceneCacheBytes, sharedBytes: this.sharedSceneCacheBytes });
    let parts = planParts(plan, { windowSeconds: this.windowSeconds, overlapSeconds: this.overlapSeconds });
    if (scene) {
      parts = partsOfScene(parts, scene);
      if (!parts.length) {
        throw Object.assign(new Error(plan.scenes.length
          ? `no scene '${scene}' on the timeline (scenes: ${plan.scenes.map(s => s.id).join(", ")})`
          : `the timeline has no scenes; mark them in presentation.scenes to render one alone`), { code: "STUDIO_NOT_FOUND" });
      }
    }
    const range = { start: parts[0].start, end: parts.at(-1).end, frames: parts.at(-1).endFrame - parts[0].startFrame };
    const overlayKeys = new Map(overlays.map(o => [o.layer.clipId, o.key]));
    const overlayBoxes = new Map(); // clipId -> the cropped overlay's sidecar {x, y, w, h} (OverlayPass.assembleOverlay)
    const mediaShas = new Map(state.assets.assets.filter(a => a.media).map(a => [a.media, a.sha256 ?? `path:${a.media}`]));
    const proxied = new Map(); // media path -> asset, the takes a draft reads from proxies
    if (draft) for (const a of state.assets.assets) if (a.kind === "video" && a.media) proxied.set(a.media, a);
    const contentOf = rel => `${proxied.has(rel) ? `proxy${DRAFT.shortSide}q${DRAFT.proxy.crf}` : "media"}:${mediaShas.get(rel) ?? rel}`;
    // the overlay's place is part of its content (its key decides the drawn box), so a part key names neither
    const symbolic = { mediaPath: contentOf, overlayPath: layer => `overlay:${overlayKeys.get(layer.clipId)}`, overlayBox: () => ({ x: "box", y: "box" }) };
    const watermark = draft ? DRAFT.watermark : null;
    // the video encoder (EncoderProbe.js): hardware when this machine has one that works, unless the exporter says "cpu"
    const encoderUsed = await resolveEncoder(exporter.encoder ?? this.defaultEncoder, { ffmpeg: this.ffmpeg });
    const hwEncoder = encoderArgs(encoderUsed);
    const videoArgs = (part, paths, out) => buildFfmpegArgs(plan, { ...paths, out, exporter, encoder: hwEncoder, window: { start: part.start, end: part.end }, streams: "v", watermark });
    const ffmpegBuild = await encoderVersion(this.ffmpeg);
    for (const part of parts) {
      part.key = partKey(videoArgs(part, symbolic, "OUT"), ffmpegBuild);
      const hit = force ? null : await cache.find(part.key);
      part.file = hit?.file ?? null;
      part.reused = Boolean(hit);
    }
    const todo = parts.filter(p => !p.reused);
    clock.lap("plan");
    const showsIn = (layer, list) => list.some(p => layer.at < p.end && layer.at + layer.duration > p.start);

    // ── overlay pass: only the overlays a part still to be encoded shows (each cached by its own content key) ──
    const overlayFiles = new Map();
    const items = [];
    for (const { layer, frames, html, key: ok } of overlays) {
      const file = overlayFile(cacheDir, ok);
      overlayFiles.set(layer.clipId, file);
      if (!showsIn(layer, todo) || (!force && await exists(file) && await exists(`${file}.json`))) continue;
      const htmlRel = await doc.writeCompositionFile(`ov-${ok}.html`, html);
      if (!items.some(i => i.out === file)) items.push({ id: layer.clipId, html: path.join(doc.dir, htmlRel), frames, out: file });
    }
    const overlayFrames = items.reduce((n, i) => n + i.frames, 0);
    const todoSeconds = todo.reduce((n, p) => n + (p.end - p.start), 0);
    // progress weights, measured (test VM and host, 2026-12-11): an encoded 1080p frame costs about three overlay frames
    // (overlays on parallel workers, held frames; parts at once, motion blur), a draft frame about one
    const encodeWeight = Math.max(1, todoSeconds * plan.fps * (draft ? 1 : 3));
    const total = overlayFrames + encodeWeight;
    let overlaysDone = 0;
    let encodedSeconds = 0;
    const running = new Map(); // part -> encoded seconds so far
    const progressNow = () => (Math.min(overlaysDone, overlayFrames) + encodeWeight * Math.min(1, ([...running.values()].reduce((a, b) => a + b, 0) + encodedSeconds) / Math.max(todoSeconds, 1e-6))) / total;

    // Parts are encoded at once, as many as the encode gate admits (memory, CPUs): one part's filter graph keeps only
    // a few cores busy, so serial parts left most of the machine idle. A part that shows no overlay (and reads no
    // draft proxy) does not wait for the overlay pass: it starts with it (pipelined).
    const paths = { mediaPath: rel => proxyFiles.get(rel) ?? doc.resolveMedia(rel), overlayPath: layer => overlayFiles.get(layer.clipId), overlayBox: layer => overlayBoxes.get(layer.clipId) };
    const proxyFiles = new Map();
    const inner = new AbortController();
    const stopAll = () => inner.abort();
    signal?.addEventListener("abort", stopAll, { once: true });
    let peak = 0, active = 0;
    const limit = limiter(this.partsAtOnce ?? Infinity);
    const encodePart = part => limit(async () => {
      const tmp = await cache.temporary(part.key);
      try {
        await this.runFfmpeg(videoArgs(part, paths, tmp), {
          signal: inner.signal, pixels: plan.format.width * plan.format.height,
          onStart: () => { part.startedAt = Date.now(); running.set(part, 0); active++; peak = Math.max(peak, active); },
          onEnd: () => { active--; part.seconds = (Date.now() - part.startedAt) / 1000; },
          onSeconds: sec => { running.set(part, Math.min(sec, part.end - part.start)); onProgress({ phase: overlaysDone < overlayFrames ? "overlays" : "encode", fraction: progressNow() }); },
        });
        part.file = await cache.commit(tmp, part.key, { shared: part.shared });
      } catch (err) {
        partFailure ??= err;
        inner.abort(); // one failed: the render fails, stop the others
        throw err;
      } finally {
        await rm(tmp, { force: true });
        running.delete(part);
      }
      encodedSeconds += part.end - part.start;
    });
    let partFailure = null;
    const early = draft ? [] : todo.filter(p => !overlays.some(o => showsIn(o.layer, [p])));
    for (const p of early) { p.early = true; p.job = encodePart(p); p.job.catch(() => {}); } // awaited with the rest
    // the master audio mix does not depend on the picture: made meanwhile
    const audioJob = this.audioPass({ doc, plan, engine, exporter, mediaShas, cache, force, signal: inner.signal });
    audioJob.catch(() => {});
    onProgress({ phase: "overlays", fraction: 0, overlays: items.length, overlayFrames });
    // Layout reports are kept next to each cached overlay, so reused overlays keep their warnings.
    let overlayTimings = [];
    let overlayWorkerCount = 0;
    const heldWarnings = [];
    // anything failing from here on stops the parts and the mix already running (and a failed part is the error told)
    const failed = err => { inner.abort(); return partFailure ?? err; };
    if (items.length) {
      const { layout: reports, items: timed, workers, warnings: held } = await this.renderOverlays(plan, items, cacheDir, { signal: inner.signal, onFrames: done => { overlaysDone = done; onProgress({ phase: "overlays", fraction: progressNow() }); } })
        .catch(err => { throw failed(err); });
      overlayTimings = timed;
      overlayWorkerCount = workers;
      heldWarnings.push(...held.map(w => `${w.id}: a held overlay frame at ${w.at}s differed from its painted picture; the overlay was drawn frame by frame (its page changes without the runtime seeing it: use studio.onSeek)`));
      for (const item of items) {
        await writeJsonAtomic(`${item.out}.layout.json`, reports.filter(r => r.id === item.id).map(({ at, overflow }) => ({ at, overflow })));
      }
    }
    for (const { layer } of overlays) {
      if (!showsIn(layer, todo)) continue;
      const box = await readJsonSafe(`${overlayFiles.get(layer.clipId)}.json`, null);
      if (!box) throw new Error(`overlay ${layer.clipId} has no sidecar (${overlayFiles.get(layer.clipId)}.json)`);
      overlayBoxes.set(layer.clipId, box);
    }
    clock.lap("overlays");
    const warnings = [...heldWarnings];
    const outside = [];
    for (const { layer } of overlays) {
      if (!showsIn(layer, parts)) continue;
      for (const r of await readJsonSafe(`${overlayFiles.get(layer.clipId)}.layout.json`, [])) {
        outside.push({ clip: layer.clipId, at: layer.at + r.at, overflow: r.overflow });
        warnings.push(`${layer.clipId}: text outside the ${plan.format.id} frame at ${r.at}s: ${r.overflow.map(o => `"${o.text}" [${o.box.join(",")}]`).join(", ")}`);
      }
    }
    if (onText && outside.length) await onText(outside).catch(err => { throw failed(err); }); // the caller may refuse it before the picture is encoded
    const overlaySeconds = (Date.now() - started) / 1000;

    // ── draft proxies: low-resolution copies of the takes, made once per take ──
    let proxiesMade = 0;
    if (draft) {
      const needed = new Set(plan.layers.filter(l => l.type === "media" && proxied.has(l.media) && showsIn(l, todo)).map(l => l.media));
      for (const rel of needed) {
        const asset = proxied.get(rel);
        const file = path.join(cache.dir("proxies"), proxyFileName(mediaShas.get(rel), asset));
        if (force || !await exists(file)) {
          onProgress({ phase: "proxies", fraction: progressNow() });
          await this.makeProxy(doc.resolveMedia(rel), file, asset.facts ?? {}, { signal: inner.signal }).catch(err => { throw failed(err); });
          proxiesMade++;
        }
        proxyFiles.set(rel, file);
      }
    }
    clock.lap("proxies");

    // ── encode pass: the parts not in the cache (the ones without overlays started with the overlay pass), joined ──
    if (signal?.aborted) throw Object.assign(new Error("cancelled"), { code: "CANCELLED" });
    const encodeStart = Date.now();
    onProgress({ phase: "encode", fraction: progressNow() });
    try {
      await Promise.all([...early.map(p => p.job), ...todo.filter(p => !p.job).map(encodePart)]);
    } catch (err) {
      if (signal?.aborted) throw Object.assign(new Error("cancelled"), { code: "CANCELLED" });
      throw err;
    } finally {
      signal?.removeEventListener("abort", stopAll);
    }
    clock.lap("encode");
    const partProblems = await checkParts(parts.map(p => ({ file: p.file, frames: p.endFrame - p.startFrame })));
    if (partProblems.length) {
      // never join parts that would play wrongly, and never keep them to be reused
      await Promise.all(partProblems.map(p => cache.remove(p.file)));
      throw Object.assign(new Error(`scene parts cannot be joined: ${partProblems.map(p => p.message).join("; ")}`), { code: "STUDIO_RENDER_PARTS_MISMATCH" });
    }
    clock.lap("checkParts");

    // Audio stays one mix over the whole timeline (loudness is normalized as a whole); a draft uses the same mix.
    const { audio, audioReused } = await audioJob;
    if (onSound && ["loudnorm", "off"].includes(exporter.master)) await onSound(await measureLoudness(audio, { signal })); // the default master has a true-peak limiter
    clock.lap("audio");

    const tmpOut = `${outFile}.partial.mp4`;
    const list = path.join(outDir, `${base}.join-${process.pid}.txt`);
    const length = scene ? range.frames / plan.fps : plan.duration;
    const joinStart = Date.now();
    let check;
    try {
      await writeFile(list, parts.map(p => `file '${p.file.replace(/'/g, "'\\''")}'`).join("\n") + "\n");
      await this.runFfmpeg(["-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list,
        ...(scene ? ["-ss", String(range.start), "-t", String(length)] : []), "-i", audio,
        "-map", "0:v", "-map", "1:a", "-c:v", "copy", ...(scene ? ["-c:a", "aac", "-b:a", `${exporter.audioKbps ?? 192}k`] : ["-c:a", "copy"]),
        // The name is <project>-<format>-<key>.mp4 (unique); players such as Media show the title tag instead.
        "-metadata", `title=${renderTitle(plan, { draft, scene })}`,
        "-movflags", "+faststart", "-t", String(length), tmpOut], { signal });
      // Measured after the join: every frame there, audio on the picture's clock, each join decodes.
      check = await checkJoined({ file: tmpOut, fps: plan.fps, frames: range.frames, joins: parts.slice(1).map(p => p.start - range.start) });
      if (!check.ok) {
        await Promise.all(todo.map(p => cache.remove(p.file))); // parts made now are suspect; reused ones were checked before
        throw Object.assign(new Error(`the joined render failed its check: ${check.problems.join("; ")}`), { code: "STUDIO_RENDER_JOIN_CHECK", details: { problems: check.problems } });
      }
      await rename(tmpOut, outFile);
    } finally {
      await rm(list, { force: true });
      await rm(tmpOut, { force: true });
    }
    const checkSeconds = (Date.now() - joinStart) / 1000;
    clock.lap("join");
    await cache.evict(new Set(parts.map(p => p.file)));

    // Measured, not assumed: agents read these facts instead of re-checking by ear.
    const loudness = await measureLoudness(outFile, { signal });
    // The file itself, probed: a render is checked against what was written, not the plan.
    const measured = await probeMedia(outFile).then(({ facts }) => ({ duration: facts.duration ?? null, width: facts.width ?? null, height: facts.height ?? null, fps: facts.fps ?? null, hasAudio: Boolean(facts.hasAudio) }))
      .catch((err) => ({ error: `could not probe the render: ${err.message}` }));
    if (measured.error) warnings.push(`video: ${measured.error}`);
    else {
      if (!(measured.duration > 0)) warnings.push("video: the rendered file has no duration");
      else if (Math.abs(measured.duration - length) > 0.25) warnings.push(`video: the file is ${measured.duration} s long but the timeline is ${length} s`);
      if (measured.width !== plan.format.width || measured.height !== plan.format.height) warnings.push(`video: the file is ${measured.width}x${measured.height}, the format asks for ${plan.format.width}x${plan.format.height}`);
    }
    clock.lap("measure");
    const target = exporter.loudnessLufs ?? -14;
    if (loudness.integrated === null || !Number.isFinite(loudness.integrated)) warnings.push("audio: the render is silent");
    else if (!scene && Math.abs(loudness.integrated - target) > 2) {
      warnings.push(`audio: integrated loudness ${loudness.integrated} LUFS is ${loudness.integrated < target ? "below" : "above"} the ${target} LUFS target`
        + (loudness.integrated < target ? " (sparse audio such as only short sound effects cannot be raised without clipping; add narration or music, or accept it)" : ""));
    }

    // Captions come from the compiled timeline, so they follow scenes that moved.
    let captionsFile = null, vttFile = null;
    const cues = scene
      ? plan.cues.filter(c => c.end > range.start && c.start < range.end).map(c => ({ ...c, start: Math.max(0, c.start - range.start), end: Math.min(length, c.end - range.start) }))
      : plan.cues;
    if (cues.length) {
      captionsFile = path.join(outDir, `${base}.srt`);
      await writeFile(captionsFile, toSrt(cues));
      // the same cues as WebVTT, for web players and the share page (burned in or not)
      vttFile = path.join(outDir, `${base}.vtt`);
      await writeFile(vttFile, toVtt(cues));
    }
    clock.lap("captions");
    const sceneSummary = [];
    for (const p of parts) {
      const id = p.scene ?? (p.kind === "window" ? null : "start");
      let entry = sceneSummary.at(-1);
      if (!entry || entry.id !== id || entry.kind !== p.kind) sceneSummary.push(entry = { id, kind: p.kind, start: p.start, end: p.end, parts: 0, rendered: 0, reused: 0, shared: p.shared });
      entry.end = p.end; entry.parts++; entry[p.reused ? "reused" : "rendered"]++;
    }
    const record = {
      key, file: path.relative(doc.dir, outFile), captions: captionsFile ? path.relative(doc.dir, captionsFile) : null,
      captionsVtt: vttFile ? path.relative(doc.dir, vttFile) : null,
      draft, scene, ...(scene ? { range: { start: range.start, end: range.end } } : {}),
      settings: renderSettings(exporter), // motion blur, ducking, master (RenderSettings)
      encoder: { name: encoderUsed.id === "cpu" ? "libx264" : hwEncoder.codec[1], id: encoderUsed.id, ...(encoderUsed.device ? { device: encoderUsed.device } : {}), ...(encoderUsed.quality ? { quality: encoderUsed.quality } : {}) },
      format: plan.format, fps: plan.fps, duration: Math.round(length * 1000) / 1000, measured, layers: plan.layers.length, audioClips: plan.audio.length,
      overlaysRendered: items.length, overlaysReused: overlays.filter(o => showsIn(o.layer, parts)).length - items.length,
      scenesRendered: todo.length, scenesReused: parts.length - todo.length, audioReused, proxiesMade,
      scenes: sceneSummary.map(s => ({ ...s, start: Math.round(s.start * 1000) / 1000, end: Math.round(s.end * 1000) / 1000 })),
      check: { frames: check.frames, audioOffset: check.audioOffset, audioDuration: check.audioDuration, joinsDecoded: check.joinsDecoded },
      warnings, loudness,
      timings: {
        overlaySeconds: Math.round(overlaySeconds * 10) / 10, encodeSeconds: Math.round((joinStart - encodeStart) / 100) / 10,
        joinSeconds: Math.round(checkSeconds * 10) / 10, totalSeconds: Math.round((Date.now() - started) / 100) / 10,
        // per phase (they add up to the total), per encoded part (wall seconds and film seconds per wall second), per overlay
        phases: clock.phases,
        parts: todo.map(p => ({ scene: p.scene, kind: p.kind, ...(p.early ? { early: true } : {}), start: Math.round(p.start * 1000) / 1000, end: Math.round(p.end * 1000) / 1000,
          seconds: Math.round(p.seconds * 100) / 100, speed: Math.round((p.end - p.start) / Math.max(p.seconds, 1e-3) * 100) / 100 })),
        overlays: overlayTimings, overlayWorkers: overlayWorkerCount, partsAtOnce: peak,
      },
      revision: null, renderedAt: new Date().toISOString(), rendererVersion: RENDERER_VERSION,
    };
    await writeJsonAtomic(recordFile, record);
    onProgress({ phase: "done", fraction: 1 });
    log.info("render finished", { document: plan.documentId, format: plan.format.id, draft, scene, seconds: record.timings.totalSeconds, scenesRendered: record.scenesRendered, scenesReused: record.scenesReused });
    return { ...record, cached: false };
  }

  /** The master audio mix of the plan (cached by its key in renders/cache/audio): {audio: file, audioReused}. */
  async audioPass({ doc, plan, engine, exporter, mediaShas, cache, force, signal }) {
    const audioKey = audioMixKey(plan, { engine, exporter, mediaShas });
    const audio = path.join(cache.dir("audio"), `${audioKey}.m4a`);
    const audioReused = !force && await exists(audio);
    if (!audioReused) {
      await ensureDir(cache.dir("audio"));
      const tmpAudio = `${audio}.partial-${process.pid}.m4a`;
      try {
        await this.mixAudio(plan, { exporter, out: tmpAudio, paths: { mediaPath: rel => doc.resolveMedia(rel), overlayPath: () => "" }, signal });
        await this.checkAudioTimeline(tmpAudio, plan.duration);
        await rename(tmpAudio, audio);
      } finally {
        await rm(tmpAudio, { force: true });
      }
    }
    return { audio, audioReused };
  }

  /**
   * A draft proxy of one take: at most DRAFT.shortSide on its short side, fast to decode and to seek (short GOP),
   * same timestamps, no audio (the draft's audio is the final mix, made from the original takes).
   */
  async makeProxy(src, out, facts, { signal, quality = PROXY_QUALITIES["540p"] } = {}) {
    await ensureDir(path.dirname(out));
    const s = quality.shortSide;
    const scale = facts.width > 0 && facts.height > 0
      ? (() => { const f = Math.min(1, s / Math.min(facts.width, facts.height)); return `scale=${even(facts.width * f)}:${even(facts.height * f)}`; })()
      : `scale=-2:${s}`;
    const tmp = `${out}.partial-${process.pid}.mp4`;
    try {
      await this.runFfmpeg(["-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-progress", "pipe:1", "-nostats", "-i", src,
        "-map", "0:v:0", "-an", "-vf", scale, "-c:v", "libx264", "-preset", DRAFT.proxy.preset, "-crf", String(quality.crf), "-g", "15", "-pix_fmt", "yuv420p",
        "-fps_mode", "passthrough", "-movflags", "+faststart", tmp], { signal, background: true, pixels: facts.width > 0 && facts.height > 0 ? facts.width * facts.height : undefined }); // a proxy fill yields to encodes a request waits on; index first: a browser plays it at once
      await rename(tmp, out);
    } finally {
      await rm(tmp, { force: true });
    }
  }

  /** This document's caches (scene parts, audio mixes, draft proxies, overlays) and the shared scene cache. */
  sceneCache(doc) {
    return new SceneCache({ documentCacheDir: path.join(doc.dir, "renders", "cache"), sharedDir: this.sharedSceneDir, documentBytes: this.sceneCacheBytes, sharedBytes: this.sharedSceneCacheBytes });
  }

  /** Text of every composition asset, keyed by its media path. */
  async loadCompositions(doc, state) {
    const sources = {};
    for (const a of state.assets.assets) {
      if (a.kind === "composition" && a.media) sources[a.media] = await doc.readText(a.media);
    }
    return sources;
  }

  /**
   * Inside the hardened user-session service WebKit cannot set up its
   * bubblewrap sandbox (no /proc mount). Run the overlay renderer as a
   * transient user service instead: a fresh, unrestricted process context
   * from the user manager, so WebKit keeps its own sandbox. Outside systemd
   * (tests, CLI tools) it runs directly.
   */
  /**
   * The audio pass must start at 0 and last the whole timeline: it is joined to the picture without re-encoding, so
   * a mix that starts late (an ffmpeg filter taking its timeline from a clip placed later) plays every sound that
   * much early, ahead of the lips. Measured, and refused rather than shipped.
   */
  async checkAudioTimeline(file, duration) {
    const { stdout } = await runProcess("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=start_time,duration", "-of", "json", file]);
    const stream = JSON.parse(stdout || "{}").streams?.[0] ?? {};
    const start = Number(stream.start_time) || 0;
    const length = Number(stream.duration);
    if (start > 0.05 || (Number.isFinite(length) && length < duration - 0.25)) {
      throw new Error(`audio mix is off the timeline (starts at ${start.toFixed(3)} s, lasts ${Number.isFinite(length) ? length.toFixed(2) : "?"} of ${duration} s); joined to the picture it would be out of sync`);
    }
  }

  /** Frame-aligned encode windows; a timeline up to 1.5 windows long is encoded in one pass. */
  windows(plan) {
    const step = Math.max(1, Math.round(this.windowSeconds * plan.fps)) / plan.fps;
    if (plan.duration <= step * 1.5) return [{ start: 0, end: plan.duration }];
    const windows = [];
    for (let start = 0; start < plan.duration - 1e-6; start += step) windows.push({ start, end: Math.min(plan.duration, start + step) });
    return windows;
  }

  /**
   * The timeline's audio mix, mastered: by default two passes (AudioDesign.masterMix: the unmastered float mix
   * measured, one gain to the target, a true-peak limiter), or single-pass loudnorm (exporter master: loudnorm).
   */
  /**
   * Level the plan's dialogue in place (DialogueLevel.js): each voice part measured on its own source (EBU R128,
   * cached per document by content in renders/cache/dialogue-loudness.json) and given a static gain to the
   * exporter's dialogue loudness. Returns the per-part report.
   */
  async levelDialogue(doc, state, plan, { exporter = {}, signal } = {}) {
    const options = dialogueOptions(exporter);
    if (!Number.isFinite(options.lufs)) return [];
    const file = path.join(doc.dir, "renders", "cache", "dialogue-loudness.json");
    const stored = await readJsonSafe(file, {});
    const cache = new Map(Object.entries(stored && typeof stored === "object" ? stored : {}));
    const size = cache.size;
    const shas = new Map(state.assets.assets.filter(a => a.media).map(a => [a.media, a.sha256 ?? `path:${a.media}`]));
    const measure = cachedMeasure({ cache, content: rel => shas.get(rel) ?? rel, mediaPath: rel => doc.resolveMedia(rel), run: args => runProcess(this.ffmpeg, args, { signal }) });
    const report = await levelDialogue(plan, { measure, options });
    if (cache.size !== size) {
      await ensureDir(path.dirname(file));
      await writeJsonAtomic(file, Object.fromEntries(cache));
    }
    return report;
  }

  async mixAudio(plan, { exporter, out, paths, signal }) {
    if (exporter.master === "loudnorm" || exporter.master === "off") return this.runFfmpeg(buildFfmpegArgs(plan, { ...paths, out, exporter, streams: "a" }), { signal });
    return masterMix({
      run: args => this.runFfmpeg(args, { signal }), measure: file => measureLoudness(file, { signal }), remove: file => rm(file, { force: true }),
      mixArgs: premaster => buildFfmpegArgs(plan, { ...paths, out: premaster, exporter, streams: "a", premaster: true }),
      out, lufs: exporter.loudnessLufs ?? -14, truePeakDb: exporter.truePeakDb ?? -1, audioKbps: exporter.audioKbps ?? 192,
    });
  }

  /**
   * One ffmpeg encode, through the process's encode gate (EncodeGate.js: as many at once as free memory holds). An
   * encode killed for memory drops the gate to one at a time and runs once more there, never again at the same width.
   */
  async runFfmpeg(args, { signal, onSeconds, onStart, onEnd, pixels, background } = {}) {
    const gate = this.encodeGate ?? encodeGate;
    const job = () => {
      if (signal?.aborted) throw Object.assign(new Error("cancelled"), { code: "CANCELLED" });
      onStart?.();
      return this.runFfmpegNow(args, { signal, onSeconds }).finally(() => onEnd?.());
    };
    try {
      return await gate.run(job, { pixels, background });
    } catch (err) {
      if (!err.killedForMemory || signal?.aborted) throw err;
      gate.noteOom();
      return gate.run(job, { pixels, background });
    }
  }

  async runFfmpegNow(args, { signal, onSeconds } = {}) {
    const encode = this.encodeCommand(args);
    const stop = () => { if (encode.unit) runProcess("systemctl", ["--user", "stop", `${encode.unit}.service`]).catch(() => {}); };
    signal?.addEventListener("abort", stop, { once: true });
    try {
      const res = await runProcess(encode.program, encode.args, {
        signal,
        onStdoutLine: line => {
          const m = /^out_time_us=(\d+)/.exec(line);
          if (m && onSeconds) onSeconds(Number(m[1]) / 1e6);
        },
      });
      if (res.code !== 0) {
        const memory = encode.unit ? ` (the encode is limited to ${Math.round(encode.memoryMax / 2 ** 20)} MiB; a stopped encode usually means it hit that limit)` : "";
        throw Object.assign(new Error(`ffmpeg failed (${res.code})${memory}: ${res.stderr.trim().slice(-800)}`), { killedForMemory: killedForMemory(res) });
      }
    } finally {
      signal?.removeEventListener("abort", stop);
    }
  }

  /**
   * The encode runs as its own transient user service under systemd. The session runtime that starts it is protected
   * from the OOM killer (OOMScoreAdjust=-900) and a child inherits that, so a large graph once grew ffmpeg to 4 GB and
   * the kernel killed system daemons and the whole desktop session instead. In its own unit the encode gets a memory
   * ceiling and is the first thing reclaimed.
   */
  encodeCommand(args) {
    const underSystemd = this.isolate ?? Boolean(process.env.INVOCATION_ID);
    if (!underSystemd) return { program: this.ffmpeg, args, unit: null };
    const unit = `appmage-studio-encode-${process.pid}-${Date.now().toString(36)}-${(unitSeq += 1).toString(36)}`; // unique even when two start in one ms
    const memoryMax = Math.round(os.totalmem() * 0.6);
    return {
      program: "systemd-run",
      unit,
      memoryMax,
      args: [
        "--user", "--pipe", "--wait", "--collect", "--quiet", `--unit=${unit}`,
        "--property=Description=AppMageOS Studio encode",
        `--property=MemoryMax=${memoryMax}`, "--property=MemorySwapMax=0", "--property=OOMScoreAdjust=800",
        // a background job: the desktop (and a remote session streaming it) keeps priority over the encode
        ...BACKGROUND_PRIORITY,
        "--", this.ffmpeg, ...args,
      ],
    };
  }

  overlayCommand(display, jobFile) { return this.webkitCommand(display, OVERLAY_SCRIPT, jobFile, "overlay renderer"); }

  /** A WebKit helper script run on `display`: under systemd, in its own transient user unit (WebKit's sandbox). */
  webkitCommand(display, script, jobFile, what = "overlay renderer") {
    const underSystemd = this.isolate ?? Boolean(process.env.INVOCATION_ID);
    if (!underSystemd) return { program: this.python, args: [script, jobFile], unit: null };
    const unit = `appmage-studio-${what.split(" ")[0]}-${process.pid}-${Date.now().toString(36)}-${(unitSeq += 1).toString(36)}`; // unique even when two start in one ms
    return {
      program: "systemd-run",
      unit,
      args: [
        "--user", "--pipe", "--wait", "--collect", "--quiet", `--unit=${unit}`,
        `--property=Description=AppMageOS Studio ${what}`, ...BACKGROUND_PRIORITY,
        ...["XDG_RUNTIME_DIR", "WAYLAND_DISPLAY", "GDK_BACKEND", "WEBKIT_SKIA_MSAA_SAMPLE_COUNT"].map(name => `--setenv=${name}`),
        "--", this.python, script, jobFile,
      ],
    };
  }

  /**
   * The overlay pass (OverlayPass.js): the items' frames cut into pieces and drawn by several renderer processes at
   * once on one private display, then each overlay assembled from its pieces (cropped, frame-timed). Returns the
   * layout reports and per item {id, frames, written, held, verified, workers, seconds, stages}.
   */
  async renderOverlays(plan, items, cacheDir, { signal, onFrames }) {
    const frames = items.reduce((n, i) => n + i.frames, 0);
    const workers = this.overlayWorkers ?? overlayWorkers({ ...(await (this.meminfo ?? memInfo)()), cpus: os.availableParallelism?.() ?? os.cpus().length,
      pixels: plan.format.width * plan.format.height, frames });
    const lanes = planPieces(items, workers);
    const display = this.displayFactory({ width: plan.format.width, height: plan.format.height, refreshHz: this.displayRefreshHz });
    await display.start();
    const inner = new AbortController();
    const stopAll = () => inner.abort();
    signal?.addEventListener("abort", stopAll, { once: true });
    const layout = [];
    const pieces = [];
    const warnings = [];
    const done = lanes.map(() => 0);
    const stamp = `${process.pid}-${Date.now()}`;
    try {
      await Promise.all(lanes.map(async (lane, w) => {
        const jobFile = path.join(cacheDir, `job-${stamp}-${w}.json`);
        const jobPieces = lane.map(p => ({ id: p.id, html: p.html, frames: p.frames, from: p.from, to: p.to, out: `${p.out}.p${p.from}-${stamp}.mkv` }));
        await writeFile(jobFile, JSON.stringify({ width: plan.format.width, height: plan.format.height, fps: plan.fps, pieces: jobPieces }));
        let error = null;
        const { program, args, unit } = this.overlayCommand(display, jobFile);
        const stopUnit = () => { if (unit) runProcess("systemctl", ["--user", "stop", `${unit}.service`]).catch(() => {}); };
        inner.signal.addEventListener("abort", stopUnit, { once: true });
        try {
          const res = await runProcess(program, args, {
            env: display.env(), signal: inner.signal,
            onStdoutLine: line => {
              let msg;
              try { msg = JSON.parse(line); } catch { return; }
              if (msg.event === "progress") { done[w] = msg.done; onFrames(done.reduce((a, b) => a + b, 0)); }
              if (msg.event === "error") error = msg.message;
              if (msg.event === "layout") layout.push(msg);
              if (msg.event === "warning") warnings.push(msg);
              if (msg.event === "piece") pieces.push({ ...msg, worker: w });
            },
          });
          if (res.code !== 0 || error) throw new Error(`overlay renderer failed: ${error ?? res.stderr.trim().slice(-600)}`);
        } catch (err) {
          inner.abort(); // one failed: stop the others
          throw err;
        } finally {
          inner.signal.removeEventListener("abort", stopUnit);
          await rm(jobFile, { force: true });
        }
      }));
      const timed = [];
      for (const item of items) {
        const own = pieces.filter(p => p.id === item.id);
        const started = Date.now();
        await assembleOverlay({ ffmpeg: this.ffmpeg, pieces: own, width: plan.format.width, height: plan.format.height, fps: plan.fps, frames: item.frames, out: item.out, signal });
        const stages = {};
        for (const p of own) for (const [k, v] of Object.entries(p.stages ?? {})) stages[k] = Math.round(((stages[k] ?? 0) + v) * 1000) / 1000;
        stages.assemble = (Date.now() - started) / 1000;
        timed.push({ id: item.id, frames: item.frames, written: own.reduce((n, p) => n + p.written.length, 0), held: own.reduce((n, p) => n + (p.held ?? 0), 0),
          verified: own.reduce((n, p) => n + (p.verified ?? 0), 0), drawnEveryFrame: own.some(p => p.drawnEveryFrame), pieces: own.length,
          seconds: Math.round(own.reduce((n, p) => n + (p.seconds ?? 0), 0) * 1000) / 1000, stages });
      }
      for (const w of warnings) log.warn("overlay held frame failed its pixel check; drawn frame by frame", { overlay: w.id, at: w.at });
      return { layout, items: timed, workers: lanes.length, warnings };
    } catch (err) {
      if (signal?.aborted) throw Object.assign(new Error("cancelled"), { code: "CANCELLED" });
      throw err;
    } finally {
      signal?.removeEventListener("abort", stopAll);
      await Promise.all(pieces.map(p => rm(p.out, { force: true })));
      await display.stop();
    }
  }
}
