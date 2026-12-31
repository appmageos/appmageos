import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { readdir, stat, mkdtemp, rm, rename, writeFile, readFile } from "node:fs/promises";
import { BaseService, ensureDir, readJsonSafe, writeJsonAtomic } from "@appmage/app-sdk/server";
import { StudioDocument, StudioDocumentError, revisionOf } from "../engine/StudioDocument.js";
import { clipEditOps, ClipEditError } from "../engine/ClipEdit.js";
import { duplicateDocument, toTrash } from "./StudioLibraryOps.js";
import { saveCopy } from "../engine/MediaCopy.js";
import { createDefaultRegistry } from "../engine/plugins/builtins.js";
import { loadTemplateLibrary, refreshTemplateLibrary } from "../engine/plugins/library.js";
import { loadSparkVersion } from "../engine/plugins/spark.js";
import { compositionHazards } from "../engine/compositions/runtime.js";
import { compile, CompileError } from "../engine/Compiler.js";
import { DerivationGraph } from "../engine/DerivationGraph.js";
import { OfflineRenderer, DRAFT } from "../render/OfflineRenderer.js";
import { SceneCache } from "../render/SceneCache.js";
import { runBenchmark, BENCHMARK } from "../render/RenderBenchmark.js";
import { RENDER_QUALITIES, withDocumentSettings } from "../render/RenderSettings.js";
import { checkParity, PARITY } from "../render/ParityCheck.js";
import { measureLoudness, probeMedia, runProcess } from "../render/MediaProbe.js";
import { grabFrames } from "../render/FrameGrab.js";
import { libraryCard } from "./StudioLibraryCard.js";
import { trimSilence, tightenSpeech, estimateWords, compareTranscript, speechSegments, alignSays, alignReplies, CAPTIONED_MARKS } from "../render/AudioTrim.js";
import { resolveTimeline, clipDuration } from "../engine/Timeline.js";
import { planCamera, croppedWindows } from "../engine/CameraPlanner.js";
import * as polish from "./StudioPolish.js";
import * as stageOp from "./StudioStage.js";
import * as presentation from "./StudioPresentation.js";
import * as regions from "./StudioRegions.js";
import * as sound from "./StudioSound.js";
import * as preview from "./StudioPreview.js";
import { PreviewLive } from "./PreviewLive.js";
import { PreviewLinks } from "./PreviewLinks.js";
import { PreviewLan, lanUrl } from "./PreviewLan.js";
import * as qa from "../qa/StudioQa.js";
import { parseIntervals, reviewFindings, contactSheetArgs, measureRender, decodeThreads, boundedWork } from "../render/Review.js";

/** JSON Patch ops that set presentation.overrides[format].clips[clip].camera, creating the parents as needed. */
function overridePathOps(overrides = {}, format, clip, keys) {
  const ops = [];
  if (!overrides[format]) ops.push({ op: "add", path: `/presentation/overrides/${format}`, value: {} });
  if (!overrides[format]?.clips) ops.push({ op: "add", path: `/presentation/overrides/${format}/clips`, value: {} });
  if (!overrides[format]?.clips?.[clip]) ops.push({ op: "add", path: `/presentation/overrides/${format}/clips/${clip}`, value: {} });
  ops.push({ op: "add", path: `/presentation/overrides/${format}/clips/${clip}/camera`, value: keys });
  return ops;
}

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_JOBS_KEPT = 50;
// Where a file may be imported from besides the home folder: the system's own sounds and pictures, and connected
// drives and cameras (udisks mounts them under /run/media/<user>), read with the person's own rights.
const DRIVE_ROOTS = ["/run/media/", "/media/", "/mnt/"];
const IMPORT_ROOTS = ["/usr/share/", ...DRIVE_ROOTS];

export class StudioError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    if (details) this.details = details;
  }
}

/**
 * StudioService — the Studio engine's single domain boundary (spec §10.1).
 * The Studio UI, `os-cfg studio`, the Assistant and other agents all call
 * these operations through StudioRpc; there is no second path.
 */
/**
 * Facts an agent should act on after generation. Lyria steers length by prompt only, so a
 * music bed can come back much longer or shorter than asked (seen: 66.8 s for 30 s).
 */
export function generationWarnings({ kind, durationSeconds }, asset) {
  const warnings = [];
  const got = asset?.facts?.duration;
  if (kind !== "sfx" && durationSeconds && Number.isFinite(got) && Math.abs(got - durationSeconds) > Math.max(2, durationSeconds * 0.2)) {
    warnings.push(`asked for about ${durationSeconds} s, got ${Math.round(got * 10) / 10} s: trim the clip (in/duration with a fade) or loop it`);
  }
  return warnings;
}

/** Trim a generated sound effect only when it came back much longer than asked. */
export function shouldTrimSfx(kind, asked, got) {
  if (kind !== "sfx") return false;
  if (!Number.isFinite(got)) return true;
  return got > (asked ? Math.max(asked * 1.5, asked + 1) : 5);
}

/** Whether a render's output file is there and not empty. */
export async function fileReady(file) {
  return stat(file).then((s) => s.isFile() && s.size > 0, () => false);
}

/** A take index needs no refresh: its marks are read, and a take with spoken lines has their heard times. */
export function takeIndexed(take) {
  if (!Array.isArray(take?.markList)) return false;
  return take.heard === true || !take.markList.some(m => CAPTIONED_MARKS.includes(m.kind));
}

/** How long a queued call waits for its job before answering `pending` (under the 30 s private-app RPC deadline). */
export const QUEUED_JOB_WAIT_MS = 20000;

export default class StudioService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.home = config.home || os.homedir();
    this.libraryRoot = config.libraryRoot || path.join(this.home, "Videos", "Studio");
    this.registry = createDefaultRegistry();
    // Scenes marked `shared` keep their encoded parts here, read by every document.
    // Caches go to the cache tier (XDG_CACHE_HOME from the user-dirs resolver), not the home.
    this.cacheHome = config.cacheHome || (!config.home && process.env.XDG_CACHE_HOME) || path.join(this.home, ".cache");
    this.sharedSceneDir = config.sharedSceneDir || path.join(this.cacheHome, "appmage", "studio", "shared-scenes");
    this.renderer = new OfflineRenderer({ registry: this.registry, sharedSceneDir: this.sharedSceneDir, ...(config.renderer || {}) });
    this.jobs = new Map();
    this.queue = Promise.resolve();
  }

  async initialize() {
    await ensureDir(this.libraryRoot);
    // Ready-made HTML templates; a broken file is reported, never fatal.
    this.templateLibrary = await loadTemplateLibrary(this.registry, { log: this.log });
    await loadSparkVersion(); // the spark template's cache key covers the model and its code
    // The scoped preview route (/api/studio/preview/<grant>/...): only files of a preview bundle this session made.
    this.previewLiveServer = new PreviewLive(this, StudioError);
    this.previewShares = new PreviewLinks({ file: this.config?.previewLinksFile || PreviewLinks.defaultFile(this.home) });
    this.previewLan = new PreviewLan({ links: this.previewShares, live: this.previewLiveServer, log: this.log });
    this.previewRoute = preview.registerPreviewRoute(this, this.previewLiveServer);
    // the LAN listener runs only while a live LAN link exists or the setting is on; never blocks startup
    this.previewLan.reconcile().catch(err => this.log?.warn?.("preview LAN listener not started", { error: err.message }));
  }

  static capabilities() {
    return { reloadable: false };
  }

  capabilities() {
    return {
      schemaVersion: 1,
      libraryRoot: this.libraryRoot,
      documentFormat: "amstudio/1",
      executors: { offline: true, live: false },
      exporters: this.registry.list("exporter").map(p => p.id),
      templates: this.registry.list("template").map(p => p.id),
      templateLibraryErrors: this.templateLibrary?.errors ?? [],
      compositing: ["transform (box, radius, opacity, shadow)", "keyframes", "camera", "html compositions"], polish: ["synthetic cursor from the pointer log or shot-list cursor marks (cursorTrack)", "click and typing auto-zoom camera keys (autoZoom)", "motion blur: camera shutter (motion-blur effect) and cursor shutter"],
      presentation: {
        brandKits: "document.style.brandKit (default appmageos, tokens from the OS theme) + document.style.brand overrides; brand-* templates",
        captionStyles: ["clean", "karaoke", "bold", "minimal"],
        transitions: ["crossfade", "push", "slide", "zoom-through", "match-cut"],
        speedRamps: "eased ramps written as a derived asset; marks remapped; audio mute|duck|keep",
      },
      rendering: {
        sceneCache: "each timeline scene (presentation.scenes, else 10 s windows) is encoded once and reused while its content is unchanged; shared scenes are reused across documents",
        tiers: { final: "the document's formats from full-quality sources", draft: `${DRAFT.shortSide}p from cached proxies of the takes, watermarked, same timeline and audio` },
        sceneAlone: "render one scene (with its transitions) to check it",
      },
      sound: {
        library: "licence-clean only: built-in synthesised effects and beds (CC0-1.0) + the person's own library with a licence per track",
        bed: "music ducked under narration by a timeline envelope, swells at chapter cards, fades (bed processor)",
        sfx: "clicks from take events, whooshes on transitions, pops on cards (sound sfx)",
        voice: "loudness match, high-pass, de-ess, compression; clipped sources reported (voice processor)",
        master: "two-pass: float mix measured, one gain to -14 LUFS, 4x-oversampled limiter under -1 dBTP",
        check: "loudness, true peak, clipping, clicks, ducking depth, waveform plot (sound check)",
      },
      ai: { narration: "central AI service (tts capability, voice + style), measured phrases time the captions, transcribed back to check the script", music: "music beds through the central AI service (generate music)", sfx: "sound effects through the central AI service (generate sfx)" },
      encode: "H.264 on the hardware encoder a test encode proves (VAAPI, NVENC, Quick Sync, AMF), else libx264 (render --encoder)",
      capture: { takes: "screen, window or camera + audio tracks, with an event log (pointer, clicks, keys, windows, director marks) on the video clock" },
      notYet: ["multi-source takes", "live", "publish", "image/video generation", "rotation of a clip outside a stage (stage tilts it)", "blend modes", "video inside compositions"],
    };
  }

  // ── addressing ──
  resolveProjectDir(project) {
    if (typeof project !== "string" || !project) throw new StudioError("STUDIO_INVALID_PROJECT", "project is required");
    if (path.isAbsolute(project)) {
      const abs = path.resolve(project);
      if (!abs.startsWith(this.home + path.sep)) throw new StudioError("STUDIO_PATH_OUTSIDE_HOME", `Studio Documents must live in your home folder: ${abs}`);
      if (!abs.endsWith(".amstudio")) throw new StudioError("STUDIO_INVALID_PROJECT", "a Studio Document folder ends with .amstudio");
      return abs;
    }
    if (!ID_RE.test(project)) throw new StudioError("STUDIO_INVALID_PROJECT", "project ids use lowercase letters, digits and dashes");
    return path.join(this.libraryRoot, `${project}.amstudio`);
  }

  /**
   * Reload library templates whose file changed on disk, so a pushed template applies without a restart. Checked on
   * use (every open; at most once a second unless forced) by stat only; a changed file is hashed and re-registered,
   * which bumps registry.generation and so makes the live preview recompile.
   */
  async refreshTemplates({ force = false } = {}) {
    if (!this.templateLibrary?.dir) return [];
    if (this.templateRefresh) return this.templateRefresh;
    if (!force && Date.now() - (this.templateCheckedAt ?? 0) < 1000) return [];
    this.templateRefresh = refreshTemplateLibrary(this.registry, this.templateLibrary, { log: this.log })
      .catch(err => { this.log?.warn?.("template library refresh failed", { error: err.message }); return []; })
      .finally(() => { this.templateCheckedAt = Date.now(); this.templateRefresh = null; });
    return this.templateRefresh;
  }

  async open(project) {
    await this.refreshTemplates();
    const doc = new StudioDocument(this.resolveProjectDir(project));
    if (!(await doc.exists())) throw new StudioError("STUDIO_NOT_FOUND", `no Studio Document '${project}'`);
    return doc;
  }

  // ── library / documents ──
  /** The library, last edited first; each with what Home's card shows (StudioLibraryCard: poster, duration, last render). */
  async libraryList() {
    const entries = (await readdir(this.libraryRoot, { withFileTypes: true })).filter(e => e.isDirectory() && e.name.endsWith(".amstudio"));
    const out = await Promise.all(entries.map(async entry => {
      const dir = path.join(this.libraryRoot, entry.name);
      const header = await readJsonSafe(path.join(dir, "document.json"), null);
      if (!header) return null;
      const card = await libraryCard(dir, { log: this.log });
      return { id: entry.name.replace(/\.amstudio$/, ""), title: header.title, kind: header.kind, updatedAt: header.updatedAt, path: dir, ...card };
    }));
    return out.filter(Boolean).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  async projectCreate({ id, title, kind, fps, formats, locale, links, actor }) {
    if (!ID_RE.test(id ?? "")) throw new StudioError("STUDIO_INVALID_PROJECT", "id uses lowercase letters, digits and dashes");
    try {
      await StudioDocument.create(this.resolveProjectDir(id), { id, title, kind, fps, formats, locale, links }, { actor, registry: this.registry });
      this.libraryChanged("created", { project: id, title });
      return this.projectState({ project: id });
    } catch (err) { throw this.mapError(err); }
  }

  /** Refuse to take a video away from under its own work: a waiting or running job, or a take being recorded. */
  assertIdle(dir) {
    const mine = project => { try { return Boolean(project) && this.resolveProjectDir(project) === dir; } catch { return false; } };
    if ([...this.jobs.values()].some(e => ["queued", "running"].includes(e.job.status) && mine(e.job.project)) || mine(this.capturing?.project))
      throw new StudioError("STUDIO_BUSY", "this video is still being worked on (a render, an import or a recording); cancel it or wait for it first");
  }

  /** A copy of a video under a new id and title, without its renders and history: a job (type "duplicate"). */
  async projectDuplicate({ project, id, title, actor, background = false }) {
    if (!ID_RE.test(id ?? "")) throw new StudioError("STUDIO_INVALID_PROJECT", "id uses lowercase letters, digits and dashes");
    const doc = await this.open(project), target = this.resolveProjectDir(id);
    const name = title ?? `${(await doc.read()).document.title} (2)`;
    return this.queuedJob({ type: "duplicate", phase: "copy", project, file: name, actor: actor ?? null },
      async ({ signal, progress }) => {
        const copy = await duplicateDocument(doc, target, { id, title: name, actor, signal, onProgress: ({ copied, total }) => progress(total ? copied / total : 1) });
        this.libraryChanged("created", { project: id, title: name });
        return copy;
      },
      { queue: "importQueue", ...(background ? { waitMs: 0 } : {}) });
  }

  /** Move a whole video (its folder) to the Trash; refused while it is being worked on, or when it is no longer at `ifRevision`. */
  async projectDelete({ project, ifRevision }) {
    const doc = await this.open(project);
    this.assertIdle(doc.dir);
    if (ifRevision && (await doc.state(this.registry)).revision !== ifRevision) throw new StudioError("STUDIO_CONFLICT", "this video changed since it was looked at; nothing was deleted. Read its state again");
    const { title } = (await doc.read()).document;
    const trashName = await toTrash(this.home, doc.dir, this.trashOptions);
    StudioDocument.changes += 1;
    this.libraryChanged("deleted", { project, title });
    return { project, trashed: true, trashName };
  }

  /** Move one finished render's video to the Trash; its record stays, so putting the file back brings it back. */
  async renderDelete({ project, key }) {
    const rec = (await this.renderList({ project })).find(r => r.key === key && r.path);
    if (!rec) throw new StudioError("STUDIO_NOT_FOUND", `no finished render '${key}' with its video`);
    const trashName = await toTrash(this.home, rec.path, this.trashOptions);
    this.libraryChanged("render-deleted", { project, key });
    return { project, key, trashed: true, trashName };
  }

  async projectState({ project }) {
    const doc = await this.open(project);
    return doc.state(this.registry);
  }

  /** Tell every Studio window that the library changed (created, renamed, deleted, render-deleted). */
  libraryChanged(action, details) {
    try { this.appServer?.io?.emit?.("studio:library", { action, ...details }); } catch (err) { this.log.debug("library event not delivered", { error: err.message }); }
  }

  /** Do `work` on a document; when its title is another one afterwards (an edit, an undo), the windows hear of it. */
  async watchTitle(project, doc, work) {
    const before = (await doc.read()).document.title;
    const result = await work();
    const title = (await doc.read()).document.title;
    if (title !== before) this.libraryChanged("renamed", { project, title });
    return result;
  }

  async projectPatch({ project, ops, ifRevision, actor, note }) {
    const doc = await this.open(project);
    let r;
    const patch = () => doc.patch(ops, { actor, ifRevision, note, registry: this.registry });
    try { r = await (Array.isArray(ops) && ops.some(op => op?.path === "" || String(op?.path).startsWith("/document")) ? this.watchTitle(project, doc, patch) : patch()); } catch (err) { throw this.mapError(err); }
    // a clip that names a library sound (asset "library:<id>") gets it imported now, so it plays at once
    const lib = await this.libraryReady(doc, { actor });
    if (!lib.imported.length && !lib.problems.length) return r;
    return { ...r, ...(lib.imported.length ? { revision: (await doc.state(this.registry)).revision, librarySounds: lib.imported } : {}), ...(lib.problems.length ? { libraryProblems: lib.problems } : {}) };
  }

  /** Import the library sounds the document's clips name (StudioSound.importLibraryRefs); before every compile for output. */
  async libraryReady(doc, { actor } = {}) {
    try { return await sound.importLibraryRefs(this, doc, StudioError, { actor: actor ?? "studio" }); } catch (err) { throw this.mapError(err); }
  }

  async projectUndo({ project, actor }) {
    const doc = await this.open(project);
    try { return await this.watchTitle(project, doc, () => doc.undo({ actor })); } catch (err) { throw this.mapError(err); }
  }

  /** Selective undo of one history entry (StudioDocument.revert). */
  async projectRevert({ project, entry, actor }) {
    const doc = await this.open(project);
    try { return await this.watchTitle(project, doc, () => doc.revert(entry, { actor, registry: this.registry })); } catch (err) { throw this.mapError(err); }
  }

  /**
   * The one editing primitive (engine/ClipEdit.js): the ops for one timeline edit, applied only with apply (through
   * projectPatch, so it is validated, recorded and undoable, and refused with ifRevision when the document moved on).
   */
  async clipEdit({ project, apply = false, ifRevision, actor, ...edit }) {
    const doc = await this.open(project);
    const state = await doc.read();
    let result;
    try { result = clipEditOps(state, this.registry, edit); } catch (err) {
      if (err instanceof ClipEditError) throw new StudioError(err.code.startsWith("STUDIO_") ? err.code : `STUDIO_${err.code}`, err.message, err.details);
      throw this.mapError(err);
    }
    if (!apply) return { applied: false, ops: result.ops, clip: result.clip, summary: result.summary, revision: revisionOf(state) };
    const done = await this.projectPatch({ project, ops: result.ops, ifRevision, actor, note: `clip-edit: ${result.summary}` });
    return { applied: true, ops: result.ops, clip: result.clip, summary: result.summary, ...done };
  }

  async projectHistory({ project, limit }) {
    return (await this.open(project)).history({ limit });
  }

  // ── assets ──
  /**
   * Copy a file into the document as an asset. A job (type "import": copied bytes as its fraction, cancelled with
   * renderCancel), on its own queue, so a large copy never waits for a render nor holds one up. The call answers with
   * the asset when the copy is quick, else {pending, job}; `background: true` answers {job} at once.
   */
  async assetsImport({ project, file, id, license, actor, background = false }) {
    if (typeof license === "string") license = { id: license };
    const doc = await this.open(project);
    const abs = path.resolve(file);
    if (![this.home + path.sep, ...IMPORT_ROOTS].some(root => abs.startsWith(root))) throw new StudioError("STUDIO_PATH_OUTSIDE_HOME", `import from your home folder, a connected drive or /usr/share: ${abs}`);
    const info = await stat(abs).catch(() => null);
    if (!info?.isFile()) throw new StudioError("STUDIO_FILE_NOT_FOUND", `not a file: ${abs}`);
    const name = path.basename(abs);
    return this.queuedJob({ type: "import", phase: "copy", project, file: name, bytes: info.size, actor: actor ?? null }, async ({ signal, progress }) => {
      const probed = await probeMedia(abs, { signal, timeoutMs: this.probeMs }).catch(err => {
        if (err.code === "CANCELLED") throw err;
        if (err.code === "STUDIO_FILE_SLOW") throw new StudioError(err.code, err.message);
        this.log.info("a file could not be read as media", { file: name, error: err.message });
        return { kind: null };
      });
      if (!probed.kind) throw new StudioError("STUDIO_UNSUPPORTED_MEDIA", `no picture or sound that Studio can read in ${name}`);
      // how loud a sound is, so it can be placed as music at the right level at once (ClipEdit.js insert)
      const loudness = probed.kind === "audio" ? { loudness: await measureLoudness(abs, { signal }) } : {};
      return doc.importMedia(abs, { id, kind: probed.kind, facts: { ...probed.facts, sourceName: name, ...loudness }, license, actor, registry: this.registry,
        signal, onProgress: ({ copied, total }) => progress(total ? copied / total : 1) });
    }, { queue: "importQueue", ...(background ? { waitMs: 0 } : {}) });
  }

  async assetsWhy({ project, asset }) {
    const state = await (await this.open(project)).read();
    const why = new DerivationGraph(state.assets.assets).whyExists(asset);
    if (!why) throw new StudioError("STUDIO_NOT_FOUND", `no asset '${asset}'`);
    return why;
  }

  // ── plugins ──
  /** Plugins of a kind; a library template also reports its file and the sha256 of the source Studio has loaded. */
  async pluginsList({ kind } = {}) {
    await this.refreshTemplates({ force: true });
    return this.registry.list(kind).map(p => {
      const library = this.registry.get(p.id).impl?.library;
      return library ? { ...p, library: { file: library.file, sha256: library.sha256 } } : p;
    });
  }

  pluginsDescribe({ id }) {
    if (!this.registry.has(id)) throw new StudioError("STUDIO_NOT_FOUND", `no plugin '${id}'`);
    return this.registry.describe(id);
  }

  // ── lint: validation plus compile problems for each format ──
  async lint({ project }) {
    const doc = await this.open(project);
    const state = await doc.state(this.registry);
    const problems = [...state.errors];
    const formats = {};
    if (!state.errors.length) {
      for (const f of state.document.formats) {
        try {
          const plan = compile(state, this.registry, { formatId: f.id });
          formats[f.id] = { ok: true, duration: plan.duration, layers: plan.layers.length, audioClips: plan.audio.length, captions: plan.cues.length, ...(plan.notes ? { notes: plan.notes } : {}) };
        } catch (err) {
          if (!(err instanceof CompileError)) throw err;
          formats[f.id] = { ok: false, problems: err.problems };
          problems.push(...err.problems.map(p => `${f.id}: ${p}`));
        }
      }
    }
    // Compositions are agent-written pages: flag what would make renders differ or fail offline.
    const warnings = [...state.warnings, ...Object.entries(formats).flatMap(([id, f]) => (f.notes ?? []).map(n => `${id}: ${n}`))];
    for (const a of state.assets.assets.filter(x => x.kind === "composition" && x.media)) {
      const source = await doc.readText(a.media).catch(() => null);
      if (source === null) { problems.push(`composition ${a.id}: file missing`); continue; }
      for (const hazard of compositionHazards(source)) warnings.push(`composition ${a.id}: ${hazard}`);
    }
    return { ok: problems.length === 0, revision: state.revision, errors: problems, warnings, formats };
  }

  // ── rendering (serialized queue; status polled or streamed as studio:render events) ──
  renderStart({ project, format, exporter, force, actor, draft, scene, play, qaOverride, expectEngine, quality }) {
    if (quality) exporter = { ...RENDER_QUALITIES[quality], ...(exporter ?? {}) };
    const job = {
      id: randomUUID(), project, format: format ?? null, quality: quality ?? null, draft: Boolean(draft), scene: scene ?? null, play: Boolean(play), status: "queued", phase: "queued", fraction: 0,
      qaOverride: qaOverride ?? null, expectEngine: expectEngine ?? null,
      actor: actor ?? null, createdAt: new Date().toISOString(), result: null, error: null,
    };
    const controller = new AbortController();
    this.jobs.set(job.id, { job, controller });
    this.pruneJobs();
    this.queue = this.queue.then(() => this.runJob(job, controller, { exporter, force })).catch(() => {});
    return { ...job };
  }

  async runJob(job, controller, { exporter, force }) {
    if (controller.signal.aborted) return;
    job.status = "running";
    job.startedAt = new Date().toISOString();
    this.publish(job);
    try {
      const doc = await this.open(job.project);
      await this.libraryReady(doc, { actor: job.actor });
      const state = await doc.state(this.registry);
      if (state.errors.length) throw new StudioError("STUDIO_INVALID_DOCUMENT", "the document has validation errors", { problems: state.errors });
      // A final render passes the QA gate first (qa/StudioQa.renderGate): refused on a failure unless overridden, logged.
      if (!job.draft && !job.scene) job.qa = await this.renderGate(doc, state, { project: job.project, format: job.format, override: job.qaOverride, actor: job.actor, expectEngine: job.expectEngine });
      const checks = job.draft || job.scene ? {} : await qa.renderChecks(this, StudioError, doc, state, { format: job.format, override: job.qaOverride, actor: job.actor });
      // A draft starts from the draft tier's encoder settings; only what the caller names overrides them (the schema's
      // final-quality defaults must not).
      // the document's render settings (presentation.render: motion blur, ducking, master), then what this render names
      const params = this.registry.parseParams("mp4", withDocumentSettings(state, job.draft ? { ...DRAFT.exporter, ...(exporter ?? {}) } : (exporter ?? {})));
      let last = 0;
      job.result = await this.renderer.render(doc, state, {
        formatId: job.format ?? undefined, exporter: params, force, draft: job.draft, scene: job.scene ?? null, signal: controller.signal, ...checks,
        onProgress: p => {
          job.phase = p.phase;
          job.fraction = Math.round(p.fraction * 1000) / 1000;
          const now = Date.now();
          if (now - last > 500 || p.phase === "done") { last = now; this.publish(job); }
        },
      });
      job.result.path = path.join(doc.dir, job.result.file);
      job.result.revision = state.revision;
      // Done means the file is there: a job never hands out a path to a video that is not written.
      if (!(await fileReady(job.result.path))) throw new StudioError("STUDIO_RENDER_OUTPUT_MISSING", `the render finished but its file is not there: ${job.result.file}`);
      job.status = "done";
    } catch (err) {
      job.status = err.code === "CANCELLED" ? "cancelled" : "failed";
      job.error = { code: err.code || "STUDIO_RENDER_FAILED", message: err.message, ...(err.problems ? { problems: err.problems } : {}), ...(err.details ? { details: err.details } : {}) };
      if (job.status === "failed") this.log.warn("render failed", { project: job.project, error: err.message });
    }
    job.finishedAt = new Date().toISOString();
    // "Play it when it's done": the finished file opens in Media (it plays there, also in an
    // already open window), without anyone having to watch the job.
    if (job.status === "done" && job.play) job.played = await this.playResult(job.result.path);
    this.publish(job);
  }

  // ── QA gate (engine spec §10.3; qa/StudioQa.js): the report beside the preview, and the final-render gate ──
  qaStart(params) { return qa.qaStart(this, StudioError, params); }
  qaReport(params) { return qa.qaReport(this, params); }
  renderGate(doc, state, options) { return qa.renderGate(this, StudioError, doc, state, options); }

  // ── preview (Studio UI spec §5.2, phase 1): the plan a preview plays, and the bundle of files it plays from ──
  previewPlan(params) { return preview.previewPlan(this, StudioError, params); }

  async destroy() {
    await this.previewLan?.stop();
    await super.destroy?.();
  }

  /**
   * Share a document's live preview: a link with its own token (scoped to this document, read-only, expiring,
   * revocable). In this session it opens at `url`; with lan it is also served on this machine's LAN address.
   */
  async previewShare({ project, format = null, tier = "final", days, lan = false, label = null, quality = "540p" }) {
    await this.open(project); // the document must exist
    const { token, link } = await this.previewShares.create({ project, format, tier, days, lan, label, quality });
    const where = await this.previewLan.reconcile();
    return { ...link, url: `${preview.PREVIEW_ROUTE}/${token}/index.html`, lanUrl: link.lan ? lanUrl(where, token) : null,
      lanListening: Boolean(where), note: link.lan && !where ? "no LAN address on this machine; the link works in this session only" : null };
  }

  async previewLinks({ project } = {}) {
    return { links: await this.previewShares.list({ project }), lan: this.previewLan.where() };
  }

  async previewRevoke({ id }) {
    const link = await this.previewShares.revoke(id);
    if (!link) throw new StudioError("STUDIO_NOT_FOUND", `no preview link '${id}'`);
    const lan = await this.previewLan.reconcile(); // the listener stops when no LAN link is left
    return { link, lan };
  }

  /** The LAN listener's setting (off by default): on serves every live link on the LAN, not only links made for it. */
  async previewLanSet({ on, port }) {
    const settings = await this.previewShares.setLan({ on, port });
    return { settings, lan: await this.previewLan.reconcile() };
  }

  /** The live preview link of a document (compiled on demand, served by this session; no bundle). */
  async previewLive({ project, format = null, tier = "final" }) {
    if (!this.previewRoute) throw new StudioError("STUDIO_UNAVAILABLE", "this session has no preview route");
    const link = preview.issueLiveLink(this, { project, format, tier });
    const started = performance.now();
    const r = await this.previewLiveServer.planJson({ project, format, tier });
    const m = r.body;
    return {
      ok: r.status === 200, link, url: `${preview.PREVIEW_ROUTE}/${link}/index.html`,
      revision: m.revision ?? null, planKey: m.planKey ?? null, duration: m.plan?.duration ?? null,
      overlays: m.overlays ? Object.keys(m.overlays).length : 0, pending: m.pending ?? [], audio: "live", exactAudio: Boolean(m.audio?.mix),
      compileMs: m.compileMs ?? null, ms: Math.round(performance.now() - started), error: m.error ?? null,
    };
  }

  /**
   * A job (polled like a render, `studio:render` events with type "preview") that builds the preview bundle: the
   * plan, overlay pages, proxies and the master mix. The result names its folder and, in this session, its URL.
   */
  previewPrepare({ project, format, tier, scenes, from, to, exactMix = true, actor }) {
    const job = {
      id: randomUUID(), type: "preview", project, format: format ?? null, tier: tier ?? "final", status: "queued", phase: "queued", fraction: 0,
      actor: actor ?? null, createdAt: new Date().toISOString(), result: null, error: null,
    };
    const controller = new AbortController();
    this.jobs.set(job.id, { job, controller });
    this.pruneJobs();
    this.queue = this.queue.then(async () => {
      if (controller.signal.aborted) return;
      job.status = "running";
      job.startedAt = new Date().toISOString();
      this.publish(job);
      let last = 0;
      try {
        job.result = await preview.buildBundle(this, StudioError, {
          project, format, tier, scenes, from, to, exactMix, signal: controller.signal,
          onProgress: p => {
            job.phase = p.phase; job.fraction = Math.round(p.fraction * 1000) / 1000;
            const now = Date.now();
            if (now - last > 500) { last = now; this.publish(job); }
          },
        });
        if (this.previewRoute) {
          const grant = preview.issueGrant(this, job.result.dir);
          job.result.grant = grant;
          job.result.url = `${preview.PREVIEW_ROUTE}/${grant}/index.html`;
        }
        job.status = "done";
      } catch (err) {
        job.status = err.code === "CANCELLED" ? "cancelled" : "failed";
        job.error = { code: err.code || "STUDIO_PREVIEW_FAILED", message: err.message, ...(err.details ? { details: err.details } : {}) };
        if (job.status === "failed") this.log.warn("preview bundle failed", { project, error: err.message });
      }
      job.finishedAt = new Date().toISOString();
      this.publish(job);
    }).catch(() => {});
    return { ...job };
  }

  /**
   * The render benchmark (render/RenderBenchmark.js) as a job (type "benchmark", polled like a render): a fixed,
   * generated 1080p slice rendered from scratch on this machine, in a temporary folder (no document is touched). The
   * result is the render's record (timings per phase, part and overlay; encoder) with the machine and speed (film
   * seconds per wall second).
   */
  renderBenchmark({ seconds = BENCHMARK.seconds, overlays = true, encoder = "auto", actor } = {}) {
    const job = {
      id: randomUUID(), type: "benchmark", project: null, status: "queued", phase: "queued", fraction: 0,
      actor: actor ?? null, createdAt: new Date().toISOString(), result: null, error: null,
    };
    const controller = new AbortController();
    this.jobs.set(job.id, { job, controller });
    this.pruneJobs();
    this.queue = this.queue.then(async () => {
      if (controller.signal.aborted) return;
      job.status = "running";
      job.startedAt = new Date().toISOString();
      this.publish(job);
      let last = 0;
      try {
        job.result = await runBenchmark({
          renderer: this.renderer, registry: this.registry, seconds, overlays, exporter: { encoder }, signal: controller.signal,
          onProgress: p => {
            job.phase = p.phase; job.fraction = Math.round((p.fraction ?? 0) * 1000) / 1000;
            if (p.etaSeconds != null) job.etaSeconds = p.etaSeconds;
            const now = Date.now();
            if (now - last > 500) { last = now; this.publish(job); }
          },
        });
        job.status = "done";
        this.log.info("render benchmark", { seconds, overlays, speed: job.result.speed, encoder: job.result.encoder?.name, total: job.result.timings?.totalSeconds });
      } catch (err) {
        job.status = err.code === "CANCELLED" || controller.signal.aborted ? "cancelled" : "failed";
        job.error = { code: err.code || "STUDIO_BENCHMARK_FAILED", message: err.message };
        if (job.status === "failed") this.log.warn("render benchmark failed", { error: err.message });
      }
      job.finishedAt = new Date().toISOString();
      this.publish(job);
    }).catch(() => {});
    return { ...job };
  }

  /**
   * The parity check (render/ParityCheck.js) as a job (type "parity"): a finished render (latest by default) against
   * the preview player of the same document, seeked to the same frames in WebKit on a private display, and its sound
   * against the preview's mix. The report (also kept as renders/parity/<render key>.json) has status pass, fail or
   * inconclusive (a machine whose WebKit paints no video, a VM), every differing frame by time, scene and SSIM, and
   * side-by-side PNGs of them.
   */
  parityCheck({ project, render, samples = PARITY.samples, actor } = {}) {
    const job = {
      id: randomUUID(), type: "parity", project, status: "queued", phase: "queued", fraction: 0,
      actor: actor ?? null, createdAt: new Date().toISOString(), result: null, error: null,
    };
    const controller = new AbortController();
    this.jobs.set(job.id, { job, controller });
    this.pruneJobs();
    this.queue = this.queue.then(async () => {
      if (controller.signal.aborted) return;
      job.status = "running";
      job.startedAt = new Date().toISOString();
      this.publish(job);
      try {
        const doc = await this.open(project);
        const renders = await this.renderList({ project });
        const rec = render ? renders.find(r => r.key === render || r.file === render) : renders.find(r => !r.draft);
        if (!rec?.path) throw new StudioError("STUDIO_NOT_FOUND", "no finished (non-draft) render to check; render first");
        const state = await doc.state(this.registry);
        const stale = rec.revision && state.revision !== rec.revision;
        const bundle = await preview.buildBundle(this, StudioError, { project, format: rec.format?.id, tier: "final", exactMix: true, signal: controller.signal,
          onProgress: p => { job.phase = `bundle:${p.phase}`; job.fraction = Math.round(p.fraction * 0.3 * 1000) / 1000; } });
        const manifest = JSON.parse(await readFile(path.join(bundle.dir, "plan.json"), "utf8"));
        const out = path.join(doc.dir, "renders", "parity", rec.key);
        await ensureDir(out);
        const report = await checkParity({
          plan: manifest.plan, fidelity: manifest.fidelity ?? [], bundleDir: bundle.dir, mix: manifest.audio?.mix ? path.join(bundle.dir, manifest.audio.mix) : null, render: rec.path, out,
          displayFactory: this.renderer.displayFactory, ffmpeg: this.renderer.ffmpeg, python: this.renderer.python, command: (display, script, file) => this.renderer.webkitCommand(display, script, file, "parity capture"), samples, signal: controller.signal,
          onProgress: p => { job.phase = p.phase; job.fraction = Math.round((0.3 + p.fraction * 0.7) * 1000) / 1000; this.publish(job); },
        });
        if (stale) (report.notes ??= []).push(`the document changed since this render (render r${rec.revision}, now r${state.revision}): differences may be edits, not the renderer`);
        job.result = { render: rec.key, ...report };
        await writeJsonAtomic(path.join(doc.dir, "renders", "parity", `${rec.key}.json`), job.result);
        job.status = "done";
      } catch (err) {
        job.status = err.code === "CANCELLED" || controller.signal.aborted ? "cancelled" : "failed";
        job.error = { code: err.code || "STUDIO_PARITY_FAILED", message: err.message };
        if (job.status === "failed") this.log.warn("parity check failed to run", { project, error: err.message });
      }
      job.finishedAt = new Date().toISOString();
      this.publish(job);
    }).catch(() => {});
    return { ...job };
  }

  /** Open a finished render in its default app (Media), which plays it. */
  async playResult(file) {
    try {
      const registry = await this.appServer?.getService?.("DesktopAppRegistryService");
      if (typeof registry?.openFile !== "function") return { ok: false, error: "nothing can open the video here" };
      await registry.openFile(file);
      this.log.info("studio render opened to play", { file });
      return { ok: true, file };
    } catch (error) {
      this.log.warn("studio render not opened", { file, error: error?.message });
      return { ok: false, error: error?.message };
    }
  }

  /**
   * A job as a client sees it: a finished render whose file is gone (its document moved to the
   * Trash, or made again under the same id) gives no path, so nothing opens a stale or missing file.
   */
  async checkedJob(job) {
    if (job.status !== "done" || !job.result?.path || await fileReady(job.result.path)) return { ...job };
    return { ...job, result: { ...job.result, path: null, missing: true, note: "this render's file is gone (its document was moved or deleted); render again" } };
  }

  async renderStatusChecked({ job }) { return this.checkedJob(this.renderStatus({ job })); }

  async renderJobsChecked({ project } = {}) { return Promise.all(this.renderJobs({ project }).map((j) => this.checkedJob(j))); }

  renderStatus({ job }) {
    const entry = this.jobs.get(job);
    if (!entry) throw new StudioError("STUDIO_NOT_FOUND", `no job '${job}'`);
    return { ...entry.job };
  }

  renderJobs({ project } = {}) {
    return [...this.jobs.values()].map(e => ({ ...e.job })).filter(j => !project || j.project === project);
  }

  renderCancel({ job }) {
    const entry = this.jobs.get(job);
    if (!entry) throw new StudioError("STUDIO_NOT_FOUND", `no render job '${job}'`);
    if (["done", "failed", "cancelled"].includes(entry.job.status)) return { ...entry.job };
    entry.controller.abort();
    if (entry.job.status === "queued") { entry.job.status = "cancelled"; this.publish(entry.job); }
    return { ...entry.job };
  }

  // ── render caches: scene parts, audio mixes, draft proxies, overlays; plus the shared scene cache ──
  async cacheStats({ project } = {}) {
    if (project) return this.renderer.sceneCache(await this.open(project)).stats();
    const { shared } = await new SceneCache({ documentCacheDir: path.join(this.libraryRoot, ".none"), sharedDir: this.sharedSceneDir,
      sharedBytes: this.renderer.sharedSceneCacheBytes }).stats();
    return { document: null, shared };
  }

  async cacheClear({ project, kinds, shared = false } = {}) {
    if (!project && !shared) throw new StudioError("STUDIO_INVALID_INPUT", "name a project, or pass shared to clear the shared scene cache");
    const busy = [...this.jobs.values()].map(e => e.job).filter(j => ["queued", "running"].includes(j.status) && (shared || j.project === project));
    if (busy.length) throw new StudioError("STUDIO_BUSY", `a render is ${busy[0].status} (${busy[0].id}); clear the cache after it finishes or cancel it`);
    const cache = project
      ? this.renderer.sceneCache(await this.open(project))
      : new SceneCache({ documentCacheDir: path.join(this.libraryRoot, ".none"), sharedDir: this.sharedSceneDir });
    const removed = await cache.clear({ kinds: project ? kinds : [], shared });
    this.log.info("studio cache cleared", { project: project ?? null, kinds: project ? kinds ?? "all" : [], shared, files: removed.files });
    return { project: project ?? null, shared, ...removed };
  }

  /**
   * Copy a finished render into a folder of the person's (default Videos), named after the video, never over another
   * file. A job (type "save") with the copied bytes as its fraction, stopped by renderCancel.
   */
  async renderSave({ project, key, folder, actor, background = false }) {
    const doc = await this.open(project);
    const rec = (await this.renderList({ project })).find(r => (key ? r.key === key : r.path));
    if (!rec?.path) throw new StudioError("STUDIO_NOT_FOUND", key ? `no finished render '${key}' with its video` : "no finished render to save");
    const dir = path.resolve(folder ?? path.join(this.home, "Videos"));
    if (![this.home + path.sep, ...DRIVE_ROOTS].some(root => `${dir}/`.startsWith(root))) throw new StudioError("STUDIO_PATH_OUTSIDE_HOME", `save into your home folder or a connected drive: ${dir}`);
    if (!(await stat(dir).catch(() => null))?.isDirectory()) throw new StudioError("STUDIO_FILE_NOT_FOUND", `not a folder: ${dir}`);
    const title = String((await doc.read()).document.title).replace(/[\u0000-\u001f/\\:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().replace(/^\.+/, "").slice(0, 80) || project;
    return this.queuedJob({ type: "save", phase: "copy", project, file: `${title}.mp4`, bytes: rec.bytes ?? null, actor: actor ?? null },
      ({ signal, progress }) => saveCopy(rec.path, dir, `${title}.mp4`, { signal, onProgress: ({ copied, total }) => progress(total ? copied / total : 1) }),
      { queue: "importQueue", ...(background ? { waitMs: 0 } : {}) });
  }

  async renderList({ project }) {
    const doc = await this.open(project);
    const dir = path.join(doc.dir, "renders");
    const out = [];
    for (const f of (await readdir(dir).catch(() => [])).filter(n => n.endsWith(".json"))) {
      const rec = await readJsonSafe(path.join(dir, f), null);
      // A record whose video is gone is not listed with a path to open.
      if (rec?.file) {
        const file = path.join(doc.dir, rec.file);
        out.push(await fileReady(file) ? { ...rec, path: file } : { ...rec, path: null, missing: true });
      }
    }
    return out.sort((a, b) => String(b.renderedAt).localeCompare(String(a.renderedAt)));
  }

  /** PNG frames from a finished render, for review by a person or a vision-capable agent. */
  async renderFrames({ project, render, at }) {
    const doc = await this.open(project);
    const renders = await this.renderList({ project });
    const rec = render ? renders.find(r => r.key === render || r.file === render) : renders[0];
    if (!rec) throw new StudioError("STUDIO_NOT_FOUND", "no finished render; run render.start first");
    const outDir = path.join(doc.dir, "renders", "frames", rec.key);
    await ensureDir(outDir);
    // Clamped to the last real picture (FrameGrab): a time past it never returns a file ffmpeg did not write.
    try {
      const { frames, lastFrame } = await grabFrames(rec.path, at, outDir);
      return { render: rec.key, frames, lastFrame };
    } catch (err) {
      throw new StudioError("STUDIO_FRAME_FAILED", err.message);
    }
  }

  /**
   * Review a finished render the way an editor would watch it, but measured: a timestamped contact sheet for a
   * person or vision-capable agent, plus findings (black or frozen picture, silence, overlays on screen together,
   * long stretches without narration), each naming the clip on screen so the fix is clear.
   */
  /** The review contact sheet; one already made for this render is reused (a render never changes). */
  async _reviewSheet(rec, sheetPath, notes, threads) {
    if (await stat(sheetPath).then((st) => st.size > 0).catch(() => false)) return sheetPath;
    let res = await runProcess("ffmpeg", contactSheetArgs(rec.path, sheetPath, { duration: rec.duration, threads }));
    if (res.code !== 0) { // ffmpeg without drawtext: the sheet without timestamps; times follow from the grid
      res = await runProcess("ffmpeg", contactSheetArgs(rec.path, sheetPath, { duration: rec.duration, timestamps: false, threads }));
      if (res.code === 0) notes.push("the contact sheet has no timestamps (ffmpeg lacks drawtext); frame i is at i * duration / count");
    }
    if (res.code !== 0) { notes.push(`no contact sheet: ${res.stderr.trim().slice(-200)}`); return null; }
    return sheetPath;
  }

  async review({ project, render, sheet = true }) {
    const doc = await this.open(project);
    const renders = await this.renderList({ project });
    const rec = render ? renders.find(r => r.key === render || r.file === render) : renders[0];
    if (!rec) throw new StudioError("STUDIO_NOT_FOUND", "no finished render; run render.start first");
    const state = await doc.state(this.registry);
    if (state.errors.length) throw new StudioError("STUDIO_INVALID", `the document does not compile: ${state.errors.join("; ")}`);
    const plan = compile(state, this.registry, { formatId: rec.format?.id });
    const notes = [];
    if (Math.abs(plan.duration - rec.duration) > 0.05) notes.push(`the document has changed since this render (${rec.duration} s rendered, ${plan.duration} s now): findings are placed on the current timeline`);

    // One decode pass for all detectors, at low resolution and frame rate (enough to see black and stillness),
    // kept beside the render; the contact sheet decodes in parallel. Both used to run in turn on two threads,
    // which outlasted the 30 s RPC deadline for a 4-minute render (2026-12-04).
    const threads = Math.max(2, Math.floor(decodeThreads() / (sheet ? 2 : 1)) || 2);
    const sheetPath = sheet ? path.join(doc.dir, "renders", `${rec.key}.review.png`) : null;
    // A long render's first decode can outlast the 30 s RPC deadline: it runs on in the background and this
    // call answers "pending"; the next review joins it (os-cfg studio review asks again on its own).
    this._reviewWork ??= new Map();
    const work = await boundedWork({ key: `${rec.key}:${sheet ? 1 : 0}`, inflight: this._reviewWork, waitMs: this.reviewWaitMs ?? 20000,
      start: () => Promise.all([
        sheet ? this._reviewSheet(rec, sheetPath, notes, threads).catch(() => null) : null,
        measureRender({ file: rec.path, cacheFile: path.join(doc.dir, "renders", `${rec.key}.measure.txt`), run: runProcess, threads: sheet ? threads : decodeThreads() }),
      ]) });
    if (work.pending) return { render: rec.key, file: rec.path, duration: rec.duration, pending: true, notes: ["still measuring this render; ask again in a few seconds"] };
    const [sheetFile, probe] = work.value;
    if (probe.code !== 0) throw new StudioError("STUDIO_REVIEW_FAILED", `measuring ${rec.file}: ${probe.stderr.trim().slice(-300)}`);
    // Narration placed `with` a picture clip is about that clip: it should finish while the clip is on screen.
    const anchors = resolveTimeline(state, this.registry).state.presentation.tracks.filter(t => t.kind === "audio" && t.role === "narration")
      .flatMap(t => t.clips.filter(c => c.with?.clip && c.with.clip !== "previous").map(c => ({ clip: c.id, target: c.with.clip })));
    // Recorded size of each picture clip's source, to tell when a camera zoom upscales it into softness.
    const assetById = new Map(state.assets.assets.map(a => [a.id, a]));
    const sources = Object.fromEntries(plan.layers.filter(l => l.type === "media").map(l => {
      const a = assetById.get(l.assetId ?? String(l.media ?? "")) ?? state.assets.assets.find(x => x.media === l.media);
      return [l.clipId, a?.facts?.height ? { width: a.facts.width, height: a.facts.height } : null];
    }));
    // A "frozen" stretch on a take clip is looked at again in the window's region at a finer scale: typing a few
    // characters is below the whole-frame detector's threshold (StudioPolish.recheckFreezes).
    const frozen = await polish.recheckFreezes(this, doc, state, plan, parseIntervals(probe.stderr, "freeze"), { duration: rec.duration });
    notes.push(...frozen.notes);
    const media = { anchors, sources, duration: rec.duration, black: parseIntervals(probe.stderr, "black"), freeze: frozen.freeze, silence: parseIntervals(probe.stderr, "silence") };
    const { warnings, info } = reviewFindings(plan, media);
    // Framing: replay each recorded take's windows under its camera; cutting off the window being shown is a
    // mistake unless a zoom-hint asked for that close-up.
    let measuredOutputs;
    // Auto-zoom close-ups (os-cfg studio autozoom) crop the window on purpose, around the action: they are
    // reported as info, not as a framing mistake. A transition's tail/head layers are checked through their clips.
    const autoZoomed = new Set(state.presentation.tracks.flatMap(t => t.clips.filter(c => c.params?.autoZoom).map(c => c.id)));
    for (const l of plan.layers.filter(x => x.type === "media" && x.motion?.camera?.length && !x.transitionOf)) {
      const a = state.assets.assets.find(x => x.media === l.media);
      const take = a?.facts?.take;
      if (!take?.events) continue;
      let outputs = take.outputs;
      if (!outputs?.length) { // older takes: the outputs measured now (same machine assumed), as the camera planner does
        if (measuredOutputs === undefined) {
          measuredOutputs = await (await this.appServer?.getService?.("CaptureService"))?.outputs?.().catch(() => null) ?? null;
          if (measuredOutputs?.length) notes.push("some takes recorded no output geometry; framing was checked against the outputs measured now");
        }
        outputs = measuredOutputs;
      }
      if (!outputs?.length) continue;
      const src = String(take.source ?? "screen");
      const output = src.startsWith("screen:") ? outputs.find(o => o.name === src.slice(7)) ?? outputs[0] : outputs[0];
      let events;
      try { events = await this.readTakeEvents(doc, take, { types: ["windows", "window", "director"] }); } catch { continue; }
      for (const c of croppedWindows({ events, clipIn: l.in ?? 0, duration: l.duration, output, camera: l.motion.camera })) {
        (autoZoomed.has(l.clipId) ? info : warnings).push({ kind: "cropped", at: Math.round((l.at + c.from) * 100) / 100, until: Math.round((l.at + c.to) * 100) / 100, clip: l.clipId,
          message: autoZoomed.has(l.clipId) ? `auto-zoom close-up shows ${Math.round((1 - c.cut) * 100)}% of "${c.window}" (${c.side} cut) during clip ${l.clipId}` : `the camera cuts off ${Math.round(c.cut * 100)}% of "${c.window}" (${c.side}) during clip ${l.clipId}; frame the whole window (contain, less zoom) or mark a zoom-hint for a deliberate close-up` });
      }
    }
    warnings.sort((x, y) => (x.at ?? Infinity) - (y.at ?? Infinity));
    for (const w of rec.warnings ?? []) warnings.push({ kind: "render", at: null, until: null, clip: null, message: String(w?.message ?? w) });

    return { render: rec.key, file: rec.path, duration: rec.duration, loudness: rec.loudness ?? null, sheet: sheetFile, ok: warnings.length === 0, warnings, info, notes };
  }

  // ── AI generation through the central AI service (spec §9) ──
  async narrationDefaults() {
    try {
      const osConfig = await this.appServer?.getService?.("OSConfigurationService");
      const settings = await osConfig?.getSettings?.("studio");
      const n = settings?.narration;
      return n && typeof n === "object" ? n : {};
    } catch (err) {
      this.log?.warn?.("Studio: could not read narration defaults from settings", { error: err?.message });
      return {};
    }
  }

  /**
   * Speech synthesis with a bounded wait on rate limits: a 429 / RESOURCE_EXHAUSTED answer that names a retry
   * delay is retried (up to twice, at most 70 s each) instead of failing a batch of lines.
   */
  /** Transcribe generated speech and compare it with its script; {ok: null, error} when no recognizer is available. */
  async verifySpeech(ai, file, script, written = null) {
    if (!ai?.transcribeAudio) return { ok: null, error: "no speech-to-text service" };
    const tmp = await mkdtemp(path.join(os.tmpdir(), "studio-stt-"));
    try {
      const small = path.join(tmp, "check.mp3"); // recognizers take compressed audio; 16 kHz mono is plenty for words
      const enc = await runProcess("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", file, "-ac", "1", "-ar", "16000", "-b:a", "32k", small]);
      if (enc.code !== 0) return { ok: null, error: `could not prepare audio: ${enc.stderr.trim().slice(-200)}` };
      const res = await ai.transcribeAudio({ audioBase64: (await readFile(small)).toString("base64"), mimeType: "audio/mpeg", filename: "narration.mp3" });
      const heard = typeof res === "string" ? res : res?.text;
      if (typeof heard !== "string") return { ok: null, error: "the recognizer returned no text" };
      // Recognizers write what they hear ("os dot appmage dot online" -> "os.appmage.online"): the written form counts.
      const spoken = compareTranscript(script, heard);
      const result = !spoken.ok && written ? [compareTranscript(written, heard)].find(r => r.ok) ?? spoken : spoken;
      return { ...result, model: res?.model ?? null };
    } catch (err) {
      this.log?.warn?.("Studio: narration check failed", { error: err?.message });
      return { ok: null, error: err?.message ?? String(err) };
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  async synthesizeWithRetry(ai, request, { attempts = 3, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
    for (let attempt = 1; ; attempt++) {
      try {
        return await ai.synthesizeAvatarSpeech(request);
      } catch (err) {
        const message = String(err?.message ?? err);
        const limited = /\b429\b|RESOURCE_EXHAUSTED|rate.?limit/i.test(message);
        if (!limited || attempt >= attempts) throw err;
        const delay = Number(/retry in ([\d.]+)s/i.exec(message)?.[1] ?? /"retryDelay":\s*"(\d+)s"/.exec(message)?.[1] ?? 20);
        this.log?.info?.("Studio: speech synthesis rate-limited; waiting", { seconds: Math.min(70, delay + 1), attempt });
        await sleep(Math.min(70, delay + 1) * 1000);
      }
    }
  }

  async generateNarration({ project, id, text, beat, voice, style, provider, model, tighten = true, maxPause = 0.32, verify = true, caption, actor }) {
    // Defaults from Settings (section "studio": { narration: { provider, model, voice, style } }),
    // set by `os-cfg accounts provision`; explicit arguments always win.
    const defaults = await this.narrationDefaults();
    provider ??= defaults.provider; model ??= defaults.model; voice ??= defaults.voice; style ??= defaults.style;
    const doc = await this.open(project);
    const state = await doc.read();
    let narration = text;
    if (!narration && beat) narration = state.structure.scenes.flatMap(s => s.beats).find(b => b.id === beat)?.narration;
    if (!narration) throw new StudioError("STUDIO_INVALID_INPUT", "give text, or a beat that has narration");
    const ai = await this.appServer?.getService?.("AIAgentService");
    if (!ai?.synthesizeAvatarSpeech) throw new StudioError("STUDIO_AI_UNAVAILABLE", "the central AI service is not available in this session");
    let speech;
    try {
      speech = await this.synthesizeWithRetry(ai, { text: narration, voiceOverride: voice, ...(style ? { style } : {}), ...(provider ? { provider } : {}), ...(model ? { model } : {}) });
    } catch (err) {
      throw new StudioError("STUDIO_AI_FAILED", `speech synthesis failed: ${err.message}`);
    }
    if (!speech?.audioBase64) throw new StudioError("STUDIO_AI_FAILED", "the AI service returned no audio");
    const ext = /wav/.test(speech.mimeType || "") ? ".wav" : /ogg|opus/.test(speech.mimeType || "") ? ".ogg" : ".mp3";
    const tmp = await mkdtemp(path.join(os.tmpdir(), "studio-tts-"));
    try {
      const raw = path.join(tmp, `narration-raw${ext}`);
      await writeFile(raw, Buffer.from(speech.audioBase64, "base64"));
      // Generated voices leave long breaths between phrases; trailer pacing needs them short. The measured
      // phrases also time the captions (estimated words), so cues break where the speaker pauses.
      let file = raw;
      let speechFacts = {};
      if (tighten) {
        file = path.join(tmp, "narration.wav");
        const t = await tightenSpeech(raw, file, { maxPause });
        speechFacts = { phrases: t.phrases, words: estimateWords(narration, t.phrases), wordsEstimated: true, untightenedDuration: t.before, maxPause };
      }
      const probed = await probeMedia(file);
      const assetId = id ?? `vo-${beat ?? randomUUID().slice(0, 8)}`;
      // Listen back: a generated voice can add words (a style direction read aloud) or skip some.
      const check = verify ? await this.verifySpeech(ai, file, narration, caption) : null;
      const verifyFacts = check ? { verified: check } : {};
      const result = await doc.importMedia(file, {
        id: assetId, kind: "audio", facts: { ...probed.facts, text: narration, ...(caption ? { captionText: caption } : {}), ...speechFacts, ...verifyFacts }, actor, registry: this.registry,
        license: { id: "generated", attribution: null, source: "central AI service (tts)" },
        derivation: {
          generator: "ai.tts", capability: "tts", provider: speech.provider ?? undefined, model: speech.model ?? undefined,
          inputs: { text: narration, voice: speech.voice ?? voice ?? null, ...(style ? { style } : {}), ...(beat ? { beat } : {}), ...(tighten ? { tighten: { maxPause } } : {}) }, dependsOn: [],
        },
      });
      const warnings = [];
      if (check?.ok === false) warnings.push(`the voice does not say the script: ${check.extra.length ? `extra "${check.extra.join(" ")}"` : ""}${check.extra.length && check.missing.length ? ", " : ""}${check.missing.length ? `missing "${check.missing.join(" ")}"` : ""}. Heard: "${check.heard}". Regenerate (another style or voice) before using it.`);
      if (check?.ok === null) warnings.push(`not verified: ${check.error}`);
      return warnings.length ? { ...result, warnings } : result;
    } catch (err) {
      throw this.mapError(err);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  /**
   * Generated music or a sound effect through the central AI service (Lyria today), added
   * as a derived asset with its prompt and model recorded. Sound effects arrive as long
   * clips and are trimmed to the sound (and to `durationSeconds` when given).
   */
  /**
   * Starts generation as a background job (status/cancel like renders) and returns it at
   * once: a full song can take longer than the RPC deadline. Not queued behind renders.
   */
  generateStart(params) {
    const kind = params.kind === "sfx" ? "sfx" : "music";
    const job = {
      id: randomUUID(), type: `generate-${kind}`, project: params.project, status: "running", phase: "generating", fraction: 0,
      actor: params.actor ?? null, createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), result: null, error: null,
    };
    const controller = new AbortController();
    this.jobs.set(job.id, { job, controller });
    this.pruneJobs();
    this.publish(job);
    (async () => {
      try {
        job.result = await this.generateAudio({ ...params, kind, signal: controller.signal });
        job.warnings = generationWarnings(params, job.result);
        job.status = "done"; job.phase = "done"; job.fraction = 1;
      } catch (err) {
        job.status = controller.signal.aborted ? "cancelled" : "failed";
        job.error = { code: err.code || "STUDIO_AI_FAILED", message: err.message };
        if (job.status === "failed") this.log.warn("generation failed", { project: job.project, kind, error: err.message });
      }
      job.finishedAt = new Date().toISOString();
      this.publish(job);
    })();
    return { ...job };
  }

  async generateAudio({ project, kind = "music", id, prompt, durationSeconds, instrumental, lyrics, structure, format, provider, model, trim, actor, signal }) {
    if (!prompt || !String(prompt).trim()) throw new StudioError("STUDIO_INVALID_INPUT", "give a prompt describing the music or sound");
    const doc = await this.open(project);
    const ai = await this.appServer?.getService?.("AIAgentService");
    const method = kind === "sfx" ? "generateSoundEffect" : "generateMusic";
    if (typeof ai?.[method] !== "function") throw new StudioError("STUDIO_AI_UNAVAILABLE", "the central AI service is not available in this session");
    const options = kind === "sfx"
      ? { prompt, durationSeconds, format, provider, model }
      : { prompt, durationSeconds, instrumental, lyrics, structure, format, provider, model };
    let result;
    try {
      result = await ai[method]({ ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)), ...(signal ? { signal } : {}) });
    } catch (err) {
      throw new StudioError("STUDIO_AI_FAILED", `${kind} generation failed: ${err.message}`);
    }
    if (!result?.audioBase64) throw new StudioError("STUDIO_AI_FAILED", "the AI service returned no audio");
    const ext = /wav/.test(result.mimeType || "") ? ".wav" : /ogg|opus/.test(result.mimeType || "") ? ".ogg" : ".mp3";
    const tmp = await mkdtemp(path.join(os.tmpdir(), "studio-gen-"));
    try {
      let file = path.join(tmp, `${kind}${ext}`);
      await writeFile(file, Buffer.from(result.audioBase64, "base64"));
      // Trim sound effects only when the provider ignored the length (Lyria's fixed 30 s
      // clips). A provider that honors the length (ElevenLabs) keeps its decay tail.
      const rawDuration = trim === undefined && kind === "sfx" ? (await probeMedia(file)).facts?.duration : null;
      const shouldTrim = trim ?? shouldTrimSfx(kind, durationSeconds, rawDuration);
      if (shouldTrim) file = await trimSilence(file, path.join(tmp, `${kind}-trimmed.wav`), { maxSeconds: kind === "sfx" ? durationSeconds ?? null : null, signal });
      // Generated music arrives mastered to 0 dBFS with impulsive clicks; give it headroom, de-click it and limit it.
      const cleaned = kind === "music";
      if (cleaned) file = await sound.cleanMusicFile(file, path.join(tmp, "music-clean.flac"), { signal });
      const probed = await probeMedia(file);
      const assetId = id ?? `${kind}-${randomUUID().slice(0, 8)}`;
      const capability = kind === "sfx" ? "sound-effects" : "music";
      return await doc.importMedia(file, {
        id: assetId, kind: "audio", facts: { ...probed.facts, ...(result.text ? { text: result.text } : {}) }, actor, registry: this.registry,
        license: { id: "generated", attribution: null, source: `central AI service (${capability})` },
        derivation: {
          generator: `ai.${capability}`, capability, provider: result.provenance?.provider ?? undefined, model: result.provenance?.model ?? undefined,
          inputs: Object.fromEntries(Object.entries({ ...options, provider: undefined, model: undefined, trimmed: shouldTrim || undefined, cleaned: cleaned || undefined }).filter(([, v]) => v !== undefined)),
          dependsOn: [],
        },
      });
    } catch (err) {
      throw this.mapError(err);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  // ── capture (takes through the OS CaptureService; spec §6) ──
  async captureService() {
    const capture = await this.appServer?.getService?.("CaptureService");
    if (typeof capture?.startTake !== "function") throw new StudioError("STUDIO_CAPTURE_UNAVAILABLE", "the capture service is not available in this session");
    return capture;
  }

  /** Starts a take recorded into `<document>/takes/<id>/`. Stop it with captureStop, which adds it as an asset. */
  async captureStart({ project, id, label, video, audio, cursor, fps, maxSeconds, actor, replace = false, pipeline }) {
    const doc = await this.open(project);
    const takeId = id ?? `take-${randomUUID().slice(0, 8)}`;
    if (!ID_RE.test(takeId)) throw new StudioError("STUDIO_INVALID_INPUT", "take ids use lowercase letters, digits and dashes");
    const state = await doc.state(this.registry);
    const existing = state.assets?.assets?.some(a => a.id === takeId);
    if (existing && !replace) throw new StudioError("STUDIO_INVALID_INPUT", `the document already has an asset '${takeId}' (reshoot it with replace)`);
    // A reshoot keeps the asset id, so every clip using the take picks up the new recording. The old take folder
    // is set aside until the new one starts, and put back if it cannot.
    const takeDir = path.join(doc.dir, "takes", takeId), previous = `${takeDir}.previous`;
    let setAside = false;
    if (existing) {
      await rm(previous, { recursive: true, force: true });
      try { await rename(takeDir, previous); setAside = true; } catch (err) { if (err.code !== "ENOENT") throw err; }
    }
    const capture = await this.captureService();
    try {
      const take = await capture.startTake({ dir: takeDir, id: takeId, label, video, audio, cursor, fps, maxSeconds, ...(pipeline ? { pipeline } : {}) });
      this.capturing = { project, take: takeId, actor: actor ?? null, previous: setAside ? previous : null };
      return take;
    } catch (err) {
      if (setAside) { await rm(takeDir, { recursive: true, force: true }); await rename(previous, takeDir).catch(() => null); }
      throw new StudioError(err.code ? `STUDIO_${String(err.code).replace(/^STUDIO_/, "")}` : "STUDIO_CAPTURE_FAILED", err.message);
    }
  }

  async captureMark({ kind, label, data }) {
    const capture = await this.captureService();
    try { return capture.mark({ kind, label, data }); } catch (err) { throw new StudioError(`STUDIO_${err.code || "CAPTURE_FAILED"}`, err.message); }
  }

  async captureStatus() {
    // The last stop job too: a take is finished (in its document) only when that job is done.
    return { ...(await this.captureService()).status(), project: this.capturing?.project ?? null, stopJob: this.finalizing ? { ...this.finalizing } : null };
  }

  /**
   * Stops the take as a job (status/cancel like renders: renderStatus, studio:render events) and returns it at once:
   * rewriting a long take to its constant frame rate and importing it outlasts the private-RPC deadline (30 s), so a
   * stop that waited reported a timeout while the take still landed a minute later (showcase, 2026-12-09). The
   * finished job's result is `{ take, asset }`. A second stop while one is finishing returns the same job.
   */
  async captureStop() {
    const capture = await this.captureService();
    if (this.finalizing && ["queued", "running"].includes(this.finalizing.status)) return { ...this.finalizing };
    const status = capture.status?.() ?? {};
    if (status.state && !["starting", "recording"].includes(status.state)) {
      throw new StudioError("STUDIO_CAPTURE_NOT_RECORDING", "no take is recording");
    }
    const job = {
      id: randomUUID(), type: "capture-stop", project: this.capturing?.project ?? null, take: this.capturing?.take ?? status.take ?? null,
      status: "running", phase: "finalizing", fraction: 0, actor: this.capturing?.actor ?? null,
      createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), result: null, error: null,
    };
    const owner = this.capturing;
    this.jobs.set(job.id, { job, controller: new AbortController() });
    this.pruneJobs();
    this.finalizing = job;
    this.publish(job);
    (async () => {
      try {
        job.result = await this.finishTake(owner);
        job.warnings = job.result.take?.warnings ?? [];
        job.status = "done"; job.phase = "done"; job.fraction = 1;
      } catch (err) {
        job.status = "failed";
        job.error = { code: err.code || "STUDIO_CAPTURE_FAILED", message: err.message };
        this.log?.warn?.("capture stop failed", { take: job.take, error: err.message });
      }
      job.finishedAt = new Date().toISOString();
      this.publish(job);
    })();
    return { ...job };
  }

  /**
   * Stops the recorder and imports the take: the video becomes asset `<take>` (kind video) with the event log, clock
   * and director marks referenced in its facts; the raw copy in takes/ is removed after import. Run by captureStop's job.
   */
  async finishTake(owner = this.capturing) {
    const capture = await this.captureService();
    const release = () => { if (this.capturing === owner) this.capturing = null; };
    let stopped;
    try { stopped = await capture.stopTake(); } catch (err) {
      release();
      // A failed stop keeps what was recorded: the recorder's file is crash-safe up to its last second. A failed
      // reshoot puts the old take back and keeps the new one beside it as takes/<take>.failed-<time>; it was deleted,
      // and a 4-minute voice take that "keeps what was written" was gone (2026-12-10 default, showcase b2).
      let kept = null;
      const doc = owner ? await this.open(owner.project).catch(() => null) : null;
      const takeDir = doc ? path.join(doc.dir, "takes", owner.take) : null;
      if (takeDir && owner?.previous) {
        const aside = `${takeDir}.failed-${new Date().toISOString().replace(/[:.]/g, "-")}`;
        kept = await rename(takeDir, aside).then(() => aside, () => null);
        if (!kept) await rm(takeDir, { recursive: true, force: true });
        await rename(owner.previous, takeDir).catch(() => null);
      } else if (takeDir) {
        kept = takeDir;
      }
      const file = kept ? path.join(kept, "video.mp4") : null;
      const has = file ? await stat(file).then(info => info.size > 0, () => false) : false;
      const where = has ? ` What was recorded is kept in ${path.relative(doc.dir, file)}.` : "";
      throw new StudioError(`STUDIO_${err.code || "CAPTURE_FAILED"}`, `${err.message}${where}`, has ? { kept: file } : undefined);
    }
    release();
    if (!owner) return { take: stopped, asset: null };
    const doc = await this.open(owner.project);
    const manifest = JSON.parse(await readFile(stopped.manifest, "utf8"));
    const rel = path.relative(doc.dir, stopped.dir);
    const probed = await probeMedia(stopped.video);
    const asset = await doc.importMedia(stopped.video, {
      // A sound-only take (video "none": a voice or desktop-sound recording) is an audio asset.
      id: owner.take, kind: manifest.video?.source === "none" ? "audio" : "video", actor: owner.actor ?? "unknown", registry: this.registry,
      license: { id: "own-capture", attribution: null, source: "AppMageOS capture" },
      facts: { ...probed.facts, sourceName: `${owner.take}.mp4`, take: await (async () => {
        const take = { dir: rel, events: path.join(rel, "events.jsonl"), manifest: path.join(rel, "take.json"), clock: manifest.clock, eventCount: manifest.events.count, marks: manifest.events.marks, label: manifest.label, encoder: manifest.video.encoder };
        return { ...take, ...(await this.takeIndex(doc, take, { media: probed.facts?.hasAudio ? stopped.video : null })), ...(manifest.quality ? { quality: manifest.quality } : {}) };
      })() },
    });
    await rm(stopped.video, { force: true });
    if (owner.previous) await rm(owner.previous, { recursive: true, force: true });
    return { take: { ...stopped, video: path.join(doc.dir, asset.media) }, asset };
  }

  /**
   * The index a document keeps for a take: its director marks on the video clock (so clips can cut at a mark)
   * and the output geometry the take recorded (so the camera can map window positions onto the video).
   */
  async takeIndex(doc, take, { media = null } = {}) {
    const base = Number(take.clock?.baseTimeMonotonicNs);
    const markList = [];
    const lines = (await readFile(path.join(doc.dir, take.events), "utf8")).split("\n").filter(Boolean);
    for (const line of lines) {
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e.type !== "director" || !(Number.isFinite(base) && base > 0)) continue;
      markList.push({ kind: e.kind, label: e.label ?? "", v: Math.round((e.t * 1e6 - base) / 1e6) / 1e3, ...(e.data !== undefined ? { data: e.data } : {}) });
    }
    let manifest = {};
    try { manifest = JSON.parse(await readFile(path.join(doc.dir, take.manifest), "utf8")); } catch { /* indexed from events alone */ }
    // Lines spoken during the take: find when each was actually heard in the recorded audio (captions follow that).
    // A failed measurement fails the index (nothing is written): an index without heard times would let captions
    // fall back to request times, early against the voice (2026-12-10: three timed-out runs left takes unmeasured).
    let aligned = markList, heard = false;
    if (media && markList.some(m => CAPTIONED_MARKS.includes(m.kind))) {
      // the person's lines first, then the Assistant's replies after them (alignReplies)
      try { const { segments } = await speechSegments(media, { thresholdDb: -38, minPause: 0.3 }); aligned = alignReplies(alignSays(markList, segments), segments); heard = true; }
      catch (err) { throw new StudioError("STUDIO_CAPTURE_INDEX_FAILED", `could not measure when the spoken lines are heard in ${take.dir}: ${err?.message}`); }
    }
    return { markList: aligned, ...(heard ? { heard: true } : {}), source: manifest.video?.source ?? "screen", ...(manifest.outputs ? { outputs: manifest.outputs } : {}) };
  }

  /**
   * Adds the mark and output index of the takes in a document that lack one, as one patch. A take's events never
   * change after it is recorded, so a take already indexed (marks, and heard times when it has spoken lines) is kept:
   * re-measuring every take's audio made indexing a test laptop's film document outlast the RPC deadline (2026-12-11, three
   * accepts failed). `asset` indexes that take only; `all` re-indexes every take (after a change to how marks are read).
   */
  async captureIndex({ project, actor, asset = null, all = false }) {
    const doc = await this.open(project);
    const state = await doc.state(this.registry);
    const ops = [];
    const takes = [];
    let kept = 0;
    for (const [i, a] of (state.assets?.assets ?? []).entries()) {
      if (!a.facts?.take?.events) continue;
      if (asset && a.id !== asset) continue;
      if (!all && !asset && takeIndexed(a.facts.take)) { kept++; continue; }
      const index = await this.takeIndex(doc, a.facts.take, { media: a.facts.hasAudio && a.media ? path.join(doc.dir, a.media) : null });
      ops.push({ op: "replace", path: `/assets/assets/${i}/facts/take`, value: { ...a.facts.take, ...index } });
      takes.push({ asset: a.id, marks: index.markList.map(m => `${m.label}@${m.v}`), outputs: Boolean(index.outputs) });
    }
    if (asset && !ops.length) throw new StudioError("STUDIO_NOT_FOUND", `asset '${asset}' is not a capture take`);
    if (!ops.length) return { takes: [], kept, revision: state.revision };
    const r = await doc.patch(ops, { actor: actor ?? "unknown", registry: this.registry, note: "index take marks" });
    return { takes, kept, revision: r.revision };
  }

  /**
   * Reads a take's event log with every event's time on the video (`v`, seconds). `types` filters
   * (pointer, button, scroll, key, window, windows, director, sync).
   */
  async captureEvents({ project, asset, types, limit = 5000 }) {
    const doc = await this.open(project);
    const state = await doc.state(this.registry);
    const a = state.assets?.assets?.find(x => x.id === asset);
    if (!a?.facts?.take?.events) throw new StudioError("STUDIO_NOT_FOUND", `asset '${asset}' is not a capture take`);
    const out = await this.readTakeEvents(doc, a.facts.take, { types, limit });
    return { asset, count: out.length, truncated: out.length >= limit, events: out };
  }

  /** A take's events with each one's time on the video (`v`, seconds). */
  async readTakeEvents(doc, take, { types, limit = Infinity } = {}) {
    const base = Number(take.clock?.baseTimeMonotonicNs);
    const lines = (await readFile(path.join(doc.dir, take.events), "utf8")).split("\n").filter(Boolean);
    const out = [];
    for (const line of lines) {
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (types?.length && !types.includes(e.type)) continue;
      out.push({ ...e, v: Number.isFinite(base) && base > 0 ? Math.round((e.t * 1e6 - base) / 1e6) / 1e3 : null });
      if (out.length >= limit) break;
    }
    return out;
  }

  /**
   * Proposes camera keys for a clip of a take from what the take recorded: the followed window (by title or app
   * id; part of it with `within`), its moves and resizes, and zoom-hint marks. Returns the keys and the shots
   * with the reason for each; `apply` writes them to the clip (one patch, in history). Nothing is guessed: a take
   * without output geometry uses the session's current outputs and says so.
   */
  async cameraPlan({ project, clip: clipId, match, within, fit, padding, maxZoom, maxCrop, establish, transition, format, apply = false, actor }) {
    const doc = await this.open(project);
    const state = await doc.state(this.registry);
    const { state: resolved, problems: timelineProblems } = resolveTimeline(state, this.registry);
    let found = null;
    resolved.presentation.tracks.forEach((track, ti) => track.clips.forEach((c, ci) => { if (c.id === clipId) found = { track, ti, ci, clip: c }; }));
    if (!found) throw new StudioError("STUDIO_NOT_FOUND", `no clip '${clipId}'`);
    if (found.track.kind !== "video") throw new StudioError("STUDIO_INVALID_INPUT", `clip '${clipId}' is not on a video track`);
    const asset = state.assets.assets.find(a => `asset:${a.id}` === found.clip.asset);
    const take = asset?.facts?.take;
    if (!take?.events) throw new StudioError("STUDIO_INVALID_INPUT", `clip '${clipId}' does not use a capture take (asset ${found.clip.asset})`);
    const notes = [...timelineProblems.filter(p => p.startsWith(`clip ${clipId}:`))];
    let outputs = take.outputs;
    if (!outputs?.length) {
      const capture = await this.appServer?.getService?.("CaptureService");
      outputs = await capture?.outputs?.();
      if (!outputs?.length) throw new StudioError("STUDIO_INVALID_INPUT", "the take recorded no output geometry and the current outputs are unavailable");
      notes.push("this take recorded no output geometry; using the outputs measured now (same machine assumed)");
    }
    const source = String(take.source ?? "screen");
    const output = source.startsWith("screen:") ? outputs.find(o => o.name === source.slice(7)) ?? outputs[0] : outputs[0];
    if (outputs.length > 1 && !source.startsWith("screen:")) notes.push(`several outputs; framing against ${output.name}`);
    const duration = clipDuration(found.clip, asset, this.registry, notes);
    const events = await this.readTakeEvents(doc, take, { types: ["windows", "window", "director", "key", "pointer", "button"] });
    const plan = planCamera({ events, clipIn: found.clip.in ?? 0, duration, output, match, within, fit, padding, maxZoom, maxCrop, establish, transition });
    // Close-ups over typing (and zoom-hint close-ups) keep the text in frame as it runs on (StudioPolish.followTyping).
    const followed = await polish.followTyping(doc, { asset, output, events, clipIn: found.clip.in ?? 0, duration, keys: plan.keys,
      spans: polish.followSpans({ events, clipIn: found.clip.in ?? 0, duration, output }) });
    plan.keys = followed.keys;
    const result = { clip: clipId, take: asset.id, output: { name: output.name, width: output.width, height: output.height }, keys: plan.keys, shots: plan.shots,
      ...(followed.follows.length ? { follows: followed.follows } : {}), problems: [...notes, ...plan.problems, ...followed.problems] };
    if (!apply || !plan.keys.length) return { ...result, applied: false };
    const target = format
      ? { path: `/presentation/overrides/${format}/clips/${clipId}/camera`, note: `camera for ${clipId} (${format})` }
      : { path: `/presentation/tracks/${found.ti}/clips/${found.ci}/camera`, note: `camera for ${clipId}` };
    const ops = format ? overridePathOps(state.presentation.overrides, format, clipId, plan.keys) : [{ op: "add", path: target.path, value: plan.keys }];
    const r = await doc.patch(ops, { actor: actor ?? "unknown", registry: this.registry, note: target.note });
    return { ...result, applied: true, revision: r.revision };
  }

  /** A clip on a backdrop, in a device frame, tilted (StudioStage.stage): propose, `apply` or `remove`. */
  async stage(params) {
    try { return await stageOp.stage(this, StudioError, params); } catch (err) { throw this.mapError(err); }
  }

  /** The synthetic cursor of a take clip (StudioPolish.cursorTrack): propose, `apply` or `remove`. */
  async cursorTrack(params) {
    try { return await polish.cursorTrack(this, StudioError, params); } catch (err) { throw this.mapError(err); }
  }

  /** Click and typing auto-zoom camera keys for a take clip, with motion blur (StudioPolish.autoZoom). */
  async autoZoom(params) {
    try { return await polish.autoZoom(this, StudioError, params); } catch (err) { throw this.mapError(err); }
  }

  // ── presentation layer: brand kit, caption styles, transitions, speed ramps (StudioPresentation) ──
  brandKits() { return presentation.brandKits(this); }

  async captionsPreview(params) {
    try { return await presentation.captionsPreview(this, StudioError, params); } catch (err) { throw this.mapError(err); }
  }

  async captionsStyle(params) {
    try { return await presentation.captionsStyle(this, StudioError, params); } catch (err) { throw this.mapError(err); }
  }

  // ── track regions: one set of commands for every track kind (StudioRegions, engine/Regions.js) ──
  async regionList(params) { try { return await regions.regionList(this, StudioError, params); } catch (err) { throw this.mapError(err); } }
  async regionAdd(params) { try { return await regions.regionAdd(this, StudioError, params); } catch (err) { throw this.mapError(err); } }
  async regionChange(params) { try { return await regions.regionChange(this, StudioError, params); } catch (err) { throw this.mapError(err); } }
  async regionRemove(params) { try { return await regions.regionRemove(this, StudioError, params); } catch (err) { throw this.mapError(err); } }
  async regionMigrate(params) { try { return await regions.regionMigrate(this, StudioError, params); } catch (err) { throw this.mapError(err); } }
  async captionsSet(params) { try { return await regions.captionsSet(this, StudioError, params); } catch (err) { throw this.mapError(err); } }

  async transitionSet(params) {
    try { return await presentation.transitionSet(this, StudioError, params); } catch (err) { throw this.mapError(err); }
  }

  /**
   * A Studio operation that waits its turn behind renders, as a job in the session's job list (`studio jobs`,
   * `studio status <job>`, `studio cancel <job>`). The call answers with the result when the work finishes within
   * `waitMs`, which stays under the 30 s private-app request deadline; otherwise it answers `{pending: true, job}` and
   * the work finishes in the job, where its outcome (a refusal included) is kept. So a slow call never times out
   * with its write still to land behind the caller's back (s09d dry run on a test laptop, 2026-12-11: two music beds
   * timed out at 30 s, then applied late), and a pending job can still be cancelled before it starts.
   * `waitMs: 0` returns `{job}` at once (a caller that follows the job itself).
   * `queue`: the line it waits in; "queue" is the renders' (work that needs the CPU), "importQueue" copies files.
   * work({signal, progress}): progress(fraction) is published at most twice a second.
   */
  async queuedJob(meta, work, { waitMs = this.jobWaitMs ?? QUEUED_JOB_WAIT_MS, queue = "queue" } = {}) {
    const job = {
      id: randomUUID(), project: null, ...meta, status: "queued", phase: "queued", fraction: 0,
      createdAt: new Date().toISOString(), startedAt: null, result: null, error: null,
    };
    const controller = new AbortController();
    this.jobs.set(job.id, { job, controller });
    this.pruneJobs();
    this.publish(job);
    let published = 0;
    const progress = (fraction) => {
      job.fraction = Math.round(Math.min(1, Math.max(0, fraction)) * 1000) / 1000;
      if (Date.now() - published > 500) { published = Date.now(); this.publish(job); }
    };
    const run = (this[queue] ?? Promise.resolve()).then(async () => {
      try {
        if (controller.signal.aborted) throw new StudioError("STUDIO_CANCELLED", `job '${job.id}' was cancelled before it started; nothing was changed`);
        job.status = "running"; job.phase = meta.phase ?? "running"; job.startedAt = new Date().toISOString();
        this.publish(job);
        const result = await work({ signal: controller.signal, progress });
        job.result = result; job.status = "done"; job.phase = "done"; job.fraction = 1;
        if (result?.warnings) job.warnings = result.warnings;
        return result;
      } catch (err) {
        const mapped = this.mapError(err);
        job.status = controller.signal.aborted ? "cancelled" : "failed";
        job.error = { code: mapped.code || "STUDIO_FAILED", message: mapped.message, ...(mapped.problems ? { problems: mapped.problems } : {}) };
        this.log?.warn?.(`${job.type} failed`, { project: job.project, error: mapped.message, problems: mapped.problems });
        throw mapped;
      } finally {
        job.finishedAt = new Date().toISOString();
        this.publish(job);
      }
    });
    this[queue] = run.catch(() => {});
    if (waitMs <= 0) { run.catch(() => {}); return { job: { ...job } }; }
    let timer;
    const first = await Promise.race([run.then((value) => ({ value }), (error) => ({ error })), new Promise((resolve) => { timer = setTimeout(() => resolve(null), waitMs); })]);
    clearTimeout(timer);
    if (!first) {
      run.catch(() => {});
      return { pending: true, job: { ...job }, note: `still ${job.status === "queued" ? "waiting behind other Studio work" : "running"}: follow it with studio status ${job.id}; its result (or why it failed) is kept there. Don't call it again.` };
    }
    if (first.error) throw first.error;
    return first.value;
  }

  /** Writes a re-encoded copy of a take; serialized behind renders so it never competes with one for the CPU. */
  speedRamp(params = {}) {
    // An encode can outlive the 30 s private-app request deadline, and its outcome, a refusal included, must not be
    // lost with the timed-out call (s09d c-ask on a test laptop, 2026-12-11). `background: true` returns the job at once;
    // the caller follows it with `os-cfg studio status <job>`.
    const { background = false, ...rest } = params;
    return this.queuedJob({ type: "speed-ramp", phase: "encode", project: rest.project ?? null, asset: rest.id ?? `${rest.asset}-ramped`, clip: rest.clip ?? null, actor: rest.actor ?? null },
      () => presentation.speedRamp(this, StudioError, rest), background ? { waitMs: 0 } : {});
  }

  // ── sound design: library, music bed, sound effects, voice chain, listen-check (StudioSound) ──
  async soundLibrary() {
    try { return await sound.soundLibrary(this); } catch (err) { throw this.mapError(err); }
  }

  /** Synthesising or measuring a bed runs behind renders, so it never competes with one for the CPU: a job (queuedJob). */
  soundMusic(params) {
    return this.queuedJob({ type: "sound-music", phase: "music", project: params?.project ?? null, actor: params?.actor ?? null },
      () => sound.soundMusic(this, StudioError, params));
  }

  async soundSfx(params) {
    try { return await sound.soundSfx(this, StudioError, params); } catch (err) { throw this.mapError(err); }
  }

  async soundVoice(params) {
    try { return await sound.soundVoice(this, StudioError, params); } catch (err) { throw this.mapError(err); }
  }

  async soundCheck(params) {
    try { return await sound.soundCheck(this, StudioError, params); } catch (err) { throw this.mapError(err); }
  }

  // ── helpers ──
  /** Moves whenever a document is written or a render finishes (searches rebuild on it). */
  get libraryChanges() { return StudioDocument.changes + (this.finishedRenders || 0); }

  publish(job) {
    if (["done", "failed", "cancelled"].includes(job.status)) this.finishedRenders = (this.finishedRenders || 0) + 1;
    try { this.appServer?.io?.emit?.("studio:render", { ...job }); } catch (err) { this.log.debug("render event not delivered", { error: err.message }); }
  }

  pruneJobs() {
    const finished = [...this.jobs.entries()].filter(([, e]) => ["done", "failed", "cancelled"].includes(e.job.status));
    for (const [id] of finished.slice(0, Math.max(0, this.jobs.size - MAX_JOBS_KEPT))) this.jobs.delete(id);
  }

  mapError(err) {
    if (err instanceof StudioError) return err;
    if (err instanceof StudioDocumentError) return new StudioError(`STUDIO_${err.code}`, err.message, err.problems?.length || err.later ? { ...(err.problems?.length ? { problems: err.problems } : {}), ...(err.later ? { later: err.later } : {}) } : undefined);
    if (err?.issues) return new StudioError("STUDIO_INVALID_INPUT", err.message, { problems: err.issues.map(i => `${i.path.join(".")}: ${i.message}`) });
    return err;
  }
}
