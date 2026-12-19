import { PreviewEngine } from "../preview/PreviewEngine.js";
import { PreviewChrome } from "../preview/PreviewChrome.js";
import { PreviewHost } from "../preview/PreviewHost.js";
import { TimelineView } from "../timeline/TimelineView.js";
import { formatLength, drawFitted } from "../format-length.js";

// One Studio project tab (UI spec §1): the document's summary, checks, renders and jobs, its mode panels, and its
// live preview. Only the active tab runs a preview engine; a tab sent to the background keeps its playhead, play
// state, loop, rate and a poster frame, and destroys the engine (suspend). Every control runs an app command
// named with this tab, so a click and an agent's call take the same path.

export const QA_PLAN_CHECKS = ["captions", "narration", "replies", "highlights", "camera", "look", "engine", "explained", "musicgap"]; // qa/QaGate.js PLAN_CHECKS
export const ACTIVE = new Set(["queued", "running"]);

export async function unwrap(promise) {
  const envelope = await promise;
  if (!envelope?.ok) {
    const error = new Error(envelope?.error?.message || "Studio operation failed");
    error.code = envelope?.error?.code;
    error.details = envelope?.error?.details;
    throw error;
  }
  return envelope.data;
}

const COMING = {
  story: ["Story", "Chapters, scenes, beats, narration and caption wording.", "os-cfg studio state / patch (structure)"],
  media: ["Media", "Takes, raw-take review and clearance, assets, music and licences.", "os-cfg studio assets / capture / sound"],
  review: ["Review", "Comments pinned to time, compare and sign-off.", "os-cfg studio review / frames / history"],
};

export class ProjectTab {
  // document state: kept while the tab is in the background
  document = null;
  lint = null;
  renders = [];
  jobs = [];
  playing = null;
  // live preview: only while this tab is in front
  preview = null;
  previewInfo = null;
  previewBusy = false;
  previewPhase = null;
  previewError = null;
  previewHost = null;
  previewChrome = null;
  previewPlanError = null;
  previewQa = null;
  qaJob = null;
  previewShare = null;
  previewFullscreen = false;
  previewOpenInput = null;
  timeline = null;
  timelineFrame = 0;
  suspended = null;        // {t, playing, loop, rate, poster} while the engine is put away

  constructor({ app, model }) {
    this.app = app;
    this.model = model;    // the StudioTabs entry: {id, project, title, mode, pinned, previewOpen}
    this.root = app.el("div", "studio-tab");
    this.root.dataset.studioTab = model.id;
    this.build();
  }

  get id() { return this.model.id; }
  get project() { return this.model.project; }
  get log() { return this.app.log; }
  t(text, vars) { return this.app.t(text, vars); }
  el(tag, cls) { return this.app.el(tag, cls); }
  scope(extra = {}) { return { tab: this.id, ...extra }; }
  changed() { this.app.changed(); }

  build() {
    const t = (s) => this.t(s);
    this.root.innerHTML = `
      <section class="studio-mode-panel studio-main" data-mode-panel="edit">
        <div class="studio-head"><h2 data-title data-i18n-skip></h2>
          <span class="studio-format-picker" data-format-picker hidden></span>
          <button class="studio-btn" data-preview><i class="bi bi-play-circle"></i>${t("Preview")}</button>
          <button class="studio-btn" data-draft><i class="bi bi-lightning-charge"></i>${t("Draft render")}</button>
          <button class="studio-btn primary" data-render><i class="bi bi-film"></i>${t("Render")}</button></div>
        <div class="studio-chips" data-chips></div>
        <section class="studio-card studio-preview" data-preview-section hidden></section>
      </section>
      <section class="studio-mode-panel studio-main" data-mode-panel="export" hidden>
        <div class="studio-head"><h2>${t("Export")}</h2>
          <button class="studio-btn" data-draft><i class="bi bi-lightning-charge"></i>${t("Draft render")}</button>
          <button class="studio-btn primary" data-render><i class="bi bi-film"></i>${t("Render")}</button></div>
        <section class="studio-card" data-check><h3>${t("Check")}</h3><div data-check-body></div></section>
        <section class="studio-card"><h3>${t("Render queue")}</h3><div data-jobs></div></section>
        <section class="studio-card"><h3>${t("Renders")}</h3><div data-player></div><div class="studio-renders" data-renders></div></section>
      </section>
      ${Object.entries(COMING).map(([mode, [title, what, cli]]) => `
      <section class="studio-mode-panel studio-main" data-mode-panel="${mode}" hidden>
        <div class="studio-empty os-empty"><i class="bi bi-hourglass-split" aria-hidden="true"></i><h2>${t(title)}</h2><p>${t(what)}</p>
          <p>${t("Coming next. Until then agents reach it through os-cfg studio:")} <code data-i18n-skip>${cli}</code></p></div>
      </section>`).join("")}`;
    for (const b of this.root.querySelectorAll("[data-render]")) this.app.bindCommand(b, { commandId: "studio.render.start", input: () => this.scope() });
    for (const b of this.root.querySelectorAll("[data-draft]")) this.app.bindCommand(b, { commandId: "studio.render.start", input: () => this.scope({ draft: true }) });
    this.app.bindCommand(this.root.querySelector("[data-preview]"), { commandId: "studio.preview.open", input: () => this.scope() });
    this.showMode();
  }

  /** Show this tab's mode panel (studio.mode.set changes model.mode first). */
  showMode() {
    for (const panel of this.root.querySelectorAll("[data-mode-panel]")) panel.hidden = panel.dataset.modePanel !== this.model.mode;
  }

  // ── the document ──

  async load() {
    const project = this.project;
    const [doc, lint, renders, jobs] = await Promise.all([
      unwrap(this.app.rpc("StudioRpc.projectState", { project })),
      unwrap(this.app.rpc("StudioRpc.lint", { project })),
      unwrap(this.app.rpc("StudioRpc.renderList", { project })),
      unwrap(this.app.rpc("StudioRpc.renderJobs", { project })),
    ]);
    if (project !== this.project) return;
    Object.assign(this, { document: doc, lint, renders, jobs });
    this.model.title = doc?.document?.title ?? this.model.title;
    this.renderDetail();
    this.app.tabTitleChanged(this);
    this.changed();
    if (jobs.some(j => ACTIVE.has(j.status))) this.pollJobs();
  }

  trackJob(job) {
    // preview jobs are followed by studio.preview.open itself; they are not renders
    if (job?.type === "qa" && job.project === this.project && !ACTIVE.has(job.status) && this.preview) this.loadQa().catch(error => this.log.debug("Studio QA report not loaded", { message: error.message }));
    if (!job?.id || job.project !== this.project || job.type === "preview") return;
    const index = this.jobs.findIndex(j => j.id === job.id);
    if (index >= 0) this.jobs[index] = job; else this.jobs.unshift(job);
    if (job.status === "done") this.load().catch(error => this.log.warn("Studio reload after render failed", { message: error.message }));
    else this.renderJobs();
    this.app.renderModeRow();
    this.changed();
    if (ACTIVE.has(job.status)) this.pollJobs();
  }

  /** Event delivery is best effort; poll while a job is active so progress never stalls. */
  pollJobs() {
    if (this.pollTimer || this.closed) return;
    this.pollTimer = setTimeout(async () => {
      this.pollTimer = null;
      for (const job of this.jobs.filter(j => ACTIVE.has(j.status))) {
        try { this.trackJob(await unwrap(this.app.rpc("StudioRpc.renderStatus", { job: job.id }))); } catch (error) { this.log.debug("Studio job poll failed", { message: error.message }); }
      }
    }, 1000);
  }

  activeJobs() { return this.jobs.filter(j => ACTIVE.has(j.status)); }

  renderDetail() {
    const d = this.document?.document;
    if (!d) return;
    const head = this.root.querySelector("[data-title]");
    head.textContent = d.title;
    const lint = this.lint ?? { errors: [], warnings: [], formats: {} };
    const chips = this.root.querySelector("[data-chips]");
    const chip = text => Object.assign(this.el("span", "studio-chip"), { textContent: text });
    const tracks = this.document.presentation.tracks.length;
    const clips = this.document.presentation.tracks.reduce((n, tr) => n + tr.clips.length, 0);
    chips.replaceChildren(chip(this.t(d.kind)), chip(`${d.fps} fps`),
      ...d.formats.map(f => { const info = lint.formats?.[f.id]; return chip(`${f.id} · ${f.width}×${f.height}${info?.ok ? ` · ${info.duration.toFixed(1)} s` : ""}`); }),
      chip(this.t("{count} tracks", { count: tracks })), chip(this.t("{count} clips", { count: clips })), chip(this.t("{count} assets", { count: this.document.assets.assets.length })));

    const check = this.root.querySelector("[data-check-body]");
    const items = [...lint.errors.map(e => ["error", e]), ...lint.warnings.map(w => ["warning", w])];
    const facts = this.el("dl", "studio-facts");
    const fact = (term, value) => facts.append(Object.assign(this.el("dt"), { textContent: term }), Object.assign(this.el("dd"), { textContent: value }));
    for (const f of d.formats) {
      const info = lint.formats?.[f.id];
      fact(this.t("Format"), `${f.id} · ${f.width}×${f.height} · ${d.fps} fps${info?.ok ? ` · ${formatLength(info.duration)}` : ""}`);
    }
    const last = this.renders.find(r => r.path) ?? null;
    if (last) {
      const stale = last.revision && this.document.revision && last.revision !== this.document.revision;
      fact(this.t("Last render"), `${last.format?.id ?? ""} · ${formatLength(last.duration)} · ${new Date(last.renderedAt).toLocaleString()}${last.draft ? ` · ${this.t("draft")}` : ""}${stale ? ` · ${this.t("older than the document")}` : ""}`);
    } else fact(this.t("Last render"), this.t("Not rendered yet"));
    const verdict = this.el("p", items.length ? "studio-verdict warn" : "studio-verdict ok");
    verdict.textContent = lint.errors.length ? this.t("Fix these before rendering:") : items.length ? this.t("Ready to render, with warnings:") : this.t("Ready to render.");
    const parts = [verdict, facts];
    if (items.length) {
      const ul = this.el("ul");
      ul.setAttribute("data-i18n-skip", "");
      for (const [kind, text] of items) ul.append(Object.assign(this.el("li", kind), { textContent: text }));
      parts.push(ul);
    }
    check.replaceChildren(...parts);

    const rendersEl = this.root.querySelector("[data-renders]");
    this.app.releaseCommandBindings(rendersEl);
    rendersEl.replaceChildren();
    if (!this.renders.length) rendersEl.append(Object.assign(this.el("p"), { textContent: this.t("No renders yet.") }));
    for (const r of this.renders) rendersEl.append(this.renderCard(r));
    const player = this.root.querySelector("[data-player]");
    player.replaceChildren();
    const rec = this.renders.find(r => r.key === this.playing);
    if (rec) {
      const video = this.el("video", "studio-player");
      video.controls = true;
      video.autoplay = true;
      video.src = `/api/files/stream?path=${encodeURIComponent(rec.path)}`;
      player.append(video);
    }
    this.renderJobs();
  }

  /** One finished render: what it is, and Play, Show in Files and Share, each its command. */
  renderCard(r) {
    const card = this.el("article", "studio-render");
    card.classList.toggle("playing", r.key === this.playing);
    const when = new Date(r.renderedAt).toLocaleString();
    const head = this.el("div", "studio-render-info");
    const name = Object.assign(this.el("strong"), { textContent: `${r.format?.id ?? ""} · ${formatLength(r.duration)}${r.draft ? ` · ${this.t("draft")}` : ""}` });
    const line = Object.assign(this.el("small"), { textContent: `${when}${r.timings?.totalSeconds ? ` · ${this.t("{seconds} s to render", { seconds: r.timings.totalSeconds })}` : ""}` });
    head.append(name, line);
    card.append(head);
    if (!r.path) {
      card.append(Object.assign(this.el("small", "studio-render-missing"), { textContent: this.t("The video file is gone") }));
      return card;
    }
    const actions = this.el("div", "studio-render-actions");
    for (const [commandId, icon, label] of [["studio.render.play", "play-fill", "Play"], ["studio.render.show-in-files", "folder2-open", "Show in Files"], ["studio.render.copy", "share", "Share"]]) {
      const b = this.el("button", "studio-btn");
      b.innerHTML = `<i class="bi bi-${icon}" aria-hidden="true"></i><span>${this.t(label)}</span>`;
      if (commandId === "studio.render.copy") b.title = this.t("Copy the video to paste it into a chat, an email or Files");
      this.app.bindCommand(b, { commandId, input: () => this.scope({ key: r.key }) });
      actions.append(b);
    }
    card.append(actions);
    return card;
  }

  /** A finished render by key (default the newest) whose video is still there. */
  pickRender(key) {
    const rec = key ? this.renders.find(r => r.key === key) : this.renders.find(r => r.path);
    if (!rec) throw Object.assign(new Error(this.t("Render not found")), { code: "TARGET_NOT_FOUND" });
    if (!rec.path) throw Object.assign(new Error(this.t("The video file is gone")), { code: "NOT_FOUND" });
    return rec;
  }

  renderJobs() {
    const host = this.root.querySelector("[data-jobs]");
    if (!host) return;
    const jobs = this.jobs.slice(0, 6);
    if (!jobs.length) { host.replaceChildren(Object.assign(this.el("p"), { textContent: this.t("Nothing rendering.") })); return; }
    const phases = { queued: this.t("Queued"), running: this.t("Rendering"), overlays: this.t("Rendering titles and captions"), encode: this.t("Encoding"), proxies: this.t("Encoding"), done: this.t("Done"), failed: this.t("Failed"), cancelled: this.t("Cancelled") };
    host.replaceChildren(...jobs.map(job => {
      const row = this.el("div", "studio-job");
      const label = this.el("span");
      const phase = ACTIVE.has(job.status) && job.phase !== "queued" ? job.phase : job.status;
      label.textContent = `${job.format ?? this.t("default format")} — ${phases[phase] ?? phase}`;
      const pct = this.el("span");
      pct.textContent = `${Math.round((job.fraction ?? 0) * 100)}%`;
      const bar = this.el("div", "studio-progress");
      const fill = this.el("span");
      fill.style.inlineSize = `${Math.round((job.fraction ?? 0) * 100)}%`;
      bar.append(fill);
      row.append(label, pct, bar);
      if (job.error) {
        const err = this.el("small");
        err.setAttribute("data-i18n-skip", "");
        err.textContent = job.error.message;
        row.append(err);
      }
      return row;
    }));
  }

  // ── the live preview (UI spec §4.2): the compiled plan played in this tab, nothing rendered ──

  /** Recompile the open preview for another of the document's formats, keeping the time, play state, loop and rate. */
  async switchFormat(format) {
    const formats = this.document?.document?.formats ?? [];
    if (!formats.some(f => f.id === format)) throw Object.assign(new Error(this.t("This video has no {format} format", { format })), { code: "INVALID_INPUT", details: { formats: formats.map(f => f.id) } });
    const engine = this.requirePreview();
    const kept = { t: engine.t ?? 0, playing: Boolean(engine.clock.playing), loop: engine.loop ?? null, rate: engine.clock.rate ?? 1 };
    engine.pause();
    await this.openPreview({ ...this.previewOpenInput, format });
    const next = this.requirePreview();
    if (kept.loop) next.setLoop({ from: Math.max(next.range.from, kept.loop.from), to: Math.min(next.range.to, kept.loop.to) });
    if (kept.rate !== next.clock.rate) next.setRate(kept.rate);
    await next.seek(Math.min(next.range.to, Math.max(next.range.from, kept.t)));
    if (kept.playing) await next.play();
    this.renderFormatPicker();
    return { ...this.scope(), project: this.project, format: next.plan.format.id, t: next.t ?? kept.t, playing: Boolean(next.clock.playing) };
  }

  /** The Edit head's format picker: only when the document has more than one format; it runs studio.preview.format. */
  renderFormatPicker() {
    const host = this.root.querySelector("[data-format-picker]");
    if (!host) return;
    this.app.releaseCommandBindings(host);
    const formats = this.document?.document?.formats ?? [];
    host.hidden = formats.length < 2 || !this.preview?.plan;
    if (host.hidden) { host.replaceChildren(); return; }
    const select = this.el("select", "studio-select os-field");
    select.setAttribute("aria-label", this.t("Format"));
    for (const f of formats) select.append(Object.assign(this.el("option"), { value: f.id, textContent: `${f.id} · ${f.width}×${f.height}` }));
    select.value = this.preview.plan.format.id;
    this.app.bindCommand(select, { commandId: "studio.preview.format", event: "change", input: ({ element }) => this.scope({ format: element.value }) });
    host.replaceChildren(select);
  }

  async openPreview({ scenes, from, to, format, draft, play } = {}) {
    this.previewBusy = true;
    this.previewPhase = "compile";
    this.previewError = null;
    this.renderPreviewSection();
    this.changed();
    try {
      const info = await unwrap(this.app.rpc("StudioRpc.previewLive", { project: this.project, ...(format ? { format } : {}), ...(draft ? { tier: "draft" } : {}) }));
      if (!info.ok) throw Object.assign(new Error(info.error?.problems?.[0] || this.t("The preview could not be compiled")), { code: "COMPILE_FAILED" });
      this.closePreviewEngine({ keepPoster: true });
      this.previewInfo = info;
      this.previewBusy = false;
      this.renderPreviewSection();
      const view = this.root.querySelector("[data-preview-view]");
      this.preview = new PreviewEngine({ container: view, baseUrl: info.url.replace(/index\.html$/, ""), log: this.log });
      this.previewUnsubscribe = this.preview.onChange(() => { this.updateTransport(); this.followTimeline(); this.changed(); });
      await this.preview.load({ quality: PreviewHost.rememberedQuality(`studio:${this.project}`) }); // a 1080p viewer preloads 1080p first
      this.mountTimeline();
      const s = scenes?.length ? this.preview.scenes().filter(x => scenes.includes(x.id)) : [];
      if (s.length) this.preview.setLoop({ from: Math.min(...s.map(x => x.start)), to: Math.max(...s.map(x => x.end)) });
      else if (from !== undefined || to !== undefined) this.preview.setLoop({ from: from ?? this.preview.range.from, to: to ?? this.preview.range.to });
      if (this.preview.loop) await this.preview.seek(this.preview.loop.from);
      this.previewOpenInput = { ...(format ? { format } : {}), ...(draft ? { draft } : {}) };
      this.model.previewOpen = true;
      this.app.tabsChanged();
      this.followPreview(info.url.replace(/index\.html$/, ""));
      this.app.syncPreviewKeys();
      this.renderFormatPicker();
      this.loadQa().catch(error => this.log.debug("Studio QA report not loaded", { message: error.message }));
      if (play) await this.preview.play();
      return { ...this.scope(), project: this.project, planKey: info.planKey, revision: info.revision, pending: info.pending.length, audio: info.audio, compileMs: info.compileMs, loop: this.preview.loop, playing: Boolean(this.preview.clock.playing) };
    } catch (error) {
      this.previewError = error.message;
      this.log.warn("Studio preview failed", { message: error.message, code: error.code });
      this.closePreviewEngine();
      this.previewInfo = null;
      throw error;
    } finally {
      this.previewBusy = false;
      this.previewPhase = null;
      this.renderPreviewSection();
      this.changed();
    }
  }

  /** Close the preview (studio.preview.close): nothing kept for a resume. */
  closePreview() {
    this.closePreviewEngine();
    this.previewInfo = null;
    this.suspended = null;
    this.model.previewOpen = false;
    this.app.tabsChanged();
    this.renderPreviewSection();
    this.app.syncPreviewKeys();
    this.changed();
  }

  requirePreview() {
    if (!this.preview?.plan) throw Object.assign(new Error(this.t("Open the live preview first (studio.preview.open)")), { code: "TARGET_NOT_READY" });
    return this.preview;
  }

  requireTimeline() {
    if (!this.timeline?.model) throw Object.assign(new Error(this.t("Open the live preview first (studio.preview.open); the timeline shows under it")), { code: "TARGET_NOT_READY" });
    return this.timeline;
  }

  /**
   * Put the engine away while the tab is in the background (UI spec §1, memory): keep the playhead, play state,
   * loop, rate and a poster of the picture on screen, then destroy the decoders, overlay pages and audio graph.
   */
  suspend() {
    const engine = this.preview;
    if (!engine?.plan || this.suspended) return false;
    this.suspended = { t: engine.t ?? 0, playing: Boolean(engine.clock.playing), loop: engine.loop ?? null, rate: engine.clock.rate ?? 1, poster: this.capturePoster() };
    engine.pause();
    this.closePreviewEngine({ keepPoster: true });
    this.previewInfo = null;
    this.renderPreviewSection();
    this.app.syncPreviewKeys();
    this.log.info("Studio tab suspended", { tab: this.id, project: this.project, t: this.suspended.t, poster: Boolean(this.suspended.poster) });
    return true;
  }

  /** Back in front: the poster shows at once, the engine reopens on the current plan at the kept time. */
  async resume() {
    const kept = this.suspended;
    if (!kept) return false;
    await this.openPreview(this.previewOpenInput ?? {});
    const engine = this.preview;
    this.suspended = null;
    if (!engine?.plan) return false;
    if (kept.loop) engine.setLoop({ from: Math.max(engine.range.from, kept.loop.from), to: Math.min(engine.range.to, kept.loop.to) });
    if (kept.rate && kept.rate !== engine.clock.rate) engine.setRate(kept.rate);
    await engine.seek(Math.min(engine.range.to, Math.max(engine.range.from, kept.t)));
    this.dropPoster();
    if (kept.playing) await engine.play();
    this.changed();
    return true;
  }

  /** The topmost video's current frame drawn onto a canvas the size of the stage, or null (nothing decoded, tainted). */
  capturePoster() {
    try {
      const host = this.root.querySelector("[data-preview-stage]");
      if (!host) return null;
      const box = host.getBoundingClientRect();
      if (!box.width || !box.height) return null;
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(box.width);
      canvas.height = Math.round(box.height);
      const g = canvas.getContext("2d");
      g.fillStyle = "#000";
      g.fillRect(0, 0, canvas.width, canvas.height);
      let drawn = 0;
      for (const v of host.querySelectorAll("video, img, canvas")) {
        if (v.tagName === "VIDEO" && (v.readyState < 2 || !v.videoWidth)) continue;
        if (v.tagName === "IMG" && (!v.complete || !v.naturalWidth)) continue;
        if (v.tagName === "CANVAS" && (!v.width || !v.height)) continue;
        const r = v.getBoundingClientRect();
        const css = getComputedStyle(v);
        if (!r.width || !r.height || css.visibility === "hidden" || css.display === "none") continue;
        let alpha = 1; // a fading layer is drawn as faded as it is on screen
        for (let el = v; el && el !== host; el = el.parentElement) alpha *= Number(getComputedStyle(el).opacity || 1);
        if (alpha <= 0.01) continue;
        g.globalAlpha = alpha;
        if (drawFitted(g, v, r.left - box.left, r.top - box.top, r.width, r.height, css.objectFit)) drawn += 1;
        g.globalAlpha = 1;
      }
      if (!drawn) return null;
      canvas.className = "studio-poster";
      canvas.setAttribute("aria-hidden", "true");
      return canvas;
    } catch (error) {
      this.log.debug("Studio poster not captured", { message: error.message });
      return null;
    }
  }

  dropPoster() { this.root.querySelector(".studio-poster")?.remove(); }

  /**
   * Follow the live plan through the same PreviewHost as the link page: an edit (by hand or by the Assistant) is
   * applied in place at once, playing or paused, keeping the playhead, play state and unchanged media, with a toast
   * naming the changed scenes. A newer edit that does not compile keeps the current plan; the corner dot says why.
   * Pausing while the window is hidden and the remembered quality, sound and speed come from the same host.
   */
  followPreview(base) {
    const engine = this.preview, chrome = this.previewChrome, app = this.app;
    if (!engine?.plan || !chrome) return;
    if (chrome.engine !== engine) chrome.attach(engine);
    this.previewHost = new PreviewHost({
      engine, chrome, base, prefsKey: `studio:${this.project}`, log: this.log,
      reload: t => this.reloadPreview(t),
      onApplied: () => {
        this.timeline?.setManifest(engine.manifest);
        this.previewInfo = { ...this.previewInfo, planKey: engine.manifest.planKey, revision: engine.manifest.revision };
        this.renderQa(); // the report is now of an older revision until the checks run again
        this.updateTransport();
        this.changed();
      },
      onError: text => { if (text !== this.previewPlanError) { this.previewPlanError = text; this.changed(); } },
    });
    // the viewer's choices come back through the app's own commands (the buttons' path)
    this.previewHost.start({ quality: input => app.qualityPreview(this.scope(input)), audio: input => app.audioPreview(this.scope(input)), rate: input => app.ratePreview(this.scope(input)) });
  }

  /** A revision that cannot be swapped in place (another format): open the preview again at the same time and state. */
  async reloadPreview(t) {
    const was = this.preview;
    const playing = Boolean(was?.clock.playing), loop = was?.loop ?? null;
    await this.openPreview(this.previewOpenInput ?? {});
    const engine = this.preview;
    if (!engine?.plan || engine === was) return;
    if (loop) engine.setLoop({ from: Math.max(engine.range.from, loop.from), to: Math.min(engine.range.to, loop.to) });
    await engine.seek(Math.min(engine.range.to, Math.max(engine.range.from, t)));
    if (playing) await engine.play();
  }

  /** The timeline under the preview, made once the plan is loaded; follows the playhead (every frame while playing). */
  mountTimeline() {
    const box = this.root.querySelector("[data-preview-timeline]");
    if (!box || !this.preview?.manifest) return;
    const app = this.app;
    const run = (fn, input) => fn.call(app, this.scope(input));
    // an edit a gesture could not make says why over the preview; an agent gets the same error from the command
    const said = promise => promise.catch(error => { this.previewChrome?.toast(this.editRefusal(error)); throw error; });
    const act = {
      seek: ({ t }) => run(app.seekPreview, { t }),
      select: input => run(app.selectTimeline, input),
      zoom: input => run(app.zoomTimeline, input),
      edit: input => said(run(app.editTimeline, input)),
      undo: () => said(run(app.undoEdit, {})),
      redo: () => said(run(app.redoEdit, {})),
    };
    this.timeline = new TimelineView({ root: box, t: (text, vars) => this.t(text, vars), log: this.log, url: rel => this.preview.url(rel), act: (id, input = {}) => act[id]?.(input) });
    this.timeline.setManifest(this.preview.manifest);
    this.timeline.setTime(this.preview.t ?? 0);
  }

  // ── editing: the window's own changes are recorded under its actor, so its undo never reverts someone else's ──

  get actor() { return this.app.windowActor(); }

  /**
   * One clipEdit, applied against the revision on screen (the timeline's, else the document's). When the document
   * moved on since (the Assistant, a terminal), the edit is refused and the screen catches up, so the next try works.
   */
  async edit(edit) {
    const ifRevision = this.preview?.manifest?.revision ?? this.document?.revision;
    let r;
    try {
      r = await unwrap(this.app.rpc("StudioRpc.clipEdit", { project: this.project, ...edit, apply: true, actor: this.actor, ...(ifRevision ? { ifRevision } : {}) }));
    } catch (error) {
      if (error.code === "STUDIO_CONFLICT") await this.afterChange();
      throw error;
    }
    await this.afterChange();
    return { op: edit.op, clip: r.clip, summary: r.summary, applied: r.applied, revision: r.revision, ops: r.ops.length };
  }

  editRefusal(error) {
    if (error.code === "STUDIO_REVERT_CONFLICT") {
      const who = [...new Set((error.details?.later ?? []).map(l => l.actor).filter(a => a && a !== this.actor))].join(", ");
      return who ? this.t("Not undone: a later change by {who} touched the same clips", { who }) : this.t("Not undone: a later change touched the same clips");
    }
    if (error.code === "STUDIO_CONFLICT") return this.t("The video changed meanwhile. Try again");
    return error.message;
  }

  /**
   * After a change: reload the document, and have the open preview pick up the new revision now rather than at its
   * next poll. The preview rebuild is not awaited, so the edit settles at once and the next gesture is not refused.
   */
  async afterChange() {
    await this.load();
    this.previewHost?.check().catch(error => this.log.debug("Studio preview check after edit failed", { message: error.message }));
  }

  /**
   * The undo and redo stacks from the history: a change is undone while a revert of it stands (is not itself undone).
   * Undo takes the latest standing change (a redo counts as one); redo takes the latest standing undo.
   */
  async stacks(scope) {
    const history = await unwrap(this.app.rpc("StudioRpc.projectHistory", { project: this.project, limit: 200 }));
    const bySeq = new Map(history.map(e => [e.seq, e]));
    const revertsOf = new Map();
    for (const e of history) if (e.reverts) revertsOf.set(e.reverts, [...(revertsOf.get(e.reverts) ?? []), e.seq]);
    const undone = (seq, depth = 0) => depth < 50 && (revertsOf.get(seq) ?? []).some(r => !undone(r, depth + 1));
    // a revert of a change is an undo, a revert of an undo a redo (which is a change again), and so on
    const depth = (e, n = 0) => (e?.action === "revert" && n < 50 ? depth(bySeq.get(e.reverts), n + 1) : n);
    const isUndo = e => depth(e) % 2 === 1;
    const standing = [...history].reverse().filter(e => e.action !== "create" && !undone(e.seq));
    return {
      undo: standing.find(e => !isUndo(e) && (scope === "latest" || e.actor === this.actor)),
      redo: standing.find(e => isUndo(e) && e.actor === this.actor),
    };
  }

  async undo(scope = "mine") {
    const target = (await this.stacks(scope)).undo;
    if (!target) throw Object.assign(new Error(this.t("Nothing to undo")), { code: "NOTHING_TO_UNDO" });
    const r = await unwrap(this.app.rpc("StudioRpc.projectRevert", { project: this.project, entry: target.seq, actor: this.actor }));
    await this.afterChange();
    return { reverted: target.seq, note: target.note ?? null, revision: r.revision };
  }

  async redo() {
    const target = (await this.stacks("mine")).redo;
    if (!target) throw Object.assign(new Error(this.t("Nothing to redo")), { code: "NOTHING_TO_REDO" });
    const r = await unwrap(this.app.rpc("StudioRpc.projectRevert", { project: this.project, entry: target.seq, actor: this.actor }));
    await this.afterChange();
    return { reverted: target.seq, revision: r.revision };
  }

  followTimeline() {
    if (this.timelineFrame || !this.timeline) return;
    const tick = () => {
      this.timelineFrame = 0;
      const engine = this.preview;
      if (!engine?.plan || !this.timeline) return;
      this.timeline.setTime(engine.clock.time());
      if (engine.clock.playing) this.timelineFrame = requestAnimationFrame(tick);
    };
    this.timelineFrame = requestAnimationFrame(tick);
  }

  /** The QA gate's latest report for the previewed format (StudioRpc.qaReport), shown beside the preview. */
  async loadQa() {
    const format = this.preview?.plan?.format?.id;
    this.previewQa = await unwrap(this.app.rpc("StudioRpc.qaReport", { project: this.project, ...(format ? { format } : {}) }));
    this.renderQa();
    this.changed();
    return this.previewQa;
  }

  async runQa() {
    const format = this.preview?.plan?.format?.id;
    const job = await unwrap(this.app.rpc("StudioRpc.qaRun", { project: this.project, ...(format ? { format } : {}), only: QA_PLAN_CHECKS, ai: false, actor: "studio-app" }));
    this.qaJob = job.job ?? job.id ?? null;
    this.renderQa();
    this.followQa();
    return { ...this.scope(), job: this.qaJob };
  }

  followQa() {
    clearTimeout(this.qaTimer);
    this.qaTimer = setTimeout(async () => {
      if (!this.qaJob) return;
      try {
        const job = await unwrap(this.app.rpc("StudioRpc.renderStatus", { job: this.qaJob }));
        if (ACTIVE.has(job.status)) return this.followQa();
        this.qaJob = null;
        await this.loadQa();
      } catch (error) { this.qaJob = null; this.renderQa(); this.log.debug("Studio QA job poll failed", { message: error.message }); }
    }, 1000);
  }

  renderQa() {
    const box = this.root.querySelector("[data-preview-qa]");
    if (!box) return;
    this.app.releaseCommandBindings(box);
    const q = this.previewQa;
    const shown = this.previewInfo?.revision ?? this.preview?.manifest?.revision ?? null;
    const report = q?.report ?? null;
    const head = this.el("div", "studio-qa-head");
    const title = this.el("strong");
    title.textContent = this.t("Checks");
    const verdict = this.el("span", `studio-chip ${report ? (report.pass ? "ok" : "bad") : ""}`);
    const ofShown = report && report.revision === shown;
    verdict.textContent = !report ? this.t("not run yet")
      : `${report.pass ? this.t("pass") : this.t("fail")} · r${String(report.revision).slice(0, 8)}${ofShown ? "" : ` · ${this.t("older revision")}`}`;
    const run = this.el("button", "studio-btn");
    run.textContent = this.qaJob ? this.t("Checking…") : this.t("Check now");
    run.disabled = Boolean(this.qaJob);
    head.append(title, verdict, run);
    const list = this.el("ul", "studio-qa-list");
    for (const c of report?.checks ?? []) {
      const li = this.el("li", `studio-qa-${c.status}`);
      const fails = c.findings.filter(f => f.severity === "fail" || f.severity === "warn").slice(0, 4);
      li.textContent = `${c.status.toUpperCase()} ${c.title ?? c.id}${c.reason ? ` (${c.reason})` : ""}`;
      for (const f of fails) {
        const b = this.el("button", "studio-qa-finding");
        b.textContent = `${f.at === null ? "" : `${f.at.toFixed(1)}s `}${f.message}`;
        if (f.at !== null) this.app.bindCommand(b, { commandId: "studio.preview.seek", input: () => this.scope({ t: f.at }) });
        li.append(b);
      }
      list.append(li);
    }
    box.replaceChildren(head, list);
    this.app.bindCommand(run, { commandId: "studio.preview.check", input: () => this.scope() });
  }

  /** The shared link under the preview: where it opens, until when, and its revoke button. */
  renderShare() {
    const box = this.root.querySelector("[data-preview-share]");
    if (!box) return;
    const s = this.previewShare;
    box.hidden = !s;
    if (!s) { box.replaceChildren(); return; }
    const until = new Date(s.expiresAt).toLocaleString();
    box.innerHTML = `<span>${this.t("Shared link")}:</span> <input class="studio-share-url" readonly aria-label="${this.t("Shared link")}">
      <span class="studio-muted">${this.t("expires {when}", { when: until })}</span> <button class="studio-btn" data-revoke>${this.t("Revoke")}</button>`;
    box.querySelector("input").value = s.lanUrl ?? s.url;
    box.querySelector("input").addEventListener("focus", e => e.target.select());
    if (s.note) box.append(Object.assign(document.createElement("span"), { className: "studio-muted", textContent: ` ${s.note}` }));
    this.app.bindCommand(box.querySelector("[data-revoke]"), { commandId: "studio.preview.revoke", input: () => this.scope({ id: s.id }) });
  }

  closePreviewEngine({ keepPoster = false } = {}) {
    this.previewHost?.stop();
    this.previewHost = null;
    clearTimeout(this.qaTimer);
    this.qaJob = null;
    this.previewQa = null;
    this.previewPlanError = null;
    this.previewChrome?.destroy();
    this.previewChrome = null;
    cancelAnimationFrame(this.timelineFrame);
    this.timelineFrame = 0;
    this.timeline?.destroy();
    this.timeline = null;
    this.previewUnsubscribe?.();
    this.previewUnsubscribe = null;
    this.preview?.destroy();
    this.preview = null;
    this.previewFullscreen = false;
    if (!keepPoster) this.dropPoster();
    this.renderFormatPicker();
  }

  /** The preview card: frame, transport and scene list. Built once per open; the transport updates in place. */
  renderPreviewSection() {
    const section = this.root.querySelector("[data-preview-section]");
    if (!section) return;
    const poster = this.suspended?.poster ?? null;
    if (this.suspended && !this.preview && !this.previewBusy && !this.previewInfo) {
      // in the background, or just back and not reopened yet: the kept picture, never a blank frame
      this.app.releaseCommandBindings(section);
      section.hidden = false;
      const host = this.el("div", "studio-preview-host studio-preview-suspended");
      if (poster) host.append(poster);
      const note = this.el("p", "studio-preview-wait");
      note.setAttribute("role", "status");
      note.textContent = this.t("Preview paused while this tab is in the background");
      section.replaceChildren(host, note);
      return;
    }
    if (!this.previewBusy && !this.previewInfo) {
      this.app.releaseCommandBindings(section);
      section.hidden = !this.previewError;
      section.replaceChildren(...(this.previewError ? [Object.assign(this.el("p", "studio-preview-wait"), { textContent: this.t("Preview failed: {message}", { message: this.previewError }) })] : []));
      return;
    }
    section.hidden = false;
    if (this.previewBusy && !this.preview) {
      this.app.releaseCommandBindings(section);
      const phases = { queued: this.t("Waiting for the render queue"), overlays: this.t("Preparing titles and captions"), proxies: this.t("Making take previews"), audio: this.t("Preparing the sound"), done: this.t("Opening") };
      section.innerHTML = `<div class="studio-preview-wait" role="status"><span class="spinner-border spinner-border-sm"></span> <span data-phase></span></div>`;
      section.querySelector("[data-phase]").textContent = phases[this.previewPhase] ?? this.t("Preparing the preview");
      if (poster) { const host = this.el("div", "studio-preview-host studio-preview-suspended"); host.append(poster); section.prepend(host); }
      return;
    }
    // a stage whose chrome is gone (the preview was opened again: another format, a reload) is built afresh, or the new
    // engine would have no chrome and no PreviewHost, and would stop following edits
    if (section.querySelector("[data-preview-stage]") && this.previewChrome) { this.updateTransport(); return; }
    // The preview pane: the same calm chrome as the link page (PreviewChrome, UI spec §6.9) over the video, every
    // control running an app command named with this tab; the editor's own panels (share link, checks) stay outside.
    this.app.releaseCommandBindings(section);
    section.innerHTML = `
      <div class="studio-preview-host" data-preview-stage></div>
      <section class="studio-timeline" data-preview-timeline aria-label="${this.t("Timeline")}"></section>
      <div class="studio-share" data-preview-share hidden></div>
      <section class="studio-qa" data-preview-qa aria-label="${this.t("Checks")}"></section>`;
    const app = this.app;
    const run = (fn, input) => fn.call(app, this.scope(input));
    const act = {
      play: () => run(app.playPreview), pause: () => run(app.pausePreview),
      step: ({ frames }) => run(app.stepPreview, { frames }),
      seek: ({ t }) => run(app.seekPreview, { t }),
      scene: ({ scene }) => run(app.seekPreview, { scene }),
      rate: ({ rate }) => run(app.ratePreview, { rate }),
      loop: ({ on }) => run(app.rangePreview, on ? { scene: this.preview?.state().scene ?? undefined, loop: true } : { loop: false }),
      guides: ({ on }) => run(app.guidesPreview, { redactions: on }),
      quality: ({ quality }) => run(app.qualityPreview, { quality }),
      audio: ({ mode }) => run(app.audioPreview, { mode }),
      layers: input => run(app.layersPreview, input),
      tabPause: ({ on }) => run(app.autopausePreview, { on }),
      fullscreen: ({ on }) => run(app.fullscreenPreview, { on }),
      share: () => run(app.sharePreview, { lan: true }),
      check: () => run(app.checkPreview),
      close: () => run(app.closePreview),
    };
    const stage = section.querySelector("[data-preview-stage]");
    this.previewChrome = new PreviewChrome({
      root: stage, key: `studio:${this.project}`, t: (text, vars) => this.t(text, vars), log: this.log,
      act: (id, input = {}) => act[id]?.(input), tabPauseLabel: this.t("Pause when the window is hidden"),
      extras: [{ id: "share", label: this.t("Share link…") }, { id: "check", label: this.t("Run checks") }, { id: "close", label: this.t("Close preview") }],
    });
    this.previewChrome.view.dataset.previewView = "";
    if (poster) stage.append(poster); // over the frame until resume() has sought to the kept time
    this.renderShare();
    this.updateTransport();
  }

  /** The chrome's status from the app: a newer edit that failed, the plan chip, fullscreen. */
  updateTransport() {
    const chrome = this.previewChrome, engine = this.preview;
    if (!chrome || !engine?.plan) return;
    if (chrome.engine !== engine) chrome.attach(engine);
    const s = engine.state();
    chrome.setStatus({ error: this.previewPlanError ?? null, fullscreen: Boolean(this.previewFullscreen), guides: Boolean(engine.guides?.redactions),
      key: `${s.format} · ${s.qualityNote ?? s.quality} · ${s.tier} · ${this.t("plan")} ${String(s.planKey).slice(0, 8)} · r${String(s.revision).slice(0, 8)}` });
    chrome.el.key.title = s.approximated.length ? this.t("Approximated: {list}", { list: s.approximated.join(", ") }) : "";
  }

  setFullscreen(on) {
    this.previewFullscreen = Boolean(on);
    this.root.querySelector("[data-preview-stage]")?.classList.toggle("studio-preview-full", this.previewFullscreen);
    this.preview?.fit();
    this.updateTransport();
  }

  /** studio.preview.state for this tab: live, or what a suspended tab keeps. */
  previewState() {
    if (this.suspended && !this.preview) {
      const k = this.suspended;
      return { ...this.scope(), project: this.project, open: false, suspended: true, t: k.t, wasPlaying: k.playing, loop: k.loop, rate: k.rate, poster: Boolean(k.poster), preparing: this.previewBusy };
    }
    return { ...this.scope(), project: this.project, open: Boolean(this.preview?.plan), suspended: false, preparing: this.previewBusy, phase: this.previewPhase ?? null, error: this.previewError ?? null, link: this.previewInfo?.url ?? null, compileMs: this.previewInfo?.compileMs ?? null, ...(this.previewHost ? (({ pauseWhenHidden, ...updates }) => ({ updates, pauseWhenHidden }))(this.previewHost.state()) : {}), planError: this.previewPlanError ?? null,
      qa: this.previewQa?.report ? { pass: this.previewQa.report.pass, revision: this.previewQa.report.revision, ofShown: this.previewQa.report.revision === (this.previewInfo?.revision ?? null), summary: this.previewQa.report.summary, checking: Boolean(this.qaJob) } : { pass: null, checking: Boolean(this.qaJob) }, fullscreen: Boolean(this.previewFullscreen), ...(this.previewChrome ? { controls: this.previewChrome.state(), autoHide: !this.previewChrome.state().toolbar.pinned, controlsHidden: !this.previewChrome.state().toolbar.visible } : {}), ...(this.preview?.plan ? this.preview.state() : {}) };
  }

  /** studio.state for this tab. */
  summary() {
    return {
      ...this.scope(), project: this.project, mode: this.model.mode,
      title: this.document?.document?.title ?? this.model.title ?? null,
      revision: this.document?.revision ?? null,
      lintOk: this.lint?.ok ?? null,
      errors: this.lint?.errors?.length ?? 0,
      warnings: this.lint?.warnings?.length ?? 0,
      renders: this.renders.slice(0, 10).map(r => ({ key: r.key, format: r.format?.id, duration: r.duration, path: r.path })),
      activeJobs: this.activeJobs().map(j => ({ id: j.id, phase: j.phase, fraction: j.fraction })),
      playing: this.playing,
      preview: this.preview?.plan ? "live" : this.suspended ? "suspended" : "closed",
    };
  }

  destroy() {
    this.closed = true;
    this.closePreviewEngine();
    clearTimeout(this.pollTimer);
    this.app.releaseCommandBindings(this.root);
    this.root.remove();
  }
}
