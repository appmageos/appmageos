import { OsAppShellBase, command, state } from "@appmage/app-sdk";
import { empty, tabScope, modeSchema, projectSchema, renderSchema, playSchema, renderPickSchema, projectCreateSchema, previewFormatSchema, cacheClearSchema, previewOpenSchema, previewSeekSchema, previewStepSchema,
  previewRateSchema, previewRangeSchema, previewOnSchema, previewGuidesSchema, previewFrameSchema, previewControlsSchema, previewAudioSchema, previewLayersSchema, previewQualitySchema, previewShareSchema, previewRevokeSchema, timelineSelectSchema, timelineZoomSchema, timelineEditSchema, undoSchema } from "../studio-schemas.js";
import { StudioTabs, MODES } from "../tabs/StudioTabs.js";
import { ProjectTab, ACTIVE, unwrap } from "../tabs/ProjectTab.js";
import { NewVideoDialog, projectIdFor } from "./NewVideoDialog.js";
import { formatLength } from "../format-length.js";

// Studio root (UI spec §1, decided 2026-12-12): one tab per open project, the five modes inside each
// project tab, and a Home tab when no project is open. Every command and state about a project takes a tab scope
// (`tab`: a tab id or a project id) that defaults to the active tab; each command is registered once, here, as
// the Browser does. Every operation goes through StudioRpc, the same path `os-cfg studio` and agents use, and
// the commands below are that same path for people and for UI automation.

const STATE_KEY = "studio-tabs-state";
const SHAPES = { wide: { width: 1920, height: 1080 }, vertical: { width: 1080, height: 1920 }, square: { width: 1080, height: 1080 } };
const MODE_LABELS = { story: "Story", edit: "Edit", media: "Media", review: "Review", export: "Export" };
const MODE_ICONS = { story: "journal-text", edit: "film", media: "collection-play", review: "chat-square-text", export: "box-arrow-up" };

/** Drop the tab scope from a command's input before it reaches an engine call. */
function bare(input = {}) { const { tab: _tab, ...rest } = input; return rest; }

export class OsStudioApp extends OsAppShellBase {
  library = [];
  listeners = new Set();
  tabsModel = new StudioTabs();
  sessions = new Map();     // tab id → ProjectTab
  shownId = null;
  activation = Promise.resolve();

  // ── tab scope ──

  /** The ProjectTab a command or state acts on (UI spec §1): named by tab, else the active tab. */
  sessionFor(input) {
    const tab = this.tabsModel.resolve(input?.tab);
    const session = this.sessions.get(tab.id);
    if (!session) throw Object.assign(new Error(this.t("That tab is still opening")), { code: "TARGET_NOT_READY" });
    return session;
  }

  /** As sessionFor; a preview or timeline command also brings a background tab to the front (only the front tab plays). */
  async liveSession(input) {
    const session = this.sessionFor(input);
    if (this.tabsModel.activeId !== session.id || this.shownId !== session.id) await this.showTab(session.id);
    else await this.activation;
    return session;
  }

  anyPreview() { return [...this.sessions.values()].some(s => s.preview?.plan || s.suspended); }
  anyTimeline() { return [...this.sessions.values()].some(s => s.timeline || s.suspended); }
  anyProject() { return this.sessions.size > 0; }
  anyRender() { return [...this.sessions.values()].some(s => s.renders.some(r => r.path)); }
  sessionOf(result) { return this.sessions.get(result?.tab) ?? null; }

  readStudioState = state({
    id: "studio.state",
    description: "Read Studio's open tabs (one per project, plus Home; id, project, title, mode, pinned, active, preview live/suspended/closed) and the target tab's document (tab: a tab id or project id, default the active tab): title, revision, validation, its finished renders and active render jobs. With Home in front it lists the tabs only.",
    inputSchema: tabScope,
    subscribe: (notify) => { this.listeners.add(notify); return () => this.listeners.delete(notify); },
  }, function (query = {}) {
    const tabs = this.tabsModel.summary().map(t => ({ ...t, preview: this.sessions.get(t.id)?.summary().preview ?? null }));
    let session = null;
    try { session = this.sessionFor(query); } catch (error) { if (query?.tab) throw error; }
    return { libraryCount: this.library.length, tabs, home: this.tabsModel.active?.kind === "home",
      selected: session?.project ?? null, ...(session ? session.summary() : { tab: null, project: null, mode: null }) };
  });

  refreshLibrary = command({
    id: "studio.library.refresh", risk: "local-write",
    description: "Reload the list of Studio Documents from ~/Videos/Studio (the Home tab). Verified against StudioRpc.libraryList.",
    inputSchema: empty,
    verify: async (_input, result) => {
      const fresh = await unwrap(this.rpc("StudioRpc.libraryList", {}));
      return { passed: fresh.length === result?.count, count: fresh.length };
    },
  }, async function () {
    await this.loadLibrary();
    return { count: this.library.length };
  });

  /** The library from the server, drawn on Home (plain, so commands can call it without nesting a command). */
  async loadLibrary() {
    this.library = await unwrap(this.rpc("StudioRpc.libraryList", {}));
    this.renderHome();
    this.changed();
  }

  selectProject = command({
    id: "studio.project.select", risk: "local-write", everyday: true,
    description: "Open one Studio Document in a tab: its tab is focused when it is already open, else it opens in the Home tab in front or in a new tab. Shows its summary, validation results, finished renders and render jobs.",
    inputSchema: projectSchema,
    verify: (input, result) => { const s = this.sessionOf(result); return { passed: Boolean(s) && s.project === input.project && this.tabsModel.activeId === s.id && s.document?.document?.id !== undefined, tab: result?.tab ?? null }; },
  }, async function ({ project }) {
    const session = await this.openProjectTab(project);
    return { ...session.scope(), project, title: session.document?.document?.title ?? null };
  });

  closeProject = command({
    id: "studio.project.close", risk: "local-write", everyday: true,
    description: "Close a project's tab (tab: a tab id or project id, default the active one). Closing the last tab leaves the Home tab. Nothing in the document changes.",
    inputSchema: tabScope,
    enabled: () => this.anyProject(),
    verify: (_input, result) => ({ passed: !this.tabsModel.byId(result?.tab), tabs: this.tabsModel.tabs.length }),
  }, async function (input = {}) {
    const session = this.sessionFor(input);
    await this.closeTab(session.id);
    return { tab: session.id, project: session.project, closed: true };
  });

  setMode = command({
    id: "studio.mode.set", risk: "local-write", everyday: true,
    description: "Switch a project tab's mode: story, edit (the live preview and timeline), media, review or export (checks, render queue and renders). Alt+1 to Alt+5 do the same. tab: a tab id or project id, default the active tab; a background tab changes in place.",
    inputSchema: modeSchema,
    enabled: () => this.anyProject(),
    verify: (input, result) => ({ passed: this.tabsModel.byId(result?.tab)?.mode === input.mode, mode: this.tabsModel.byId(result?.tab)?.mode ?? null }),
  }, function ({ mode, tab } = {}) {
    const session = this.sessionFor({ tab });
    this.tabsModel.setMode(session.id, mode);
    session.showMode();
    session.preview?.fit();
    this.renderModeRow();
    this.tabsChanged();
    this.changed();
    return { ...session.scope(), project: session.project, mode };
  });

  startRender = command({
    id: "studio.render.start", risk: "local-write",
    description: "Render a tab's document (tab: tab id or project id, default the active tab; one format, default the first) to MP4 with captions; unchanged scenes are reused from the scene cache. draft: a fast 540p preview from proxies labelled DRAFT; scene: one timeline scene alone. Verified by the queued job being known to StudioRpc.",
    inputSchema: renderSchema,
    enabled: () => [...this.sessions.values()].some(s => s.lint?.ok),
    timeoutMs: 15_000,
    verify: async (_input, result) => {
      const job = await unwrap(this.rpc("StudioRpc.renderStatus", { job: result?.job }));
      return { passed: job?.project === result?.project, status: job?.status };
    },
  }, async function ({ format, draft, scene, tab } = {}) {
    const session = this.sessionFor({ tab });
    if (!session.lint?.ok) throw Object.assign(new Error(this.t("Fix the document's errors first (Export › Check)")), { code: "TARGET_NOT_READY" });
    const job = await unwrap(this.rpc("StudioRpc.renderStart", { project: session.project, ...(format ? { format } : {}), ...(draft ? { draft: true } : {}), ...(scene ? { scene } : {}), actor: "studio-app" }));
    session.trackJob(job);
    return { ...session.scope(), project: session.project, job: job.id, status: job.status, draft: Boolean(draft), scene: scene ?? null };
  });

  readCacheStats = command({
    id: "studio.cache.stats", risk: "read",
    description: "Sizes of a tab's document render caches (encoded scenes, audio mixes, draft proxies, overlays) and of the shared scene cache. Verified against StudioRpc.cacheStats.",
    inputSchema: tabScope,
    enabled: () => this.anyProject(),
    verify: async (_input, result) => {
      const fresh = await unwrap(this.rpc("StudioRpc.cacheStats", { project: result?.project }));
      return { passed: fresh.document?.dir === result?.document?.dir, scenes: fresh.document?.scenes?.files ?? null };
    },
  }, async function (input = {}) {
    const session = this.sessionFor(input);
    return { ...session.scope(), project: session.project, ...(await unwrap(this.rpc("StudioRpc.cacheStats", { project: session.project }))) };
  });

  clearCache = command({
    id: "studio.cache.clear", risk: "local-write",
    description: "Delete a tab's document cached render work (default: scenes, audio, proxies and overlays; optionally the shared scene cache too) so the next render makes it again. Finished renders are kept. Refused while that document renders. Verified by the cache stats afterwards.",
    inputSchema: cacheClearSchema,
    enabled: () => this.anyProject(),
    verify: async (input, result) => {
      const stats = await unwrap(this.rpc("StudioRpc.cacheStats", { project: result?.project }));
      const kinds = input?.kinds ?? ["scenes", "audio", "proxies", "overlays"];
      return { passed: kinds.every(k => stats.document?.[k]?.files === 0), stats };
    },
  }, async function ({ kinds, shared, tab } = {}) {
    const session = this.sessionFor({ tab });
    if (session.activeJobs().length) throw Object.assign(new Error(this.t("Wait for the render to finish")), { code: "TARGET_NOT_READY" });
    return { ...session.scope(), project: session.project, ...(await unwrap(this.rpc("StudioRpc.cacheClear", { project: session.project, ...(kinds ? { kinds } : {}), ...(shared ? { shared: true } : {}), actor: "studio-app" }))) };
  });

  playRender = command({
    id: "studio.render.play", risk: "local-write",
    description: "Play one finished render of a tab's document in its Export mode.",
    inputSchema: playSchema,
    verify: (input, result) => { const s = this.sessionOf(result); return { passed: s?.playing === input.key && Boolean(s?.root.querySelector("video.studio-player")) }; },
  }, function ({ key, tab }) {
    const session = this.sessionFor({ tab });
    const rec = session.renders.find(r => r.key === key);
    if (!rec) throw new Error(this.t("Render not found"));
    session.playing = key;
    session.renderDetail();
    this.changed();
    return { ...session.scope(), project: session.project, key, path: rec.path };
  });

  showRenderInFiles = command({
    id: "studio.render.show-in-files", risk: "local-write",
    description: "Show a finished render's folder in Files (key: the render; default the newest). Verified by the launch request being accepted.",
    inputSchema: renderPickSchema,
    enabled: () => this.anyRender(),
    verify: (_input, result) => ({ passed: result?.shown === true, folder: result?.folder ?? null }),
  }, async function ({ key, tab } = {}) {
    const session = this.sessionFor({ tab });
    const rec = session.pickRender(key);
    const folder = rec.path.slice(0, rec.path.lastIndexOf("/"));
    await this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Files", filePath: folder });
    return { ...session.scope(), key: rec.key, shown: true, folder };
  });

  copyRender = command({
    id: "studio.render.copy", risk: "local-write",
    description: "Share a finished render: copy the video file (key: the render; default the newest) so it can be pasted into a chat, an email or Files.",
    inputSchema: renderPickSchema,
    enabled: () => this.anyRender(),
    verify: (_input, result) => ({ passed: result?.copied === true }),
  }, async function ({ key, tab } = {}) {
    const session = this.sessionFor({ tab });
    const rec = session.pickRender(key);
    const reply = await this.rpc("ClipboardRpc.write", { filePaths: [rec.path] });
    if (reply && reply.ok === false) throw Object.assign(new Error(reply.error || this.t("Could not copy")), { code: reply.code || "CLIPBOARD_FAILED" });
    return { ...session.scope(), key: rec.key, copied: true, path: rec.path };
  });

  createProject = command({
    id: "studio.project.create", risk: "local-write", everyday: true,
    description: "Make a new video: a Studio Document with this title (id: lowercase letters, digits and dashes, default from the title) in one frame shape (wide 16:9, vertical 9:16 or square 1:1; default wide), then open it in a tab. Home's New video does the same.",
    inputSchema: projectCreateSchema,
    verify: (input, result) => ({ passed: Boolean(result?.project) && this.tabsModel.findProject(result.project)?.id === this.tabsModel.activeId, project: result?.project ?? null }),
  }, async function ({ title, id, format = "wide" } = {}) {
    const name = String(title ?? "").trim();
    if (!name) throw Object.assign(new Error(this.t("Give the video a title")), { code: "INVALID_INPUT" });
    const project = id ?? projectIdFor(name, new Set(this.library.map(item => item.id)));
    const shape = SHAPES[format];
    await unwrap(this.rpc("StudioRpc.projectCreate", { id: project, title: name, kind: "video", formats: [{ id: format, ...shape }] }));
    this.newVideo?.close();
    await this.loadLibrary().catch(error => this.log.debug("Studio library refresh after create failed", { message: error.message }));
    const session = await this.openProjectTab(project);
    return { ...session.scope(), project, title: name, format };
  });

  // ── live preview (Studio UI spec §4.2, phase 1): the compiled plan played in the tab in front, nothing rendered ──

  readPreviewState = state({
    id: "studio.preview.state",
    description: "A tab's live preview (tab: a tab id or project id, default the active tab): time, playing, rate, range and loop, format, plan key and revision, scene, sound (live = mixed in the browser, exact = the render's own mix, none) and whether exact is available, quality (the takes' picture: 540p or 1080p, studio.preview.quality), buffering, dropped frames, the largest picture/clock offset measured while playing, the last seek time and what is approximated; updates (how the open preview follows its document: mode push or poll, applied: revisions applied in place since it opened, waiting: one being applied now), pauseWhenHidden (studio.preview.autopause), planError (a newer edit that failed its compile or checks; the last good plan keeps playing), and qa: the QA panel's latest gate result (pass, revision, ofShown: whether it is of the revision shown, summary, checking). A background tab's preview is suspended (suspended: true, with the kept time, wasPlaying and whether a poster frame is kept); a preview command naming it brings it to the front and reopens it there.",
    inputSchema: tabScope,
    subscribe: (notify) => { this.listeners.add(notify); return () => this.listeners.delete(notify); },
  }, function (query = {}) { return this.sessionFor(query).previewState(); });

  readPreviewFrame = state({
    id: "studio.preview.frame",
    description: "What a tab's preview frame shows at t (default the playhead), without pixels: each visible layer bottom to top with its clip id, kind, source time, box in frame fractions, camera, active redactions, effects and which effects are approximated",
    inputSchema: previewFrameSchema,
  }, function (query = {}) {
    const session = this.sessionFor(query);
    return session.preview?.plan ? { ...session.scope(), ...session.preview.frameState(query?.t ?? undefined) } : { ...session.scope(), open: false, suspended: Boolean(session.suspended) };
  });

  openPreview = command({
    id: "studio.preview.open", risk: "local-write", everyday: true,
    intents: ["show me the video in studio", "preview the video in studio", "play it in studio's preview", "watch the video in studio"],
    description: "Open the live preview of a tab's document (tab, else project: that document's tab is opened or focused first, else the active tab) in its Edit mode, and with play start it: Studio compiles its plan from the live document (StudioRpc.previewLive, no bundle, no render) and the player loads it at once; takes whose proxies are still being made show Loading… until they are ready. It then follows the document like the shared link page: each newer revision is applied in place as soon as it compiled, playing or paused, keeping the playhead, play state and unchanged media, with a short note naming the scenes that changed. The viewer's quality, sound and speed are remembered per document and put back. scenes or from/to loop that part; draft plays the 540p draft plan.",
    inputSchema: previewOpenSchema,
    enabled: () => ![...this.sessions.values()].some(s => s.previewBusy),
    timeoutMs: 30_000,
    verify: (input, result) => { const s = this.sessionOf(result); return { passed: Boolean(s?.preview?.plan) && (!input?.project || s.project === input.project) && (!input?.play || Boolean(s.preview.clock.playing)),
      planKey: s?.previewInfo?.planKey ?? null, revision: s?.previewInfo?.revision ?? null, playing: Boolean(s?.preview?.clock.playing) }; },
  }, async function ({ project, tab, ...options } = {}) {
    // "Show it to me in Studio" is one call: the document, its preview, playing (2026-12-11 default
    // VM: the turn opened the preview and never pressed play). Each part is still its own command.
    const session = project && !tab ? await this.openProjectTab(project) : await this.liveSession({ tab });
    if (session.model.mode !== "edit") { this.tabsModel.setMode(session.id, "edit"); session.showMode(); this.renderModeRow(); }
    session.suspended = null;
    return session.openPreview(options);
  });

  formatPreview = command({
    id: "studio.preview.format", risk: "local-write", everyday: true,
    description: "Show a tab's live preview in another of its document's formats (wide, vertical, square, …; studio.state lists them): the plan is compiled for that format and the preview carries on at the same time, playing if it was. The Edit mode's format picker does the same.",
    inputSchema: previewFormatSchema,
    enabled: () => this.anyPreview(),
    timeoutMs: 30_000,
    verify: (input, result) => { const s = this.sessionOf(result); return { passed: s?.preview?.plan?.format?.id === input.format, format: s?.preview?.plan?.format?.id ?? null }; },
  }, async function ({ format, tab } = {}) {
    const s = await this.liveSession({ tab });
    return s.switchFormat(format);
  });

  closePreview = command({
    id: "studio.preview.close", risk: "local-write", everyday: true,
    description: "Close a tab's live preview (the plan stays compiled for the next open).",
    inputSchema: tabScope,
    enabled: () => this.anyPreview(),
    verify: (_input, result) => ({ passed: !this.sessionOf(result)?.preview && !this.sessionOf(result)?.suspended }),
  }, function (input = {}) {
    const session = this.sessionFor(input);
    session.closePreview();
    return { ...session.scope(), open: false };
  });

  playPreview = command({
    id: "studio.preview.play", risk: "local-write", everyday: true,
    description: "Play a tab's live preview from the playhead (sound from the render's mix when there is one); a background tab comes to the front first. Verified by the clock running.",
    inputSchema: tabScope,
    enabled: () => this.anyPreview(),
    verify: (_input, result) => ({ passed: Boolean(this.sessionOf(result)?.preview?.clock.playing) }),
  }, async function (input = {}) { const s = await this.liveSession(input); await s.requirePreview().play(); return { ...s.scope(), ...s.preview.state() }; });

  pausePreview = command({
    id: "studio.preview.pause", risk: "local-write", everyday: true,
    description: "Pause a tab's live preview at the current frame.",
    inputSchema: tabScope,
    enabled: () => this.anyPreview(),
    verify: (_input, result) => ({ passed: !this.sessionOf(result)?.preview?.clock.playing }),
  }, async function (input = {}) { const s = await this.liveSession(input); s.requirePreview().pause(); return { ...s.scope(), ...s.preview.state() }; });

  seekPreview = command({
    id: "studio.preview.seek", risk: "local-write", everyday: true,
    description: "Move a tab's preview playhead: to t seconds, to the start of a timeline scene, or to a clip's start (+ offset). Snapped to the frame grid; resolves when the frame is shown. Verified by the presented time.",
    inputSchema: previewSeekSchema,
    enabled: () => this.anyPreview(),
    verify: (_input, result) => { const s = this.sessionOf(result); return { passed: Math.abs((s?.preview?.t ?? -1) - (result?.t ?? -2)) < 1e-6, t: s?.preview?.t }; },
  }, async function ({ t, scene, clip, offset = 0, tab } = {}) {
    const s = await this.liveSession({ tab });
    const engine = s.requirePreview();
    let target = t;
    if (scene) target = engine.scenes().find(x => x.id === scene)?.start;
    if (clip) target = engine.byId.get(clip)?.layer.at;
    if (typeof target !== "number") throw Object.assign(new Error(this.t("Nothing to seek to: give t, a scene or a clip of this preview")), { code: "NOT_FOUND" });
    const at = await engine.seek(target + (scene || clip ? offset : 0));
    return { ...s.scope(), t: at, scene: engine.state().scene ?? null };
  });

  stepPreview = command({
    id: "studio.preview.step", risk: "local-write", everyday: true,
    description: "Step a tab's paused preview by whole frames (negative steps back).",
    inputSchema: previewStepSchema,
    enabled: () => this.anyPreview(),
    verify: (_input, result) => ({ passed: Math.abs((this.sessionOf(result)?.preview?.t ?? -1) - (result?.t ?? -2)) < 1e-6 }),
  }, async function ({ frames, tab }) { const s = await this.liveSession({ tab }); const engine = s.requirePreview(); engine.pause(); return { ...s.scope(), t: await engine.step(frames) }; });

  ratePreview = command({
    id: "studio.preview.rate", risk: "local-write", everyday: true,
    description: "Playback speed of a tab's preview (0.25 to 2).",
    inputSchema: previewRateSchema,
    enabled: () => this.anyPreview(),
    verify: (input, result) => ({ passed: this.sessionOf(result)?.preview?.clock.rate === input.rate }),
  }, async function ({ rate, tab }) { const s = await this.liveSession({ tab }); s.requirePreview().setRate(rate); s.previewHost?.remember({ rate }); s.updateTransport(); return { ...s.scope(), rate }; });

  rangePreview = command({
    id: "studio.preview.range", risk: "local-write", everyday: true,
    description: "Loop a part of a tab's preview: a timeline scene, or from/to seconds; loop false (or nothing) stops looping.",
    inputSchema: previewRangeSchema,
    enabled: () => this.anyPreview(),
    verify: (input, result) => { const s = this.sessionOf(result); return { passed: input.loop === false ? !s?.preview?.loop : Boolean(s?.preview?.loop) }; },
  }, async function ({ scene, from, to, loop = true, tab } = {}) {
    const s = await this.liveSession({ tab });
    const engine = s.requirePreview();
    if (!loop) { engine.setLoop(null); s.updateTransport(); return { ...s.scope(), loop: null }; }
    const x = scene ? engine.scenes().find(y => y.id === scene) : null;
    if (scene && !x) throw Object.assign(new Error(this.t("No scene {scene} in this preview", { scene })), { code: "NOT_FOUND" });
    engine.setLoop(x ? { from: x.start, to: x.end } : { from: from ?? engine.range.from, to: to ?? engine.range.to });
    s.updateTransport();
    return { ...s.scope(), loop: engine.loop };
  });

  fullscreenPreview = command({
    id: "studio.preview.fullscreen", risk: "local-write", everyday: true,
    description: "Show a tab's preview alone, filling the window with the same calm chrome as the link page (on), or return to the editor (off).",
    inputSchema: previewOnSchema,
    enabled: () => this.anyPreview(),
    verify: (input, result) => ({ passed: Boolean(this.sessionOf(result)?.previewFullscreen) === input.on }),
  }, async function ({ on, tab }) {
    const s = await this.liveSession({ tab });
    s.requirePreview();
    s.setFullscreen(on);
    this.changed();
    return { ...s.scope(), on: s.previewFullscreen };
  });

  controlsPreview = command({
    id: "studio.preview.controls", risk: "local-write", everyday: true,
    description: "A tab's preview calm chrome (same as the shared link page): the toolbar over the bottom of the video hides by itself and shows on hover; autoHide false pins it (true unpins); visible shows it for a moment (true) or hides it now (false, unless pinned); scenes pins (true) or unpins (false) the scene strip above it. Pins are remembered per document. Keys keep working while it is hidden.",
    inputSchema: previewControlsSchema,
    enabled: () => this.anyPreview(),
    verify: (input, result) => {
      const c = this.sessionOf(result)?.previewChrome?.state();
      return { passed: Boolean(c) && (input.autoHide === undefined || c.toolbar.pinned === !input.autoHide) && (input.scenes === undefined || c.scenes.pinned === input.scenes)
        && (input.visible !== true || c.toolbar.visible) && (input.visible !== false || c.toolbar.pinned || !c.toolbar.visible) };
    },
  }, async function ({ autoHide, visible, scenes, tab } = {}) {
    const s = await this.liveSession({ tab });
    const chrome = s.previewChrome;
    if (!chrome) throw Object.assign(new Error(this.t("Open the live preview first (studio.preview.open)")), { code: "TARGET_NOT_READY" });
    if (autoHide !== undefined) chrome.pin("toolbar", !autoHide);
    if (scenes !== undefined) chrome.pin("scenes", scenes);
    if (visible === true) chrome.reveal();
    if (visible === false) chrome.hide();
    this.changed();
    return { ...s.scope(), ...chrome.state() };
  });

  guidesPreview = command({
    id: "studio.preview.guides", risk: "local-write", everyday: true,
    description: "Preview guides: redactions outlines each frosted region (dashed), so its coverage is visible while scrubbing.",
    inputSchema: previewGuidesSchema,
    enabled: () => this.anyPreview(),
    verify: (input, result) => ({ passed: Boolean(this.sessionOf(result)?.preview?.guides?.redactions) === Boolean(input.redactions) }),
  }, async function ({ redactions = false, tab } = {}) { const s = await this.liveSession({ tab }); s.requirePreview().setGuides({ redactions }); s.updateTransport(); return { ...s.scope(), redactions }; });

  audioPreview = command({
    id: "studio.preview.audio", risk: "local-write", everyday: true,
    description: "A tab's preview sound: live (default: every clip mixed in the browser from the plan, with ducking and volumes, nothing to wait for) or exact (the render's cached master mix, offered only when one exists for this plan; studio.preview.state exactAudio says so).",
    inputSchema: previewAudioSchema,
    enabled: () => this.anyPreview(),
    verify: (input, result) => ({ passed: this.sessionOf(result)?.preview?.audioMode === input.mode, audio: this.sessionOf(result)?.preview?.audioMode ?? null }),
  }, async function ({ mode, tab }) { const s = await this.liveSession({ tab }); const audio = await s.requirePreview().setAudioMode(mode); s.previewHost?.remember({ audio: mode }); s.updateTransport(); return { ...s.scope(), audio }; });

  layersPreview = command({
    id: "studio.preview.layers", risk: "local-write", everyday: true,
    description: "The viewer's layer toggles: captions, music, voice, sfx, highlights and spark, each on (true) or off (false), live in the preview only (the document is not changed; for a stretch of the video itself use a track region, os-cfg studio region). Remembered for this document's preview; turning a sound off plays the live mix. Returns every layer's state.",
    inputSchema: previewLayersSchema,
    enabled: () => this.anyPreview(),
    verify: (input, result) => { const now = this.sessionOf(result)?.preview?.layers() ?? {}; return { passed: Object.entries(bare(input)).every(([k, v]) => now[k] === v), layers: now }; },
  }, async function (input = {}) { const s = await this.liveSession(input); const layers = s.requirePreview().setLayers(bare(input)); s.updateTransport(); return { ...s.scope(), layers }; });

  qualityPreview = command({
    id: "studio.preview.quality", risk: "local-write", everyday: true,
    description: "The picture a tab's preview takes play at: 540p (default: fast to load and seek) or 1080p (to judge sharpness). Never the raw take. 1080p proxies are made in the background the first time (the preview shows Loading… meanwhile) and kept. Switched in place: the playhead stays. studio.preview.state quality says which.",
    inputSchema: previewQualitySchema,
    enabled: () => this.anyPreview(),
    verify: (input, result) => ({ passed: this.sessionOf(result)?.preview?.quality === input.quality, quality: this.sessionOf(result)?.preview?.quality ?? null }),
  }, async function ({ quality, tab }) { const s = await this.liveSession({ tab }); const r = await s.requirePreview().setQuality(quality); s.previewHost?.remember({ quality }); s.updateTransport(); return { ...s.scope(), ...r }; });

  autopausePreview = command({
    id: "studio.preview.autopause", risk: "local-write", everyday: true,
    description: "Pause the preview while the Studio window is hidden or minimised, and play again on return only if it was playing (on, the default) or keep playing (off). Remembered; the preview's \"more\" menu shows it, and studio.preview.state pauseWhenHidden says which. (A tab in the background is always suspended.)",
    inputSchema: previewOnSchema,
    enabled: () => this.anyPreview(),
    verify: (input, result) => ({ passed: this.sessionOf(result)?.previewHost?.state().pauseWhenHidden === input.on }),
  }, async function ({ on, tab }) {
    const s = await this.liveSession({ tab });
    if (!s.previewHost) throw Object.assign(new Error(this.t("Open the live preview first (studio.preview.open)")), { code: "TARGET_NOT_READY" });
    const v = s.previewHost.setTabPause(on);
    this.changed();
    return { ...s.scope(), on: v };
  });

  sharePreview = command({
    id: "studio.preview.share", risk: "outward",
    description: "Share a tab's document live preview as a link: scoped to this document, read-only, expiring (days, default 7, at most 30) and revocable (studio.preview.revoke). lan also serves it on this machine's LAN address so another computer on the same network can open it (off by default). The link shows under the preview until it is revoked.",
    inputSchema: previewShareSchema,
    enabled: () => this.anyProject(),
    verify: (_input, result) => ({ passed: Boolean(result?.url) && this.sessionOf(result)?.previewShare?.id === result?.id }),
  }, async function ({ lan = false, days, label, tab } = {}) {
    const s = this.sessionFor({ tab });
    const r = await unwrap(this.rpc("StudioRpc.previewShare", { project: s.project, lan, ...(days ? { days } : {}), ...(label ? { label } : {}), actor: "studio-app" }));
    s.previewShare = { id: r.id, url: new URL(r.url, location.origin).href, lanUrl: r.lanUrl, expiresAt: r.expiresAt, note: r.note };
    s.renderShare();
    return { ...s.scope(), id: r.id, url: s.previewShare.url, lanUrl: r.lanUrl, expiresAt: r.expiresAt, note: r.note };
  });

  revokePreview = command({
    id: "studio.preview.revoke", risk: "local-write", everyday: true,
    description: "Revoke a shared preview link by id (the one shown under a tab's preview by default): it stops working at once.",
    inputSchema: previewRevokeSchema,
    verify: (input) => ({ passed: ![...this.sessions.values()].some(s => s.previewShare?.id === input.id) }),
  }, async function ({ id }) {
    const r = await unwrap(this.rpc("StudioRpc.previewRevoke", { id, actor: "studio-app" }));
    for (const s of this.sessions.values()) if (s.previewShare?.id === id) { s.previewShare = null; s.renderShare(); }
    return { id, revokedAt: r.link.revokedAt };
  });

  applyPreview = command({
    id: "studio.preview.apply", risk: "local-write", everyday: true,
    description: "Look for a newer revision of a tab's open preview document now and apply it in place (R in the preview). The preview already does this by itself within moments of an edit compiling, playing or paused; this skips the wait, e.g. right after an edit before reading studio.preview.frame.",
    inputSchema: tabScope,
    enabled: () => this.anyPreview(),
    verify: (_input, result) => ({ passed: !this.sessionOf(result)?.previewHost?.state().waiting, revision: this.sessionOf(result)?.previewInfo?.revision ?? null }),
  }, async function (input = {}) {
    const s = await this.liveSession(input);
    const before = s.previewInfo?.revision ?? null;
    await s.previewHost?.check();
    const revision = s.previewInfo?.revision ?? null;
    return { ...s.scope(), applied: revision !== before, revision, planError: s.previewPlanError ?? null };
  });

  checkPreview = command({
    id: "studio.preview.check", risk: "local-write", everyday: true,
    description: "Run the QA gate's plan checks (captions, narration, replies, highlights, camera, look, engine; no render needed, no AI) for a tab's previewed document format. The result shows in the QA panel beside the preview for the plan revision it checked; studio.preview.state qa says it. The render-measuring checks run with studio.qa.run / os-cfg studio qa.",
    inputSchema: tabScope,
    enabled: () => this.anyPreview(),
    verify: (_input, result) => ({ passed: Boolean(result?.job) }),
  }, async function (input = {}) {
    const s = await this.liveSession(input);
    s.requirePreview();
    if (s.qaJob) throw Object.assign(new Error(this.t("The checks are already running")), { code: "TARGET_NOT_READY" });
    return s.runQa();
  });

  // ── the read-only timeline v0 (UI spec §4.3, Phase 3): under a tab's preview, from the same compiled plan ──

  readTimelineState = state({
    id: "studio.timeline.state",
    description: "A tab's read-only timeline under the preview: selection (clip ids), zoom (px per second), visibleRange, follow (it pages to keep the playhead in view), playhead, lanes derived from the tracks (video, overlays, spark, captions, narration, music, sfx; each with its stacked row count and clips at their compiled times, with anchors and take-mark counts), scenes and the marker count. Editing on the timeline comes after 0.3.",
    inputSchema: tabScope,
    subscribe: (notify) => { this.listeners.add(notify); return () => this.listeners.delete(notify); },
  }, function (query = {}) { const s = this.sessionFor(query); return s.timeline ? { ...s.scope(), ...s.timeline.state() } : { ...s.scope(), open: false, suspended: Boolean(s.suspended) }; });

  checkTimeline = command({
    id: "studio.timeline.check", risk: "read",
    description: "Check a tab's timeline against the compiled plan from what is laid out on screen: every clip drawn, each at its compiled time and length within one frame, and every anchored clip showing its anchor. pass, the largest offsets in frames, and up to 20 clips that are missing or off.",
    inputSchema: tabScope,
    enabled: () => this.anyTimeline(),
    verify: (_input, result) => ({ passed: typeof result?.pass === "boolean" }),
  }, async function (input = {}) { const s = await this.liveSession(input); return { ...s.scope(), ...s.requireTimeline().conformance(s.requirePreview().plan) }; });

  selectTimeline = command({
    id: "studio.timeline.select", risk: "local-write", everyday: true,
    description: "Select on a tab's timeline: clips (ids), every clip of a track or lane, the clips overlapping a scene, or none. The same as clicking a clip (Ctrl adds) or moving with the arrow keys. A single clip is scrolled into view.",
    inputSchema: timelineSelectSchema,
    enabled: () => this.anyTimeline(),
    verify: (input, result) => { const tl = this.sessionOf(result)?.timeline; return { passed: input.none ? tl?.model.selection.size === 0 : result?.selection?.length === tl?.model.selection.size }; },
  }, async function (input = {}) {
    const s = await this.liveSession(input);
    const selection = s.requireTimeline().select(bare(input));
    this.changed();
    return { ...s.scope(), selection };
  });

  zoomTimeline = command({
    id: "studio.timeline.zoom", risk: "local-write", everyday: true,
    description: "Zoom a tab's timeline: pxPerSecond (from the whole video in view to single frames; at: the time kept in place, default the playhead), or fit: all, selection or scene (the scene at the playhead). The same as +, - and Shift+Z or the header buttons.",
    inputSchema: timelineZoomSchema,
    enabled: () => this.anyTimeline(),
    verify: (_input, result) => ({ passed: Math.abs((this.sessionOf(result)?.timeline?.model.pps ?? -1) - (result?.pxPerSecond ?? -2)) < 1e-6 }),
  }, async function ({ pxPerSecond, fit, at, tab } = {}) {
    if (pxPerSecond === undefined && !fit) throw Object.assign(new Error(this.t("Give pxPerSecond or fit")), { code: "INVALID_INPUT" });
    const s = await this.liveSession({ tab });
    const r = s.requireTimeline().zoom({ pxPerSecond, fit, at }, s.preview?.t ?? 0);
    this.changed();
    return { ...s.scope(), ...r };
  });

  // ── editing (UI spec §4.10, Phase 3): every gesture is studio.timeline.edit, one StudioRpc.clipEdit ──

  editTimeline = command({
    id: "studio.timeline.edit", risk: "local-write", everyday: true,
    description: "Edit a tab's video on its timeline, the same edit as os-cfg studio clip-edit: op move {clip, to | by, track?}, trim {clip, edge: in|out, by}, split {clip, at}, delete {clip}, ripple-delete {clip}, duplicate {clip}, insert {asset, track, at | after, in?, out?, duration?} or anchor {clip, after | with | at}. Anchors are kept (an anchored clip changes its gap or offset; clips placed from it follow); snap rounds to frames and nearby clip edges. Applied at once against the revision on screen, recorded as this window's change (studio.edit.undo reverts it) and shown in the preview within a moment. Dragging a clip, its edges, Ctrl+B, Delete, Shift+Delete, Alt+←/→ and Ctrl+←/→ on the timeline do the same.",
    inputSchema: timelineEditSchema,
    enabled: () => this.anyProject(),
    timeoutMs: 30_000,
    verify: (_input, result) => ({ passed: result?.applied === true && typeof result?.revision === "string", revision: result?.revision ?? null }),
  }, async function ({ tab, ...edit } = {}) {
    const s = this.sessionFor({ tab });
    return { ...s.scope(), ...(await s.edit(edit)) };
  });

  undoEdit = command({
    id: "studio.edit.undo", risk: "local-write", everyday: true,
    description: "Undo in a tab's video: this window's own latest change (scope mine, the default; Ctrl+Z) by reverting just that history entry, so another person's or the Assistant's later changes stay; or the latest change by anyone (scope latest). A change something later touched again is refused with the entries that did (STUDIO_REVERT_CONFLICT).",
    inputSchema: undoSchema,
    enabled: () => this.anyProject(),
    verify: (_input, result) => ({ passed: typeof result?.revision === "string", reverted: result?.reverted ?? null }),
  }, async function ({ tab, scope = "mine" } = {}) {
    const s = this.sessionFor({ tab });
    return { ...s.scope(), ...(await s.undo(scope)) };
  });

  redoEdit = command({
    id: "studio.edit.redo", risk: "local-write", everyday: true,
    description: "Redo in a tab's video: revert this window's latest undo (Ctrl+Shift+Z), putting that change back.",
    inputSchema: tabScope,
    enabled: () => this.anyProject(),
    verify: (_input, result) => ({ passed: typeof result?.revision === "string", reverted: result?.reverted ?? null }),
  }, async function (input = {}) {
    const s = this.sessionFor(input);
    return { ...s.scope(), ...(await s.redo()) };
  });

  /** Who this Studio window is in a document's history ("studio:<id>", kept across restarts), so its undo is its own. */
  windowActor() {
    if (this.actorId) return this.actorId;
    let id = null;
    try { id = globalThis.localStorage?.getItem("studio-actor"); } catch { id = null; }
    if (!id) {
      id = `studio:${globalThis.crypto?.randomUUID?.().slice(0, 8) ?? Math.random().toString(36).slice(2, 10)}`;
      try { globalThis.localStorage?.setItem("studio-actor", id); } catch { /* private mode: this run only */ }
    }
    return (this.actorId = id);
  }

  // ── tabs ──

  /** Open (or focus) a project's tab and load its document. */
  async openProjectTab(project) {
    const known = this.library.find(item => item.id === project);
    const { tab } = this.tabsModel.openProject(project, known?.title ?? null);
    let session = this.sessions.get(tab.id);
    if (session && session.project !== project) { session.destroy(); this.sessions.delete(tab.id); session = null; }
    const fresh = !session;
    if (fresh) session = this.mountSession(tab);
    await this.showTab(tab.id);
    if (fresh || !session.document) await session.load();
    return session;
  }

  mountSession(tab) {
    const session = new ProjectTab({ app: this, model: tab });
    this.sessions.set(tab.id, session);
    this.tabHost.append(session.root);
    return session;
  }

  newHomeTab() {
    const tab = this.tabsModel.home();
    return this.showTab(tab.id);
  }

  /** Draw the strip from the model and bring a tab to the front. */
  async showTab(id) {
    this.renderTabStrip(id);
    await this.activateTab(id);
  }

  renderTabStrip(activeId = this.tabsModel.activeId) {
    this.setTabs(this.tabsModel.tabs.map(tab => tab.kind === "home"
      ? { id: tab.id, title: this.t("Home"), icon: "house", pinned: tab.pinned }
      : { id: tab.id, title: tab.title ?? tab.project, icon: "film", pinned: tab.pinned }), activeId);
  }

  /** The shell selected a tab (a click, Ctrl+Tab, app.tab.select). */
  onTabSelected(id) {
    this.activation = this.activateTab(id).catch(error => this.log.warn("Studio tab switch failed", { message: error.message }));
  }

  /** Front a tab: the one leaving suspends its engine, the one arriving shows its poster and resumes. */
  async activateTab(id) {
    const tab = this.tabsModel.byId(id);
    if (!tab) return;
    this.tabsModel.select(id);
    const previous = this.shownId;
    if (previous && previous !== id) this.sessions.get(previous)?.suspend();
    this.shownId = id;
    for (const [sid, s] of this.sessions) s.root.hidden = sid !== id;
    this.homeView.hidden = tab.kind !== "home";
    this.renderModeRow();
    this.setWindowTitle(tab.kind === "project" ? `${tab.title ?? tab.project} — ${this.t("Studio")}` : this.t("Studio"));
    this.syncPreviewKeys();
    this.tabsChanged();
    this.changed();
    const session = this.sessions.get(id);
    if (session?.suspended && this.shownId === id) {
      this.activation = session.resume().catch(error => this.log.warn("Studio preview did not resume", { message: error.message, tab: id }));
      await this.activation;
    }
  }

  async closeTab(id) {
    const session = this.sessions.get(id);
    session?.destroy();
    this.sessions.delete(id);
    const wasShown = this.shownId === id;
    if (wasShown) this.shownId = null;
    const { active } = this.tabsModel.close(id);
    if (!this.sessions.has(active) && this.tabsModel.byId(active)?.kind === "project") this.mountSession(this.tabsModel.byId(active));
    await this.showTab(active);
    this.syncPreviewKeys();
  }

  tabTitleChanged(session) {
    this.renderTabStrip();
    if (this.shownId === session.id) this.setWindowTitle(`${session.model.title} — ${this.t("Studio")}`);
    this.tabsChanged();
  }

  /** Remember the window's tabs (session restore, UI spec §1), a moment after the last change. */
  tabsChanged() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveTabs(), 400);
  }

  saveTabs() {
    try { globalThis.localStorage?.setItem(STATE_KEY, JSON.stringify(this.tabsModel.serialize())); }
    catch (error) { this.log.debug("Studio tabs not remembered", { message: error.message }); }
  }

  async restoreTabs() {
    let raw = null;
    try { raw = JSON.parse(globalThis.localStorage?.getItem(STATE_KEY) ?? "null"); } catch { raw = null; }
    this.tabsModel = StudioTabs.restore(raw, new Set(this.library.map(item => item.id)));
    for (const tab of this.tabsModel.projects) this.mountSession(tab);
    const wanted = this.tabsModel.activeId;
    this.renderTabStrip(wanted);
    await this.activateTab(wanted);
    await Promise.all([...this.sessions.values()].map(s => s.load().catch(error => this.log.warn("Studio tab did not load", { project: s.project, message: error.message }))));
    // only the active tab's preview reopens, and only if it was open; restoring never plays
    const active = this.sessions.get(wanted);
    if (active?.model.previewOpen) await active.openPreview({}).catch(error => this.log.warn("Studio preview not restored", { message: error.message }));
  }

  // ── the mode row (UI spec §1): the mode switch, then the project's status; only in a project tab ──

  renderModeRow() {
    const row = this.modeRow;
    if (!row) return;
    const tab = this.tabsModel.active;
    row.hidden = tab?.kind !== "project";
    if (row.hidden) return;
    for (const button of row.querySelectorAll("[data-mode]")) {
      const on = button.dataset.mode === tab.mode;
      button.setAttribute("aria-checked", String(on));
      button.tabIndex = on ? 0 : -1;
      button.classList.toggle("active", on);
    }
    row.querySelector("[data-mode-select]").value = tab.mode;
    const jobs = this.sessions.get(tab.id)?.activeJobs() ?? [];
    const status = row.querySelector("[data-status]");
    status.hidden = !jobs.length;
    if (jobs.length) status.querySelector("span").textContent = `${Math.round((jobs[0].fraction ?? 0) * 100)}%${jobs.length > 1 ? ` +${jobs.length - 1}` : ""}`;
  }

  buildModeRow() {
    const row = this.el("div", "studio-moderow");
    row.setAttribute("role", "toolbar");
    row.setAttribute("aria-label", this.t("Mode"));
    const group = this.el("div", "studio-modes");
    group.setAttribute("role", "radiogroup");
    group.setAttribute("aria-label", this.t("Mode"));
    for (const [index, mode] of MODES.entries()) {
      const b = this.el("button", "studio-mode");
      b.type = "button";
      b.dataset.mode = mode;
      b.setAttribute("role", "radio");
      b.title = `${this.t(MODE_LABELS[mode])} (Alt+${index + 1})`;
      b.innerHTML = `<i class="bi bi-${MODE_ICONS[mode]}" aria-hidden="true"></i><span>${this.t(MODE_LABELS[mode])}</span>`;
      this.bindCommand(b, { commandId: "studio.mode.set", input: () => ({ mode, tab: this.tabsModel.activeId }) });
      group.append(b);
    }
    // radiogroup keys: arrows move and choose, as the title bar's segmented switch does
    // not-a-text-field: the group holds buttons only
    group.addEventListener("keydown", event => {
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
      if (!step) return;
      event.preventDefault();
      const rtl = getComputedStyle(group).direction === "rtl" && (event.key === "ArrowLeft" || event.key === "ArrowRight");
      const at = MODES.indexOf(this.tabsModel.active?.mode ?? "edit");
      const next = MODES[(at + (rtl ? -step : step) + MODES.length) % MODES.length];
      this.setMode({ mode: next }).then(() => group.querySelector(`[data-mode="${next}"]`)?.focus()).catch(error => this.log.warn("Studio mode switch failed", { message: error.message }));
    });
    const select = this.el("select", "studio-mode-select os-field");
    select.dataset.modeSelect = "";
    select.setAttribute("aria-label", this.t("Mode"));
    for (const mode of MODES) select.append(Object.assign(document.createElement("option"), { value: mode, textContent: this.t(MODE_LABELS[mode]) }));
    this.bindCommand(select, { commandId: "studio.mode.set", event: "change", input: ({ element }) => ({ mode: element.value, tab: this.tabsModel.activeId }) });
    const spacer = this.el("span", "studio-moderow-spacer");
    const status = this.el("button", "studio-status");
    status.dataset.status = "";
    status.hidden = true;
    status.title = this.t("Render queue");
    status.innerHTML = `<i class="bi bi-arrow-repeat" aria-hidden="true"></i><span data-i18n-skip></span>`;
    this.bindCommand(status, { commandId: "studio.mode.set", input: () => ({ mode: "export", tab: this.tabsModel.activeId }) });
    row.append(group, select, spacer, status);
    return row;
  }

  // ── Home (UI spec §2.1) ──

  renderHome() {
    const view = this.homeView;
    if (!view) return;
    this.releaseCommandBindings(view);
    const head = this.el("div", "studio-home-head");
    head.innerHTML = `<h2 class="os-page-title">${this.t("Studio")}</h2>`;
    const refresh = this.el("button", "studio-btn");
    refresh.innerHTML = `<i class="bi bi-arrow-clockwise" aria-hidden="true"></i><span>${this.t("Refresh")}</span>`;
    this.bindCommand(refresh, { commandId: "studio.library.refresh" });
    head.append(refresh);
    const grid = this.el("div", "studio-home-grid");
    const create = this.el("button", "studio-card-btn studio-card-new");
    create.innerHTML = `<span class="studio-card-poster"><i class="bi bi-plus-lg" aria-hidden="true"></i></span>
      <strong>${this.t("New video")}</strong><small>${this.t("A title and a shape; add takes, media and narration next")}</small>`;
    create.addEventListener("click", () => this.openNewVideo());
    grid.append(create);
    if (!this.library.length) {
      const empty = this.el("div", "studio-empty os-empty");
      empty.innerHTML = `<i class="bi bi-camera-reels" aria-hidden="true"></i><h2>${this.t("Make your first video")}</h2>
        <p>${this.t("Ask the Assistant to make a short video, or record a take. Videos live in ~/Videos/Studio.")}</p>`;
      view.replaceChildren(head, grid, empty);
      return;
    }
    const title = this.el("h3", "studio-home-section");
    title.textContent = this.t("Videos");
    for (const item of this.library) grid.append(this.homeCard(item));
    view.replaceChildren(head, title, grid);
  }

  /** One video on Home: poster, title, length, renders and when it was last edited; a click opens its tab. */
  homeCard(item) {
    const card = this.el("button", "studio-card-btn");
    const open = this.tabsModel.findProject(item.id);
    const poster = this.el("span", "studio-card-poster");
    if (item.poster) {
      const img = this.el("img");
      img.alt = "";
      img.loading = "lazy";
      img.decoding = "async";
      img.src = `/api/files/stream?path=${encodeURIComponent(item.poster)}`;
      img.addEventListener("error", () => { img.remove(); poster.innerHTML = '<i class="bi bi-film" aria-hidden="true"></i>'; }, { once: true });
      poster.append(img);
    } else poster.innerHTML = '<i class="bi bi-film" aria-hidden="true"></i>';
    if (item.duration) poster.append(Object.assign(this.el("span", "studio-card-length"), { textContent: formatLength(item.duration) }));
    if (open) poster.append(Object.assign(this.el("span", "studio-chip studio-card-open"), { textContent: this.t("open") }));
    const name = this.el("strong");
    name.setAttribute("data-i18n-skip", "");
    name.textContent = item.title;
    const renders = item.renders === 1 ? this.t("1 render") : item.renders ? this.t("{count} renders", { count: item.renders }) : this.t("Not rendered yet");
    const line = Object.assign(this.el("small"), { textContent: renders });
    const edited = Object.assign(this.el("small"), { textContent: item.updatedAt ? this.t("Edited {when}", { when: this.relativeTime(item.updatedAt) }) : "" });
    card.append(poster, name, line, edited);
    card.title = item.title;
    this.bindCommand(card, { commandId: "studio.project.select", input: () => ({ project: item.id }) });
    return card;
  }

  /** "5 minutes ago", "yesterday", or a date, in the person's language. */
  relativeTime(iso) {
    const then = new Date(iso).getTime();
    if (!Number.isFinite(then)) return "";
    const seconds = Math.round((then - Date.now()) / 1000);
    const locale = this.appClient?.tx?.currentLanguage || undefined;
    const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
    for (const [unit, size] of [["second", 60], ["minute", 60], ["hour", 24], ["day", 7]]) {
      const span = Math.abs(seconds) / { second: 1, minute: 60, hour: 3600, day: 86400 }[unit];
      if (span < size) return rtf.format(Math.round(seconds / { second: 1, minute: 60, hour: 3600, day: 86400 }[unit]), unit);
    }
    return new Date(then).toLocaleDateString(locale);
  }

  openNewVideo() {
    this.newVideo ??= new NewVideoDialog(this);
    this.newVideo.open();
  }

  // ── keys ──

  /** The transport's keys (spec §10.2), only while the tab in front has a live preview; they act on that tab. */
  syncPreviewKeys() {
    const live = Boolean(this.sessions.get(this.shownId)?.preview?.plan);
    if (live && !this.previewKeys?.length) this.registerPreviewKeys();
    if (!live && this.previewKeys?.length) this.unregisterPreviewKeys();
  }

  registerPreviewKeys() {
    this.unregisterPreviewKeys();
    const run = (promise) => Promise.resolve(promise).catch(error => this.log.warn("Preview key failed", { message: error.message }));
    const front = () => this.sessions.get(this.shownId);
    const keys = [
      ["preview-play", { key: " " }, this.t("Play or pause the preview"), () => run(front()?.preview?.clock.playing ? this.pausePreview() : this.playPreview())],
      ["preview-back", { key: "ArrowLeft" }, this.t("Preview: one frame back"), () => run(this.stepPreview({ frames: -1 }))],
      ["preview-fwd", { key: "ArrowRight" }, this.t("Preview: one frame forward"), () => run(this.stepPreview({ frames: 1 }))],
      ["preview-back-1s", { key: "ArrowLeft", shiftKey: true }, this.t("Preview: one second back"), () => run(this.seekPreview({ t: Math.max(0, (front()?.preview?.t ?? 0) - 1) }))],
      ["preview-fwd-1s", { key: "ArrowRight", shiftKey: true }, this.t("Preview: one second forward"), () => run(this.seekPreview({ t: (front()?.preview?.t ?? 0) + 1 }))],
      ["preview-full", { key: "f" }, this.t("Preview fullscreen"), () => run(this.fullscreenPreview({ on: !front()?.previewFullscreen }))],
      ["preview-update", { key: "r" }, this.t("Preview: show the newest revision now"), () => run(this.applyPreview())],
      ["preview-exit-full", { key: "Escape" }, this.t("Leave preview fullscreen"), () => { if (front()?.previewFullscreen) run(this.fullscreenPreview({ on: false })); }],
    ];
    this.previewKeys = [];
    for (const [name, combo, label, fn] of keys) {
      try { this.previewKeys.push(this.registerHotkey(name, { altKey: false, shiftKey: false, ...combo }, label, fn)); }
      catch (error) { this.log.debug("Preview key not registered", { name, message: error.message }); }
    }
  }

  unregisterPreviewKeys() {
    for (const off of this.previewKeys ?? []) off();
    this.previewKeys = [];
  }

  registerModeKeys() {
    for (const [index, mode] of MODES.entries()) {
      try {
        this.registerHotkey(`mode-${mode}`, { key: String(index + 1), altKey: true, ctrlKey: false, shiftKey: false }, this.t("Mode: {mode}", { mode: this.t(MODE_LABELS[mode]) }), () => {
          if (this.tabsModel.active?.kind === "project") this.setMode({ mode }).catch(error => this.log.warn("Studio mode key failed", { message: error.message }));
        });
      } catch (error) { this.log.debug("Mode key not registered", { mode, message: error.message }); }
    }
  }

  static styles = `${OsAppShellBase.styles}
    .studio { width:100%; height:100%; display:flex; flex-direction:column; min-height:0; background:var(--os-surface-0,var(--bs-body-bg)); color:var(--os-text-primary,var(--bs-body-color)); }
    .studio-tabs { position:relative; flex:1 1 auto; min-height:0; }
    .studio-tab, .studio-home { position:absolute; inset:0; overflow:auto; }
    .studio-tab[hidden], .studio-home[hidden], .studio-mode-panel[hidden], .studio-moderow[hidden], .studio-status[hidden] { display:none; }
    /* the mode row: under the tab strip, intrinsic to the work (UI spec §1) */
    .studio-moderow { display:flex; align-items:center; gap:8px; padding:4px clamp(8px, 2vw, 16px); min-block-size:var(--os-ctrl-md, 36px); border-block-end:1px solid var(--os-border-color,var(--bs-border-color)); background:var(--os-surface-1,var(--bs-secondary-bg)); }
    .studio-modes { display:inline-flex; gap:2px; padding:2px; border-radius:var(--os-radius-pill, 999px); background:var(--os-surface-2,var(--bs-tertiary-bg)); }
    .studio-mode { display:inline-flex; align-items:center; gap:6px; border:0; border-radius:var(--os-radius-pill, 999px); padding:4px 12px; background:transparent; color:inherit; font:inherit; font-size:var(--os-text-sm, 13px); cursor:pointer; transition:background var(--os-motion-duration-fast) var(--os-motion-easing-standard), transform var(--os-motion-duration-fast) var(--os-motion-easing-standard); }
    .studio-mode:hover { background:color-mix(in srgb, var(--os-text-primary, currentColor) 8%, transparent); }
    .studio-mode:active { transform:scale(.96); }
    .studio-mode:focus-visible, .studio-btn:focus-visible, .studio-card-btn:focus-visible, .studio-status:focus-visible { outline:2px solid var(--os-accent, var(--bs-primary)); outline-offset:2px; }
    .studio-mode.active { background:var(--os-accent, var(--bs-primary)); color:var(--os-on-color, #fff); }
    .studio-mode-select { display:none; max-inline-size:12rem; }
    .studio-format-picker[hidden] { display:none; } .studio-format-picker .studio-select { max-inline-size:14rem; }
    .studio-moderow-spacer { flex:1; }
    .studio-status { display:inline-flex; align-items:center; gap:6px; border:1px solid var(--os-border-color,var(--bs-border-color)); border-radius:var(--os-radius-pill, 999px); padding:2px 10px; background:transparent; color:inherit; font-size:var(--os-text-xs); cursor:pointer; }
    .studio-status:hover { border-color:var(--os-accent, var(--bs-primary)); }
    .studio-status:active { transform:scale(.97); }
    .studio-status i { animation:studio-spin 1.6s linear infinite; }
    @keyframes studio-spin { to { transform:rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .studio-status i { animation:none; } }
    :root[data-reduced-motion="true"] .studio-status i { animation:none; }
    /* Home */
    .studio-home { padding:20px clamp(14px, 3vw, 32px); display:flex; flex-direction:column; gap:14px; }
    .studio-home-head { display:flex; align-items:center; gap:10px; }
    .studio-home-head h2 { margin:0; flex:1; }
    .studio-home-section { margin:0; font-size:var(--os-text-sm); text-transform:uppercase; letter-spacing:.06em; opacity:.75; }
    .studio-home-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(200px, 1fr)); gap:12px; }
    .studio-card-btn { display:flex; flex-direction:column; align-items:flex-start; gap:4px; text-align:start; border:1px solid var(--os-border-color,var(--bs-border-color)); border-radius:var(--os-card-radius); padding:14px; background:var(--os-surface-1,var(--bs-secondary-bg)); color:inherit; cursor:pointer; transition:border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard), transform var(--os-motion-duration-fast) var(--os-motion-easing-standard), background var(--os-motion-duration-fast) var(--os-motion-easing-standard); }
    .studio-card-btn { padding:0 0 12px; overflow:hidden; }
    .studio-card-btn > strong, .studio-card-btn > small { padding-inline:12px; max-inline-size:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
    .studio-card-btn > strong { margin-block-start:6px; }
    .studio-card-poster { position:relative; display:grid; place-items:center; inline-size:100%; aspect-ratio:16/9; background:var(--os-surface-2,var(--bs-tertiary-bg)); overflow:hidden; }
    .studio-card-poster img { inline-size:100%; block-size:100%; object-fit:cover; transition:transform var(--os-motion-duration-normal, .2s) var(--os-motion-easing-standard); }
    .studio-card-btn:hover .studio-card-poster img { transform:scale(1.03); }
    .studio-card-poster > i { font-size:calc(var(--os-text-base) * 2); color:var(--os-accent, var(--bs-primary)); }
    .studio-card-length { position:absolute; inset-inline-end:6px; inset-block-end:6px; padding:1px 6px; border-radius:var(--os-radius-sm); background:color-mix(in srgb, #000 70%, transparent); color:#fff; font-size:var(--os-text-xs); font-variant-numeric:tabular-nums; }
    .studio-card-open { position:absolute; inset-inline-start:6px; inset-block-start:6px; }
    .studio-card-new .studio-card-poster { border-block-end:1px dashed var(--os-border-color,var(--bs-border-color)); }
    .studio-card-btn:hover { border-color:var(--os-accent, var(--bs-primary)); background:var(--os-surface-2,var(--bs-tertiary-bg)); transform:translateY(-1px); }
    .studio-card-btn:active { transform:scale(.98); }
    .studio-card-btn small { opacity:.7; }
    /* a project tab's mode panels */
    .studio-main { min-width:0; min-height:0; padding:20px clamp(14px, 3vw, 32px); display:flex; flex-direction:column; gap:16px; }
    .studio-empty { margin:auto; text-align:center; opacity:.8; max-width:52ch; line-height:1.5; }
    .studio-empty > i { font-size:calc(var(--os-text-base) * 2.4); opacity:.7; }
    .studio-empty code { user-select:all; }
    .studio-head { display:flex; flex-wrap:wrap; align-items:center; gap:10px; }
    .studio-head h2 { margin:0; font-size:clamp(18px, 2.2vw, 24px); flex:1; min-width:12ch; }
    .studio-btn { border:1px solid var(--os-border-color,var(--bs-border-color)); border-radius:var(--os-button-radius); padding:8px 14px; color:inherit; background:var(--os-surface-2,var(--bs-tertiary-bg)); cursor:pointer; transition:filter var(--os-motion-duration-fast) var(--os-motion-easing-standard), transform var(--os-motion-duration-fast) var(--os-motion-easing-standard); display:inline-flex; gap:6px; align-items:center; }
    .studio-btn:hover { filter:brightness(1.12); }
    .studio-btn:active { transform:scale(.97); }
    .studio-btn.primary { background:var(--bs-primary); border-color:var(--bs-primary); color:var(--os-on-color); }
    .studio-btn[disabled] { opacity:.45; cursor:not-allowed; }
    .studio-chips { display:flex; flex-wrap:wrap; gap:6px; }
    .studio-chip { padding:3px 10px; border-radius:var(--os-radius-pill); font-size:var(--os-text-xs); background:var(--os-surface-2,var(--bs-tertiary-bg)); }
    .studio-card { border:1px solid var(--os-border-color,var(--bs-border-color)); border-radius:var(--os-card-radius); padding:14px 16px; background:var(--os-surface-1,var(--bs-secondary-bg)); }
    .studio-card h3 { margin:0 0 8px; font-size:var(--os-text-base); text-transform:uppercase; letter-spacing:.06em; opacity:.75; }
    .studio-card ul { margin:0; padding-inline-start:18px; }
    .studio-card li.error { color:var(--bs-danger); } .studio-card li.warning { color:var(--bs-warning); }
    .studio-job { display:grid; grid-template-columns:1fr auto; gap:6px 12px; align-items:center; padding:6px 0; }
    .studio-progress { grid-column:1 / -1; height:6px; border-radius:var(--os-radius-sm); background:var(--os-surface-2,var(--bs-tertiary-bg)); overflow:hidden; }
    .studio-progress > span { display:block; height:100%; background:var(--bs-primary); transition:inline-size var(--os-motion-duration-slow) var(--os-motion-easing-standard); }
    .studio-renders { display:grid; grid-template-columns:repeat(auto-fill, minmax(min(320px, 100%), 1fr)); gap:10px; }
    .studio-render { display:flex; flex-direction:column; gap:8px; border:1px solid var(--os-border-color,var(--bs-border-color)); border-radius:var(--os-radius-md); padding:10px 12px; background:var(--os-surface-2,var(--bs-tertiary-bg)); transition:border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard); }
    .studio-render:hover, .studio-render.playing { border-color:var(--os-accent, var(--bs-primary)); }
    .studio-render-info { display:flex; flex-direction:column; gap:2px; } .studio-render-info small, .studio-render-missing { opacity:.7; }
    .studio-render-actions { display:flex; flex-wrap:wrap; gap:6px; }
    .studio-render-actions .studio-btn { padding:4px 10px; font-size:var(--os-text-sm); }
    .studio-verdict { margin:0 0 8px; font-weight:600; } .studio-verdict.ok { color:var(--os-success, var(--bs-success)); } .studio-verdict.warn { color:var(--os-warning, var(--bs-warning)); }
    .studio-facts { display:grid; grid-template-columns:max-content 1fr; gap:4px 14px; margin:0; }
    .studio-facts dt { opacity:.7; font-weight:500; } .studio-facts dd { margin:0; font-variant-numeric:tabular-nums; }
    .studio-dialog { position:fixed; inset:0; margin:auto; block-size:fit-content; max-block-size:calc(100vh - 32px); overflow:auto; border:1px solid var(--os-border-color,var(--bs-border-color)); border-radius:var(--os-card-radius); background:var(--os-surface-1,var(--bs-secondary-bg)); color:inherit; padding:0; inline-size:min(440px, calc(100vw - 32px)); box-shadow:var(--os-shadow-lg); }
    .studio-dialog::backdrop { background:color-mix(in srgb, var(--os-scrim-color, #000) 55%, transparent); }
    .studio-dialog-form { display:flex; flex-direction:column; gap:14px; padding:20px; }
    .studio-dialog-form h2 { margin:0; font-size:var(--os-text-lg); }
    .studio-field { display:flex; flex-direction:column; gap:6px; } .studio-field span, .studio-shapes legend { font-size:var(--os-text-sm); opacity:.8; }
    .studio-field input { padding:8px 10px; border-radius:var(--os-radius-sm); border:1px solid var(--os-border-color,var(--bs-border-color)); background:var(--os-surface-0, var(--bs-body-bg)); color:inherit; }
    .studio-field input:focus-visible { outline:2px solid var(--os-accent, var(--bs-primary)); outline-offset:1px; }
    .studio-shapes { display:grid; grid-template-columns:repeat(3, 1fr); gap:8px; border:0; padding:0; margin:0; }
    .studio-shape { display:flex; flex-direction:column; align-items:center; gap:4px; padding:10px 6px; border:1px solid var(--os-border-color,var(--bs-border-color)); border-radius:var(--os-radius-md); cursor:pointer; text-align:center; font-size:var(--os-text-sm); transition:border-color var(--os-motion-duration-fast) var(--os-motion-easing-standard), background var(--os-motion-duration-fast) var(--os-motion-easing-standard); }
    .studio-shape:hover { background:var(--os-surface-2,var(--bs-tertiary-bg)); }
    .studio-shape:has(input:checked) { border-color:var(--os-accent, var(--bs-primary)); background:color-mix(in srgb, var(--os-accent, var(--bs-primary)) 14%, transparent); }
    .studio-shape:has(input:focus-visible) { outline:2px solid var(--os-accent, var(--bs-primary)); outline-offset:2px; }
    .studio-shape input { position:absolute; opacity:0; pointer-events:none; }
    .studio-shape i { font-size:calc(var(--os-text-base) * 1.4); }
    .studio-dialog-error { margin:0; color:var(--os-danger, var(--bs-danger)); font-size:var(--os-text-sm); }
    .studio-dialog-actions { display:flex; justify-content:flex-end; gap:8px; }
    .studio-player { width:100%; max-height:60vh; border-radius:var(--os-radius-md); background:var(--os-scrim-color); }
    .studio-preview { display:flex; flex-direction:column; gap:8px; }
    .studio-preview-wait { padding:18px; opacity:.8; }
    /* the preview pane: the video fills it; the chrome (preview/preview-chrome.css) floats over it */
    /* the host, not PreviewEngine's own .studio-preview-stage (a 1920x1080 box it scales): sizing that would clip the picture */
    .studio-preview-host { position:relative; aspect-ratio:16 / 9; max-height:62vh; inline-size:100%; border-radius:var(--os-radius-md); overflow:hidden; background:var(--os-scrim-color); }
    .studio-preview-host.studio-preview-full { position:fixed; inset:0; z-index:20; max-height:none; aspect-ratio:auto; border-radius:0; }
    /* a suspended tab's kept picture (UI spec §1): over the frame until the engine has sought back to it */
    .studio-poster { position:absolute; inset:0; inline-size:100%; block-size:100%; z-index:5; pointer-events:none; }
    .studio-timeline { margin-block-start:4px; }
    .studio-qa { margin-block-start:8px; padding:8px 10px; border-radius:10px; background:var(--os-surface-2,rgba(255,255,255,.04)); font-size:13px; }
    .studio-qa-head { display:flex; gap:8px; align-items:center; }
    .studio-qa-head .studio-btn { margin-inline-start:auto; }
    .studio-chip.ok { color:var(--os-success,#7ad99a); } .studio-chip.bad { color:var(--os-danger,#ff8a7a); }
    .studio-qa-list { list-style:none; margin:6px 0 0; padding:0; display:grid; gap:3px; }
    .studio-qa-fail, .studio-qa-error { color:var(--os-danger,#ff8a7a); } .studio-qa-warn { color:var(--os-warning,#ffc861); } .studio-qa-skip { opacity:.6; }
    .studio-qa-finding { display:block; margin-inline-start:14px; background:none; border:0; padding:1px 0; color:inherit; font:inherit; text-align:start; cursor:pointer; }
    .studio-qa-finding:hover { text-decoration:underline; }
    .studio-share { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-block-start:8px; font-size:13px; }
    .studio-share[hidden] { display:none; }
    .studio-share .studio-muted { opacity:.7; }
    .studio-share-url { flex:1 1 320px; min-inline-size:0; font:inherit; padding:4px 8px; border-radius:6px; border:1px solid var(--os-border,rgba(255,255,255,.2)); background:transparent; color:inherit; }
    @media (max-width: 899px) { .studio-mode span { display:none; } .studio-mode.active span { display:inline; } }
    @media (max-width: 599px) {
      .studio-modes { display:none; } .studio-mode-select { display:block; }
      .studio-moderow { min-block-size:var(--os-ctrl-lg, 44px); }
      .studio-main, .studio-home { padding:12px; }
      .studio-home-grid { grid-template-columns:1fr; gap:8px; }
      .studio-card-btn { display:grid; grid-template-columns:112px 1fr; grid-auto-rows:min-content; column-gap:10px; align-content:center; padding:0; min-block-size:var(--os-ctrl-lg, 44px); }
      .studio-card-btn > .studio-card-poster { grid-row:1 / span 3; block-size:100%; }
      .studio-card-btn > strong, .studio-card-btn > small { padding-inline:0 10px; } .studio-card-btn > strong { margin-block-start:8px; }
      .studio-facts { grid-template-columns:1fr; } .studio-facts dd { margin-block-end:6px; }
    }
  `;

  constructor(config) {
    super({ appId: "org.appmage.Studio", title: "Studio", tabsEnabled: true, tabsClosable: true, tabsShortcutsEnabled: true, documentMode: false, defaultTabIcon: "film", ...config });
    this.applyStyles("OsStudioApp-style", this.constructor.styles);
    this.onRenderEvent = (job) => { for (const s of this.sessions.values()) if (s.project === job?.project) s.trackJob(job); };
    this.onOpenTab = ({ appId, windowInstanceId, project } = {}) => {
      if (appId !== "org.appmage.Studio" || typeof project !== "string" || !project) return;
      const mine = new URLSearchParams(location.search).get("windowInstanceId");
      if (windowInstanceId && windowInstanceId !== mine) return;
      this.openProjectTab(project).catch(error => this.log.warn("Studio could not open the project", { project, message: error.message }));
    };
  }

  async initialize() {
    await super.initialize();
    this.setWindowTitle(this.t("Studio"));
    this.setMenuModel([
      { label: "New tab", icon: "plus-lg", hint: "Ctrl+T", action: () => this.newHomeTab() },
      { label: "Refresh library", icon: "arrow-clockwise", id: "studio.library.refresh", action: () => this.refreshLibrary().catch(error => this.log.warn("Studio library refresh failed", { message: error.message })) },
      { label: "Close tab", icon: "x", hint: "Ctrl+W", action: () => this.closeTab(this.tabsModel.activeId) },
      { label: "Close", icon: "x-lg", action: () => window.AppMageWindow?.control("close") },
    ]);
    this.root = this.el("div", "studio");
    this.modeRow = this.buildModeRow();
    this.tabHost = this.el("div", "studio-tabs");
    this.homeView = this.el("section", "studio-home");
    this.homeView.setAttribute("aria-label", this.t("Home"));
    this.tabHost.append(this.homeView);
    this.root.append(this.modeRow, this.tabHost);
    this.workspaceHost.append(this.root);
    this.enableAddTab(() => this.newHomeTab());
    this.on("tabs-reordered", ({ tabs } = {}) => { this.tabsModel.reorder(tabs ?? []); this.tabsChanged(); });
    this.on("tab-pinned-toggle", ({ id, pinned } = {}) => { this.tabsModel.pin(id, pinned); this.tabsChanged(); });
    this.registerModeKeys();
    this.eventSocket = this.socket || null;
    if (this.eventSocket) { this.eventSocket.on("studio:render", this.onRenderEvent); this.eventSocket.on("app:open-tab", this.onOpenTab); }
    else this.log.debug("Socket not available; Studio polls render jobs instead");
    await this.refreshLibrary();
    await this.restoreTabs();
    const asked = this.launchIntent.project;
    if (asked) await this.openProjectTab(asked);
  }

  changed() {
    for (const notify of this.listeners) {
      try { notify(); } catch (error) { this.log.debug("Studio state listener failed", { message: error.message }); }
    }
  }

  destroy() {
    clearTimeout(this.saveTimer);
    if (this.tabsModel.tabs.length) this.saveTabs();
    for (const s of this.sessions.values()) s.destroy();
    this.sessions.clear();
    this.unregisterPreviewKeys();
    this.eventSocket?.off?.("studio:render", this.onRenderEvent);
    this.eventSocket?.off?.("app:open-tab", this.onOpenTab);
    this.releaseCommandBindings(this.root);
    super.destroy();
  }
}
