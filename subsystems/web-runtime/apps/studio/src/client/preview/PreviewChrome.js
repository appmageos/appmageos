// The preview's chrome ("calm and easy on the eyes"), one component for the link page, Studio's
// preview pane and fullscreen (Studio UI spec §6.9). The video fills its area; there is no header.
// - One seek toolbar over the bottom of the video holds everything: play/pause, frame steps, time, the scrubber
//   with scene marks, the status (the plan chip), picture (540p/1080p), sound (live/exact), a "more" menu (loop
//   scene, pause while hidden, redactions, speed, host extras such as Share and Checks), fullscreen and a pin.
//   There is no Apply button: both hosts apply a newer revision by itself (PreviewHost).
// - The toolbar hides by itself and shows while the pointer is over the bottom of the video or over it, for a moment
//   after a key, or for good while pinned (its pin button). Hidden, nothing of it covers the video.
// - The scene strip shows while the pointer is over the toolbar's grip (the small bar on its top edge) or the strip,
//   and for good while pinned (click the grip). Clicking a scene seeks there.
// - A newer edit that failed: a small dot in the top corner, its reason on hover (or click); it goes by itself when
//   the host clears the error. An update applied: a short toast ("Updated · s04b") that fades by itself.
// - Pins are remembered per link (localStorage), and so are the viewer's layer toggles: CC on the toolbar, and
//   music, voice, sound effects, highlights and Spark in the "more" menu (engine setLayers; the document is untouched).
// - Go to a time ("manual seeking is hard"): click the time readout, or press G or Ctrl+G, and type
//   or paste a film time (17:43.90, 1:02:03.5, 1063.9); Enter goes there through the host's seek action (so it settles
//   like any seek), Escape cancels, a time that does not read shakes the field and says what reads. The host hears
//   each jump (onGoto) so the link page can keep it in its address (#t=17:43.90).
// Host contract: `act(id, input)` performs an action (the page calls the engine; Studio runs its app commands, so
// every control has command parity); `extras` adds "more" menu items. Framework-free; timers and storage injectable.
import { pageStorage } from "./PageStorage.js";
import { seekKey, SEEK_KEYS_HELP } from "./SeekKeys.js";

const ICON = {
  play: '<path d="M8 5.5v13l11-6.5z"/>',
  pause: '<path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/>',
  back: '<path d="M7 6h2v12H7zM18 6v12l-8-6z"/>',
  fwd: '<path d="M15 6h2v12h-2zM6 6v12l8-6z"/>',
  full: '<path d="M4 9V4h5v2H6v3zm11-5h5v5h-2V6h-3zM4 15h2v3h3v2H4zm14 0h2v5h-5v-2h3z"/>',
  exitFull: '<path d="M9 4v5H4V7h3V4zm6 0h2v3h3v2h-5zM4 15h5v5H7v-3H4zm11 0h5v2h-3v3h-2z"/>',
  more: '<path d="M6 10.5a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3zm6 0a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3zm6 0a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3z"/>',
  pin: '<path d="M15 3l6 6-2 1-3.5 3.5.5 4.5-1.5 1.5-4-4L5 21l-1-1 5.5-5.5-4-4L7 9l4.5.5L15 6z"/>',
  sound: '<path d="M4 9h4l5-4v14l-5-4H4zm12.5-1.5a6 6 0 0 1 0 9l-1.4-1.4a4 4 0 0 0 0-6.2z"/>',
};
const svg = name => `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">${ICON[name]}</svg>`;
const fmt = t => { const m = Math.floor(t / 60), s = t - m * 60; return `${m}:${s.toFixed(2).padStart(5, "0")}`; };
export const formatFilmTime = fmt;
const fmtShort = t => { const m = Math.floor(t / 60), s = Math.floor(t - m * 60); return `${m}:${String(s).padStart(2, "0")}`; };

/**
 * A film time typed or pasted by the viewer, in seconds, or null when it does not read as one: the readout's own form
 * (17:43.90, also "17:43.90 / 20:00.00" copied whole), h:mm:ss.ff, m:ss.ff, m:ss and plain seconds (1063.9, 1063.9s).
 * Without hours the minutes may pass 59 (63:02.5, as the readout writes them); after a colon the seconds may not, nor
 * the minutes after hours. A decimal comma reads as a point.
 */
export function parseFilmTime(text) {
  if (typeof text !== "string" && typeof text !== "number") return null;
  const s = String(text).split("/")[0].trim().replace(",", ".").replace(/\s*s$/i, "");
  if (!s) return null;
  const parts = s.split(":");
  if (parts.length > 3) return null;
  const last = parts.pop();
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(last) || !parts.every(x => /^\d+$/.test(x))) return null;
  const sec = Number(last);
  if (parts.length && sec >= 60) return null;
  if (parts.length === 2 && Number(parts[1]) >= 60) return null;
  const [h, m] = parts.length === 2 ? parts.map(Number) : [0, Number(parts[0] ?? 0)];
  const t = h * 3600 + m * 60 + sec;
  return Number.isFinite(t) ? t : null;
}

/** Where a typed film time goes: the readout counts from the range's start, so the time is too; kept inside it. */
export function gotoTime(text, { from = 0, to = Infinity } = {}) {
  const v = parseFilmTime(text);
  return v === null ? null : Math.min(to, Math.max(from, from + v));
}

/** The film time in a link's address (#t=17:43.90, also #a=1&t=63.5), in seconds, or null. */
export function hashTime(hash) {
  const m = /(?:^#?|&)t=([^&]*)/.exec(String(hash ?? ""));
  if (!m) return null;
  try { return parseFilmTime(decodeURIComponent(m[1])); } catch { return null; }
}

/**
 * Which parts of the chrome show, as plain state (tested without a DOM). A panel shows while pinned, while anything
 * holds it (the pointer over it or over its reveal zone, focus inside it, a drag), or for `graceMs` after the last
 * hold ends or a key is pressed. The scene strip sits on the toolbar, so the strip showing keeps the toolbar up.
 */
/**
 * How far (in the format's pixels) the captions rise so no pinned panel covers them: the overlap between the
 * picture's bottom edge and the highest pinned panel (screen pixels, divided by the stage scale), capped at half the
 * picture. 0 when nothing pinned reaches the picture. A panel shown only for a moment (hover, a key) does not move
 * them: the words would jump under the pointer.
 */
export function captionLift({ picture, panels = [], scale = 1, height }) {
  if (!picture || !(scale > 0)) return 0;
  const tops = panels.filter(Boolean).filter(r => r.bottom > r.top && r.top < picture.bottom && r.bottom > picture.top).map(r => r.top);
  if (!tops.length) return 0;
  const lift = (picture.bottom - Math.min(...tops)) / scale;
  return Math.round(Math.max(0, Math.min(lift, (height ?? Infinity) / 2)));
}

export class ChromeState {
  constructor({ key = "", storage = pageStorage(), graceMs = 1200, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = id => clearTimeout(id), onChange = () => {} } = {}) {
    Object.assign(this, { storageKey: `studio-preview-chrome:${key}`, storage, graceMs, setTimer, clearTimer, onChange });
    const saved = this.load();
    this.panels = { toolbar: this.blank(saved.toolbar), scenes: this.blank(saved.scenes) };
    this.layersOff = Array.isArray(saved.layersOff) ? saved.layersOff.filter(x => typeof x === "string") : [];
    this.last = this.snapshot();
  }

  blank(pinned) { return { pinned: Boolean(pinned), holds: new Set(), grace: false, timer: null }; }

  load() {
    try { return JSON.parse(this.storage?.getItem(this.storageKey) ?? "{}") ?? {}; } catch { return {}; }
  }

  save() {
    try { this.storage?.setItem(this.storageKey, JSON.stringify({ toolbar: this.panels.toolbar.pinned, scenes: this.panels.scenes.pinned, ...(this.layersOff.length ? { layersOff: this.layersOff } : {}) })); } catch { /* private mode: not remembered */ }
  }

  visible(name) {
    const p = this.panels[name];
    const own = p.pinned || p.holds.size > 0 || p.grace;
    return name === "toolbar" ? own || this.visible("scenes") : own;
  }

  snapshot() {
    return { toolbar: { pinned: this.panels.toolbar.pinned, visible: this.visible("toolbar") }, scenes: { pinned: this.panels.scenes.pinned, visible: this.visible("scenes") } };
  }

  changed() {
    const now = this.snapshot();
    if (JSON.stringify(now) !== JSON.stringify(this.last)) { this.last = now; this.onChange(now); }
    return now;
  }

  hold(name, reason) { const p = this.panels[name]; p.holds.add(reason); this.stopGrace(p); return this.changed(); }

  release(name, reason) {
    const p = this.panels[name];
    if (!p.holds.delete(reason)) return this.snapshot();
    if (p.holds.size === 0) this.startGrace(p);
    return this.changed();
  }

  /** Show for a moment (a key, a seek from elsewhere). */
  reveal(name = "toolbar") { const p = this.panels[name]; if (p.holds.size === 0) this.startGrace(p); return this.changed(); }

  /** Hide now unless pinned (the "hide controls" command). */
  hide(name = "toolbar") {
    for (const n of name === "toolbar" ? ["scenes", "toolbar"] : [name]) { const p = this.panels[n]; p.holds.clear(); this.stopGrace(p); }
    return this.changed();
  }

  /** Remember the viewer's layer toggles ({captions: false, ...}) for this link. */
  rememberLayers(layers) {
    const off = Object.entries(layers ?? {}).filter(([, on]) => on === false).map(([k]) => k).sort();
    if (JSON.stringify(off) === JSON.stringify(this.layersOff)) return false;
    this.layersOff = off;
    this.save();
    return true;
  }

  /** The remembered toggles as an engine input ({music: false, ...}), or null when everything is on. */
  savedLayers() { return this.layersOff.length ? Object.fromEntries(this.layersOff.map(k => [k, false])) : null; }

  pin(name, on) {
    const p = this.panels[name];
    p.pinned = on === undefined ? !p.pinned : Boolean(on);
    if (!p.pinned) this.startGrace(p); // unpinning under the pointer does not snap shut
    this.save();
    return this.changed();
  }

  startGrace(p) {
    this.stopGrace(p);
    p.grace = true;
    p.timer = this.setTimer(() => { p.timer = null; p.grace = false; this.changed(); }, this.graceMs);
  }

  stopGrace(p) { if (p.timer !== null) { this.clearTimer(p.timer); p.timer = null; } p.grace = false; }

  destroy() { for (const p of Object.values(this.panels)) this.stopGrace(p); }
}

/** G, or Ctrl/Cmd+G (the browser's "find again" otherwise), opens the go-to-time field. */
export const gotoKey = e => (e.key === "g" || e.key === "G") && !e.altKey && (e.ctrlKey || e.metaKey ? true : !e.shiftKey);

let cssLinked = false;
function linkCss(doc) {
  if (cssLinked || doc.querySelector("link[data-preview-chrome]")) return;
  cssLinked = true;
  const link = doc.createElement("link");
  link.rel = "stylesheet";
  link.href = new URL("./preview-chrome.css", import.meta.url).href;
  link.dataset.previewChrome = "";
  doc.head.append(link);
}

export class PreviewChrome {
  /**
   * @param root      the element the preview fills (made the stage; fullscreen goes on it)
   * @param key       remembers pins per link
   * @param act       (id, input) => Promise: play, pause, step {frames}, seek {t}, scene {scene}, rate {rate},
   *                  loop {on}, tabPause {on}, guides {on}, quality {quality}, audio {mode}, fullscreen {on}
   * @param extras    [{id, label}] more-menu items, run as act(id)
   * @param t         translate (Studio's this.t), identity on the page
   * @param tabPauseLabel  the pause-while-hidden menu item, translated (default: a tab, as on the page; Studio: its window)
   * @param onGoto    (t, label) after a typed time was sent to seek: the link page keeps it in its address
   */
  constructor({ root, key, act, extras = [], tabPauseLabel = null, t = (s, vars) => (vars ? s.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : s), storage, log = null, onGoto = null }) {
    Object.assign(this, { root, act, extras, t, log, onGoto, tabPauseLabel: tabPauseLabel ?? t("Pause when the tab is hidden") });
    this.doc = root.ownerDocument;
    linkCss(this.doc);
    this.model = new ChromeState({ key, storage, onChange: s => this.paint(s) });
    this.status = { error: null, key: "", quality: "540p", audio: "live", exactAvailable: false, loop: false, guides: false, rate: 1, fullscreen: false, layers: {} };
    this.build();
    this.paint(this.model.snapshot());
  }

  build() {
    const { t } = this;
    this.root.classList.add("pc-stage");
    this.root.innerHTML = `
      <div class="pc-view" data-pc-view aria-label="${t("Preview")}"></div>
      <div class="pc-zone" data-pc-zone aria-hidden="true"></div>
      <div class="pc-dock" data-pc-dock>
        <div class="pc-strip" data-pc-strip role="list" aria-label="${t("Scenes")}"></div>
        <div class="pc-bar" data-pc-bar role="toolbar" aria-label="${t("Preview controls")}">
          <button type="button" class="pc-grip" data-pc-grip aria-pressed="false" title="${t("Scenes: hover to show, click to pin")}" aria-label="${t("Scenes")}"></button>
          <div class="pc-scrub" data-pc-scrub dir="ltr" role="slider" tabindex="0" title="${SEEK_KEYS_HELP} · G ${t("go to a time")}" aria-label="${t("Playhead")}" aria-valuemin="0">
            <div class="pc-track"><div class="pc-fill" data-pc-fill></div></div><div class="pc-marks" data-pc-marks></div><div class="pc-head" data-pc-head></div>
          </div>
          <div class="pc-row">
            <button type="button" class="pc-btn pc-play" data-pc="play" title="${t("Play / pause (Space)")}" aria-label="${t("Play")}">${svg("play")}</button>
            <button type="button" class="pc-btn" data-pc="back" title="${t("One frame back (,)")}" aria-label="${t("One frame back")}">${svg("back")}</button>
            <button type="button" class="pc-btn" data-pc="fwd" title="${t("One frame forward (.)")}" aria-label="${t("One frame forward")}">${svg("fwd")}</button>
            <button type="button" class="pc-time" data-pc-time data-i18n-skip title="${t("Go to a time (G): 17:43.90, 1:02:03.5 or 1063.9")}"></button>
            <input type="text" class="pc-goto" data-pc-goto hidden inputmode="decimal" autocomplete="off" spellcheck="false" placeholder="m:ss.ff" aria-label="${t("Go to a time")}" title="${t("17:43.90, 1:02:03.5 or 1063.9 · Enter to go, Esc to cancel")}">
            <span class="pc-scene" data-pc-scene data-i18n-skip></span>
            <span class="pc-spacer"></span>
            <span class="pc-chip" data-pc-key data-i18n-skip></span>
            <button type="button" class="pc-pill" data-pc="quality" aria-pressed="false" title="${t("Picture: 540p plays at once; 1080p is for judging sharpness (made the first time)")}">540p</button>
            <button type="button" class="pc-pill pc-cc" data-pc="cc" aria-pressed="true" title="${t("Captions on (C)")}" aria-label="${t("Captions")}">${t("CC")}</button>
            <button type="button" class="pc-pill" data-pc="audio" title="${t("Sound: the live mix, or the render's exact mix when one is cached")}">${svg("sound")}<span data-pc-audio></span></button>
            <button type="button" class="pc-btn" data-pc-more aria-haspopup="menu" aria-expanded="false" title="${t("More")}" aria-label="${t("More")}">${svg("more")}</button>
            <button type="button" class="pc-btn" data-pc="fullscreen" title="${t("Fullscreen (F)")}" aria-label="${t("Fullscreen")}">${svg("full")}</button>
            <button type="button" class="pc-btn" data-pc-pin aria-pressed="false" title="${t("Keep the controls shown")}" aria-label="${t("Pin the controls")}">${svg("pin")}</button>
          </div>
        </div>
      </div>
      <button type="button" class="pc-flag" data-pc-error hidden aria-label="${t("A newer edit failed")}"><i></i></button>
      <div class="pc-toast" data-pc-toast role="status" aria-live="polite" hidden></div>
      <div class="pc-menu" data-pc-menu role="menu" hidden></div>
      <div class="pc-pop" data-pc-pop role="tooltip" hidden></div>`;
    const q = s => this.root.querySelector(s);
    this.view = q("[data-pc-view]");
    this.el = { zone: q("[data-pc-zone]"), dock: q("[data-pc-dock]"), bar: q("[data-pc-bar]"), strip: q("[data-pc-strip]"), grip: q("[data-pc-grip]"), scrub: q("[data-pc-scrub]"),
      fill: q("[data-pc-fill]"), head: q("[data-pc-head]"), marks: q("[data-pc-marks]"), time: q("[data-pc-time]"), goto: q("[data-pc-goto]"), scene: q("[data-pc-scene]"), key: q("[data-pc-key]"),
      error: q("[data-pc-error]"), more: q("[data-pc-more]"), pin: q("[data-pc-pin]"), menu: q("[data-pc-menu]"), pop: q("[data-pc-pop]"), audio: q("[data-pc-audio]"), toast: q("[data-pc-toast]") };
    this.off = [];
    const on = (el, type, fn, opts) => { el.addEventListener(type, fn, opts); this.off.push(() => el.removeEventListener(type, fn, opts)); };
    const m = this.model;
    // reveal: the bottom of the video and the toolbar itself; the strip from the grip or the strip
    on(this.el.zone, "pointerenter", () => m.hold("toolbar", "zone"));
    on(this.el.zone, "pointerleave", () => m.release("toolbar", "zone"));
    on(this.el.bar, "pointerenter", () => m.hold("toolbar", "bar"));
    on(this.el.bar, "pointerleave", () => m.release("toolbar", "bar"));
    // keyboard focus inside keeps it up; a mouse click on a button (which also focuses it) must not pin it open
    on(this.el.dock, "focusin", e => { if (e.target.matches?.(":focus-visible")) m.hold("toolbar", "focus"); });
    on(this.el.dock, "focusout", e => { if (!this.el.dock.contains(e.relatedTarget)) m.release("toolbar", "focus"); });
    on(this.el.grip, "pointerenter", () => m.hold("scenes", "grip"));
    on(this.el.grip, "pointerleave", () => m.release("scenes", "grip"));
    on(this.el.strip, "pointerenter", () => m.hold("scenes", "strip"));
    on(this.el.strip, "pointerleave", () => m.release("scenes", "strip"));
    on(this.el.grip, "click", () => m.pin("scenes"));
    on(this.el.pin, "click", () => m.pin("toolbar"));
    // actions
    const run = this.run = (id, input) => Promise.resolve(this.act(id, input)).catch(err => this.log?.warn?.("Preview action failed", { id, message: err.message }));
    // go to a time: the readout opens the field; G or Ctrl/Cmd+G from anywhere in the preview does too
    on(this.el.time, "click", () => this.openGoto());
    on(this.el.goto, "keydown", e => {
      e.stopPropagation(); // typing a time is not the page's or Studio's keys
      if (e.key === "Enter") { e.preventDefault(); this.submitGoto(); }
      else if (e.key === "Escape") { e.preventDefault(); this.closeGoto({ focus: true }); }
    });
    on(this.el.goto, "input", () => this.el.goto.removeAttribute("aria-invalid"));
    on(this.el.goto, "blur", () => this.closeGoto());
    on(this.root, "keydown", e => {
      if (!gotoKey(e) || e.target.closest?.("input, select, textarea")) return;
      e.preventDefault(); e.stopPropagation();
      this.openGoto();
    });
    for (const b of this.root.querySelectorAll("[data-pc]")) {
      on(b, "click", () => {
        const id = b.dataset.pc;
        if (id === "play") return run(this.playing ? "pause" : "play");
        if (id === "back" || id === "fwd") return run("step", { frames: id === "back" ? -1 : 1 });
        if (id === "quality") return run("quality", { quality: this.status.quality === "1080p" ? "540p" : "1080p" });
        if (id === "audio") return run("audio", { mode: this.status.audio === "exact" ? "live" : "exact" });
        if (id === "fullscreen") return run("fullscreen", { on: !this.status.fullscreen });
        if (id === "cc") return run("layers", { captions: this.status.layers.captions === false });
        return run(id);
      });
    }
    on(this.el.more, "click", e => { e.stopPropagation(); this.toggleMenu(); });
    on(this.el.error, "click", e => { e.stopPropagation(); this.togglePop(); });
    on(this.el.error, "pointerenter", () => { this.popHover = true; this.togglePop(true); });
    on(this.el.error, "pointerleave", () => { if (this.popHover) { this.popHover = false; this.togglePop(false); } });
    on(this.doc, "click", e => { if (!this.el.menu.contains(e.target)) this.toggleMenu(false); if (!this.el.error.contains(e.target)) this.togglePop(false); });
    on(this.doc, "keydown", e => { if (e.key === "Escape") { this.toggleMenu(false); this.togglePop(false); } });
    // the scrubber: drag seeks per frame without settling; the release seeks precisely through the host's action
    const scrub = this.el.scrub;
    const timeAt = e => { const r = scrub.getBoundingClientRect(); return this.range.from + Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * (this.range.to - this.range.from); };
    let dragging = false, pendingT = null, wasPlaying = false;
    const flush = () => { if (pendingT !== null) { const t = pendingT; pendingT = null; this.engine?.seek(t, { settle: false }); } if (dragging) requestAnimationFrame(flush); };
    on(scrub, "pointerdown", e => {
      if (!this.engine) return;
      dragging = true; wasPlaying = this.playing; this.engine.pause(); m.hold("toolbar", "drag");
      scrub.setPointerCapture?.(e.pointerId); pendingT = timeAt(e); requestAnimationFrame(flush);
    });
    on(scrub, "pointermove", e => { if (dragging) pendingT = timeAt(e); });
    on(scrub, "pointerup", async e => {
      if (!dragging) return;
      dragging = false; pendingT = null; m.release("toolbar", "drag");
      await run("seek", { t: timeAt(e) });
      if (wasPlaying) run("play");
    });
    // not-a-text-field: the scrubber
    on(scrub, "keydown", e => {
      // the scrubber has focus: the page's seek keys (SeekKeys.js) apply, run through the host's actions
      const move = seekKey(e, { t: this.engine?.clock?.time() ?? this.lastT ?? 0, from: this.range.from, to: this.range.to, scenes: this.engine?.scenes?.() ?? [] });
      if (!move) return;
      e.preventDefault(); e.stopPropagation();
      if ("step" in move) run("step", { frames: move.step }); else run("seek", { t: move.seek });
    });
    this.range = { from: 0, to: 1 };
  }

  /** Open the go-to-time field with the time on screen selected, so a paste replaces it. */
  openGoto() {
    const { time, goto } = this.el;
    if (!goto.hidden) { goto.focus(); goto.select?.(); return true; }
    this.model.hold("toolbar", "goto"); // shown (and not inert) before it takes focus
    goto.value = fmt(Math.max(0, (this.lastT ?? this.range.from) - this.range.from));
    goto.removeAttribute("aria-invalid");
    time.hidden = true;
    goto.hidden = false;
    goto.focus();
    goto.select?.();
    return true;
  }

  closeGoto({ focus = false } = {}) {
    const { time, goto } = this.el;
    if (goto.hidden) return;
    goto.hidden = true;
    time.hidden = false;
    goto.removeAttribute("aria-invalid");
    goto.classList.remove("pc-shake");
    this.model.release("toolbar", "goto");
    if (focus) time.focus?.();
  }

  /** Enter in the field: a time that reads seeks there (the host's seek: it settles like any other); else a hint. */
  submitGoto(text = this.el.goto.value) {
    const t = gotoTime(text, this.range);
    if (t === null) {
      const g = this.el.goto;
      g.setAttribute("aria-invalid", "true");
      g.classList.remove("pc-shake");
      void g.offsetWidth; // restart the shake
      g.classList.add("pc-shake");
      this.toast(this.t("Not a time. Try 17:43.90, 1:02:03.5 or 1063.9"));
      g.dataset.hinted = "1";
      this.log?.debug?.("Go to time: not a time", { text: String(text).slice(0, 40) });
      return null;
    }
    this.closeGoto({ focus: true });
    if (this.el.goto.dataset.hinted) { delete this.el.goto.dataset.hinted; this.toast(""); } // the hint is done
    const label = fmt(t - this.range.from);
    this.log?.info?.("Preview go to time", { t, label });
    const done = this.run("seek", { t });
    try { this.onGoto?.(t, label); } catch (err) { this.log?.warn?.("Go to time: host hook failed", { message: err.message }); }
    return done;
  }

  /** Attach the engine: scene marks, the strip, and the playhead follow it. */
  attach(engine) {
    this.engine = engine;
    this.range = engine.range;
    this.renderScenes();
    this.unsubscribe?.();
    this.unsubscribe = engine.onChange(s => this.update(s));
    this.liftObserver?.disconnect();
    const RO = this.doc.defaultView?.ResizeObserver;
    if (RO && engine.frame) { this.liftObserver = new RO(() => this.scheduleLift()); this.liftObserver.observe(engine.frame); }
    this.scheduleLift();
    // the toggles remembered for this link come back first (through the host, so Studio runs its command)
    const saved = this.model.savedLayers();
    if (saved && !this.restoredLayers) {
      this.restoredLayers = true;
      this.restoringLayers = Promise.resolve(this.act("layers", saved)).catch(err => this.log?.warn?.("Restoring the layer toggles failed", { message: err.message }))
        .finally(() => { this.restoringLayers = null; if (this.engine) this.update(this.engine.state()); });
    }
    this.update(engine.state());
  }

  renderScenes() {
    const { from, to } = this.range;
    const span = Math.max(1e-6, to - from);
    this.scenes = this.engine.scenes().filter(s => s.end > from && s.start < to);
    this.el.marks.replaceChildren(...this.scenes.map(s => { const mk = this.doc.createElement("span"); mk.style.insetInlineStart = `${((Math.max(from, s.start) - from) / span) * 100}%`; mk.title = s.title; return mk; }));
    this.el.strip.replaceChildren(...this.scenes.map((s, i) => {
      const b = this.doc.createElement("button");
      b.type = "button";
      b.className = "pc-card";
      b.setAttribute("role", "listitem");
      b.dataset.scene = s.id;
      b.innerHTML = `<span class="pc-card-n"></span><span class="pc-card-t"></span><span class="pc-card-d"></span><span class="pc-card-bar"><i></i></span>`;
      b.children[0].textContent = String(i + 1);
      b.children[1].textContent = s.title;
      b.children[1].setAttribute("data-i18n-skip", "");
      b.children[2].textContent = `${fmtShort(Math.max(0, s.start - from))} · ${fmtShort(s.end - s.start)}`;
      b.addEventListener("click", () => Promise.resolve(this.act("scene", { scene: s.id, t: Math.max(from, s.start) })).catch(err => this.log?.warn?.("Scene seek failed", { message: err.message })));
      return b;
    }));
  }

  /** Follow the engine's state (frame clock, play state, scene). */
  update(s) {
    if (!s?.loaded) return;
    const { from, to } = this.range;
    const span = Math.max(1e-6, to - from);
    const p = Math.min(100, Math.max(0, ((s.t - from) / span) * 100));
    this.lastT = s.t;
    const playing = this.playing = Boolean(s.playing || s.starting); // while the sound starts, the button already stops it
    this.el.fill.style.inlineSize = `${p}%`;
    this.el.head.style.insetInlineStart = `${p}%`;
    this.el.time.textContent = `${fmt(s.t - from)} / ${fmt(span)}`;
    this.el.scrub.setAttribute("aria-valuemax", String(Math.round(span)));
    this.el.scrub.setAttribute("aria-valuenow", String(Math.round(s.t - from)));
    this.el.scrub.setAttribute("aria-valuetext", `${fmt(s.t - from)} / ${fmt(span)}`);
    const play = this.root.querySelector('[data-pc="play"]');
    if (play.dataset.state !== String(playing)) {
      play.dataset.state = String(playing);
      play.innerHTML = svg(playing ? "pause" : "play");
      play.setAttribute("aria-label", this.t(playing ? "Pause" : "Play"));
    }
    // the preload gate: Play is offered once the files are in; meanwhile the button says how far it is
    const prep = s.preparing && !s.preparing.ready ? this.t("Preparing {n}%", { n: Math.floor((s.preparing.fraction ?? 0) * 100) }) : "";
    if (play.dataset.preparing !== prep) {
      play.dataset.preparing = prep;
      play.setAttribute("aria-disabled", String(Boolean(prep)));
      play.title = prep || this.t("Play / pause (Space)");
    }
    const scene = this.scenes?.find(x => x.id === s.scene);
    this.el.scene.textContent = prep || (s.stalled ? this.t("Buffering…") : scene ? scene.title : "");
    this.el.scene.toggleAttribute("data-i18n-skip", !prep && !s.stalled);   // the scene's own title
    for (const b of this.el.strip.children) {
      const cur = b.dataset.scene === s.scene;
      if (b.getAttribute("aria-current") !== String(cur)) b.setAttribute("aria-current", String(cur));
      const sc = this.scenes.find(x => x.id === b.dataset.scene);
      if (sc) b.lastChild.firstChild.style.inlineSize = `${Math.min(100, Math.max(0, ((s.t - sc.start) / Math.max(1e-6, sc.end - sc.start)) * 100))}%`;
    }
    if (s.layers && JSON.stringify(s.layers) !== JSON.stringify(this.status.layers)) { if (!this.restoringLayers) this.model.rememberLayers(s.layers); this.setStatus({ layers: s.layers }); }
    this.setStatus({ quality: s.quality ?? this.status.quality, audio: s.audio ?? this.status.audio, exactAvailable: Boolean(s.exactAudio ?? this.engine?.exactAvailable), loop: Boolean(s.loop), rate: s.rate ?? 1 });
  }

  /** Host status: error (text or null), key (plan chip), fullscreen, guides, tabPause (undefined: no menu item). */
  setStatus(patch) {
    Object.assign(this.status, patch);
    const st = this.status;
    const q = id => this.root.querySelector(`[data-pc="${id}"]`);
    this.el.error.hidden = !st.error;
    this.el.error.title = st.error ?? "";
    if (!st.error) this.togglePop(false);
    this.el.key.textContent = st.key ?? "";
    q("quality").textContent = st.quality;
    q("quality").setAttribute("aria-pressed", String(st.quality === "1080p"));
    const audio = q("audio");
    audio.hidden = st.audio === "none";
    audio.disabled = !st.exactAvailable && st.audio !== "exact";
    this.el.audio.textContent = st.audio === "exact" ? this.t("Exact") : this.t("Live");
    audio.title = st.audio === "exact" ? this.t("Sound: the render's exact mix (click for the live mix)") : st.exactAvailable ? this.t("Sound: the live mix (click for the render's exact mix)") : this.t("Sound: the live mix (no exact mix cached for this plan)");
    const cc = q("cc"), ccOn = st.layers.captions !== false;
    cc.setAttribute("aria-pressed", String(ccOn));
    cc.title = this.t(ccOn ? "Captions on (C)" : "Captions off (C)");
    const full = q("fullscreen");
    if (full.dataset.state !== String(st.fullscreen)) { full.dataset.state = String(st.fullscreen); full.innerHTML = svg(st.fullscreen ? "exitFull" : "full"); full.setAttribute("aria-pressed", String(st.fullscreen)); }
    this.root.dataset.fullscreen = String(Boolean(st.fullscreen));
    if (!this.el.menu.hidden) this.renderMenu();
  }

  menuItems() {
    const st = this.status;
    return [
      { id: "loop", label: this.t("Loop scene"), checked: st.loop, input: { on: !st.loop } },
      ...(st.tabPause === undefined ? [] : [{ id: "tabPause", label: this.tabPauseLabel, checked: st.tabPause, input: { on: !st.tabPause } }]),
      { id: "guides", label: this.t("Show redactions"), checked: st.guides, input: { on: !st.guides } },
      ...[["music", "Music"], ["voice", "Voice"], ["sfx", "Sound effects"], ["highlights", "Highlights"], ["spark", "Spark"]]
        .map(([k, label]) => ({ id: "layers", label: this.t(label), checked: st.layers[k] !== false, input: { [k]: st.layers[k] === false }, group: "layers" })),
      ...[0.5, 1, 1.5, 2].map(r => ({ id: "rate", label: `${this.t("Speed")} ${r}×`, checked: st.rate === r, input: { rate: r }, group: "rate" })),
      ...this.extras.map(x => ({ ...x, group: "extra" })),
    ];
  }

  renderMenu() {
    let group = null;
    const items = [];
    for (const it of this.menuItems()) {
      if (it.group !== group && items.length) items.push(Object.assign(this.doc.createElement("hr"), { className: "pc-sep" }));
      group = it.group;
      const b = this.doc.createElement("button");
      b.type = "button";
      b.className = "pc-item";
      b.setAttribute("role", it.checked === undefined ? "menuitem" : "menuitemcheckbox");
      if (it.checked !== undefined) b.setAttribute("aria-checked", String(it.checked));
      b.textContent = it.label;
      b.addEventListener("click", e => { e.stopPropagation(); this.toggleMenu(false); Promise.resolve(this.act(it.id, it.input)).catch(err => this.log?.warn?.("Preview action failed", { id: it.id, message: err.message })); });
      items.push(b);
    }
    this.el.menu.replaceChildren(...items);
  }

  toggleMenu(open = this.el.menu.hidden) {
    if (open) {
      this.renderMenu();
      this.model.hold("toolbar", "menu");
      this.place(this.el.menu, this.el.more);
    } else this.model.release("toolbar", "menu");
    this.el.menu.hidden = !open;
    this.el.more.setAttribute("aria-expanded", String(open));
  }

  togglePop(open = this.el.pop.hidden) {
    if (open && !this.status.error) open = false;
    if (open) {
      this.el.pop.textContent = this.status.error;
      // under the corner dot, inside the stage (the toolbar is not involved)
      const r = this.root.getBoundingClientRect(), a = this.el.error.getBoundingClientRect();
      this.el.pop.style.insetBlockEnd = "";
      this.el.pop.style.insetBlockStart = `${Math.max(8, a.bottom - r.top + 6)}px`;
      this.el.pop.style.right = `${Math.max(8, r.right - a.right)}px`;
    }
    this.el.pop.hidden = !open;
  }

  /** A short note that fades by itself ("Updated · s04b"); a newer one replaces it. */
  toast(text, { ms = 2200 } = {}) {
    const el = this.el.toast;
    clearTimeout(this.toastTimer);
    if (!text) { el.hidden = true; return; }
    el.textContent = text;
    el.hidden = false;
    el.dataset.state = "in";
    this.toastTimer = setTimeout(() => {
      el.dataset.state = "out";
      this.toastTimer = setTimeout(() => { el.hidden = true; }, 400);
    }, ms);
  }

  /** Place a popup above its button, inside the stage. */
  place(popup, anchor) {
    const r = this.root.getBoundingClientRect(), a = anchor.getBoundingClientRect();
    popup.style.right = `${Math.max(8, r.right - a.right)}px`;
    const below = Math.max(8, r.bottom - a.top + 8);
    popup.style.insetBlockEnd = `${below}px`;
    popup.style.maxBlockSize = `${Math.max(80, r.height - below - 8)}px`; // the stage cuts off what is above it: the menu scrolls instead
  }

  paint(s) {
    this.root.dataset.toolbar = s.toolbar.visible ? "shown" : "hidden";
    this.root.dataset.scenes = s.scenes.visible ? "shown" : "hidden";
    this.el.pin.setAttribute("aria-pressed", String(s.toolbar.pinned));
    this.el.pin.title = this.t(s.toolbar.pinned ? "Let the controls hide by themselves" : "Keep the controls shown");
    this.el.grip.setAttribute("aria-pressed", String(s.scenes.pinned));
    this.el.grip.title = this.t(s.scenes.pinned ? "Scenes pinned: click to unpin" : "Scenes: hover to show, click to pin");
    this.el.dock.inert = !s.toolbar.visible; // hidden controls take no clicks and no tab stops
    this.scheduleLift();
  }

  /**
   * Keep the captions clear of the pinned panels (captionLift), in the link page, the Studio window and fullscreen
   * alike. Measured after layout and again once the panels' slide-in has settled, and whenever the picture resizes.
   */
  scheduleLift() {
    const raf = this.doc.defaultView?.requestAnimationFrame?.bind(this.doc.defaultView) ?? (fn => setTimeout(fn, 16));
    raf(() => this.liftCaptions());
    clearTimeout(this.liftTimer);
    this.liftTimer = setTimeout(() => this.liftCaptions(), 320);
  }

  liftCaptions() {
    const engine = this.engine;
    if (!engine?.plan || !engine.stage || typeof engine.setCaptionLift !== "function") return 0;
    const s = this.model.snapshot();
    const rect = el => { const r = el?.getBoundingClientRect?.(); return r && r.height > 0 ? { top: r.top, bottom: r.bottom } : null; };
    const panels = [s.scenes.pinned && s.scenes.visible ? rect(this.el.strip) : null, s.toolbar.pinned && s.toolbar.visible ? rect(this.el.bar) : null];
    const lift = captionLift({ picture: rect(engine.stage), panels, scale: engine.scale, height: engine.plan.format?.height });
    engine.setCaptionLift(lift);
    return lift;
  }

  /** A key or an outside action: show the toolbar for a moment. */
  reveal() { return this.model.reveal("toolbar"); }

  hide() { return this.model.hide("toolbar"); }

  pin(panel, on) { return this.model.pin(panel, on); }

  state() { return this.model.snapshot(); }

  destroy() {
    this.unsubscribe?.();
    this.liftObserver?.disconnect();
    clearTimeout(this.liftTimer);
    clearTimeout(this.toastTimer);
    for (const off of this.off) off();
    this.model.destroy();
  }
}
