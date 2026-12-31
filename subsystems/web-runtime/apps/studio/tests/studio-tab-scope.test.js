// Every Studio command and state about a project takes a tab scope that defaults to the active tab, and only the
// tab in front runs a preview engine (UI spec §1, decided 2026-12-12). The app's real commands run through
// the production ApplicationContract; only the DOM and the preview engine are stand-ins.
import { test, expect, describe, afterEach } from "bun:test";
import { OsStudioApp } from "../src/client/components/OsStudioApp.js";
import { ProjectTab } from "../src/client/tabs/ProjectTab.js";
import { StudioTabs } from "../src/client/tabs/StudioTabs.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";

/** A stand-in preview engine: a clock, a loop, a rate, a playhead. */
class FakeEngine {
  constructor(t = 0) { this.plan = { format: { id: "wide" } }; this.t = t; this.loop = null; this.range = { from: 0, to: 100 }; this.clock = { playing: false, rate: 1, time: () => this.t }; this.destroyed = false; }
  async play() { this.clock.playing = true; }
  pause() { this.clock.playing = false; }
  async seek(t) { this.t = t; return t; }
  setLoop(loop) { this.loop = loop; }
  setRate(rate) { this.clock.rate = rate; }
  state() { return { t: this.t, playing: this.clock.playing, rate: this.clock.rate, approximated: [] }; }
  scenes() { return []; }
  fit() {}
  destroy() { this.destroyed = true; }
}

const fakeRoot = () => ({ hidden: false, querySelector: () => null, querySelectorAll: () => [], remove() {} });

/** A real ProjectTab with a stand-in DOM and engine: openPreview makes a FakeEngine at t 0, as a fresh load does. */
function session(app, model) {
  const s = Object.create(ProjectTab.prototype);
  Object.assign(s, { app, model, root: fakeRoot(), document: { document: { id: model.project, title: model.project } }, lint: { ok: true }, renders: [], jobs: [], playing: null,
    preview: null, previewInfo: null, previewBusy: false, previewHost: null, previewChrome: null, timeline: null, timelineFrame: 0, suspended: null, previewOpenInput: {}, placing: new Map(), hiddenJobs: new Set(), seenJobs: new Set(), ownNext: new Map(), settled: Promise.resolve() });
  s.opened = 0;
  s.openPreview = async function ({ format } = {}) { this.opened += 1; this.preview = new FakeEngine(0); this.preview.plan.format.id = format ?? "wide"; this.previewInfo = { revision: "r1" }; this.model.previewOpen = true; return { tab: this.id }; };
  s.renderFormatPicker = () => {};
  s.load = async () => {};
  return s;
}

let restore = [];
afterEach(() => { for (const fn of restore.splice(0)) fn(); });

function fixture() {
  const saved = { window: globalThis.window, document: globalThis.document, raf: globalThis.cancelAnimationFrame, location: globalThis.location };
  const style = Object.getOwnPropertyDescriptor(OsStudioApp.prototype, "applyStyles");
  globalThis.window = new EventTarget();
  globalThis.document = { removeEventListener() {}, createElement() { return {}; } };
  globalThis.cancelAnimationFrame = () => {};
  Object.defineProperty(OsStudioApp.prototype, "applyStyles", { configurable: true, value() {} });
  const app = new OsStudioApp({ appClient: null });
  restore.push(() => {
    if (style) Object.defineProperty(OsStudioApp.prototype, "applyStyles", style); else delete OsStudioApp.prototype.applyStyles;
    Object.assign(globalThis, { window: saved.window, document: saved.document, cancelAnimationFrame: saved.raf });
  });
  const controller = Object.create(UiController.prototype);
  Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "studio-controller", generation: 1,
    register() {}, runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
  app.uiController = controller;
  // window chrome the fixture does not draw
  Object.assign(app, { homeView: { hidden: false }, modeRow: null, t: (s, vars) => (vars ? s.replace(/\{(\w+)\}/g, (m, k) => vars[k] ?? m) : s), log: { info() {}, debug() {}, warn() {} },
    setTabs(tabs, activeId) { this.tabs = tabs; this.activeTabId = activeId; }, setWindowTitle() {}, registerHotkey() { return () => {}; }, saveTabs() {} });
  app.tabsModel = new StudioTabs({ newId: (() => { let n = 0; return () => `t${++n}`; })() });
  app.mountSession = function (tab) { const s = session(this, tab); this.sessions.set(tab.id, s); return s; };
  app.initializeCapabilities(); app.markCapabilitiesReady();
  return app;
}

async function twoProjects(app) {
  app.tabsModel.home();
  const a = await app.openProjectTab("alpha");
  const b = await app.openProjectTab("beta");
  return { a, b };
}

describe("tab scope", () => {
  test("a command without tab acts on the active tab; tab names another by id or project", async () => {
    const app = fixture();
    const { a, b } = await twoProjects(app);
    expect(app.tabsModel.activeId).toBe(b.id);
    const m1 = await app.setMode({ mode: "export" });
    expect(m1.result).toMatchObject({ tab: b.id, project: "beta", mode: "export" });
    const m2 = await app.setMode({ mode: "media", tab: "alpha" });
    expect(m2.result.tab).toBe(a.id);
    expect([a.model.mode, b.model.mode]).toEqual(["media", "export"]);
    expect(app.tabsModel.activeId).toBe(b.id); // a mode change acts in place, it does not front the tab
    expect(app.readStudioState({}).tabs.map(t => t.project)).toEqual(["alpha", "beta"]);
    expect(app.readStudioState({}).project).toBe("beta");
    expect(app.readStudioState({ tab: a.id }).mode).toBe("media");
  });

  test("with Home in front, a command that names nothing is AMBIGUOUS_TARGET; naming one works", async () => {
    const app = fixture();
    const { a } = await twoProjects(app);
    await app.newHomeTab();
    let error = null;
    try { await app.setMode({ mode: "edit" }); } catch (e) { error = e; }
    expect(error?.code).toBe("AMBIGUOUS_TARGET");
    expect(() => app.readPreviewState({})).toThrow();
    expect((await app.setMode({ mode: "media", tab: "alpha" })).result.tab).toBe(a.id);
    expect(app.readStudioState({}).home).toBe(true); // the overview still answers, listing the tabs
  });

  test("a video that is gone leaves no empty tab, and what was in front is in front again", async () => {
    const app = fixture();
    const { b } = await twoProjects(app);
    const mount = app.mountSession;
    app.mountSession = function (tab) { const s = mount.call(this, tab); if (tab.project === "gone") { s.load = async () => { throw Object.assign(new Error("no project 'gone'"), { code: "STUDIO_NOT_FOUND" }); }; s.document = null; } return s; };
    await expect(app.selectProject({ project: "gone" })).rejects.toMatchObject({ code: "STUDIO_NOT_FOUND" });
    expect(app.tabsModel.tabs.map(tab => tab.project)).toEqual(["alpha", "beta"]);
    expect(app.tabsModel.activeId).toBe(b.id);
    await app.newHomeTab();
    await expect(app.selectProject({ project: "gone" })).rejects.toMatchObject({ code: "STUDIO_NOT_FOUND" });
    expect(app.tabsModel.active.kind).toBe("home");
    expect(app.tabsModel.tabs.map(tab => tab.project)).toEqual(["alpha", "beta", null]);
  });

  test("opening an open project focuses its tab (one tab per project)", async () => {
    const app = fixture();
    const { a } = await twoProjects(app);
    const r = await app.selectProject({ project: "alpha" });
    expect(r.result.tab).toBe(a.id);
    expect(app.tabsModel.projects).toHaveLength(2);
    expect(app.tabsModel.activeId).toBe(a.id);
  });
});

describe("only the tab in front runs a preview engine", () => {
  test("switching tabs suspends the one leaving (engine destroyed, playhead and play state kept) and resumes the one coming back", async () => {
    const app = fixture();
    const { a, b } = await twoProjects(app);
    await app.showTab(a.id);
    await app.openPreview({});
    const engine = a.preview;
    await app.seekPreview({ t: 12.5 });
    await app.playPreview({});
    await app.showTab(b.id);
    expect(engine.destroyed).toBe(true);
    expect(a.preview).toBe(null);
    expect(a.suspended).toMatchObject({ t: 12.5, playing: true });
    expect(app.readPreviewState({ tab: "alpha" })).toMatchObject({ open: false, suspended: true, t: 12.5, wasPlaying: true });
    await app.showTab(a.id);
    expect(a.suspended).toBe(null);
    expect(a.preview).not.toBe(engine);
    expect(a.preview.t).toBe(12.5);
    expect(a.preview.clock.playing).toBe(true);
  });

  test("a preview command naming a background tab brings it to the front first", async () => {
    const app = fixture();
    const { a, b } = await twoProjects(app);
    await app.showTab(a.id);
    await app.openPreview({});
    await app.seekPreview({ t: 3 });
    await app.showTab(b.id);
    expect(a.preview).toBe(null);
    const r = await app.playPreview({ tab: "alpha" });
    expect(r.result.tab).toBe(a.id);
    expect(app.tabsModel.activeId).toBe(a.id);
    expect(a.preview.clock.playing).toBe(true);
    expect(a.preview.t).toBe(3);
  });

  test("a tab whose preview was never opened has nothing to suspend", async () => {
    const app = fixture();
    const { a, b } = await twoProjects(app);
    await app.showTab(a.id);
    expect(b.suspended).toBe(null);
    expect(b.opened).toBe(0);
  });
});

describe("a finished render's actions are commands (Export › Renders)", () => {
  test("share copies the newest render with a video by default; show in files opens its folder; both act on the named tab", async () => {
    const app = fixture();
    const { a, b } = await twoProjects(app);
    const calls = [];
    app.rpc = async (method, params) => { calls.push([method, params]); return { ok: true }; };
    a.renders = [{ key: "gone", path: null, renderedAt: "2026-12-03" }, { key: "k2", path: "/v/alpha.amstudio/renders/k2.mp4", renderedAt: "2026-12-02" }];
    b.renders = [{ key: "k9", path: "/v/beta.amstudio/renders/k9.mp4", renderedAt: "2026-12-02" }];
    const copied = await app.copyRender({ tab: "alpha" });
    expect(copied.result).toMatchObject({ tab: a.id, key: "k2", copied: true });
    expect(calls.at(-1)).toEqual(["ClipboardRpc.write", { filePaths: ["/v/alpha.amstudio/renders/k2.mp4"] }]);
    const shown = await app.showRenderInFiles({});
    expect(shown.result).toMatchObject({ tab: b.id, key: "k9", folder: "/v/beta.amstudio/renders" });
    expect(calls.at(-1)).toEqual(["DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Files", filePath: "/v/beta.amstudio/renders" }]);
    let error = null;
    try { await app.copyRender({ tab: "alpha", key: "gone" }); } catch (e) { error = e; }
    expect(error?.code).toBe("NOT_FOUND");
  });
});

describe("studio.preview.format", () => {
  test("switches the tab's preview to another of its formats at the same time and play state; an unknown format is refused", async () => {
    const app = fixture();
    const { a } = await twoProjects(app);
    await app.showTab(a.id);
    a.document.document.formats = [{ id: "wide", width: 1920, height: 1080 }, { id: "vertical", width: 1080, height: 1920 }];
    await app.openPreview({});
    await app.seekPreview({ t: 7 });
    await app.playPreview({});
    const r = await app.formatPreview({ format: "vertical" });
    expect(r.result).toMatchObject({ tab: a.id, format: "vertical", playing: true });
    expect(a.preview.t).toBe(7);
    let error = null;
    try { await app.formatPreview({ format: "square" }); } catch (e) { error = e; }
    expect(error?.code).toBe("INVALID_INPUT");
  });
});

describe("editing commands (Phase 3)", () => {
  test("studio.timeline.edit applies one clipEdit on the named tab, against the revision on screen, as this window", async () => {
    const app = fixture();
    const { a } = await twoProjects(app);
    a.document.revision = "rev-a";
    const calls = [];
    app.rpc = async (method, params) => { calls.push([method, params]); return { ok: true, data: { applied: true, ops: [{}], clip: "c1-b", summary: "split", revision: "rev-b" } }; };
    const r = await app.editTimeline({ tab: "alpha", op: "split", clip: "c1", at: 2 });
    expect(r.result).toMatchObject({ tab: a.id, op: "split", clip: "c1-b", revision: "rev-b" });
    expect(calls).toEqual([["StudioRpc.clipEdit", { project: "alpha", op: "split", clip: "c1", at: 2, apply: true, actor: app.windowActor(), ifRevision: "rev-a" }]]);
    expect(app.windowActor()).toMatch(/^studio:/);
    // the timeline's revision is the one on screen; a document that moved on refuses the edit and the tab catches up
    a.preview = new FakeEngine(0); a.preview.manifest = { revision: "rev-screen" };
    let loads = 0; a.load = async () => { loads += 1; };
    app.rpc = async (method, params) => { calls.push([method, params]); return { ok: false, error: { code: "STUDIO_CONFLICT", message: "document changed since it was read" } }; };
    let error = null;
    try { await app.editTimeline({ tab: "alpha", op: "delete", clip: "c1" }); } catch (e) { error = e; }
    expect(error?.code).toBe("STUDIO_CONFLICT");
    expect(calls.at(-1)[1].ifRevision).toBe("rev-screen");
    expect(loads).toBe(1);
  });

  test("undo reverts this window's own latest change, never another actor's later one; redo reverts that undo", async () => {
    const app = fixture();
    const { b } = await twoProjects(app);
    const me = app.windowActor();
    const history = [
      { seq: 1, action: "create", actor: me },
      { seq: 2, action: "patch", actor: me, note: "clip-edit: moved c1" },
      { seq: 3, action: "patch", actor: me, note: "clip-edit: split c2" },
      { seq: 4, action: "patch", actor: "assistant", note: "captions" },
    ];
    const reverted = [];
    app.rpc = async (method, params) => {
      if (method === "StudioRpc.projectHistory") return { ok: true, data: history };
      reverted.push(params.entry);
      history.push({ seq: history.length + 1, action: "revert", actor: params.actor, reverts: params.entry });
      return { ok: true, data: { revision: `r${history.length}` } };
    };
    expect((await app.undoEdit({})).result).toMatchObject({ tab: b.id, reverted: 3 });
    expect((await app.undoEdit({})).result).toMatchObject({ reverted: 2 });
    expect((await app.redoEdit({})).result).toMatchObject({ reverted: 6 }); // the latest undo (of #2): #2 stands again
    expect((await app.undoEdit({})).result).toMatchObject({ reverted: 7 }); // undoing the redo
    expect((await app.redoEdit({})).result).toMatchObject({ reverted: 8 }); // redo the undo of the redo
    expect((await app.undoEdit({ scope: "latest" })).result).toMatchObject({ reverted: 9 }); // that redo is the latest change
    expect((await app.undoEdit({ scope: "latest" })).result).toMatchObject({ reverted: 4 }); // then the Assistant's, only when asked
    expect(reverted).toEqual([3, 2, 6, 7, 8, 9, 4]);
  });
});

describe("opening the preview again rebuilds its chrome", () => {
  test("a stage left from the previous engine is rebuilt when its chrome is gone, so the new engine follows edits", () => {
    const app = { releaseCommandBindings() {}, t: text => text };
    let rebuilt = 0;
    const section = { hidden: true, querySelector: sel => (sel === "[data-preview-stage]" ? {} : null), set innerHTML(_v) { rebuilt += 1; throw new Error("rebuilt"); } };
    const s = Object.create(ProjectTab.prototype);
    Object.assign(s, { app, root: { querySelector: sel => (sel === "[data-preview-section]" ? section : null) }, suspended: null, preview: null, previewBusy: false, previewInfo: { url: "x" },
      previewChrome: { alive: true }, updateTransport() {} });
    s.renderPreviewSection(); // chrome still there: kept as it is
    expect(rebuilt).toBe(0);
    s.previewChrome = null; // closePreviewEngine destroyed it before the new engine
    expect(() => s.renderPreviewSection()).toThrow("rebuilt");
    expect(rebuilt).toBe(1);
  });
});

describe("the preview's controls, as commands", () => {
  const opened = async () => {
    const app = fixture();
    const { b: s } = await twoProjects(app);
    await app.openPreview({});
    const engine = s.preview;
    Object.assign(engine, { byId: new Map(), audioMode: "live", quality: "540p", guides: {}, shown: { captions: true, music: true },
      async step(frames) { this.t = Math.max(0, this.t + frames / 30); return this.t; }, scenes: () => [{ id: "intro", start: 2, end: 5 }],
      setGuides(g) { this.guides = g; }, async setAudioMode(mode) { this.audioMode = mode; return mode; },
      setLayers(l) { Object.assign(this.shown, l); return this.shown; }, layers() { return this.shown; }, async setQuality(quality) { this.quality = quality; return { quality }; } });
    s.previewHost = { kept: {}, paused: true, stop() {}, remember(v) { Object.assign(this.kept, v); }, setTabPause(on) { this.paused = on; return on; }, state() { return { pauseWhenHidden: this.paused, waiting: false }; },
      async check() { s.previewInfo = { revision: "r2" }; } };
    s.updateTransport = () => {};
    return { app, s, engine };
  };
  const passes = async run => { const { result, verification } = await run; expect(verification.passed).toBe(true); return result; };

  test("pause, step, speed, loop and full window change what plays", async () => {
    const { app, s, engine } = await opened();
    await passes(app.playPreview({}));
    await passes(app.pausePreview({}));
    expect(engine.clock.playing).toBe(false);
    await app.playPreview({});
    await passes(app.stepPreview({ frames: 3 }));
    expect([engine.clock.playing, Math.round(engine.t * 30)]).toEqual([false, 3]);
    await passes(app.ratePreview({ rate: 1.5 }));
    expect([engine.clock.rate, s.previewHost.kept.rate]).toEqual([1.5, 1.5]);
    await passes(app.rangePreview({ scene: "intro" }));
    expect(engine.loop).toEqual({ from: 2, to: 5 });
    await expect(app.rangePreview({ scene: "none" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(engine.loop).toEqual({ from: 2, to: 5 });
    await passes(app.rangePreview({ loop: false }));
    expect(engine.loop).toBe(null);
    await passes(app.fullscreenPreview({ on: true }));
    await passes(app.fullscreenPreview({ on: false }));
    expect(s.previewFullscreen).toBe(false);
  });

  test("sound, layers, picture, guides and the pause in the background are switched and kept", async () => {
    const { app, s, engine } = await opened();
    await passes(app.audioPreview({ mode: "exact" }));
    await passes(app.layersPreview({ music: false }));
    expect(engine.shown).toEqual({ captions: true, music: false });
    await passes(app.qualityPreview({ quality: "1080p" }));
    expect(s.previewHost.kept).toMatchObject({ audio: "exact", quality: "1080p" });
    await passes(app.guidesPreview({ redactions: true }));
    await passes(app.autopausePreview({ on: false }));
    expect(s.previewHost.paused).toBe(false);
    expect((await passes(app.applyPreview({}))).applied).toBe(true);
  });

  test("the bar over the video is pinned and hidden, and needs an open preview", async () => {
    const { app, s } = await opened();
    await expect(app.controlsPreview({ autoHide: false })).rejects.toMatchObject({ code: "TARGET_NOT_READY" });
    s.previewChrome = { toolbar: { pinned: false, visible: true }, scenes: { pinned: false }, pin(part, on) { this[part].pinned = on; }, reveal() { this.toolbar.visible = true; }, hide() { this.toolbar.visible = this.toolbar.pinned; },
      state() { return { toolbar: this.toolbar, scenes: this.scenes }; }, destroy() {} };
    await passes(app.controlsPreview({ visible: false }));
    expect(s.previewChrome.toolbar.visible).toBe(false);
    await passes(app.controlsPreview({ autoHide: false, scenes: true, visible: true }));
    expect(s.previewChrome.state()).toEqual({ toolbar: { pinned: true, visible: true }, scenes: { pinned: true } });
  });

  test("the checks start once, for the shape that is shown", async () => {
    const { app, s } = await opened();
    const asked = [];
    app.rpc = async (name, params) => { asked.push([name, params.format, params.ai]); return { ok: true, data: { job: "q1" } }; };
    s.renderQa = s.followQa = () => {};
    await passes(app.checkPreview({}));
    expect(asked).toEqual([["StudioRpc.qaRun", "wide", false]]);
    await expect(app.checkPreview({})).rejects.toMatchObject({ code: "TARGET_NOT_READY" });
  });

  test("closing the preview ends its player, and Edit has nothing left to play", async () => {
    const { app, s, engine } = await opened();
    s.renderPreviewSection = () => {};
    await passes(app.closePreview({}));
    expect([engine.destroyed, s.preview]).toEqual([true, null]);
    await expect(app.playPreview({})).rejects.toBeTruthy();
  });
});
