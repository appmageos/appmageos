// What the preview fetches, when, and from where it plays it ("rethink the preview's loading and
// caching end to end"). Every file the plan plays is fetched whole, once, into the MediaStore, and plays from there:
// - the playhead's next files first (`urgent`: needed within the look-ahead horizon), on 2-4 connections (more when
//   the round trip is long, so a high-latency link stays full);
// - then the whole film in the background (`idle`, at low priority, one or two connections, paused for urgent work),
//   so a session becomes fully offline-fast;
// - at 1080p, a take's 540p file is what it needs; its 1080p one (`upgrade`) is fetched with what bandwidth is left,
//   and the take plays it once it is in (adapting to the link: a slow one stays on 540p and never stalls).
// The horizon grows with how much of the measured throughput playing needs (bytes per film second × rate). Whole-file
// GETs need no Range support from a proxy in between. A file still being made (503) or failing is tried again later.
// After an edit, a file whose id is unchanged is not fetched again: ids name content (PreviewLive.fileId).
// Framework-free; fetch, timers and the store are injected. `schedule` is pure (the tests drive it directly).
import { preloadPlan, withQuality } from "./PreviewEngine.js";

const NOOP_LOG = { debug() {}, info() {}, warn() {}, error() {} };
export const HORIZON_MIN = 30, HORIZON_MAX = 240;
const IDLE_CONNS = 2;
const ABORT_IDLE_ABOVE = 512 * 1024; // urgent work waiting: an idle fetch with more than this left gives its slot up
const RETRY_MS = [2000, 4000, 8000, 15000, 30000];
const GONE_AFTER = 4; // failures (not "being made") after which a file is left to its element: never waited for again

/** The connections to use: more on a long round trip (each keeps about one bandwidth×RTT in flight). */
/** s: an urgent file used this soon has the link to itself (background fetches pause and give their bandwidth up). */
export const PRESS_S = 15;

export function connectionsFor(rttMs) { return rttMs === null || rttMs === undefined ? 3 : rttMs >= 150 ? 4 : rttMs >= 60 ? 3 : 2; }

/** Seconds (film time) until a want is next used from t: 0 while on, Infinity when only used before t. */
export function untilUse(w, t) {
  let best = Infinity;
  for (const [a, b] of w.spans ?? [[w.at, w.at]]) {
    if (Math.max(a, b) <= t && b !== a) continue;
    if (a <= t && t < b) return 0;
    if (a >= t) best = Math.min(best, a - t);
  }
  return best;
}

/**
 * How far ahead (film seconds) the playhead's files are urgent: 30 s when playing takes little of the link, up to
 * 240 s when it takes most of it. `filmBps`: bytes per film second the plan needs; `throughput`: measured bytes/s.
 */
export function horizonFor({ filmBps = 0, rate = 1, throughput = null }) {
  if (!throughput || throughput <= 0) return HORIZON_MIN + 30;
  const share = (filmBps * Math.max(rate, 0.25)) / throughput;
  return Math.round(Math.max(HORIZON_MIN, Math.min(HORIZON_MAX, HORIZON_MIN + 150 * share)));
}

/**
 * The fetches to start and abort now. Pure.
 * @param {object} o
 * @param {Array} o.wants      [{id, url, kind: "media"|"audio"|"page"|"hd", spans, at, bytes, made, hdId}]
 * @param {(id: string) => boolean} o.have
 * @param {Map<string, {cls: string, remaining: number}>} o.inflight
 * @param {Map<string, number>} [o.failedUntil]  id -> time before which it is not tried again
 * @returns {{start: Array<{want: object, cls: string}>, abort: string[], horizon: number}}
 */
export function schedule({ wants, have, inflight, failedUntil = new Map(), t = 0, rate = 1, throughput = null, rttMs = 0, quality = "540p", filmBps = 0, now = 0, idle = true }) {
  const horizon = horizonFor({ filmBps, rate, throughput });
  const conns = connectionsFor(rttMs);
  const open = w => !have(w.id) && !inflight.has(w.id) && !((failedUntil.get(w.id) ?? 0) > now);
  const hdIn = new Set(wants.filter(w => w.kind === "hd" && have(w.id)).map(w => w.base));
  // a take whose 1080p file is in needs nothing else; one whose 540p file is in needs nothing more to play
  const required = wants.filter(w => w.kind !== "hd" && !(w.kind === "media" && hdIn.has(w.id)));
  // at the same moment: the picture first (a take, a still), then pages, then sound (which can stream meanwhile)
  const rank = { media: 0, hd: 0, page: 1, audio: 2 };
  const order = (a, b) => a.d - b.d || (rank[a.w.kind] ?? 1) - (rank[b.w.kind] ?? 1) || a.w.at - b.w.at || a.w.url.localeCompare(b.w.url);
  const withD = list => list.map(w => ({ w, d: untilUse(w, t) }));
  const urgent = withD(required.filter(open)).filter(x => x.d <= horizon).sort(order);
  const start = [];
  let free = conns - inflight.size;
  for (const x of urgent) { if (free <= 0) break; start.push({ want: x.w, cls: "urgent" }); free--; }
  const waiting = urgent.length - start.length;
  const abort = [];
  // a file the picture needs within PRESS_S (fetching or waiting): the whole link is its; the background yields
  const byId = new Map(wants.map(w => [w.id, w]));
  const pressing = urgent.some(x => x.d <= PRESS_S)
    || [...inflight].some(([id, f]) => f.cls === "urgent" && byId.has(id) && untilUse(byId.get(id), t) <= PRESS_S);
  if (waiting > 0 || pressing) {
    // urgent work cannot start: background fetches with much left give their connection up (they start again later)
    let need = pressing ? Infinity : waiting;
    for (const [id, f] of inflight) if (need > 0 && f.cls !== "urgent" && f.remaining > ABORT_IDLE_ABOVE) { abort.push(id); need--; }
    return { start, abort, horizon };
  }
  if (!idle) return { start, abort, horizon };
  // the background: 1080p files for the horizon first (when at 1080p), then the rest of the film, then all 1080p
  const background = [];
  if (quality === "1080p") for (const x of withD(wants.filter(w => w.kind === "hd" && w.made && open(w))).filter(x => x.d <= horizon).sort(order)) background.push({ want: x.w, cls: "upgrade" });
  // at 1080p a take beyond the horizon is filled with its 1080p file directly (its 540p one would only be replaced)
  const hdMadeFor = new Set(quality === "1080p" ? wants.filter(w => w.kind === "hd" && w.made).map(w => w.base) : []);
  for (const x of withD(required.filter(w => open(w) && !(w.kind === "media" && hdMadeFor.has(w.id)))).filter(x => x.d > horizon).sort(order)) background.push({ want: x.w, cls: "idle" });
  if (quality === "1080p") for (const x of withD(wants.filter(w => w.kind === "hd" && w.made && open(w))).filter(x => x.d > horizon).sort(order)) background.push({ want: x.w, cls: "upgrade" });
  let busy = [...inflight.values()].filter(f => f.cls !== "urgent").length;
  for (const b of background) {
    if (free <= 0 || busy >= IDLE_CONNS) break;
    start.push(b); free--; busy++;
  }
  return { start, abort, horizon };
}

/**
 * Every file a manifest plays, as wants: the 540p (base) media, the live mix's sources or the exact mix, the overlay
 * pages and their files, and the 1080p files (`hd`, with the 540p file they replace in `base`). `ids` from the
 * manifest name each file's content; without one (a bundle, an older server) a file is named by `fallbackId(url)`
 * (the loader's: its absolute URL, so two links' "media/x.mp4" are never taken for each other).
 */
export function wantsOf(raw, { audioMode = "live", fallbackId = u => u } = {}) {
  const base = withQuality(raw, "540p");
  const ids = new Proxy(raw.ids ?? {}, { get: (o, k) => o[k] ?? fallbackId(k) });
  const sizes = raw.sizes ?? {};
  const mediaUrls = new Set(Object.values(base.media ?? {}));
  const pageUrls = new Set([...Object.values(raw.overlays ?? {}).map(o => o.url), ...Object.values(raw.pageFiles ?? {}).flat()]);
  const out = preloadPlan(base, { audioMode }).map(f => ({ ...f, id: ids[f.url], kind: mediaUrls.has(f.url) ? "media" : pageUrls.has(f.url) ? "page" : "audio", made: true }));
  // (a picture a page also uses, e.g. a background a title card draws on, is media: an element plays it, from the
  // store. As "page" it was only warmed in the HTTP cache and its element got no URL at all: test laptop s09d, 2026-12-11)
  const byUrl = new Map(out.map(w => [w.url, w]));
  for (const [rel, hd] of Object.entries(raw.qualities?.["1080p"] ?? {})) {
    const b = byUrl.get(base.media?.[rel]);
    if (!b) continue;
    out.push({ url: hd, id: ids[hd], kind: "hd", base: b.id, spans: b.spans, at: b.at, bytes: typeof sizes[hd] === "number" ? sizes[hd] : null,
      made: !raw.live || typeof sizes[hd] === "number" });
  }
  return out;
}

/** Ids a new manifest plays that the old one did not: what an edit has to fetch. */
export function changedIds(before, after, o = {}) {
  const had = new Set(before ? wantsOf(before, o).map(w => w.id) : []);
  return [...new Set(wantsOf(after, o).map(w => w.id))].filter(id => !had.has(id));
}

/** Measured throughput (bytes/s over the last few seconds a fetch was running) and round trip (time to first byte). */
export class Meter {
  constructor({ now = () => performance.now(), windowMs = 4000 } = {}) { this.now = now; this.windowMs = windowMs; this.chunks = []; this.rtt = null; this.active = 0; this.activeSince = null; this.busyMs = 0; this.marks = []; }
  start() { if (this.active++ === 0) this.activeSince = this.now(); }
  stop() { if (--this.active === 0 && this.activeSince !== null) { this.marks.push([this.activeSince, this.now()]); this.activeSince = null; } }
  bytes(n) { this.chunks.push([this.now(), n]); if (this.chunks.length > 4000) this.chunks.splice(0, 2000); }
  firstByte(ms) { this.rtt = this.rtt === null ? ms : this.rtt * 0.7 + ms * 0.3; }
  /** Bytes/s while fetching, over the window (null before anything came in). */
  throughput() {
    const now = this.now(), from = now - this.windowMs;
    const bytes = this.chunks.filter(([at]) => at >= from).reduce((n, [, b]) => n + b, 0);
    let busy = this.activeSince !== null ? now - Math.max(from, this.activeSince) : 0;
    this.marks = this.marks.filter(([, b]) => b >= from);
    for (const [a, b] of this.marks) busy += b - Math.max(a, from);
    if (bytes <= 0 || busy < 200) return this.last ?? null;
    this.last = bytes / (busy / 1000);
    return this.last;
  }
}

export class PreviewLoader {
  /**
   * @param {object} o
   * @param {object} o.store      MediaStore / MemoryStore (opened)
   * @param {(rel: string) => string} o.url   a manifest-relative url, absolute
   * @param {(url: string) => void} [o.onAvailable]  a file can play now (rel url)
   */
  constructor({ store, url, log = NOOP_LOG, fetch = (...a) => globalThis.fetch(...a), onAvailable = () => {}, onProgress = () => {}, now = () => performance.now(),
    timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id) } }) {
    Object.assign(this, { store, toAbs: url, log, fetchFn: fetch, onAvailable, onProgress, now, timers });
    this.meter = new Meter({ now });
    this.wants = [];
    this.byUrl = new Map();
    this.inflight = new Map();  // id -> {cls, remaining, got, bytes, controller, url}
    this.failedUntil = new Map();
    this.failures = new Map();
    this.gone = new Set(); // ids the server does not have (404) or that kept failing: the element tries them itself
    this.session = new Map();   // id -> blob: URL of a file the store refused (kept for this visit)
    this.warmed = new Set();    // page ids fetched into the HTTP cache (pages play from it: an iframe loads by url)
    this.waiters = new Set();
    this.stats = { fetched: 0, bytes: 0, aborted: 0, failed: 0, reused: 0 };
    this.t = 0; this.rate = 1; this.playing = false; this.quality = "540p";
    this.fallbackId = u => `url:${this.toAbs(u)}`;
  }

  /** Follow a manifest (the first, or a newer one): its wants, their ids pinned in the store, stored ones ready to play. */
  async setPlan(raw, { quality = this.quality, audioMode = "live" } = {}) {
    this.quality = quality;
    const wants = wantsOf(raw, { audioMode, fallbackId: this.fallbackId });
    const reused = wants.filter(w => this.has(w.id)).length;
    this.wants = wants;
    // the plan before stays known for a moment: its elements keep playing until the switch (urls never change meaning)
    this.prevByUrl = this.byUrl;
    this.byUrl = new Map(wants.map(w => [w.url, w]));
    const required = wants.filter(w => w.kind !== "hd");
    const known = required.filter(w => typeof w.bytes === "number");
    const avg = known.length ? known.reduce((n, w) => n + w.bytes, 0) / known.length : 0;
    const duration = Math.max(1, raw.plan?.duration ?? 1);
    this.filmBps = required.reduce((n, w) => n + (w.bytes ?? avg), 0) / duration;
    this.stats.reused = reused;
    // a stored file plays from its blob: URL (made from the stored blob; no data is read): the playhead's now, the
    // rest just after, so a second visit opens without reading a few hundred entries first
    await this.materialize(wants.filter(w => untilUse(w, this.t) <= 20));
    this.materialize(wants);
    await this.store.pin?.(wants.map(w => w.id)).catch(() => {});
    // files no plan wants any more: stop fetching them
    const ids = new Set(wants.map(w => w.id));
    for (const [id, f] of this.inflight) if (!ids.has(id)) { f.controller.abort(); }
    this.pump();
    return { wants: wants.length, reused };
  }

  /**
   * Learn a newer plan's files before switching to it (PreviewEngine.prepareFor): its wants are added to the current
   * ones (nothing dropped, nothing unpinned), so need() can fetch them while the current plan plays.
   */
  async addPlan(raw, { audioMode = "live" } = {}) {
    const have = new Set(this.wants.map(w => w.id));
    const extra = wantsOf(raw, { audioMode, fallbackId: this.fallbackId }).filter(w => !have.has(w.id));
    this.wants = [...this.wants, ...extra];
    for (const w of extra) this.byUrl.set(w.url, w);
    await this.materialize(extra);
    await this.store.pin?.([...this.store.pinned ?? [], ...extra.map(w => w.id)]).catch(() => {});
    return extra.length;
  }

  want(url) { return this.byUrl.get(url) ?? this.prevByUrl?.get(url) ?? null; }

  /**
   * Make blob: URLs for wants already in the store (one read for all), and tell the engine they can play. Wants
   * whose URL exists are skipped.
   */
  async materialize(wants) {
    const ids = [...new Set(wants.filter(w => w.kind !== "page" && this.store.has(w.id) && !this.store.urlNow(w.id)).map(w => w.id))];
    if (!ids.length) return 0;
    const got = new Set(await (this.store.urlsFor ? this.store.urlsFor(ids) : Promise.resolve([])).catch(err => { this.log.warn("stored files not opened; fetching them again", { files: ids.length, error: err?.message }); return []; }));
    // a stored file the browser would not open is fetched again (never "stored" but unplayable for ever)
    for (const id of ids) if (!got.has(id)) this.store.forget?.(id);
    if (got.size < ids.length) this.pump();
    for (const w of this.wants) if (got.has(w.id)) this.announce(w);
    if (got.size) this.settleWaiters();
    return got.size;
  }

  /**
   * A stored copy the browser could not decode: dropped from the store and fetched again from the server (urgent
   * when it is near the playhead). Resolves when it is in again (or after `timeoutMs`).
   */
  async refetch(url, { timeoutMs = 30_000 } = {}) {
    const w = this.want(url);
    if (!w) return false;
    const blob = this.session.get(w.id);
    if (blob) { URL.revokeObjectURL(blob); this.session.delete(w.id); }
    this.warmed.delete(w.id);
    this.failedUntil.delete(w.id);
    this.inflight.get(w.id)?.controller.abort();
    await this.store.delete(w.id).catch(() => {});
    this.stats.refetched = (this.stats.refetched ?? 0) + 1;
    return this.need([url], { timeoutMs });
  }

  /** Tell the engine a file can play (its failure never stops the loader). */
  announce(w) {
    try { this.onAvailable(w.url, w); } catch (err) { this.log.warn("preview: a file that came in was not taken up", { url: w.url, error: err?.message }); }
  }

  /** Whether a file is in the store (or a page in the HTTP cache): it is not fetched again. */
  stored(id) { return this.session.has(id) || this.warmed.has(id) || this.store.has(id); }
  /** Whether a file can play now (a page: fetched; anything else: its blob: URL made). */
  has(id) { return this.session.has(id) || this.warmed.has(id) || Boolean(this.store.urlNow(id)); }
  available(url) { const w = this.want(url); return w ? this.has(w.id) : false; }
  /** A file the loader gave up on (missing on the server, or failing): its element loads it from the network. */
  isGone(url) { const w = this.want(url); return Boolean(w && this.gone.has(w.id)); }
  /** Nothing to wait for: in, or given up (a missing file must never hold Play or a frame for ever). */
  done(url) { return !this.want(url) || this.available(url) || this.isGone(url); }
  /** The URL an element plays a file from: its blob: URL when it is in, else null. */
  srcFor(url) {
    const w = this.want(url);
    if (!w) return null;
    // a page file is fetched into the HTTP cache, not the store: its network URL (answered from that cache)
    return this.session.get(w.id) ?? this.store.urlNow(w.id) ?? (this.gone.has(w.id) || this.warmed.has(w.id) ? this.toAbs(w.url) : null);
  }
  idOf(url) { return this.want(url)?.id ?? url; }

  /** The playhead moved (or play started/stopped): look again at what to fetch. */
  tick(t, { playing = this.playing, rate = this.rate } = {}) {
    this.t = t; this.playing = playing; this.rate = rate;
    this.pump();
  }

  /** Bytes of `urls` in (done, or arrived so far) over their total, for "Preparing n%". */
  progress(urls) {
    let want = 0, got = 0;
    for (const u of urls) {
      const w = this.byUrl.get(u);
      if (!w) continue;
      const f = this.inflight.get(w.id);
      const size = w.bytes ?? f?.bytes ?? 0;
      want += size;
      got += this.has(w.id) ? size : Math.min(size, f?.got ?? 0);
    }
    const total = urls.length, done = urls.filter(u => this.available(u)).length;
    return { fraction: want > 0 ? Math.min(1, got / want) : total ? done / total : 1, done, total };
  }

  /**
   * Resolves when every one of `urls` is in (fetched first, ahead of everything else), or with false after
   * `timeoutMs`. The preload gate and the update's switch wait on this.
   */
  need(urls, { timeoutMs = Infinity } = {}) {
    const list = urls.filter(u => this.want(u));
    if (list.every(u => this.done(u))) return Promise.resolve(true);
    return new Promise(resolve => {
      const w = { urls: new Set(list), resolve };
      this.waiters.add(w);
      if (Number.isFinite(timeoutMs)) w.timer = this.timers.setTimeout(() => { this.waiters.delete(w); resolve(false); }, timeoutMs);
      this.pump();
    });
  }

  /** The wants of `urls` first, whatever the playhead: they become urgent (used by need()). */
  urgentUrls() { const s = new Set(); for (const w of this.waiters) for (const u of w.urls) if (!this.done(u)) s.add(u); return s; }

  settleWaiters() {
    for (const w of [...this.waiters]) if ([...w.urls].every(u => this.done(u))) { this.waiters.delete(w); this.timers.clearTimeout(w.timer); w.resolve(true); }
  }

  pump() {
    if (this.stopped) return;
    const forced = this.urgentUrls();
    const now = this.now();
    // files a gate waits on come first: they count as used now
    const wants = forced.size ? this.wants.map(w => (forced.has(w.url) ? { ...w, spans: [[this.t, this.t + 1]], at: this.t } : w)) : this.wants;
    // stored files near the playhead whose URL is not made yet: made now (no fetch)
    const unopened = this.wants.filter(w => !this.has(w.id) && this.store.has(w.id));
    if (unopened.length) this.materialize(unopened);
    const { start, abort, horizon } = schedule({ wants, have: id => this.stored(id), inflight: this.inflight, failedUntil: this.failedUntil, t: this.t, rate: this.rate,
      throughput: this.meter.throughput(), rttMs: this.meter.rtt, quality: this.quality, filmBps: this.filmBps, now });
    this.horizon = horizon;
    for (const id of abort) { const f = this.inflight.get(id); if (f) { f.aborted = true; f.controller.abort(); this.stats.aborted++; } }
    for (const { want, cls } of start) this.fetchOne(want, cls);
  }

  async fetchOne(w, cls) {
    const controller = new AbortController();
    const f = { cls, remaining: w.bytes ?? Infinity, got: 0, bytes: w.bytes, controller, url: w.url };
    this.inflight.set(w.id, f);
    const started = this.now();
    this.meter.start();
    let ok = false;
    try {
      const r = await this.fetchFn(this.toAbs(w.url), { signal: controller.signal, priority: cls === "urgent" ? "high" : "low" });
      this.meter.firstByte(this.now() - started);
      if (r.status === 503) { await r.body?.cancel?.(); throw Object.assign(new Error("being made"), { retryMs: Math.max(1000, Number(r.headers?.get?.("Retry-After") ?? 2) * 1000) }); }
      if (!r.ok) { await r.body?.cancel?.(); throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status }); }
      const length = Number(r.headers?.get?.("Content-Length")) || null;
      if (length) { f.bytes = length; f.remaining = length; }
      const type = r.headers?.get?.("Content-Type") ?? "";
      // (a body the browser does not stream, or an empty one: read whole)
      const counted = !r.body ? new Response(await r.blob()).body ?? new ReadableStream({ start: c => c.close() }) : r.body.pipeThrough(new TransformStream({ transform: (chunk, out) => {
        f.got += chunk.byteLength; f.remaining = Math.max(0, (f.bytes ?? f.got) - f.got); this.meter.bytes(chunk.byteLength); this.onProgress(w.url);
        out.enqueue(chunk);
      } }));
      if (w.kind === "page") { await counted.pipeTo(new WritableStream()); this.warmed.add(w.id); }
      else {
        // the browser keeps a large response's body on disk; the store then keeps it by id
        const blob = await new Response(counted, { headers: { "Content-Type": type } }).blob();
        const stored = await this.store.put(w.id, blob, { type }).catch(() => false);
        // a stored copy the browser cannot open again (seen with some WebKit storage): the fetched one plays
        const opened = stored && (await this.store.url(w.id).catch(() => null));
        if (!opened) { if (stored) await this.store.delete(w.id).catch(() => {}); this.session.set(w.id, URL.createObjectURL(blob)); }
      }
      ok = true;
      this.stats.fetched++; this.stats.bytes += f.got;
      this.failures.delete(w.id);
    } catch (err) {
      if (!f.aborted && !controller.signal.aborted) {
        const n = (this.failures.get(w.id) ?? 0) + 1;
        this.failures.set(w.id, n);
        if ([403, 404, 410].includes(err.status) || (!err.retryMs && n >= GONE_AFTER)) {
          // not on the server, or failing again and again: its element loads it (and falls back) itself
          this.gone.add(w.id);
          this.failedUntil.set(w.id, Infinity);
          this.log.warn("preview file left to its element", { url: w.url, error: err.message, tries: n });
          this.stats.gone = this.gone.size;
          this.announce(w);
          this.settleWaiters();
        } else {
          this.failedUntil.set(w.id, this.now() + (err.retryMs ?? RETRY_MS[Math.min(n, RETRY_MS.length) - 1]));
          this.stats.failed++;
          if (n === 1 || n % 10 === 0) this.log[err.retryMs ? "debug" : "warn"]("preview file not fetched; trying again", { url: w.url, error: err.message, tries: n });
          this.timers.setTimeout(() => this.pump(), err.retryMs ?? RETRY_MS[Math.min(n, RETRY_MS.length) - 1]);
        }
      }
    } finally {
      this.meter.stop();
      if (this.inflight.get(w.id) === f) this.inflight.delete(w.id);
    }
    if (ok) { this.announce(w); this.settleWaiters(); }
    this.pump();
  }

  state() {
    const required = this.wants.filter(w => w.kind !== "hd");
    const tp = this.meter.throughput();
    return { store: this.store.state?.() ?? null, files: required.length, inStore: required.filter(w => this.has(w.id)).length,
      hd: this.wants.filter(w => w.kind === "hd").length, hdIn: this.wants.filter(w => w.kind === "hd" && this.has(w.id)).length,
      inflight: [...this.inflight.values()].map(f => ({ url: f.url, cls: f.cls, got: f.got, bytes: f.bytes ?? null })).slice(0, 8),
      throughputMbit: tp ? Math.round(tp * 8 / 1e5) / 10 : null, rttMs: this.meter.rtt === null ? null : Math.round(this.meter.rtt), horizon: this.horizon ?? null, ...this.stats };
  }

  stop() {
    this.stopped = true;
    for (const f of this.inflight.values()) f.controller.abort();
    for (const w of this.waiters) { this.timers.clearTimeout(w.timer); w.resolve(false); }
    this.waiters.clear();
    for (const u of this.session.values()) URL.revokeObjectURL(u);
  }
}
