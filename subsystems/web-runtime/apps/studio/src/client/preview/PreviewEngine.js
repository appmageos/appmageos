// The interactive preview executor (Studio UI spec §6): plays a preview bundle's compiled plan in a browser. Media in
// <video> elements read from the takes' proxies, overlays in sandboxed iframes showing the very pages the renderer
// snapshots (seeked with the same __seek), sound from the render's own master mix (or an approximate WebAudio mix),
// and the ffmpeg-only media effects as CSS/SVG driven by FrameState (the graph's arithmetic). Framework-free: the
// Studio window, the workstation page and the conformance harness all use it. No OS imports; URLs and the logger are
// injected.
import { PreviewClock } from "./PreviewClock.js";

// The page's translator when there is one (the Studio app); the English key elsewhere (the shared viewer).
const tr = (key, params = {}) => {
  const text = globalThis.translationManager?.t?.(key, params) ?? key;
  return String(text).replace(/\{(\w+)\}/gu, (m, k) => (k in params ? String(params[k]) : m));
};
import { stateAt, visibleAt, frameTime, sceneAt, frameSummary, decoderGroups, viewerLayer, VIEWER_LAYERS } from "./FrameState.js";
import { clipGainDb, mediaTimeAt, fadeAt } from "./curves.js";
import { PreviewLoader } from "./PreviewLoader.js";
import { openStore } from "./MediaStore.js";
import { painted } from "@appmage/app-sdk/component";

const PRELOAD = 2;      // s before a clip starts: mounted, seeked to its first frame
const LINGER = 1;       // s after it ends: kept, then unmounted
const MAX_VIDEOS = 4;   // decoders (spec §6.3: 4 on a test laptop)
const MAX_PAGES = 8;    // live overlay pages
const DRIFT_OK = 0.02, DRIFT_NUDGE = 0.25;
const SOUND_START_MS = 1500;  // Play waits this long for the sound, then the picture starts without it
const AHEAD_HOLD = 1;         // s: a video this far ahead of the clock waits for it (paused) instead of seeking back
const LOADING_AFTER_MS = 300; // a visible layer still loading this long shows the "Loading…" badge
const GIVE_UP_MS = 8000;      // an overlay page that never draws, or a media element that errs, is shown as it is (logged)
const RELOAD_STUCK_MS = 8000; // a stored file whose element never gets its frame this long is loaded again (once)
const PRELOAD_ALL_BYTES = 16 * 1024 * 1024; // up to this, Play waits for every file; above it, for the opening only
const PRELOAD_OPENING = 12;   // s: the opening that must be in before Play (the rest streams in behind)
const HD_BEFORE_PLAY_MS = 1500;
const GATE_SOUND_MAX = 2 * 1024 * 1024; // a longer sound (a music bed) is not waited for: it streams until it is in // at 1080p: the opening's 1080p files are waited for too when the link brings them this fast
const SWAP_AHEAD = 12;        // s: an update switches once its files for this far from the playhead are in
const SWAP_WAIT_MS = 20000;   // ...or after this long (then the preview waits cleanly where a file is missing)
const NOOP_LOG = { debug() {}, info() {}, warn() {}, error() {} };

const QUALITY_POLL_MS = 2000; // at 1080p, while takes still play their 540p proxy: how often the server is asked

/**
 * A manifest playing the takes at a quality: 540p is `media`, kept as `media540`; 1080p overlays `qualities["1080p"]`.
 * `usable` (a set of 1080p urls) limits the overlay to the 1080p files that are made and in the browser: every other
 * take plays its 540p proxy meanwhile (1080p stalled, playing into proxies still being made).
 */
export function withQuality(m, quality, usable = null) {
  const base = m.media540 ?? m.media ?? {};
  if (quality !== "1080p") return { ...m, media540: base, media: base };
  const hd = Object.fromEntries(Object.entries(m.qualities?.["1080p"] ?? {}).filter(([, url]) => !usable || usable.has(url)));
  return { ...m, media540: base, media: { ...base, ...hd } };
}

/**
 * Takes (media paths in `rels`) in the order the playhead at `t` reaches them: one on screen or next first, by when it
 * is next used; one used only before `t` last, by its first use. The engine fetches 1080p files in this order and the
 * server makes them in it (PreviewLive's 1080p fill).
 */
export function takesFrom(plan, rels, t = 0) {
  const key = new Map();
  for (const l of plan?.layers ?? []) {
    if (l.type !== "media" || !rels.has(l.media)) continue;
    const end = l.at + (l.duration ?? 0);
    const k = end > t ? Math.max(l.at, t) : 1e12 + l.at;
    if (!key.has(l.media) || k < key.get(l.media)) key.set(l.media, k);
  }
  return [...key].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])).map(([rel]) => rel);
}

const STAGE_WORDS = { compile: "did not compile", media: "is missing media", scenes: "failed a seek", captions: "fails the caption audit" };

/**
 * What the preview says about a plan that was not switched to (plan.json error): a newer edit that fails keeps the
 * last good plan; when the plan shown is itself the one that failed (there was no good one), it says so.
 */
export function describePlanError(error, shownRevision) {
  if (!error) return "";
  const first = error.problems?.[0] ?? "unknown problem";
  const what = STAGE_WORDS[error.stage] ?? "did not pass its check";
  return error.revision && error.revision === shownRevision
    ? `This version ${what}: ${first}.`
    : `A newer edit ${what}: ${first}. Playing the last good version.`;
}

/**
 * What the page shows when plan.json has nothing it can play (the link answers 503 with only an error: no revision of
 * the document has compiled yet, or the plan could not be read): the problem in plain words, never a blank page
 * (showcase preview 2026-12-11: a take's missing mark left the shared preview link blank). Null when there is a plan to play.
 * @returns {{ title: string, lines: string[] } | null}
 */
export function unplayablePlan(body, { status = 200 } = {}) {
  if (body?.plan) return null;
  const error = body?.error ?? null;
  const problems = (error?.problems ?? []).map(String).filter(Boolean);
  const what = error ? STAGE_WORDS[error.stage] ?? "did not pass its check" : null;
  const lines = problems.length ? [`This revision ${what}: ${problems[0]}.`, ...problems.slice(1, 6)]
    : [body ? "The document has no plan to play yet." : `The preview link answered ${status} with nothing to play.`];
  if (error?.revision) lines.push(`Revision ${String(error.revision).slice(0, 8)}${error.at ? `, checked ${error.at}` : ""}.`);
  lines.push("No earlier revision compiled, so there is nothing to play. This page looks again every few seconds.");
  return { title: "Can't show this revision", lines };
}

/**
 * Every file the plan plays, in timeline order, for the preload gate: the takes' proxies at the current quality,
 * overlay pages and the document files they load, and the sound (the live mix's sources, or the exact mix).
 * Each is {url (manifest-relative), at (first use, s), bytes (null when the server does not know yet)}.
 */
export function preloadPlan(manifest, { audioMode = "live" } = {}) {
  const plan = manifest.plan;
  const sizes = manifest.sizes ?? {};
  const uses = new Map(); // url -> [[from, to]]
  const add = (rel, item) => { if (rel) (uses.get(rel) ?? uses.set(rel, []).get(rel)).push([item.at, item.at + (item.duration ?? 0)]); };
  for (const l of plan.layers ?? []) {
    if (l.type === "media") add(manifest.media?.[l.media], l);
    else {
      add(manifest.overlays?.[l.clipId]?.url, l);
      for (const rel of manifest.pageFiles?.[l.clipId] ?? []) add(rel, l);
    }
  }
  if (audioMode === "exact" && manifest.audio?.mix) add(manifest.audio.mix, { at: 0, duration: plan.duration ?? Infinity });
  else if (audioMode === "live") {
    const sources = manifest.audio?.sources ?? {};
    for (const a of plan.audio ?? []) add(sources[a.media], a);
    for (const l of plan.layers ?? []) if (l.type === "media" && l.hasAudio && l.volume > 0) add(sources[l.media], l);
  }
  return [...uses].map(([url, spans]) => ({ url, at: Math.min(...spans.map(x => x[0])), spans, bytes: typeof sizes[url] === "number" ? sizes[url] : null }))
    .sort((a, b) => a.at - b.at || a.url.localeCompare(b.url));
}

/** What the preload gate waits for: every file when the total is small, else the files the opening (from..+30 s) plays. */
export function preloadNeeded(files, { from = 0, allBytes = PRELOAD_ALL_BYTES, opening = PRELOAD_OPENING } = {}) {
  const known = files.filter(f => f.bytes !== null);
  const avg = known.length ? known.reduce((n, f) => n + f.bytes, 0) / known.length : 0;
  const total = files.reduce((n, f) => n + (f.bytes ?? avg), 0);
  const all = total <= allBytes;
  const used = f => (f.spans ?? [[f.at, f.at]]).some(([a, b]) => a < from + opening && Math.max(a, b) >= from);
  return { all, total, files: all ? files : files.filter(used) };
}

/**
 * Why a visible layer cannot be shown yet (null when it can): the gate that keeps the preview from ever presenting
 * a blank layer. `v` is the video that decodes it (its own, or its group's), `target` the source time it must show.
 * `missing`: its file is not in the store yet ("file": the clean wait, never a stutter). Playing needs
 * HAVE_FUTURE_DATA (readyState 3) and the picture within the drift limit; paused, the exact frame. A stored file
 * (`cached`: a blob: URL, read from disk) plays on from HAVE_CURRENT_DATA: a paused, parked element may never report
 * more, and it cannot run dry.
 */
export function layerBlocker({ kind, mediaKind, rec, v, target, playing, fps, cached = false, missing = false }) {
  if (!rec) return "not mounted";
  if (rec.giveUp) return null;
  if (kind === "overlay") return rec.error || rec.shown !== null ? null : "page";
  if (missing) return "file";
  if (mediaKind === "image") return rec.ready || (rec.el?.complete && rec.el?.naturalWidth > 0) ? null : "image";
  if (!v || (!v.currentSrc && !v.src)) return null; // no file for it (logged when mounted): nothing to wait for
  if (v.readyState < (playing && !cached ? 3 : 2)) return "data";
  if (v.seeking || rec.seeking) return "seeking";
  const d = v.currentTime - target;
  // playing, a picture a little ahead waits on its frame for the clock (driftAction "wait"): shown, not blocked
  if (playing ? d < -DRIFT_NUDGE || d >= AHEAD_HOLD : Math.abs(d) > 0.5 / (fps || 30) + 0.002) return "frame";
  return null;
}

/**
 * What a stall does with a visible video while it waits (no repeated frames): one ahead of the held frame by less
 * than AHEAD_HOLD keeps its picture (it is not seeked back to the clock; the clock moves up to it on resume), any
 * other is put on its frame. Returns "hold" or "seek". Pure.
 */
export function stallAction({ ahead, visible }) {
  return visible && ahead > 0 && ahead < AHEAD_HOLD ? "hold" : "seek";
}

/**
 * Drift correction while playing (spec §6.3), pure: "ok" under 20 ms, "nudge" under 250 ms, a video ahead of the
 * clock by less than AHEAD_HOLD "wait"s for it (paused on its frame: never seeked back, which shows frames again),
 * anything else "seek"s.
 */
export function driftAction(d) {
  const a = Math.abs(d);
  if (a <= DRIFT_OK) return "ok";
  if (a <= DRIFT_NUDGE) return "nudge";
  if (d > 0 && d < AHEAD_HOLD) return "wait";
  return "seek";
}

/** The file each live sound plays under a manifest (sound id -> source url): a clip's own, and a take's sound. */
export function soundSources(manifest) {
  const plan = manifest?.plan ?? {};
  const src = manifest?.audio?.sources ?? {};
  const out = new Map();
  for (const c of plan.audio ?? []) if (src[c.media]) out.set(c.clipId, src[c.media]);
  for (const l of plan.layers ?? []) if (l.type === "media" && l.hasAudio && l.volume > 0 && src[l.media]) out.set(`${l.clipId}#audio`, src[l.media]);
  return out;
}

export class PreviewEngine {
  /**
   * @param {{container: HTMLElement, baseUrl: string, log?: object, fetchJson?: Function, store?: object}} options
   *   baseUrl: the bundle's root URL (ends with "/"); the plan is baseUrl + "plan.json".
   *   store: the file store (MediaStore); by default the page's IndexedDB one (openStore), shared by every link.
   */
  constructor({ container, baseUrl, log = NOOP_LOG, fetchJson, store = null } = {}) {
    this.container = container;
    this.baseUrl = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
    this.log = log;
    this.fetchJson = fetchJson ?? (async url => { const r = await fetch(url, { cache: "no-store" }); if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`); return r.json(); });
    this.store = store;
    this.clock = new PreviewClock();
    this.listeners = new Set();
    this.clips = new Map();   // clipId -> mounted element record
    this.pages = new Map();   // window -> overlay record (messages come from iframe windows)
    this.seq = 0;
    this.stats = { dropped: 0, total: 0, maxOffsetMs: 0, seeks: 0, lastSeekMs: null, backSeeks: 0, holds: 0 };
    this.layersOff = new Set(); // the viewer's layer toggles (setLayers)
    this.loop = null;         // {from, to} when looping
    this.raf = 0;
    this.onMessage = e => this.message(e);
  }

  // ── loading ──

  /**
   * Load the plan. `quality` is the picture to start with (the viewer's remembered choice, PreviewHost.rememberedQuality),
   * so a 1080p viewer's first preload is already 1080p; else the link's.
   */
  async load({ quality } = {}) {
    const raw = await this.fetchJson(`${this.baseUrl}plan.json`);
    this.raw = raw;
    this.quality = quality === "1080p" || quality === "540p" ? quality : raw.quality === "1080p" ? "1080p" : "540p";
    await this.startLoader(raw);
    // at 1080p from the start: the takes whose 1080p proxy is already in (a second visit) play it; the rest play
    // their 540p one until theirs comes in (the loader fetches them with the bandwidth left)
    this.hdUsable = new Set(this.quality === "1080p" ? this.hdUrls().filter(u => this.hdIn(u)) : []);
    this.manifest = withQuality(raw, this.quality, this.hdUsable);
    this.plan = this.manifest.plan;
    this.range = this.manifest.range ?? { from: 0, to: this.plan.duration };
    this.byId = new Map(this.plan.layers.map((l, i) => [l.clipId, { layer: l, z: i }]));
    this.groupOf = decoderGroups(this.plan);
    this.decoders = new Map(); // group key -> { video, host: rec showing the <video>, users: Set<rec> }
    this.loading = [];
    this.buildStage();
    this.buildAudio();
    if (this.audioMode !== "live") await this.loader.setPlan(raw, { quality: this.quality, audioMode: this.audioMode });
    window.addEventListener("message", this.onMessage);
    this.resizeObserver = new ResizeObserver(() => this.fit());
    this.resizeObserver.observe(this.container);
    this.fit();
    this.loader.tick(this.range.from, { playing: false, rate: this.clock.rate });
    this.startPreload();
    await this.seek(this.range.from);
    this.pumpQuality();
    return this.manifest;
  }

  /** The file store and the loader that fills it (PreviewLoader): every file the plan plays, fetched once, by id. */
  async startLoader(raw) {
    this.store ??= await openStore({ log: this.log });
    this.loader = new PreviewLoader({ store: this.store, url: rel => this.url(rel), log: this.log,
      onAvailable: (url, want) => this.fileArrived(url, want), onProgress: () => this.loadProgress() });
    await this.loader.setPlan(raw, { quality: this.quality, audioMode: this.audioPref ?? "live" });
  }

  /** Whether a file plays from the store now (a manifest-relative url). Without a loader (a bundle in a test), yes. */
  fileIn(rel) { return !this.loader || this.loader.done(rel); }

  /** Where an element plays a file from: its blob: URL in the store; null while it is not in (the element waits). */
  mediaSrc(rel) {
    if (!rel) return null;
    if (!this.loader) return this.url(rel);
    // in, but with no blob: URL of its own (not the loader's to keep): its network URL; never "null"
    return this.loader.srcFor(rel) ?? (this.loader.done(rel) ? this.url(rel) : null);
  }

  /** A sound's source: from the store when it is in, else from the network (sound streams; it never holds the picture). */
  soundSrc(rel) { return this.loader?.srcFor(rel) ?? this.url(rel); }

  /** A file came into the store: elements waiting for it get it, a 1080p file is played, the gates look again. */
  fileArrived(url, want) {
    if (this.destroyed || !this.plan || !this.clips) return;
    const t = this.clock.time();
    for (const rec of this.clips.values()) {
      if (rec.kind !== "media" || rec.awaiting !== url) continue;
      rec.awaiting = null;
      // the element that decodes it: its own, or its group's one video (wherever it sits now)
      const v = rec.group ? this.decoders.get(rec.group)?.video : rec.el;
      const from = this.mediaSrc(url);
      if (!v || !from || v.tagName === "CANVAS" || (v.getAttribute?.("src") ?? v.src)) { if (!from) rec.awaiting = url; continue; }
      v.src = from;
      if (v.tagName !== "VIDEO") continue;
      v.load?.();
      const host = rec.group ? this.decoders.get(rec.group)?.host ?? rec : rec;
      host.ready = false;
      const l = this.stateAt(t).layers.find(x => x.clipId === host.layer.clipId);
      this.hardSeek(host, l?.sourceTime ?? host.layer.in ?? 0);
    }
    if (want?.kind === "hd" && this.quality === "1080p") this.adoptHd();
    if (this.preparing && !this.preparing.finishedAt && this.loader.wants.filter(w => w.kind !== "hd").every(w => this.loader.has(w.id))) this.preparing.finishedAt = performance.now();
    this.updateLoading();
    if (!this.clock.playing && this.blocked && this.render(this.clock.time(), false)) this.emit();
  }

  loadProgress() {
    const now = performance.now();
    if (now - (this.progressAt ?? 0) < 120) return;
    this.progressAt = now;
    if (this.preparing && !this.preparing.ready) this.preparing.fraction = this.loader.progress(this.preparing.urls).fraction;
    this.updateLoading();
    this.emitThrottled();
  }

  // ── preload gate (never play into a file that is not there yet) ──

  /**
   * Play is offered once the files of the opening are in the store: every file when they add up to 16 MB or less,
   * else what the first 12 s play (the loader fetches them first, then the rest of the film behind). At 1080p the
   * opening's 1080p files are waited for too when the measured link brings them within 1.5 s; else the opening
   * plays 540p and moves up as they come in. A second visit finds its files in the store: Play at once.
   */
  startPreload() {
    const files = preloadPlan(this.manifest, { audioMode: this.audioMode });
    const need = preloadNeeded(files, { from: this.range.from });
    // the picture and pages of the opening; sound only when short (a bed plays from the network until it is in)
    const sounds = new Set([...Object.values(this.manifest.audio?.sources ?? {}), this.manifest.audio?.mix].filter(Boolean));
    const urls = need.files.filter(f => !(sounds.has(f.url) && (f.bytes ?? 0) > GATE_SOUND_MAX)).map(f => f.url);
    const p = this.preparing = { files: files.length, need: urls.length, total: need.total, all: need.all, urls, bytes: 0, done: 0, failed: 0, ready: false, startedAt: performance.now() };
    let openGate;
    this.gate = new Promise(res => { openGate = res; });
    (async () => {
      // still waiting after 10 s: say on what, in the log (the files, how often each failed, what is in flight)
      const watch = setTimeout(() => {
        if (p.ready || this.preparing !== p) return;
        const missing = urls.filter(u => !this.loader.done(u));
        this.log.warn("preview Play still waits for its opening", { missing: missing.slice(0, 8), count: missing.length,
          failures: missing.slice(0, 8).map(u => this.loader.failures.get(this.loader.idOf?.(u) ?? u) ?? 0), files: this.loader.state() });
      }, 10_000);
      await this.loader.need(urls);
      clearTimeout(watch);
      if (this.preparing !== p) return;
      if (this.quality === "1080p") {
        const hd = this.openingHd(need.files);
        const tp = this.loader.meter.throughput();
        const bytes = hd.reduce((n, u) => n + (this.raw.sizes?.[u] ?? Infinity), 0);
        if (hd.length && tp && (bytes / tp) * 1000 < HD_BEFORE_PLAY_MS) { await this.loader.need(hd, { timeoutMs: HD_BEFORE_PLAY_MS * 2 }); await this.adoptHd(); }
      }
      const pr = this.loader.progress(urls);
      Object.assign(p, { ready: true, readyAt: performance.now(), fraction: 1, done: pr.done, bytes: this.loader.stats.bytes });
      openGate();
      this.updateLoading();
      this.emit();
    })().catch(err => { this.log.warn("preview preload failed", { error: err.message }); p.ready = true; openGate(); });
    return this.gate;
  }

  /** The 1080p files of the takes the opening plays (made, not in yet). */
  openingHd(files) {
    const hd = this.raw?.qualities?.["1080p"] ?? {};
    const base = this.raw?.media540 ?? this.raw?.media ?? {};
    const opening = new Set(files.map(f => f.url));
    return Object.entries(hd).filter(([rel, u]) => opening.has(base[rel]) && this.hdMade(u) && !this.hdIn(u)).map(([, u]) => u);
  }

  /** The preload gate's state: {fraction, ready, bytes, need, files, all, ms}. */
  preloadState() {
    const p = this.preparing;
    if (!p) return null;
    const pr = !p.ready && this.loader ? this.loader.progress(p.urls) : null;
    return { ready: p.ready, fraction: Math.round((p.ready ? 1 : pr?.fraction ?? p.fraction ?? 0) * 1000) / 1000, need: p.need, files: p.files, done: pr?.done ?? p.done, failed: this.loader?.stats.failed ?? 0,
      bytes: this.loader?.stats.bytes ?? p.bytes, all: p.all, readyMs: p.readyAt ? Math.round(p.readyAt - p.startedAt) : null, finishedMs: p.finishedAt ? Math.round(p.finishedAt - p.startedAt) : null };
  }

  /**
   * The picture the takes play at: 540p proxies (fast) or 1080p proxies (to judge sharpness). Never the raw take.
   * Switched in place like a new plan, playhead kept. At 1080p a take plays its 1080p proxy only once that file is
   * made and in the store; until then its 540p one, so playing never waits on it: the loader fetches the 1080p files
   * with the bandwidth the 540p ones leave, from the playhead, and each take moves up as its file comes in.
   */
  async setQuality(quality) {
    if (quality !== "540p" && quality !== "1080p") throw new Error(`unknown quality ${quality}`);
    if (quality === this.quality) return { quality, changed: false };
    this.quality = quality;
    if (this.loader) this.loader.quality = quality;
    if (quality === "1080p") this.hdUsable = new Set(this.hdUrls().filter(u => this.hdMade(u) && this.hdIn(u)));
    const r = await this.swapPlan(this.raw ?? this.manifest);
    this.pumpQuality();
    return { quality, changed: true, replaced: r.dropped };
  }

  // ── 1080p, prepared while playing ("at 1080p the preview is not pre-downloading and gets stuck") ──

  /** The 1080p urls of the plan's takes. */
  hdUrls() { return Object.values(this.raw?.qualities?.["1080p"] ?? {}); }

  /** Whether a 1080p file is made on the server (a live link knows its size; a bundle has every file it names). */
  hdMade(url) { return !this.raw?.live || typeof this.raw?.sizes?.[url] === "number"; }

  /** Whether a 1080p file is in the store (it can play). */
  hdIn(url) { return Boolean(this.loader?.available(url)); }

  /** {quality, total, made, ready}: takes, their 1080p files made on the server, and those playing at 1080p. */
  qualityProgress() {
    const urls = this.hdUrls();
    return { quality: this.quality ?? "540p", total: urls.length, made: urls.filter(u => this.hdMade(u)).length,
      ready: urls.filter(u => this.hdUsable?.has(u)).length };
  }

  /** The subtle status while 1080p is being prepared ("1080p · preparing 3 of 12"), else null. */
  qualityNote() {
    const p = this.qualityProgress();
    return p.quality === "1080p" && p.ready < p.total ? `1080p · preparing ${p.ready} of ${p.total}` : null;
  }

  /**
   * At 1080p on a live link, until every take's 1080p proxy is made: tell the server where the playhead is (it makes
   * the missing ones from there, quality/1080p/<t>.json) and hand the loader the ones made since (it fetches them).
   * One loop at a time.
   */
  pumpQuality() {
    if (this.qualityPump || this.quality !== "1080p" || !this.plan || this.destroyed) return this.qualityPump ?? null;
    const sleep = () => new Promise(res => setTimeout(res, this.qualityPollMs ?? QUALITY_POLL_MS));
    this.qualityPump = (async () => {
      let note = this.qualityNote();
      while (this.quality === "1080p" && this.plan && !this.destroyed) {
        const p = this.qualityProgress();
        if (p.ready >= p.total) break;
        if (p.made < p.total && this.raw?.live) {
          const before = p.made;
          await this.askQuality();
          if (this.qualityProgress().made !== before) await this.loader?.setPlan(this.raw, { quality: this.quality, audioMode: this.audioMode });
        }
        const adopted = await this.adoptHd();
        if (this.qualityNote() !== note) { note = this.qualityNote(); this.emit(); }
        if (!adopted) await sleep();
      }
    })().catch(err => this.log.warn("preparing 1080p failed", { error: err.message }))
      .finally(() => { this.qualityPump = null; this.emit?.(); });
    return this.qualityPump;
  }

  /** Ask the server to make the missing 1080p files from the playhead; note which are made. */
  async askQuality() {
    try {
      const r = await this.fetchJson(`${this.baseUrl}quality/1080p/${Math.max(0, this.clock.time()).toFixed(1)}.json`);
      if (r?.made && this.raw) this.raw.sizes = { ...(this.raw.sizes ?? {}), ...r.made };
    } catch (err) { this.log.debug("1080p status not read", { error: err.message }); }
  }

  /** Play the 1080p files now in the store; one whose take is on screen while playing waits. True when any moved up. */
  async adoptHd() {
    if (this.adopting) return false;
    const hd = this.raw?.qualities?.["1080p"] ?? {};
    const onScreen = new Set([...(this.clips?.values() ?? [])].filter(r => r.kind === "media").map(r => r.layer.media));
    let changed = false;
    for (const [rel, url] of Object.entries(hd)) {
      if (this.hdUsable.has(url) || this.hdBroken?.has(url) || !this.hdMade(url) || !this.hdIn(url)) continue;
      if (this.clock.playing && onScreen.has(rel)) continue;
      this.hdUsable.add(url);
      changed = true;
    }
    if (changed && this.quality === "1080p" && this.plan) {
      this.adopting = true;
      try { await this.swapPlan(this.raw); } finally { this.adopting = false; }
    }
    return changed;
  }

  /** The identity of a plan: a different one means the page shows something else. */
  static planIdentity(m) { return m ? `${m.planKey}|${m.revision}|${m.range?.from}|${m.range?.to}|${m.tier}` : ""; }

  /**
   * Apply a newer plan in place (hot-swap): the playhead stays, and every mounted clip whose file is unchanged keeps
   * its element (a video keeps its decoder and buffer; an overlay page keeps its frame when its page key is the same).
   * Clips that changed or went away are unmounted; new ones mount as the playhead reaches them. Playing continues.
   */
  async swapPlan(manifest, { late = false } = {}) {
    // the loader follows the new plan first: its stored files get their URLs, so the switch below is one task
    await this.loader?.setPlan(manifest, { quality: this.quality, audioMode: this.audioMode });
    this.raw = manifest;
    this.hdUsable ??= new Set();
    manifest = withQuality(manifest, this.quality, this.hdUsable);
    const before = this.manifest;
    // the render's mix changed while it is what plays: the new one is made ready first, so picture and sound switch together
    const nextMix = this.audioMode === "exact" && this.mix && manifest.audio?.mix && manifest.audio.mix !== before.audio?.mix
      ? await this.readyMix(manifest.audio.mix, this.clock.time()) : null;
    const t = this.clock.time();
    this.manifest = manifest;
    this.plan = manifest.plan;
    this.range = manifest.range ?? { from: 0, to: this.plan.duration };
    this.byId = new Map(this.plan.layers.map((l, i) => [l.clipId, { layer: l, z: i }]));
    this.groupOf = decoderGroups(this.plan);
    let kept = 0, dropped = 0;
    for (const [id, rec] of [...this.clips]) {
      const next = this.byId.get(id);
      const same = next && next.layer.type === rec.layer.type && (rec.kind === "overlay"
        ? manifest.overlays?.[id]?.url === before.overlays?.[id]?.url
        : manifest.media?.[next.layer.media] === before.media?.[rec.layer.media] && this.groupOf.get(id) === rec.group);
      if (same) { rec.layer = next.layer; (rec.box ?? rec.el).style.zIndex = String(next.z); kept++; }
      else { this.retire(id); dropped++; }
    }
    // sound: a live source whose clip still plays the same file keeps its element (buffer and position); the rest stop
    // and start again from the new plan; a mix of another plan is not exact any more
    const keepSound = soundSources(manifest);
    let soundsKept = 0;
    for (const [id, snd] of [...(this.sounds ?? [])]) {
      if (snd.src && keepSound.get(id) === snd.src) { soundsKept++; continue; }
      snd.el.pause(); snd.el.removeAttribute("src"); snd.el.load(); this.sounds.delete(id);
    }
    if (this.master) this.master.gain.value = 10 ** ((manifest.audio?.gainDb ?? 0) / 20);
    if (this.mix && manifest.audio?.mix !== before.audio?.mix) {
      const old = this.mix;
      this.mix = nextMix; this.clock.master = null;
      if (nextMix) this.clock.master = { time: () => this.mixTime() };
      old.pause(); old.removeAttribute("src"); old.load();
    } else nextMix?.removeAttribute("src");
    this.buildAudio();
    if (this.mix) { if (Math.abs(this.mix.currentTime - t) > 0.05) this.mix.currentTime = t; if (this.clock.playing && this.mix.paused) this.startMix().catch(() => {}); }
    if (this.loop) this.loop = { from: Math.max(this.range.from, this.loop.from), to: Math.min(this.range.to, this.loop.to) };
    const ft = frameTime(Math.min(Math.max(this.range.from, t), this.range.to), this.plan.fps);
    this.clock.set(ft);
    // switched before its files near the playhead were in (prepareFor timed out): the wait says why
    this.lateUpdate = late ? manifest.revision ?? true : null;
    this.render(ft, this.clock.playing);
    this.emit();
    if (!this.clock.playing) await this.settled();
    this.stats.swaps = (this.stats.swaps ?? 0) + 1;
    if (this.quality === "1080p") this.pumpQuality(); // a newer revision may bring takes whose 1080p is not in yet
    return { kept, dropped, t: ft, soundsKept };
  }

  /**
   * Before switching to a newer plan (PreviewHost.apply): fetch its files that play from the playhead to SWAP_AHEAD s
   * on (and what is on screen), ahead of everything else, while the current plan keeps playing. Resolves
   * {ready, ms, missing} once they are in, or after `timeoutMs` (ready false: the switch happens anyway and the
   * preview then waits cleanly where a file is still missing). Files whose ids did not change are in already.
   */
  async prepareFor(next, { timeoutMs = SWAP_WAIT_MS, ahead = SWAP_AHEAD } = {}) {
    if (!this.loader || !next?.plan) return { ready: true, ms: 0, missing: 0 };
    const started = performance.now();
    const t = this.clock.time();
    const m = withQuality(next, this.quality, this.hdUsable ?? new Set());
    const files = preloadPlan(m, { audioMode: this.audioMode }).filter(f => (f.spans ?? [[f.at, f.at]]).some(([a, b]) => a < t + ahead * Math.max(1, this.clock.rate) && Math.max(a, b) >= t));
    // the loader learns the new files (ids) without dropping the current plan's
    await this.loader.addPlan(next, { audioMode: this.audioMode });
    const urls = files.map(f => f.url).filter(u => !this.loader.available(u));
    if (!urls.length) return { ready: true, ms: 0, missing: 0 };
    this.updating = { revision: next.revision, files: urls.length };
    this.emit();
    const ready = await this.loader.need(urls, { timeoutMs });
    this.updating = null;
    return { ready, ms: Math.round(performance.now() - started), missing: urls.filter(u => !this.loader.available(u)).length };
  }

  /** A mix element for `rel`, seeked to t and able to play (or after `timeoutMs`, as it is). */
  async readyMix(rel, t, { timeoutMs = 2500 } = {}) {
    const el = new Audio(this.soundSrc(rel));
    el.preload = "auto";
    await new Promise(res => {
      const done = () => { clearTimeout(timer); el.removeEventListener?.("canplay", done); el.removeEventListener?.("error", done); res(); };
      const timer = setTimeout(done, timeoutMs);
      el.addEventListener?.("canplay", done);
      el.addEventListener?.("error", done);
      el.addEventListener?.("loadedmetadata", () => { el.currentTime = this.clock.time(); }, { once: true });
      if (el.readyState >= 3) done();
    });
    el.playbackRate = this.clock.rate;
    el.currentTime = this.clock.time() ?? t;
    if (this.clock.playing) await this.soundStarts(el.play());
    return el;
  }

  destroy() {
    this.destroyed = true;
    this.loader?.stop();
    cancelAnimationFrame(this.raf);
    clearTimeout(this.loadingTimer);
    clearTimeout(this.retryTimer);
    window.removeEventListener("message", this.onMessage);
    this.resizeObserver?.disconnect();
    for (const id of [...this.clips.keys()]) this.unmount(id);
    this.mix?.pause();
    this.audioContext?.close?.();
    this.stage?.remove();
    this.listeners.clear();
  }

  url(rel) { return new URL(rel, new URL(this.baseUrl, globalThis.location?.href)).href; }

  buildStage() {
    const { width: W, height: H } = this.plan.format;
    this.frame = document.createElement("div");
    this.frame.className = "studio-preview-frame";
    Object.assign(this.frame.style, { position: "relative", width: "100%", height: "100%", overflow: "hidden", background: "var(--os-scrim-color, #000)" });
    this.stage = document.createElement("div");
    this.stage.className = "studio-preview-stage";
    Object.assign(this.stage.style, { position: "absolute", left: "0", top: "0", width: `${W}px`, height: `${H}px`, background: "#000", transformOrigin: "0 0", overflow: "hidden", contain: "strict" });
    // the grade filters (eq, two-point curves) as SVG, one per distinct chain
    this.svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    Object.assign(this.svg.style, { position: "absolute", width: "0", height: "0" });
    this.stage.append(this.svg);
    this.grades = new Map();
    this.frame.append(this.stage);
    // "Loading…": a stalled clip must never look like a blank video
    this.loadingEl = document.createElement("div");
    this.loadingEl.className = "studio-preview-loading";
    this.loadingEl.setAttribute("role", "status");
    this.loadingEl.hidden = true;
    Object.assign(this.loadingEl.style, { position: "absolute", left: "12px", top: "12px", zIndex: "100000", padding: "5px 12px 5px 30px", borderRadius: "999px",
      font: "600 13px system-ui, sans-serif", color: "#fff", background: "rgba(0,0,0,.62)", pointerEvents: "none" });
    this.loadingEl.innerHTML = `<span style="position:absolute;left:11px;top:50%;width:11px;height:11px;margin-top:-6px;border:2px solid rgba(255,255,255,.35);border-top-color:#fff;border-radius:50%;animation:studio-preview-spin .8s linear infinite"></span><span data-text>${tr("Loading…")}</span>`;
    if (!document.getElementById("studio-preview-keyframes")) {
      const style = document.createElement("style");
      style.id = "studio-preview-keyframes";
      style.textContent = "@keyframes studio-preview-spin{to{transform:rotate(360deg)}}@media (prefers-reduced-motion: reduce){.studio-preview-loading span{animation:none!important}}";
      document.head.append(style);
    }
    this.frame.append(this.loadingEl);
    this.container.append(this.frame);
  }

  /** Scale the format-sized stage into the container (letterboxed); layout inside stays the render's layout. */
  fit() {
    const { width: W, height: H } = this.plan.format;
    const r = this.frame.getBoundingClientRect();
    const s = Math.min(r.width / W, r.height / H) || 1;
    this.scale = s;
    this.stage.style.transform = `translate(${(r.width - W * s) / 2}px, ${(r.height - H * s) / 2}px) scale(${s})`;
  }

  gradeFilter(steps) {
    if (!steps.length) return "";
    const key = JSON.stringify(steps);
    if (this.grades.has(key)) return this.grades.get(key);
    const id = `studio-grade-${this.grades.size + 1}`;
    const ns = "http://www.w3.org/2000/svg";
    const filter = document.createElementNS(ns, "filter");
    filter.setAttribute("id", id);
    filter.setAttribute("color-interpolation-filters", "sRGB");
    const transfer = funcs => {
      const fe = document.createElementNS(ns, "feComponentTransfer");
      for (const ch of ["R", "G", "B"]) {
        const f = document.createElementNS(ns, `feFunc${ch}`);
        for (const [k, v] of Object.entries(funcs)) f.setAttribute(k, String(v));
        fe.append(f);
      }
      filter.append(fe);
    };
    for (const s of steps) {
      if (s.kind === "eq") {
        if (s.contrast !== 1 || s.brightness !== 0) transfer({ type: "linear", slope: s.contrast, intercept: 0.5 - 0.5 * s.contrast + s.brightness });
        if (s.saturation !== 1) { const m = document.createElementNS(ns, "feColorMatrix"); m.setAttribute("type", "saturate"); m.setAttribute("values", String(s.saturation)); filter.append(m); }
        if (s.gamma !== 1) transfer({ type: "gamma", amplitude: 1, exponent: 1 / s.gamma, offset: 0 });
      } else if (s.kind === "linear") {
        transfer({ type: "linear", slope: s.slope, intercept: s.intercept });
      }
    }
    this.svg.append(filter);
    const value = `url(#${id})`;
    this.grades.set(key, value);
    return value;
  }

  // ── audio ──

  /**
   * Sound. The default is the live mix: every take, narration, music and sfx clip is its own source, placed by the
   * plan, with its volume and the bed's ducking envelope (AudioDesign.bedTerms: speech, sections, hushes, a take's own
   * music), through one static gain toward the render's loudness target and a limiter. Nothing waits for an audio
   * pass. "Exact" plays the render's cached master mix instead, offered only when the bundle or link has it for this
   * very plan (its name is the plan's audio key).
   */
  buildAudio({ mode } = {}) {
    const a = this.manifest.audio ?? {};
    this.exactAvailable = Boolean(a.mix);
    const live = Object.keys(a.sources ?? {}).length > 0;
    const want = mode ?? this.audioPref ?? (live ? "live" : "exact");
    this.audioMode = want === "exact" && this.exactAvailable ? "exact" : live ? "live" : this.exactAvailable ? "exact" : "none";
    this.sounds ??= new Map(); // clipId -> {el, gain}
    if (this.audioMode === "exact" && !this.mix) {
      this.mix = new Audio(this.soundSrc(a.mix));
      this.mix.preload = "auto";
      this.clock.master = { time: () => this.mixTime() };
    }
  }

  /** Choose the sound: "live" (default) or "exact" (the cached master mix, when there is one for this plan). */
  async setAudioMode(mode) {
    if (!["live", "exact"].includes(mode)) throw new Error(`unknown audio mode ${mode}`);
    if (mode === "exact" && !this.exactAvailable) throw Object.assign(new Error("there is no cached master mix for this plan (render once, or use the live mix)"), { code: "NOT_AVAILABLE" });
    const playing = this.clock.playing || Boolean(this.starting);
    if (playing) this.pause();
    this.audioPref = mode;
    if (mode === "live" && this.mix) { this.mix.pause(); this.mix.removeAttribute("src"); this.mix.load(); this.mix = null; this.clock.master = null; }
    if (mode === "exact") for (const [id, s] of this.sounds) { s.el.pause(); s.el.removeAttribute("src"); s.el.load(); this.sounds.delete(id); }
    this.buildAudio({ mode });
    await this.loader?.setPlan(this.raw ?? this.manifest, { quality: this.quality, audioMode: this.audioMode });
    if (this.mix) this.mix.currentTime = this.clock.time();
    this.emit();
    if (playing) await this.play();
    return this.audioMode;
  }

  /** The live mix's output: a static gain toward the render's loudness, then a limiter (no clipping when it adds up). */
  liveOutput() {
    if (this.master) return this.master;
    this.audioContext ??= new AudioContext();
    const ctx = this.audioContext;
    const gain = ctx.createGain();
    gain.gain.value = 10 ** ((this.manifest.audio?.gainDb ?? 0) / 20);
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -1; limiter.knee.value = 0; limiter.ratio.value = 20; limiter.attack.value = 0.003; limiter.release.value = 0.1;
    gain.connect(limiter).connect(ctx.destination);
    this.master = gain;
    return gain;
  }

  /**
   * Raise the caption overlays by `px` format pixels (0: where the document puts them), so a pinned panel of the
   * chrome never covers them (PreviewChrome.captionLift). Preview only: the document and the render are untouched.
   */
  setCaptionLift(px = 0) {
    const lift = Math.max(0, Math.round(Number(px) || 0));
    if (lift === (this.captionLiftPx ?? 0)) return lift;
    this.captionLiftPx = lift;
    for (const rec of this.clips.values()) this.liftOverlay(rec);
    return lift;
  }

  liftOverlay(rec) {
    if (rec.kind !== "overlay" || viewerLayer(rec.layer) !== "captions") return;
    const px = this.captionLiftPx ?? 0;
    rec.el.style.transition = "transform 180ms ease-out";
    rec.el.style.transform = px ? `translateY(${-px}px)` : "";
  }

  /** The layers shown at t, without the ones the viewer turned off (setLayers). */
  stateAt(t) {
    return stateAt(this.plan, t, this.layersOff?.size ? { hide: l => this.layersOff.has(viewerLayer(l)) } : {});
  }

  /**
   * The viewer's layer toggles: {captions, music, voice, sfx, highlights, spark} on (true) or off (false). Live and
   * local: the document is not touched. Turning a sound off plays the live mix (the exact mix has every sound in it);
   * turning them all back on returns to the sound chosen before.
   */
  setLayers(layers = {}) {
    for (const [k, v] of Object.entries(layers)) {
      if (!VIEWER_LAYERS.includes(k)) throw new Error(`unknown layer ${k} (layers: ${VIEWER_LAYERS.join(", ")})`);
      if (v === false) this.layersOff.add(k); else this.layersOff.delete(k);
    }
    const soundOff = ["music", "voice", "sfx"].some(k => this.layersOff.has(k));
    if (soundOff && this.audioMode === "exact") { this.exactBeforeLayers = true; this.setAudioMode("live"); }
    else if (!soundOff && this.exactBeforeLayers) { this.exactBeforeLayers = false; if (this.exactAvailable) this.setAudioMode("exact"); }
    if (this.plan) { this.render(this.clock.time(), this.clock.playing, { force: true }); this.syncApproximate(this.clock.time(), this.clock.playing); }
    this.emit?.();
    return this.layers();
  }

  layers() { return Object.fromEntries(VIEWER_LAYERS.map(k => [k, !this.layersOff.has(k)])); }

  /** The live mix: one element per audio clip near the playhead, its gain from volume and the bed envelope. */
  syncApproximate(t, playing) {
    if (this.audioMode !== "live") return;
    const a = this.manifest.audio;
    const clips = [
      // `level`: the dialogue level the render applies to a voice (render/DialogueLevel.js), the same gain terms
      ...this.plan.audio.map(c => ({ id: c.clipId, at: c.at, duration: c.duration, in: c.in ?? 0, media: c.media, volume: c.volume ?? 1, loop: c.loop, filters: c.filters, env: a.envelopes?.[c.clipId], level: c.level, layer: viewerLayer(c) })),
      // a take's own sound: the voice toggle (music, when the clip carries a song)
      ...this.plan.layers.filter(l => l.type === "media" && l.hasAudio && l.volume > 0).map(l => ({ id: `${l.clipId}#audio`, at: l.at, duration: l.duration, in: l.in ?? 0, media: l.media, volume: l.volume, filters: l.soundFilters, level: l.level, layer: l.music ? "music" : "voice" })),
    ];
    for (const c of clips) {
      const near = t >= c.at - PRELOAD && t < c.at + c.duration + LINGER;
      let s = this.sounds.get(c.id);
      if (!near || !a.sources[c.media]) { if (s) { s.el.pause(); s.el.removeAttribute("src"); s.el.load(); this.sounds.delete(c.id); } continue; }
      if (!s) {
        const el = new Audio(this.soundSrc(a.sources[c.media]));
        el.preload = "auto";
        s = { el, gain: null, src: a.sources[c.media] };
        try {
          const out = this.liveOutput();
          const src = this.audioContext.createMediaElementSource(el);
          s.gain = this.audioContext.createGain();
          src.connect(s.gain).connect(out);
        } catch (err) { this.log.debug("web audio unavailable; element volume used", { error: err.message }); }
        el.addEventListener("error", () => { // a take's sound still being made: try again shortly
          setTimeout(() => { if (this.sounds.get(c.id) === s) { el.src = this.soundSrc(a.sources[c.media]); el.load(); } }, 2000);
        });
        this.sounds.set(c.id, s);
      }
      const local = t - c.at;
      const on = local >= 0 && local < c.duration;
      const db = clipGainDb(c, local);
      const gain = on && !this.layersOff.has(c.layer) ? c.volume * fadeAt(c.filters, local) * 10 ** (db / 20) : 0;
      if (s.gain) s.gain.gain.value = gain; else s.el.volume = Math.min(1, gain);
      // a looping bed wraps at its file's end (the element loops too, so it plays on between two syncs)
      s.el.loop = Boolean(c.loop);
      const target = mediaTimeAt(c, local, s.el.duration);
      if (!playing || !on) {
        if (!s.el.paused) s.el.pause();
        // a sound that started from the network moves to its stored copy while it is quiet (paused or off)
        const stored = this.loader?.srcFor(a.sources[c.media]);
        if (stored && s.el.src !== stored) { s.el.src = stored; s.el.load?.(); }
        if (Math.abs(s.el.currentTime - target) > 0.05) s.el.currentTime = target;
        continue;
      }
      s.el.playbackRate = this.clock.rate;
      if (Math.abs(s.el.currentTime - target) > 0.15) s.el.currentTime = target;
      if (s.el.paused) s.el.play().catch(() => {});
    }
  }

  // ── media ──

  mountMedia(layer, z) {
    const { width: W, height: H } = this.plan.format;
    const src = this.manifest.media?.[layer.media];
    const box = document.createElement("div");
    box.className = "studio-preview-layer";
    box.dataset.clip = layer.clipId;
    Object.assign(box.style, { position: "absolute", left: "0", top: "0", width: `${W}px`, height: `${H}px`, overflow: "hidden", zIndex: String(z), visibility: "hidden", willChange: "transform, opacity" });
    const content = document.createElement("div");
    Object.assign(content.style, { position: "absolute", left: "0", top: "0", overflow: "hidden", transformOrigin: "0 0", background: "#000" });
    const cam = document.createElement("div");
    Object.assign(cam.style, { position: "absolute", left: "0", top: "0", transformOrigin: "0 0" });
    let el;
    const group = this.groupOf.get(layer.clipId);
    const shared = group ? this.decoders.get(group) : null;
    if (layer.mediaKind === "image") {
      el = document.createElement("img");
      el.decoding = "async";
    } else if (shared) {
      el = document.createElement("canvas"); // painted from the group's one decoder
    } else {
      el = document.createElement("video");
      el.muted = true; // sound comes from the mix
      el.playsInline = true;
      el.preload = "auto";
      el.disablePictureInPicture = true;
      this.trackPresented(el);
    }
    // a file in the store plays from its blob: URL; one not in yet leaves the element empty, waiting (fileArrived)
    const from = src && el.tagName !== "CANVAS" ? this.mediaSrc(src) : null;
    if (from) el.src = from;
    this.styleMediaElement(el, layer);
    const fitted = document.createElement("div");
    Object.assign(fitted.style, { position: "absolute", inset: "0" });
    fitted.append(el);
    cam.append(fitted);
    content.append(cam);
    box.append(content);
    this.stage.append(box);
    const rec = { kind: "media", layer, box, content, cam, fitted, el, redacts: [], seeking: false, ready: false, lastFrameAt: 0, group,
      awaiting: src && el.tagName !== "CANVAS" && !from ? src : null };
    if (group) {
      if (!shared) {
        const dec = { video: el, host: rec, users: new Set() };
        this.decoders.set(group, dec);
        const repaint = () => { for (const u of dec.users) if (u.el.tagName === "CANVAS") this.paintShared(u, dec); this.updateLoading(); };
        for (const type of ["loadeddata", "seeked", "canplay"]) el.addEventListener(type, repaint);
        el.addEventListener("waiting", () => this.updateLoading());
        el.addEventListener("error", () => this.retryMedia(el, layer, src));
      }
      this.decoders.get(group).users.add(rec);
    } else if (el.tagName === "VIDEO") {
      el.addEventListener("loadeddata", () => { rec.ready = true; this.updateLoading(); });
      for (const type of ["seeked", "canplay", "waiting"]) el.addEventListener(type, () => this.updateLoading());
      el.addEventListener("error", () => this.retryMedia(el, layer, src));
    } else {
      el.addEventListener("load", () => { rec.ready = true; this.updateLoading(); });
      // a picture that does not load climbs the same steps as a video (again, a fresh copy, the network, given up)
      el.addEventListener("error", () => { if (el.getAttribute("src")) this.retryMedia(el, layer, src); });
    }
    if (!src) this.log.warn("preview media missing from the bundle", { clip: layer.clipId, media: layer.media });
    this.clips.set(layer.clipId, rec);
    return rec;
  }

  /**
   * A file that is still being made (a live preview answers 503 until a take's proxy exists) or briefly unreachable:
   * try again every 2 s while the element is mounted, with the Loading… badge up meanwhile. Never a black hole.
   */
  /**
   * An element that failed (a network error, or a file it could not decode). Never a stall without end, each step
   * once, about half a second apart:
   *   1. load the same file again (a decoder hiccup);
   *   2. drop the stored copy and fetch it again from the server (a bad copy in the store);
   *   3. a 1080p file: play the take's 540p file instead; any other: play it from the network, not the store;
   *   4. give up: the layer is shown as it is and playing goes on.
   */
  retryMedia(el, layer, src) {
    el.dataset.retries = String((Number(el.dataset.retries) || 0) + 1);
    const tries = Number(el.dataset.retries);
    const code = el.error?.code ?? null;
    this.log.warn("preview media failed", { clip: layer.clipId, src, code, step: tries });
    (this.stats.mediaErrors ??= []).push({ clip: layer.clipId, src, code, step: tries });
    if (this.stats.mediaErrors.length > 20) this.stats.mediaErrors.shift();
    this.updateLoading();
    const recs = () => [...this.clips.values()].filter(r => r.el === el || (r.group && this.decoders.get(r.group)?.video === el));
    const play = from => {
      if (!el.isConnected || !this.plan || !from) return;
      const t = this.clock.time();
      el.src = from;
      if (el.tagName !== "VIDEO") { for (const rec of recs()) rec.ready = false; return; }
      el.load?.();
      for (const rec of recs()) { rec.ready = false; rec.seeking = false; this.hardSeek?.(rec, this.stateAt(t).layers.find(l => l.clipId === rec.layer.clipId)?.sourceTime ?? 0); }
    };
    const hd = Object.values(this.raw?.qualities?.["1080p"] ?? {}).includes(src);
    if (tries === 1) { setTimeout(() => play(this.mediaSrc(src)), 500); return; }
    if (tries === 2 && this.loader) { this.loader.refetch(src).then(ok => play(ok ? this.mediaSrc(src) : this.url(src))); return; }
    if (tries === 3) {
      if (hd && this.hdUsable?.has(src)) {
        // the 1080p file is set aside for this visit: the take plays 540p (the plan switches in place)
        (this.hdBroken ??= new Set()).add(src);
        this.hdUsable.delete(src);
        this.swapPlan(this.raw).catch(err => this.log.warn("preview could not fall back to 540p", { error: err.message }));
        return;
      }
      setTimeout(() => play(this.url(src)), 500);
      return;
    }
    for (const rec of recs()) rec.giveUp = true;
  }

  styleMediaElement(el, layer) {
    Object.assign(el.style, { position: "absolute", inset: "0", width: "100%", height: "100%", objectFit: layer.fit === "cover" ? "cover" : "contain",
      objectPosition: `${(layer.focus?.x ?? 0.5) * 100}% ${(layer.focus?.y ?? 0.5) * 100}%` });
  }

  /** Paint a shared-decoder layer's canvas from the group's video (same source time by construction). */
  paintShared(rec, dec) {
    const v = dec.video, c = rec.el;
    if (c.tagName !== "CANVAS" || v.readyState < 2 || !v.videoWidth) return;
    if (c.width !== v.videoWidth || c.height !== v.videoHeight) { c.width = v.videoWidth; c.height = v.videoHeight; }
    c.getContext("2d").drawImage(v, 0, 0);
    rec.painted = true;
  }

  /** Move a group's <video> into another member (a canvas takes its old place). One task: the video keeps playing. */
  moveDecoder(dec, to) {
    const from = dec.host;
    if (from === to) return;
    const video = dec.video, canvas = to.el;
    to.fitted.replaceChild(video, canvas);
    if (from && this.clips.get(from.layer.clipId) === from && from.el === video) {
      from.fitted.append(canvas);
      from.el = canvas;
      this.styleMediaElement(canvas, from.layer);
      from.painted = false;
    }
    to.el = video;
    this.styleMediaElement(video, to.layer);
    dec.host = to;
  }

  /** Before each frame: the group's video sits in a member that is visible now, if any. */
  placeDecoders(t) {
    for (const dec of this.decoders.values()) {
      if (dec.host && visibleAt(dec.host.layer, t)) continue;
      const next = [...dec.users].find(u => visibleAt(u.layer, t));
      if (next) this.moveDecoder(dec, next);
    }
  }

  /** Visible layers still waiting for their picture or first overlay frame; shows the badge after a short grace. */
  updateLoading() {
    if (!this.plan || !this.loadingEl) return;
    const t = this.t ?? this.clock.time();
    const playing = this.clock.playing;
    const waiting = [];
    const p = this.preparing;
    if (p && !p.ready) {
      // the preload gate: calm and immediate, with progress
      clearTimeout(this.loadingTimer); this.loadingTimer = 0;
      this.loading = ["preparing"];
      this.loadingEl.hidden = false;
      this.loadingEl.querySelector("[data-text]").textContent = tr("Preparing {n}%", { n: Math.floor((p.fraction ?? 0) * 100) });
      return;
    }
    if (this.blocked) for (const b of this.blocked.list) waiting.push(b.clip);
    for (const [id, rec] of this.clips) {
      if (this.blocked) break;
      if (!visibleAt(rec.layer, t)) continue;
      if (rec.kind === "overlay") { if (rec.shown === null && !rec.error) waiting.push(id); continue; }
      const dec = rec.group ? this.decoders.get(rec.group) : null;
      const v = dec ? dec.video : rec.el;
      if (v.tagName === "VIDEO") { if (v.readyState < 2 || (playing && v.readyState < 3) || (dec ? dec.host.seeking : rec.seeking)) waiting.push(id); }
      else if (!rec.ready) waiting.push(id);
    }
    this.loading = waiting;
    // a file still coming: how much of it is in ("Loading 42%"; after an update that switched before its files were
    // in, "Loading the update 42%"); else what is being decoded
    const files = (this.blocked?.list ?? []).filter(b => b.why === "file").map(b => this.manifest.media?.[this.clips.get(b.clip)?.layer.media]).filter(Boolean);
    const n = files.length && this.loader ? Math.floor(this.loader.progress([...new Set(files)]).fraction * 100) : null;
    const text = files.length ? (this.lateUpdate ? (n === null ? tr("Loading the update") : tr("Loading the update {n}%", { n })) : (n === null ? tr("Loading") : tr("Loading {n}%", { n })))
      : this.blocked && playing ? tr("Buffering…") : waiting.length > 1 ? tr("Loading {count} layers…", { count: waiting.length }) : tr("Loading…");
    if (!waiting.length) { clearTimeout(this.loadingTimer); this.loadingTimer = 0; this.loadingEl.hidden = true; return; }
    if (!this.loadingEl.hidden) { this.loadingEl.querySelector("[data-text]").textContent = text; }
    // one pending check at a time: this runs every frame while playing, and must not keep postponing the badge
    if (this.loadingTimer) return;
    this.loadingTimer = setTimeout(() => {
      this.loadingTimer = 0;
      if (!this.loading.length) return;
      this.loadingEl.hidden = false;
      this.updateLoading(); // re-check while shown (a paused page renders no frames)
    }, this.loadingEl.hidden ? LOADING_AFTER_MS : 250);
  }

  /** Apply one media layer's frame state (FrameState.mediaState) to its elements, and keep the video on time. */
  applyMedia(rec, s, playing) {
    const { width: W, height: H } = this.plan.format;
    const { box, content, cam, el } = rec;
    const bw = s.box.w * W, bh = s.box.h * H;
    box.style.transform = `translate(${s.box.x * W}px, ${s.box.y * H}px)`;
    box.style.width = `${bw}px`;
    box.style.height = `${bh}px`;
    box.style.opacity = String(s.opacity);
    const sx = bw / s.content.w, sy = bh / s.content.h;
    box.style.borderRadius = s.radius ? `${s.radius * sx}px` : "";
    if (s.shadow) box.style.boxShadow = `0 ${s.shadow.dy * sy}px ${s.shadow.sigma * 2 * sy}px rgba(0,0,0,${s.shadow.opacity})`;
    content.style.width = `${s.content.w}px`;
    content.style.height = `${s.content.h}px`;
    content.style.transform = `scale(${sx}, ${sy})`;
    if (s.camera) {
      cam.style.width = `${s.camera.width}px`;
      cam.style.height = `${s.camera.height}px`;
      cam.style.transform = `translate(${-s.camera.left}px, ${-s.camera.top}px)`;
    } else {
      cam.style.width = `${s.content.w}px`;
      cam.style.height = `${s.content.h}px`;
      cam.style.transform = "";
    }
    // the fitted picture and its redactions live in content pixels, scaled by the camera's zoom
    const zx = (s.camera?.width ?? s.content.w) / s.content.w, zy = (s.camera?.height ?? s.content.h) / s.content.h;
    rec.fitted.style.width = `${s.content.w}px`;
    rec.fitted.style.height = `${s.content.h}px`;
    rec.fitted.style.transformOrigin = "0 0";
    rec.fitted.style.transform = zx !== 1 || zy !== 1 ? `scale(${zx}, ${zy})` : "";
    const filter = this.gradeFilter(s.grade);
    if (el.style.filter !== filter) el.style.filter = filter;
    this.applyRedactions(rec, s);
    if (el.tagName === "VIDEO") this.syncVideo(rec, s.sourceTime, playing);
    else if (el.tagName === "CANVAS") this.paintShared(rec, this.decoders.get(rec.group));
  }

  applyRedactions(rec, s) {
    while (rec.redacts.length < s.redactions.length) {
      const d = document.createElement("div");
      d.className = "studio-preview-redact";
      Object.assign(d.style, { position: "absolute", pointerEvents: "none" });
      rec.fitted.append(d);
      rec.redacts.push(d);
    }
    s.redactions.forEach((r, i) => {
      const d = rec.redacts[i];
      d.style.display = r.on ? "" : "none";
      if (!r.on) return;
      Object.assign(d.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px`,
        backdropFilter: `blur(${r.sigma}px)`, webkitBackdropFilter: `blur(${r.sigma}px)`, background: "rgba(128,128,128,0.08)",
        // soft edge: fully frosted `feather` px inside, as the render's alpha ramp
        maskImage: `linear-gradient(to right, transparent, #000 ${r.feather}px, #000 calc(100% - ${r.feather}px), transparent), linear-gradient(to bottom, transparent, #000 ${r.feather}px, #000 calc(100% - ${r.feather}px), transparent)`,
        maskComposite: "intersect", webkitMaskComposite: "source-in",
        outline: this.guides?.redactions ? "2px dashed rgba(255,200,0,0.9)" : "" });
    });
  }

  /** Drift correction (spec §6.3): nothing under 20 ms, a rate nudge under 250 ms, a hard seek beyond. */
  syncVideo(rec, target, playing) {
    const v = rec.el;
    if (rec.seeking) return;
    const d = v.currentTime - target;
    if (!playing) {
      if (!v.paused) v.pause();
      if (Math.abs(d) > 0.5 / this.plan.fps) this.hardSeek(rec, target);
      return;
    }
    this.stats.maxOffsetMs = Math.max(this.stats.maxOffsetMs, Math.abs(d) * 1000);
    const act = driftAction(d);
    // ahead of the clock (the clock was held, or the page stuttered): wait on this frame for the clock, never seek back
    if (act === "wait") { if (!v.paused) v.pause(); return; }
    if (act === "seek") { if (d > 0) this.stats.backSeeks++; this.hardSeek(rec, target); return; }
    if (v.readyState < 2) return;
    const nudge = act === "ok" ? 0 : Math.min(0.08, Math.max(0.03, Math.abs(d)));
    v.playbackRate = this.clock.rate * (d > 0 ? 1 - nudge : 1 + nudge);
    if (v.paused) v.play().catch(() => {});
  }

  hardSeek(rec, target) {
    const v = rec.el;
    rec.seeking = true;
    rec.box.dataset.seeking = "1";
    const started = performance.now();
    const done = () => {
      rec.seeking = false;
      delete rec.box.dataset.seeking;
      this.stats.lastSeekMs = Math.round(performance.now() - started);
      this.updateLoading();
    };
    // the target frame counts as shown when the decoder presents it (requestVideoFrameCallback), else on seeked
    if (typeof v.requestVideoFrameCallback === "function") {
      let settled = false;
      const finish = () => { if (!settled) { settled = true; done(); } };
      v.requestVideoFrameCallback(finish);
      v.addEventListener("seeked", () => setTimeout(finish, 120), { once: true });
    } else {
      v.addEventListener("seeked", done, { once: true });
    }
    this.stats.seeks++;
    v.currentTime = target + 0.001;
  }

  // ── overlays ──

  mountOverlay(layer, z) {
    const info = this.manifest.overlays?.[layer.clipId];
    const { width: W, height: H } = this.plan.format;
    const frame = document.createElement("iframe");
    frame.className = "studio-preview-overlay";
    frame.dataset.clip = layer.clipId;
    frame.setAttribute("sandbox", "allow-scripts");
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
    Object.assign(frame.style, { position: "absolute", left: "0", top: "0", width: `${W}px`, height: `${H}px`, border: "0", background: "transparent",
      pointerEvents: "none", zIndex: String(z), opacity: "0", colorScheme: "normal" });
    const rec = { kind: "overlay", layer, el: frame, ready: false, pending: null, shown: null, want: null, error: null };
    // The frame is placed and laid out before it is given its page: a page that loaded first (a cached one parses at
    // once) ran its script in a 0x0 viewport, and a page that measures itself then (handwriting's getBBox) drew
    // nothing, so the hand did not write (subs-launch-dry1, 2026-12-12).
    this.stage.append(frame);
    void frame.getBoundingClientRect();
    if (info?.url) frame.src = this.url(info.url);
    else { rec.error = "page missing from the bundle"; this.log.warn("preview overlay missing", { clip: layer.clipId }); }
    this.clips.set(layer.clipId, rec);
    this.liftOverlay(rec);
    frame.addEventListener("load", () => { if (frame.contentWindow) this.pages.set(frame.contentWindow, rec); });
    return rec;
  }

  message(e) {
    const d = e.data;
    if (!d || d.studioPreview !== 1) return;
    const rec = this.pages.get(e.source) ?? [...this.clips.values()].find(r => r.kind === "overlay" && r.el.contentWindow === e.source);
    if (!rec) return;
    this.pages.set(e.source, rec);
    if (d.hello) { rec.ready = true; this.pumpOverlay(rec); return; }
    if (d.error && d.id === undefined) { rec.error = d.error; this.log.warn("overlay page error", { clip: rec.layer.clipId, error: d.error }); return; }
    if (rec.pending && d.id === rec.pending.id) {
      if (d.error) { rec.error = d.error; this.log.warn("overlay seek failed", { clip: rec.layer.clipId, error: d.error }); }
      rec.shown = rec.pending.t;
      rec.pending = null;
      this.pumpOverlay(rec);
      // a visible page shows its frame as soon as it has drawn it (paused, nothing else would render it)
      if (this.plan && rec.shown === rec.want && this.stateAt(this.t ?? 0).layers.some(l => l.clipId === rec.layer.clipId)) rec.el.style.opacity = "1";
      this.updateLoading();
      this.emit();
    }
  }

  /** One seek in flight per page: a late page drops frames but never shows the wrong one (each frame is a pure t). */
  pumpOverlay(rec) {
    if (!rec.ready || rec.pending || rec.want === null || rec.want === rec.shown) return;
    const id = ++this.seq;
    rec.pending = { id, t: rec.want };
    rec.el.contentWindow?.postMessage({ studioPreview: 1, id, seek: rec.want }, "*");
  }

  applyOverlay(rec, local, visible) {
    rec.want = local;
    this.pumpOverlay(rec);
    // shown once it has drawn a frame of this clip (never its unseeked first state). Hidden by opacity, not
    // visibility: browsers stop animation frames in hidden cross-origin frames, and __seek waits for two of them.
    rec.el.style.opacity = visible && rec.shown !== null ? "1" : "0";
  }

  unmount(id) {
    const rec = this.clips.get(id);
    if (!rec) return;
    const dec = rec.group ? this.decoders.get(rec.group) : null;
    if (dec) {
      dec.users.delete(rec);
      if (dec.host === rec) {
        const next = [...dec.users][0];
        if (next) this.moveDecoder(dec, next);
        else { dec.video.pause(); dec.video.removeAttribute("src"); dec.video.load(); this.decoders.delete(rec.group); }
      }
    } else if (rec.kind === "media" && rec.el.tagName === "VIDEO") { rec.el.pause(); rec.el.removeAttribute("src"); rec.el.load(); }
    if (rec.kind === "overlay" && rec.el.contentWindow) this.pages.delete(rec.el.contentWindow);
    (rec.box ?? rec.el).remove();
    this.clips.delete(id);
  }

  /**
   * A clip the new plan does not keep, but which is on screen: it stays as it is (the last frame) until the new
   * frame is ready to show, then goes (never a black frame in between).
   */
  retire(id) {
    const rec = this.clips.get(id);
    if (!rec) return;
    const shown = rec.kind === "overlay" ? rec.el.style.opacity === "1" : rec.box.style.visibility === "visible";
    if (!shown) { this.unmount(id); return; }
    this.clips.delete(id);
    if (rec.kind === "overlay" && rec.el.contentWindow) this.pages.delete(rec.el.contentWindow);
    const dec = rec.group ? this.decoders.get(rec.group) : null;
    if (dec) { dec.users.delete(rec); if (dec.host === rec) { const next = [...dec.users][0]; if (next) this.moveDecoder(dec, next); else this.decoders.delete(rec.group); } }
    if (rec.el.tagName === "VIDEO") rec.el.pause();
    (this.retired ??= []).push(rec);
  }

  dropRetired() {
    for (const rec of this.retired ?? []) {
      if (rec.el.tagName === "VIDEO" && ![...this.decoders.values()].some(d => d.video === rec.el)) { rec.el.removeAttribute("src"); rec.el.load(); }
      (rec.box ?? rec.el).remove();
    }
    this.retired = [];
  }

  /** Mount what is near t, unmount what is far; decoders and live pages are capped, nearest first. */
  lifecycle(t, { unmount = true } = {}) {
    const near = [];
    for (const [id, { layer, z }] of this.byId) {
      if (t >= layer.at - PRELOAD && t < layer.at + layer.duration + LINGER) near.push({ id, layer, z, distance: visibleAt(layer, t) ? 0 : Math.min(Math.abs(layer.at - t), Math.abs(layer.at + layer.duration - t)) });
    }
    near.sort((a, b) => a.distance - b.distance);
    let videos = 0, pages = 0;
    const keep = new Set(), decoding = new Set();
    for (const n of near) {
      if (n.layer.type === "overlay") { if (++pages > MAX_PAGES && n.distance > 0) continue; }
      else if (n.layer.mediaKind !== "image") {
        const group = this.groupOf.get(n.id);
        const counted = group && decoding.has(group);
        if (!counted && ++videos > MAX_VIDEOS && n.distance > 0) continue;
        if (group) decoding.add(group);
      }
      keep.add(n.id);
      if (!this.clips.has(n.id)) (n.layer.type === "overlay" ? this.mountOverlay(n.layer, n.z) : this.mountMedia(n.layer, n.z));
    }
    if (!unmount) return;
    // what is on screen stays until the frame that replaces it is shown (the gate commits first)
    for (const id of [...this.clips.keys()]) if (!keep.has(id)) this.unmount(id);
  }

  // ── frame loop ──

  /** The video that decodes a media record (its own, or its group's) — what readiness is measured on. */
  videoOf(rec) {
    const dec = rec.group ? this.decoders.get(rec.group) : null;
    if (dec) return dec.video;
    return rec.el?.tagName === "VIDEO" ? rec.el : null;
  }

  /** The visible layers at state `s` that cannot be shown yet: [{clip, why}]. */
  blockers(s, playing) {
    const out = [];
    for (const l of s.layers) {
      const rec = this.clips.get(l.clipId);
      const v = rec && rec.kind === "media" ? this.videoOf(rec) : null;
      const file = rec?.kind === "media" ? this.manifest.media?.[rec.layer.media] : null;
      const why = layerBlocker({ kind: l.type === "overlay" ? "overlay" : "media", mediaKind: rec?.layer.mediaKind ?? l.mediaKind, rec, v,
        target: l.sourceTime, playing, fps: this.plan.fps, cached: Boolean(v?.currentSrc?.startsWith("blob:")), missing: Boolean(file && !this.fileIn(file)) });
      if (why) out.push({ clip: l.clipId, why });
    }
    return out;
  }

  /**
   * Get the layers of `s` ready without showing anything of it: videos paused and seeked to their frame, pages asked
   * for theirs. What is on screen stays (the last frame shown) until render() can commit the whole frame.
   */
  prepare(s) {
    for (const rec of this.clips.values()) if (rec.kind === "media" && rec.el.tagName === "VIDEO" && !rec.el.paused) rec.el.pause();
    for (const dec of this.decoders.values()) if (!dec.video.paused) dec.video.pause();
    for (const l of s.layers) {
      const rec = this.clips.get(l.clipId);
      if (!rec) continue;
      if (rec.kind === "overlay") { rec.want = l.local; this.pumpOverlay(rec); continue; }
      const v = this.videoOf(rec);
      if (!v || rec.seeking || v.seeking || v.readyState < 1) continue;
      if (Math.abs(v.currentTime - l.sourceTime) > 0.5 / this.plan.fps) {
        const owner = rec.group ? this.decoders.get(rec.group)?.host ?? rec : rec;
        // a stall while playing: a picture on screen a little ahead keeps its frame (seeking it back would show
        // frames again); the clock moves up to it when playing resumes (catchUp)
        if (this.stallHold && stallAction({ ahead: v.currentTime - l.sourceTime, visible: owner.box?.style.visibility === "visible" }) === "hold") { this.stats.holds++; continue; }
        if (owner.el === v) this.hardSeek(owner, l.sourceTime);
      }
    }
  }

  /**
   * Show the frame at t — only when every layer visible at t can show its picture (the gate); otherwise prepare it,
   * keep the last frame on screen, and return false. `force` shows it as it is (a layer that never became ready).
   */
  render(t, playing, { force = false } = {}) {
    const s0 = this.stateAt(t);
    if (!force) {
      this.lifecycle(t, { unmount: false });
      const blocked = this.blockers(s0, playing);
      if (blocked.length) {
        this.prepare(s0);
        this.syncApproximate(t, false);
        if (!this.blocked) this.blocked = { since: performance.now(), t };
        this.blocked.list = blocked;
        this.blocked.t = t;
        this.updateLoading();
        // paused, nothing else renders: look again shortly until the frame can be shown
        // (and say so once it shows: the toolbar and state follow the frame on screen, not the one asked for)
        if (!playing && !this.retryTimer) this.retryTimer = setTimeout(() => { this.retryTimer = 0; if (this.plan && !this.clock.playing && this.blocked && this.render(this.clock.time(), false)) this.emit(); }, 50);
        return false;
      }
    }
    if (this.blocked) { this.stats.waitMs = (this.stats.waitMs ?? 0) + (performance.now() - this.blocked.since); this.blocked = null; this.lateUpdate = null; }
    this.lifecycle(t);
    this.dropRetired();
    this.placeDecoders(t);
    const s = s0;
    const visible = new Map(s.layers.map(l => [l.clipId, l]));
    for (const [id, rec] of this.clips) {
      const l = visible.get(id);
      if (rec.kind === "overlay") {
        const local = l ? l.local : (t < rec.layer.at ? 0 : frameTime(rec.layer.duration - 1 / this.plan.fps, this.plan.fps));
        this.applyOverlay(rec, local, Boolean(l));
        continue;
      }
      if (l) {
        this.applyMedia(rec, l, playing);
        if (rec.group) rec.ready = rec.el.tagName === "VIDEO" ? rec.el.readyState >= 2 : Boolean(rec.painted);
        else if (rec.el.tagName === "VIDEO" && rec.el.readyState >= 2) rec.ready = true;
        rec.box.style.visibility = rec.ready ? "visible" : "hidden";
        if (!rec.ready) this.stats.blankLayers = (this.stats.blankLayers ?? 0) + 1; // shown without a picture (forced)
      } else {
        rec.box.style.visibility = "hidden";
        // preloaded: parked on its first frame (or its last, once passed)
        if (rec.el.tagName === "VIDEO") {
          const target = t < rec.layer.at ? (rec.layer.in ?? 0) : (rec.layer.in ?? 0) + rec.layer.duration;
          if (!rec.el.paused) rec.el.pause();
          if (!rec.seeking && Math.abs(rec.el.currentTime - target) > 0.1 && rec.el.readyState >= 1) this.hardSeek(rec, target);
        }
      }
    }
    this.syncApproximate(t, playing);
    this.t = s.t;
    this.shownT = s.t;
    this.seekTarget = null;
    this.updateLoading();
    return true;
  }

  tick() {
    this.raf = 0;
    let t = this.clock.time();
    const end = this.loop?.to ?? this.range.to;
    if (t >= end) {
      if (this.loop && this.clock.playing) {
        // still playing, so play() would do nothing: the next frame is asked for here
        this.seek(this.loop.from);
        if (this.mix?.paused) this.startMix().catch(err => this.log.warn("the mix did not start again", { error: err.message }));
        this.raf = requestAnimationFrame(() => this.tick());
        return;
      }
      t = end;
      this.pause();
      this.clock.set(end);
    }
    // while waiting, the frame asked for is the held one, however long the page was busy since the last tick (the
    // clock runs between ticks: rendering at it would seek the pictures ahead, then back to the hold)
    const held = this.stalled ? this.seekTarget ?? this.stallAt : null;
    if (held !== null && held !== undefined) { this.clock.set(held); t = held; }
    if (!this.render(t, this.clock.playing)) {
      // stall on the last frame shown: the clock holds, the sound waits, a calm badge says what is loading
      const b = this.blocked;
      if (!this.stalled) {
        this.stalled = true;
        this.stallHold = true;
        this.stats.stalls = (this.stats.stalls ?? 0) + 1;
        (this.stats.stallLog ??= []).push({ t: Math.round(t * 1000) / 1000, why: b.list.slice(0, 4) });
        if (this.stats.stallLog.length > 20) this.stats.stallLog.shift();
        this.mix?.pause();
      }
      // the clock holds on the frame on screen, or on the frame a seek asked for (never back to before the seek)
      this.clock.set(this.seekTarget ?? (this.stallAt ??= this.onScreenAt(t)));
      const waited = performance.now() - b.since;
      for (const x of b.list) {
        const rec = this.clips.get(x.clip);
        if (!rec || rec.giveUp) continue;
        // a page that never draws is shown as it is; a missing file is waited for (it is being fetched, first)
        if (x.why === "page" && waited > GIVE_UP_MS) { rec.giveUp = true; this.log.warn("preview overlay never drew; showing it as it is", { t, clip: x.clip }); }
        // a stored file whose element never reaches its frame: loaded again, once
        else if (["data", "seeking", "frame"].includes(x.why) && waited > RELOAD_STUCK_MS && !rec.reloaded) { rec.reloaded = true; this.reloadElement(rec); }
      }
    } else if (this.stalled) {
      this.stalled = false;
      this.stallAt = null;
      this.stallHold = false;
      this.catchUp();
      if (this.mix) { this.mix.currentTime = this.clock.time(); this.startMix().catch(() => {}); }
    }
    this.collectQuality();
    this.emitThrottled();
    if (performance.now() - (this.prefetchAt ?? 0) > 250) { this.prefetchAt = performance.now(); this.loader?.tick(this.clock.time(), { playing: this.clock.playing, rate: this.clock.rate }); }
    if (this.clock.playing) this.raf = requestAnimationFrame(() => this.tick());
  }

  /**
   * After a stall: a picture that kept its frame a little ahead of the held clock (prepare's "hold") is not taken
   * back; the clock moves up to it instead, and the sound with it. Returns the seconds moved.
   */
  /**
   * Where the picture on screen is, at clock time t: the last frame committed, or later when the page was busy (a
   * long task) while its videos played on by themselves; then the furthest-behind playing picture says. The clock
   * holds there: holding it on an older committed frame would seek those videos back over frames already shown.
   */
  onScreenAt(t) {
    let at = this.shownT ?? t;
    const on = [];
    for (const l of this.stateAt(t).layers) {
      const rec = this.clips.get(l.clipId);
      const v = rec?.kind === "media" && rec.ready ? this.videoOf(rec) : null;
      if (!v || v.tagName !== "VIDEO") continue;
      // the frame the decoder last presented (even while it seeks); else where a settled element stands
      const shown = this.presented?.get(v) ?? (v.seeking || v.readyState < 2 ? null : v.currentTime);
      if (shown !== null && shown !== undefined) on.push(t + (shown - l.sourceTime));
    }
    if (on.length) at = Math.max(at, Math.min(...on));
    return Math.min(Math.max(at, this.range.from), t);
  }

  /** Remember each video's last presented frame (requestVideoFrameCallback, where the browser has it). */
  trackPresented(v) {
    if (typeof v.requestVideoFrameCallback !== "function") return;
    this.presented ??= new WeakMap();
    const seen = (_now, md) => { this.presented.set(v, md.mediaTime); if (!this.destroyed) v.requestVideoFrameCallback(seen); };
    v.requestVideoFrameCallback(seen);
  }

  catchUp() {
    const t = this.clock.time();
    let ahead = 0;
    for (const l of this.stateAt(t).layers) {
      const rec = this.clips.get(l.clipId);
      const v = rec?.kind === "media" ? this.videoOf(rec) : null;
      if (!v || v.seeking) continue;
      const d = v.currentTime - l.sourceTime;
      if (d > 0 && d < AHEAD_HOLD) ahead = Math.max(ahead, d);
    }
    if (ahead > 0.5 / this.plan.fps) {
      this.clock.set(Math.min(this.range.to, t + ahead));
      this.syncApproximate(this.clock.time(), this.clock.playing);
    }
    return ahead;
  }

  /** Load a media element's file again (its src, then its frame): an element stuck without its frame. */
  reloadElement(rec) {
    const v = this.videoOf(rec);
    if (!v || v.tagName !== "VIDEO") return;
    const src = this.mediaSrc(this.manifest.media?.[rec.layer.media]);
    if (!src) return;
    this.log.warn("preview media element stuck; loading it again", { clip: rec.layer.clipId, readyState: v.readyState });
    const owner = rec.group ? this.decoders.get(rec.group)?.host ?? rec : rec;
    v.src = src;
    v.load?.();
    owner.seeking = false;
    const l = this.stateAt(this.clock.time()).layers.find(x => x.clipId === owner.layer.clipId);
    this.hardSeek(owner, l?.sourceTime ?? owner.layer.in ?? 0);
  }

  collectQuality() {
    let dropped = 0, total = 0;
    for (const rec of this.clips.values()) {
      const q = rec.kind === "media" && rec.el.getVideoPlaybackQuality?.();
      if (q) { dropped += q.droppedVideoFrames; total += q.totalVideoFrames; }
    }
    this.stats.dropped = dropped;
    this.stats.total = total;
  }

  // ── control ──

  async play() {
    if (this.clock.playing || this.starting) return;
    if (this.preparing && !this.preparing.ready) {
      // Play is offered once the files are in; asked early (a key), it starts when they are
      if (this.playQueued) return;
      this.playQueued = true;
      this.emit();
      try { await this.gate; } finally { this.playQueued = false; }
      if (this.clock.playing || !this.plan) return;
    }
    if (this.clock.time() >= (this.loop?.to ?? this.range.to) - 1e-3) await this.seek(this.loop?.from ?? this.range.from);
    this.stats.maxOffsetMs = 0;
    const mix = this.mix;
    if (mix) {
      mix.playbackRate = this.clock.rate;
      mix.currentTime = this.clock.time();
    }
    const starting = this.starting = {};
    this.emit();
    // both at once, still inside the person's click: the browser may refuse a sound started later
    await this.soundStarts(Promise.all([mix && this.startMix(), this.audioContext?.resume?.()]));
    if (this.starting !== starting || this.destroyed) return; // stopped while the sound was starting
    this.starting = null;
    this.clock.play();
    if (this.mix && this.mix !== mix) { this.mix.currentTime = this.clock.t0; this.startMix().catch(() => {}); } // a newer plan came in meanwhile
    this.emit();
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(() => this.tick());
  }

  /** Starts the mix. Until it really plays, the clock runs by itself; a mix that comes late joins at the picture's time. */
  startMix() {
    const mix = this.mix, waits = this.mixWaits = {};
    const settled = (plays) => {
      if (this.mixWaits !== waits) return;
      const t = this.clock.time(); // read before the mix leads again
      this.mixWaits = null;
      if (plays && this.clock.playing && this.mix === mix && Math.abs(mix.currentTime - t) > 0.15) mix.currentTime = t;
    };
    const started = Promise.resolve(mix.play());
    started.then(() => settled(true), () => settled(false));
    return started;
  }

  /** Where the mix is, for the clock to follow; null while it can't say (paused, seeking, or asked to play and not playing yet). */
  mixTime() {
    const { mix } = this;
    return mix && !this.mixWaits && !mix.paused && !mix.seeking && mix.readyState >= 2 ? mix.currentTime : null;
  }

  /** Waits for sound to start, but not longer than SOUND_START_MS: the sound system can take its time or never answer, and the picture plays without it. */
  async soundStarts(started) {
    let timer;
    const late = new Promise(resolve => { timer = setTimeout(() => resolve("late"), SOUND_START_MS); });
    try {
      if (await Promise.race([started, late]) === "late") this.log.warn("the sound is not ready yet, the picture starts without it");
    } catch (err) { this.log.warn("the sound did not start (the browser may need a click first)", { error: err.message }); }
    finally { clearTimeout(timer); }
  }

  pause() {
    if (this.starting) { this.starting = null; this.mix?.pause(); this.emit(); return; }
    if (!this.clock.playing) return;
    this.clock.pause();
    this.stallHold = false;
    this.loader?.tick(this.clock.time(), { playing: false, rate: this.clock.rate });
    this.mix?.pause();
    for (const s of this.sounds?.values() ?? []) s.el.pause();
    this.render(this.clock.time(), false);
    this.emit();
  }

  toggle() { return this.clock.playing || this.starting ? this.pause() : this.play(); }

  /** Seek to t (clamped to the range, snapped to the frame grid); resolves once media and overlays show that frame. */
  async seek(t, { settle = true } = {}) {
    const started = performance.now();
    const before = this.t;
    const ft = frameTime(Math.min(Math.max(this.range.from, Number(t) || 0), this.range.to), this.plan.fps);
    this.clock.set(ft);
    this.stallHold = false; // a seek asked for: every layer goes to its exact frame
    this.seekTarget = ft;   // held there until its frame is shown
    this.stallAt = null;
    this.loader?.tick(ft, { playing: this.clock.playing, rate: this.clock.rate });
    if (this.mix) this.mix.currentTime = ft;
    for (const rec of this.clips.values()) rec.giveUp = false;
    this.render(ft, this.clock.playing);
    this.emit();
    if (settle && !this.clock.playing) {
      await this.settled();
      // a held frame (never blank) shows later than the emit above: tell the listeners where it really is now
      if (this.t !== undefined && this.t !== before) this.emit();
    }
    this.stats.lastSeekMs = Math.round(performance.now() - started);
    return this.t;
  }

  step(frames) { return this.seek(this.clock.time() + frames / this.plan.fps); }

  setRate(rate) {
    this.clock.setRate(rate);
    if (this.mix) this.mix.playbackRate = rate;
    this.emit();
  }

  setLoop(range) { this.loop = range ? { from: Math.max(this.range.from, range.from), to: Math.min(this.range.to, range.to) } : null; this.emit(); }

  setGuides(guides) { this.guides = { ...this.guides, ...guides }; this.render(this.clock.time(), this.clock.playing); this.emit(); }

  /** Resolves when every visible layer shows the current frame (videos seeked and painted, pages drawn), or after `timeoutMs`. */
  async settled({ timeoutMs = 8000 } = {}) {
    const until = performance.now() + timeoutMs;
    for (;;) {
      const committed = this.render(this.clock.time(), this.clock.playing, { force: performance.now() > until });
      if (!committed) { await new Promise(r => setTimeout(r, 30)); continue; }
      const waiting = this.unsettled();
      if (!waiting.length) {
        // the overlays' answers came in after that render: draw once more so every layer's visibility follows them,
        // let the page paint it, and look again (a caption must show the seek's state, not the one before)
        if (!this.render(this.clock.time(), this.clock.playing)) continue;
        await painted();
        if (!this.unsettled().length) return true;
        continue;
      }
      if (performance.now() > until) { this.log.warn("preview frame not settled", { t: this.t, waiting: waiting.map(r => r.layer.clipId) }); return false; }
      await new Promise(r => setTimeout(r, 30));
    }
  }

  /**
   * The layers not yet showing the frame at this.t: a visible video not ready or seeking, a visible page whose drawn
   * frame is not the one asked for (or is drawn but still hidden), and any page or retired layer still showing
   * though not visible at t (a caption that ended).
   */
  unsettled() {
    const visible = new Set(this.stateAt(this.t).layers.map(l => l.clipId));
    const out = [];
    for (const r of this.clips.values()) {
      const on = visible.has(r.layer.clipId);
      if (r.kind === "overlay") {
        if (r.error) continue;
        if (on ? r.shown !== r.want || r.pending || r.el.style.opacity !== "1" : r.el.style.opacity === "1") out.push(r);
        continue;
      }
      if (!on) continue;
      if (!r.ready || r.seeking || (r.el.tagName === "VIDEO" && r.el.seeking)
        || (r.group && (this.decoders.get(r.group)?.host.seeking || this.decoders.get(r.group)?.video.seeking))) out.push(r);
    }
    for (const r of this.retired ?? []) out.push(r);
    return out;
  }

  // ── state ──

  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  emit() { for (const fn of this.listeners) { try { fn(this.state()); } catch (err) { this.log.warn("preview listener failed", { error: err.message }); } } }

  emitThrottled() {
    const now = performance.now();
    if (now - (this.lastEmit ?? 0) < 100) return;
    this.lastEmit = now;
    this.emit();
  }

  /** The bounded state `studio.preview.state` reports. */
  state() {
    if (!this.plan) return { loaded: false };
    const t = this.t ?? this.clock.time();
    const fid = this.manifest.fidelity ?? [];
    const approximated = [...new Set(fid.filter(f => f.class !== "E").map(f => `${f.effect} (${f.class})`))];
    return {
      loaded: true, t: Math.round(t * 1000) / 1000, playing: this.clock.playing, starting: Boolean(this.starting), rate: this.clock.rate, quality: this.quality ?? "540p", qualityNote: this.qualityNote(), qualityProgress: this.qualityProgress(),
      duration: this.plan.duration, range: this.range, loop: this.loop, format: this.plan.format.id, fps: this.plan.fps,
      planKey: this.manifest.planKey, revision: this.manifest.revision, tier: this.manifest.tier, audio: this.audioMode, exactAudio: Boolean(this.exactAvailable), layers: this.layers(), liveSources: [...(this.sounds?.values() ?? [])].filter(x => !x.el.paused).length,
      scene: sceneAt(this.plan, t)?.id ?? null,
      buffering: [...this.clips.values()].some(r => r.kind === "media" && (r.seeking || !r.ready) && visibleAt(r.layer, t)),
      droppedFrames: this.stats.dropped, totalFrames: this.stats.total, maxOffsetMs: Math.round(this.stats.maxOffsetMs),
      loading: this.loading.slice(0, 10), decoders: this.decoders.size,
      lastSeekMs: this.stats.lastSeekMs, overlayErrors: [...this.clips.values()].filter(r => r.kind === "overlay" && r.error).map(r => ({ clip: r.layer.clipId, error: r.error })).slice(0, 10),
      approximated, stalled: Boolean(this.stalled), stalls: this.stats.stalls ?? 0, stallLog: this.stats.stallLog ?? [], waitMs: Math.round(this.stats.waitMs ?? 0), blankLayers: this.stats.blankLayers ?? 0,
      preparing: this.preloadState(), playQueued: Boolean(this.playQueued),
      backSeeks: this.stats.backSeeks ?? 0, holds: this.stats.holds ?? 0, mediaErrors: this.stats.mediaErrors ?? [], updating: this.updating ?? null, lateUpdate: this.lateUpdate ?? null,
      files: this.loader?.state() ?? null,
    };
  }

  frameState(t = this.t) { return frameSummary(this.plan, t); }

  scenes() { return (this.plan?.scenes ?? []).map((s, i, all) => ({ id: s.id, title: s.title ?? s.id, start: s.start, end: all[i + 1]?.start ?? this.plan.duration })); }
}
