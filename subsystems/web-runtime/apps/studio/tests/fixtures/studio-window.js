// A Studio window without a screen: the app's real commands (through the production ApplicationContract) and tabs,
// talking to the real StudioService in a temporary home. Only the DOM and the preview player are stand-ins, so a
// test does what a person's buttons do, and reads the document and the files that come out.
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import StudioService from "../../src/server/services/StudioService.js";
import { OsStudioApp } from "../../src/client/components/OsStudioApp.js";
import { ProjectTab } from "../../src/client/tabs/ProjectTab.js";
import { StudioTabs } from "../../src/client/tabs/StudioTabs.js";
import { miniDocument } from "./mini-dom.js";
import { UiController } from "../../../system-ui-server/src/client/core/UiController.js";

const fakeRoot = () => ({ hidden: false, dataset: {}, classList: { toggle() {} }, querySelector: () => null, querySelectorAll: () => [], remove() {} });

/**
 * @param renderer  a stand-in renderer
 * @param page      true: the tabs are the real ones, drawn on a small page (mini-dom), so a test can press their buttons
 * @param beside    another studioWindow: this one is a second window of the same person
 */
export async function studioWindow({ renderer, page = false, beside = null } = {}) {
  const home = beside?.home ?? await mkdtemp(path.join(os.tmpdir(), "studio-window-"));
  await mkdir(path.join(home, "Videos/Studio"), { recursive: true });
  let app = null;
  const windows = beside?.windows ?? new Set();
  const hear = (topic, data) => { if (topic === "studio:render") app?.onRenderEvent?.(data); else if (topic === "studio:library") app?.onLibrary?.(data); };
  windows.add(hear);
  const io = { emit(topic, data) { for (const w of windows) w(topic, structuredClone(data)); } };
  const service = beside?.service ?? new StudioService({ io }, { home, ...(renderer ? { renderer } : {}) });
  const quiet = { info() {}, warn() {}, debug() {}, error() {} };
  Object.defineProperty(service, "log", { value: quiet, configurable: true });

  const saved = { window: globalThis.window, document: globalThis.document, cancelAnimationFrame: globalThis.cancelAnimationFrame };
  const style = Object.getOwnPropertyDescriptor(OsStudioApp.prototype, "applyStyles");
  globalThis.window = new EventTarget();
  globalThis.document = page ? beside?.page ?? miniDocument() : { removeEventListener() {}, createElement() { return {}; } };
  const doc = globalThis.document;
  globalThis.cancelAnimationFrame = () => {};
  Object.defineProperty(OsStudioApp.prototype, "applyStyles", { configurable: true, value() {} });
  app = new OsStudioApp({ appClient: null });
  const controller = Object.create(UiController.prototype);
  Object.assign(controller, { commands: new Map(), controls: new Map(), instanceId: "studio-controller", generation: 1,
    register() {}, runtimeContext() { return { controllerInstanceId: this.instanceId, generation: this.generation }; } });
  app.uiController = controller;
  const calls = [];
  // the RPC layer: StudioRpc.<method> is StudioService.<method> in an envelope
  const NAMES = { renderStatus: "renderStatusChecked", renderJobs: "renderJobsChecked" };
  Object.assign(app, { homeView: { hidden: false }, modeRow: null, log: quiet, setTabs() {}, setWindowTitle() {}, registerHotkey() { return () => {}; }, saveTabs() {}, renderHome() {},
    t: (s, vars) => (vars ? s.replace(/\{(\w+)\}/g, (m, k) => vars[k] ?? m) : s),
    async rpc(name, params) {
      const [cls, method] = name.split(".");
      calls.push([name, params]);
      if (cls !== "StudioRpc") return { ok: true };
      try { return { ok: true, data: structuredClone(await service[NAMES[method] ?? method](structuredClone(params))) }; }
      catch (error) { return { ok: false, error: { code: error.code, message: error.message, details: error.details } }; }
    } });
  app.tabsModel = new StudioTabs({ newId: (() => { let n = 0; return () => `t${++n}`; })() });
  if (page) {
    app.root = doc.createElement("div");
    app.tabHost = app.root;
    app.homeView = Object.assign(doc.createElement("div"), { hidden: false });
    doc.body.append(app.root, app.homeView);
    app.mountSession = function (model) {
      const s = new ProjectTab({ app: this, model });
      s.openPreview = async () => {}; // the player needs a real browser
      this.sessions.set(model.id, s);
      app.root.append(s.root);
      return s;
    };
  } else app.mountSession = function (model) {
    const s = Object.create(ProjectTab.prototype);
    Object.assign(s, { app: this, model, root: fakeRoot(), document: null, lint: null, renders: [], jobs: [], playing: null, preview: null, previewInfo: null, previewBusy: false,
      previewHost: null, previewChrome: null, timeline: null, timelineFrame: 0, suspended: null, previewOpenInput: {}, placing: new Map(), hiddenJobs: new Set(), seenJobs: new Set(), ownNext: new Map(), settled: Promise.resolve(),
      notices: [], previews: 0 });
    s.renderDetail = () => {};
    s.notice = function (text) { this.notices.push(text); };
    s.openPreview = async function () { this.previews += 1; };
    this.sessions.set(model.id, s);
    return s;
  };
  app.initializeCapabilities();
  app.markCapabilitiesReady();
  app.tabsModel.home();

  return {
    app, service, home, calls, windows, page: doc,
    /** Run a command as a button does; its result, or the error a person would be told about. */
    async run(name, input = {}) { return (await app[name](input)).result; },
    tab: () => app.sessions.get(app.tabsModel.activeId),
    /** Until every job of the front tab has finished and what followed it is done. */
    async idle() {
      for (let i = 0; i < 6000; i++) {
        const s = app.sessions.get(app.tabsModel.activeId);
        if (![...service.jobs.values()].some(e => ["queued", "running"].includes(e.job.status)) && !s.jobs.some(j => ["queued", "running"].includes(j.status)) && !s.placing.size) {
          await s.settled;
          // the window reads the list of renders again after one is done: have it finished before a test looks
          if (s.jobs.some(j => !j.type && j.status === "done" && !s.renders.some(r => r.key === j.result?.key))) await s.load();
          return;
        }
        await new Promise(r => setTimeout(r, 20));
      }
      throw new Error("Studio did not come to rest");
    },
    async close() {
      for (const s of app.sessions.values()) { s.closed = true; clearTimeout(s.pollTimer); }
      clearTimeout(app.saveTimer);
      if (style) Object.defineProperty(OsStudioApp.prototype, "applyStyles", style); else delete OsStudioApp.prototype.applyStyles;
      windows.delete(hear);
      clearTimeout(app.copyTimer);
      Object.assign(globalThis, saved);
      if (!beside) await rm(home, { recursive: true, force: true });
    },
  };
}
