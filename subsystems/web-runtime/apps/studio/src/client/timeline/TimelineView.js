// The timeline (Studio UI spec §8 Phase 3, §10.1): the ruler with scene bands and markers, lanes derived
// from the tracks, clips at their compiled times with take marks and anchors, filmstrips and waveforms from the
// server's sprites and peaks, and the playhead it follows. Every gesture is an action (`act`) that the host runs as
// its command (studio.timeline.select / .zoom / .edit, studio.edit.undo / .redo, studio.preview.seek), so a person
// and an agent do the same thing. Which gesture is which edit lives in gestures.js.
import { escapeHtml as esc, fieldOwnsKey } from "@appmage/app-sdk";
import { TimelineModel, buildTimeline, rulerStep, formatTime } from "./TimelineModel.js";
import { keyGesture, buttonEdits, grabPart, dragGesture } from "./gestures.js";

const ROW_H = { video: 46, overlays: 26, spark: 26, captions: 22, narration: 34, music: 34, sfx: 28 };
const MIN_CLIP_PX = 2;
const MAX_FILM_SLOTS = 80;
const MAX_WAVE_PX = 2048;
const PEAKS_RETRIES = 40;

let cssLinked = false;
function linkCss(doc) {
  if (cssLinked || doc.querySelector("link[data-studio-timeline]")) return;
  cssLinked = true;
  const link = doc.createElement("link");
  link.rel = "stylesheet";
  link.href = new URL("./timeline.css", import.meta.url).href;
  link.dataset.studioTimeline = "";
  doc.head.append(link);
}

// The buttons for what the editing keys do; which edit each makes is gestures.js buttonEdits.
const TOOLS = [
  ["undo", "arrow-counterclockwise", "Undo", "Ctrl+Z"], ["redo", "arrow-clockwise", "Redo", "Ctrl+Shift+Z"], ["split", "scissors", "Split", "Ctrl+B"],
  ["duplicate", "copy", "Duplicate", "Ctrl+D"], ["delete", "trash3", "Delete", "Del"],
];

const domId = id => `tl-clip-${String(id).replace(/[^A-Za-z0-9_-]/g, "_")}`;

export class TimelineView {
  /**
   * @param root   the element the timeline fills
   * @param act    (id, input) => Promise: seek {t}, select {clips | none}, zoom {pxPerSecond, at} | {fit}, edit {op, clip, …}, undo, redo
   * @param url    a manifest-relative path -> absolute URL (the preview link's base)
   * @param t      translate
   * @param onSelection  ([ids]) => void: which clips are selected, whenever they are drawn
   */
  constructor({ root, act, url, t = s => s, log = null, onSelection = null }) {
    Object.assign(this, { root, act, url, t, log, onSelection });
    this.doc = root.ownerDocument;
    this.win = this.doc.defaultView;
    linkCss(this.doc);
    this.peaks = new Map();   // url -> Promise<{rate, peaks}|null>
    this.time = 0;
    this.build();
  }

  build() {
    const { t } = this;
    this.root.classList.add("tl");
    this.root.innerHTML = `
      <div class="tl-head">
        <strong>${t("Timeline")}</strong>
        <span class="tl-tools" role="toolbar" aria-label="${t("Editing")}">${TOOLS.map(([id, icon, label, keys]) => `
          <button type="button" class="tl-btn tl-tool" data-tl-tool="${id}" title="${t(label)} (${keys})" disabled><i class="bi bi-${icon}" aria-hidden="true"></i><span>${t(label)}</span></button>`).join("")}</span>
        <span class="tl-note" title="${t("Drag a clip to move it, or its edge to trim. Ctrl+B splits at the playhead, Delete removes, Shift+Delete closes the gap, Ctrl+D duplicates, Alt+arrows trim and Ctrl+arrows move by a frame, Ctrl+Z undoes your own change.")}">${t("Editing keys")}</span>
        <span class="tl-sel" data-tl-sel data-i18n-skip></span>
        <span class="tl-spacer"></span>
        <button type="button" class="tl-btn" data-tl-zoom="out" title="${t("Zoom out (-)")}" aria-label="${t("Zoom out")}">−</button>
        <button type="button" class="tl-btn" data-tl-fit title="${t("Fit (Shift+Z): the selection, else the whole video")}">${t("Fit")}</button>
        <button type="button" class="tl-btn" data-tl-zoom="in" title="${t("Zoom in (+)")}" aria-label="${t("Zoom in")}">+</button>
      </div>
      <div class="tl-body">
        <div class="tl-names" data-tl-names aria-hidden="true"></div>
        <div class="tl-scroll" data-tl-scroll dir="ltr" tabindex="0" role="group" aria-label="${t("Timeline: arrows move between clips, + and - zoom, Shift+Z fits, Enter goes to the clip")}">
          <div class="tl-content" data-tl-content>
            <div class="tl-ruler" data-tl-ruler></div>
            <div class="tl-lanes" data-tl-lanes></div>
            <div class="tl-playhead" data-tl-playhead></div>
          </div>
        </div>
      </div>`;
    const q = s => this.root.querySelector(s);
    this.el = { names: q("[data-tl-names]"), scroll: q("[data-tl-scroll]"), content: q("[data-tl-content]"), ruler: q("[data-tl-ruler]"), lanes: q("[data-tl-lanes]"),
      playhead: q("[data-tl-playhead]"), sel: q("[data-tl-sel]"), fit: q("[data-tl-fit]") };
    this.off = [];
    const on = (el, type, fn, opts) => { el.addEventListener(type, fn, opts); this.off.push(() => el.removeEventListener(type, fn, opts)); };
    const run = (id, input) => Promise.resolve(this.act(id, input)).catch(err => this.log?.warn?.("Timeline action failed", { id, message: err.message }));
    this.run = run;
    on(q('[data-tl-zoom="in"]'), "click", () => run("zoom", { pxPerSecond: this.model.pps * 1.5 }));
    on(q('[data-tl-zoom="out"]'), "click", () => run("zoom", { pxPerSecond: this.model.pps / 1.5 }));
    this.tools = new Map([...this.root.querySelectorAll("[data-tl-tool]")].map(b => [b.dataset.tlTool, b]));
    for (const [id, b] of this.tools) on(b, "click", e => {
      const edit = this.toolEdits()[id];
      if (id === "undo" || id === "redo") run(id, {});
      else if (edit) run("edit", edit);
      if (e.detail > 0) this.el.scroll.focus({ preventScroll: true }); // after a press with the pointer the timeline's keys go on working
    });
    on(this.el.fit, "click", () => run("zoom", { fit: this.model.selection.size ? "selection" : "all" }));
    on(this.el.scroll, "scroll", () => { if (this.model) { this.model.scrollTo(this.el.scroll.scrollLeft / this.model.pps); this.model.follow = this.following(); this.paintRuler(); this.paintMedia(); } });
    on(this.el.scroll, "wheel", e => {
      if (!this.model || !(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      run("zoom", { pxPerSecond: this.model.pps * (e.deltaY < 0 ? 1.25 : 0.8), at: this.timeAtClient(e.clientX) });
    }, { passive: false });
    // seek: press on the ruler or an empty part of a lane (drag scrubs); select: a clip (Ctrl/⌘ adds); double-click goes to it
    on(this.el.content, "pointerdown", e => this.pointerDown(e));
    on(this.el.content, "dblclick", e => { const c = e.target.closest?.("[data-clip]"); if (c) run("seek", { t: this.model.timeline.clips.get(c.dataset.clip)?.at ?? 0 }); });
    on(this.el.scroll, "keydown", e => this.key(e));
    if (this.win?.ResizeObserver) {
      this.resize = new this.win.ResizeObserver(() => this.layout());
      this.resize.observe(this.el.scroll);
    }
  }

  /** Load (or swap in) a live preview manifest; keeps zoom, scroll and selection where the clips still exist. */
  setManifest(manifest) {
    const timeline = buildTimeline(manifest);
    if (!this.model) this.model = new TimelineModel({ timeline, width: this.el.scroll.clientWidth || 800 });
    else this.model.setTimeline(timeline);
    this.render();
  }

  get timeline() { return this.model?.timeline ?? null; }

  /** Whether the view still shows the playhead (scrolling it away stops following until the next seek or play). */
  following() {
    const m = this.model;
    return this.time >= m.start - 1e-6 && this.time <= m.start + m.visibleSeconds + 1e-6;
  }

  layout() {
    if (!this.model) return;
    const w = this.el.scroll.clientWidth;
    if (!w || Math.abs(w - this.model.width) < 1) return;
    this.model.setWidth(w);
    this.place();
  }

  render() {
    const tl = this.model.timeline;
    this.el.names.innerHTML = `<div class="tl-name tl-name-ruler"></div>${tl.lanes.map(l => `<div class="tl-name" style="block-size:${l.rows.length * ROW_H[l.id] + 5}px">${esc(this.t(l.label))}</div>`).join("")}`;
    this.el.lanes.innerHTML = tl.lanes.map(l => `<div class="tl-lane tl-lane-${esc(l.id)}" data-lane="${esc(l.id)}">${l.rows.map(row =>
      `<div class="tl-row" style="block-size:${ROW_H[l.id]}px">${row.map(c => this.clipHtml(c)).join("")}</div>`).join("")}${(l.regions ?? []).map(r =>
      `<div class="tl-region${r.off ? " tl-region-off" : ""}" data-region="${esc(r.id)}" data-s="${esc(r.start)}" data-e="${esc(r.end)}" title="${esc(`${this.t("Region")} ${r.id}: ${r.label} · ${r.start.toFixed(2)}–${r.end.toFixed(2)} s`)}"><span>${esc(r.label)}</span></div>`).join("")}</div>`).join("");
    this.clipEls = new Map([...this.el.lanes.querySelectorAll("[data-clip]")].map(el => [el.dataset.clip, el]));
    this.mediaDone = new Map();
    this.place();
    this.paintSelection();
  }

  clipHtml(c) {
    const anchor = c.anchor ? Object.entries(c.anchor).map(([k, v]) => `${k} ${v}`).join(", ") : "";
    const title = `${c.label}\n${c.id} · ${c.at.toFixed(2)}–${c.end.toFixed(2)} s${anchor ? `\n${this.t("Anchored")}: ${anchor}` : ""}${c.stale ? `\n${this.t("Stale source")}` : ""}`;
    const marks = (c.marks ?? []).map(m => `<i class="tl-mark tl-mark-${esc(m.kind)}" data-t="${esc(m.t)}" title="${esc(`${m.kind}${m.label ? `: ${m.label}` : ""} · ${m.t.toFixed(2)} s`)}"></i>`).join("");
    return `<div class="tl-clip tl-${esc(c.kind)}${c.stale ? " tl-stale" : ""}" id="${esc(domId(c.id))}" data-clip="${esc(c.id)}" role="button" tabindex="-1" aria-pressed="false" title="${esc(title)}">
      ${c.sprite ? '<div class="tl-film" data-tl-film></div>' : ""}${c.peaks ? '<canvas class="tl-wave" data-tl-wave></canvas>' : ""}
      <span class="tl-label">${c.anchor ? '<b class="tl-anchor" aria-hidden="true">⛓</b>' : ""}${esc(c.label)}</span>${marks}</div>`;
  }

  /** Position everything for the current zoom: clips at their compiled times, the ruler, the playhead. */
  place() {
    const m = this.model, pps = m.pps;
    this.el.content.style.inlineSize = `${m.duration * pps}px`;
    for (const [id, el] of this.clipEls) {
      const c = m.timeline.clips.get(id);
      el.style.insetInlineStart = `${c.at * pps}px`;
      el.style.inlineSize = `${Math.max(MIN_CLIP_PX, c.duration * pps)}px`;
      el.classList.toggle("tl-narrow", c.duration * pps < 40);
      for (const mk of el.querySelectorAll(".tl-mark")) mk.style.insetInlineStart = `${(Number(mk.dataset.t) - c.at) * pps}px`;
    }
    for (const el of this.el.lanes.querySelectorAll("[data-region]")) {
      el.style.insetInlineStart = `${Number(el.dataset.s) * pps}px`;
      el.style.inlineSize = `${Math.max(2, (Number(el.dataset.e) - Number(el.dataset.s)) * pps)}px`;
    }
    this.el.scroll.scrollLeft = m.start * pps;
    this.paintRuler();
    this.paintPlayhead();
    this.paintMedia();
  }

  paintRuler() {
    const m = this.model, tl = m.timeline, pps = m.pps;
    const step = rulerStep(pps, m.fps);
    const { from, to } = { from: Math.max(0, m.start - m.visibleSeconds), to: Math.min(m.duration, m.start + 2 * m.visibleSeconds) };
    const ticks = [];
    for (let i = Math.floor(from / step); i * step <= to && ticks.length < 400; i++) {
      const t = i * step;
      ticks.push(`<span class="tl-tick" style="inset-inline-start:${t * pps}px">${formatTime(t, step)}</span>`);
    }
    const scenes = tl.scenes.map((s, i) => `<div class="tl-band ${i % 2 ? "tl-band-odd" : ""}" data-scene="${esc(s.id)}" style="inset-inline-start:${s.start * pps}px;inline-size:${(s.end - s.start) * pps}px" title="${esc(`${s.title} · ${s.start.toFixed(2)} s`)}"><span data-i18n-skip>${esc(s.title)}</span></div>`).join("");
    const markers = tl.markers.map(k => `<i class="tl-marker tl-marker-${esc(k.color ?? "accent")}" style="inset-inline-start:${k.at * pps}px" title="${esc(`${k.label || k.id} · ${Number(k.at).toFixed(2)} s`)}"></i>`).join("");
    this.el.ruler.innerHTML = `<div class="tl-bands">${scenes}</div><div class="tl-ticks">${ticks.join("")}</div>${markers}`;
  }

  /** Filmstrips and waveforms of the clips in view (and a view either side), redrawn when the zoom changes. */
  paintMedia() {
    if (this.mediaTimer) return;
    this.mediaTimer = this.win.setTimeout(() => {
      this.mediaTimer = 0;
      const m = this.model, pps = m.pps;
      const from = m.start - m.visibleSeconds, to = m.start + 2 * m.visibleSeconds;
      for (const [id, el] of this.clipEls) {
        const c = m.timeline.clips.get(id);
        if (c.end < from || c.at > to || this.mediaDone.get(id) === pps) continue;
        this.mediaDone.set(id, pps);
        if (c.sprite) this.paintFilm(el.querySelector("[data-tl-film]"), c, pps);
        if (c.peaks) this.paintWave(el.querySelector("[data-tl-wave]"), c, pps);
      }
    }, 60);
  }

  paintFilm(box, c, pps) {
    const s = c.sprite, h = ROW_H.video - 6, w = h * 16 / 9;
    const width = Math.max(MIN_CLIP_PX, c.duration * pps);
    const slots = Math.max(1, Math.min(MAX_FILM_SLOTS, Math.ceil(width / w)));
    const slotW = width / slots, scale = h / s.h;
    const src = this.url(s.url);
    const cells = [];
    for (let i = 0; i < slots; i++) {
      const srcT = c.in + ((i + 0.5) * slotW) / pps;
      const idx = Math.max(0, Math.min(s.count - 1, Math.floor(srcT / s.interval)));
      const x = (idx % s.cols) * s.w * scale, y = Math.floor(idx / s.cols) * s.h * scale;
      cells.push(`<span style="inline-size:${slotW}px;background-image:url('${esc(src)}');background-size:${s.cols * s.w * scale}px ${s.rows * s.h * scale}px;background-position:-${x}px -${y}px"></span>`);
    }
    box.innerHTML = cells.join("");
  }

  async paintWave(canvas, c, pps) {
    const data = await this.loadPeaks(c.peaks.url);
    if (!data || !canvas.isConnected || this.model.pps !== pps) return;
    const width = Math.max(1, Math.min(MAX_WAVE_PX, Math.round(c.duration * pps)));
    const h = ROW_H[c.lane] - 4;
    const ratio = this.win.devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(h * ratio);
    const g = canvas.getContext("2d");
    if (!g) return;
    g.scale(ratio, ratio);
    g.fillStyle = "rgba(255,255,255,.55)";
    const per = c.duration / width;
    for (let x = 0; x < width; x++) {
      const a = Math.floor((c.in + x * per) * data.rate), b = Math.max(a + 1, Math.floor((c.in + (x + 1) * per) * data.rate));
      let peak = 0;
      for (let i = a; i < b && i < data.peaks.length; i++) if (data.peaks[i] > peak) peak = data.peaks[i];
      const bar = Math.max(1, (peak / 255) * (h - 2));
      g.fillRect(x, (h - bar) / 2, 1, bar);
    }
  }

  /** A source's peaks; "being made" (503) is retried every 3 s for a while. */
  loadPeaks(rel) {
    if (!this.peaks.has(rel)) this.peaks.set(rel, (async () => {
      for (let i = 0; i < PEAKS_RETRIES; i++) {
        try {
          const r = await this.win.fetch(this.url(rel));
          if (r.ok) return await r.json();
          if (r.status !== 503) return null;
        } catch { /* offline for a moment */ }
        await new Promise(res => this.win.setTimeout(res, 3000));
      }
      return null;
    })());
    return this.peaks.get(rel);
  }

  /** The playhead at t; while following, the view pages to keep it in sight. */
  setTime(t) {
    this.time = t;
    if (!this.model) return;
    if (this.model.followPlayhead(t)) this.el.scroll.scrollLeft = this.model.start * this.model.pps;
    this.paintPlayhead();
    this.paintTools();
  }

  toolEdits() {
    if (!this.model) return {};
    return buttonEdits({ clips: this.model.timeline.clips, selection: [...this.model.selection], time: this.time, fps: this.model.fps });
  }

  /** What this window can undo and redo (the host knows the history). */
  setHistory({ undo = false, redo = false } = {}) { this.history = { undo, redo }; this.paintTools(); }

  paintTools() {
    const now = { ...this.toolEdits(), ...this.history };
    for (const [id, b] of this.tools ?? []) if (b.disabled === Boolean(now[id])) b.disabled = !now[id];
  }

  paintPlayhead() { this.el.playhead.style.transform = `translateX(${this.time * this.model.pps}px)`; }

  // ── the operations the host's commands call (gestures reach them through act -> command) ──

  zoom({ pxPerSecond, fit, at } = {}, t = this.time) {
    if (fit) this.model.fit(fit, t);
    else this.model.zoomTo(pxPerSecond, at ?? (this.model.follow ? t : undefined));
    this.place();
    return { pxPerSecond: this.model.pps, visibleRange: this.model.visibleRange() };
  }

  select(input) {
    const ids = this.model.select(input);
    if (ids.length === 1) this.model.reveal(ids[0]);
    this.el.scroll.scrollLeft = this.model.start * this.model.pps;
    this.paintSelection();
    return ids;
  }

  paintSelection() {
    this.paintTools();
    this.onSelection?.([...this.model.selection]);
    const sel = this.model.selection;
    for (const [id, el] of this.clipEls) { const on = sel.has(id); el.classList.toggle("tl-selected", on); el.setAttribute("aria-pressed", String(on)); }
    const one = sel.size === 1 ? this.model.timeline.clips.get([...sel][0]) : null;
    if (one) this.el.scroll.setAttribute("aria-activedescendant", domId(one.id));
    else this.el.scroll.removeAttribute("aria-activedescendant");
    const anchor = one?.anchor ? ` · ⛓ ${Object.entries(one.anchor).map(([k, v]) => `${k} ${v}`).join(", ")}` : "";
    this.el.sel.textContent = one ? `${one.label} · ${one.at.toFixed(2)}–${one.end.toFixed(2)} s${anchor}` : sel.size ? this.t("{n} clips", { n: sel.size }) : "";
  }

  // ── gestures ──

  timeAtClient(clientX) { return this.model.timeAt(clientX - this.el.scroll.getBoundingClientRect().left); }

  pointerDown(e) {
    if (e.button !== 0) return;
    const clip = e.target.closest?.("[data-clip]");
    this.el.scroll.focus({ preventScroll: true });
    if (clip) {
      const id = clip.dataset.clip;
      const sel = this.model.selection;
      const clips = e.ctrlKey || e.metaKey ? (sel.has(id) ? [...sel].filter(x => x !== id) : [...sel, id]) : [id];
      const selected = this.run("select", clips.length ? { clips } : { none: true });
      if (!(e.ctrlKey || e.metaKey)) this.dragClip(e, clip, id, selected);
      return;
    }
    // ruler or empty lane: seek, and scrub while dragging (one seek per frame at most)
    const target = e.currentTarget;
    target.setPointerCapture?.(e.pointerId);
    let pending = null, busy = false;
    const seek = async t => {
      pending = t;
      if (busy) return;
      busy = true;
      while (pending !== null) { const next = pending; pending = null; this.model.follow = true; await this.run("seek", { t: next }); }
      busy = false;
    };
    seek(this.timeAtClient(e.clientX));
    const move = ev => seek(this.timeAtClient(ev.clientX));
    const up = () => { target.removeEventListener("pointermove", move); target.removeEventListener("pointerup", up); target.removeEventListener("pointercancel", up); };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
    target.addEventListener("pointercancel", up);
  }

  /** Drag a clip (move) or one of its edges (trim): shown live, one edit when released, nothing for a plain click. */
  dragClip(e, el, id, selected) {
    const clip = this.model.timeline.clips.get(id);
    if (!clip) return;
    const rect = el.getBoundingClientRect();
    const part = grabPart(e.clientX - rect.left, rect.width);
    const target = e.currentTarget;
    try { target.setPointerCapture?.(e.pointerId); } catch { /* a pointer that is already gone: follow it without capture */ }
    const x0 = e.clientX;
    const base = { left: el.style.insetInlineStart, width: el.style.inlineSize };
    const px = ev => ev.clientX - x0;
    const move = ev => {
      const d = px(ev);
      el.classList.add("tl-dragging");
      if (part === "move") el.style.transform = `translateX(${d}px)`;
      else if (part === "in") { el.style.insetInlineStart = `${parseFloat(base.left) + d}px`; el.style.inlineSize = `${Math.max(2, parseFloat(base.width) - d)}px`; }
      else el.style.inlineSize = `${Math.max(2, parseFloat(base.width) + d)}px`;
    };
    const up = ev => {
      target.removeEventListener("pointermove", move); target.removeEventListener("pointerup", up); target.removeEventListener("pointercancel", cancel);
      el.classList.remove("tl-dragging"); el.style.transform = ""; el.style.insetInlineStart = base.left; el.style.inlineSize = base.width;
      const g = ev.type === "pointerup" && Math.abs(px(ev)) >= 3 ? dragGesture({ part, clip, dt: px(ev) / this.model.pps }) : null;
      if (g) Promise.resolve(selected).then(() => this.run(g.id, g.input)); // after the press's select has settled
    };
    const cancel = ev => up(ev);
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
    target.addEventListener("pointercancel", cancel);
  }

  /** Timeline keys (only while it has focus): arrows between clips, + / - zoom, Shift+Z fit, Enter go to, Esc deselect;
   *  the editing keys (gestures.js) are one studio.timeline.edit each. */
  key(e) {
    if (!this.model || fieldOwnsKey(e)) return;
    const edit = keyGesture(e, { selection: [...this.model.selection], time: this.time, fps: this.model.fps });
    if (edit) { e.preventDefault(); e.stopPropagation(); this.run(edit.id, edit.input); return; }
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const sel = [...this.model.selection];
    const dirs = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" };
    let handled = true;
    if (dirs[e.key] && !e.shiftKey) {
      const next = this.model.neighbor(sel.at(-1) ?? null, dirs[e.key], this.time);
      if (next) this.run("select", { clips: [next] });
    } else if (e.key === "+" || e.key === "=") this.run("zoom", { pxPerSecond: this.model.pps * 1.5 });
    else if (e.key === "-" || e.key === "_") this.run("zoom", { pxPerSecond: this.model.pps / 1.5 });
    else if ((e.key === "Z" || e.key === "z") && e.shiftKey) this.run("zoom", { fit: sel.length ? "selection" : "all" });
    else if (e.key === "Enter" && sel.length) this.run("seek", { t: this.model.timeline.clips.get(sel[0]).at });
    else if (e.key === "Escape" && sel.length) this.run("select", { none: true });
    else handled = false;
    if (handled) { e.preventDefault(); e.stopPropagation(); }
  }

  /** The state studio.timeline.state reports (lanes bounded to 300 clips each). */
  state() {
    const m = this.model;
    if (!m) return { open: false };
    return {
      open: true, selection: [...m.selection], zoom: Math.round(m.pps * 1000) / 1000, visibleRange: m.visibleRange(), follow: m.follow, playhead: this.time,
      regions: m.timeline.regions.map(r => ({ id: r.id, lane: r.lane, start: r.start, end: r.end, ...(r.off ? { off: true } : { set: r.set }) })),
      lanes: m.timeline.lanes.map(l => ({ id: l.id, rows: l.rows.length, clips: l.clips.slice(0, 300).map(c => ({ id: c.id, at: c.at, duration: c.duration, label: c.label.slice(0, 80), ...(c.anchor ? { anchor: c.anchor } : {}), ...(c.marks ? { marks: c.marks.length } : {}) })) })),
      scenes: m.timeline.scenes.map(s => ({ id: s.id, start: s.start, end: s.end })), markers: m.timeline.markers.length,
    };
  }

  /**
   * Conformance (the Phase 3 acceptance): every compiled clip of `plan` is drawn, at its compiled time and length
   * within one frame, measured from the laid-out boxes (not the model). Lengths below the minimum drawn width are
   * not measured.
   */
  conformance(plan) {
    const m = this.model, fps = plan.fps || 30;
    const base = this.el.content.getBoundingClientRect().left;
    const items = [...(plan.layers ?? []), ...(plan.audio ?? [])];
    const missing = [], off = [];
    let maxStart = 0, maxLength = 0;
    const seen = new Map();
    for (const it of items) seen.set(it.clipId, (seen.get(it.clipId) ?? 0) + 1);
    for (const it of items) {
      const el = this.clipEls?.get(it.clipId);
      if (!el) { missing.push(it.clipId); continue; }
      const r = el.getBoundingClientRect();
      const at = (r.left - base) / m.pps, len = r.width / m.pps;
      const ds = Math.abs(at - it.at) * fps;
      const dl = it.duration * m.pps >= MIN_CLIP_PX ? Math.abs(len - it.duration) * fps : 0;
      maxStart = Math.max(maxStart, ds);
      maxLength = Math.max(maxLength, dl);
      if (ds > 1 || dl > 1) off.push({ clip: it.clipId, at: it.at, shownAt: Math.round(at * 1000) / 1000, duration: it.duration, shownDuration: Math.round(len * 1000) / 1000 });
    }
    const anchored = [...m.timeline.clips.values()].filter(c => c.anchor);
    const anchorsShown = anchored.filter(c => this.clipEls.get(c.id)?.querySelector(".tl-anchor")).length;
    return { clips: items.length, drawn: items.length - missing.length, missing: missing.slice(0, 20), duplicateIds: [...seen].filter(([, n]) => n > 1).map(([id]) => id).slice(0, 20),
      maxStartOffsetFrames: Math.round(maxStart * 1000) / 1000, maxLengthOffsetFrames: Math.round(maxLength * 1000) / 1000, offByMoreThanAFrame: off.slice(0, 20),
      anchored: anchored.length, anchorsShown, pass: !missing.length && !off.length && anchorsShown === anchored.length };
  }

  destroy() {
    for (const off of this.off) off();
    this.resize?.disconnect();
    this.win?.clearTimeout(this.mediaTimer);
    this.root.replaceChildren();
    this.root.classList.remove("tl");
  }
}
