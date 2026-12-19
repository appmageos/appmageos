// Resident windows and per-mode launches are a platform capability, not the
// Assistant's. Every test here uses a fake second app (org.example.QuickNotes) that the platform
// has never heard of.
import { describe, test, expect, beforeEach, afterAll } from "bun:test";
import DesktopAppRegistryService from "../src/server/services/DesktopAppRegistryService.js";
import { ResidentWindows } from "../src/server/desktop/ResidentWindows.js";
import { ResidentWindowControl } from "../src/client/components/app-shell/ResidentWindowControl.js";
import { WindowModeControl } from "../src/client/components/app-shell/WindowModeControl.js";
import { validWindowSpec } from "../../../../../scripts/lib/app-package-manifests.mjs";
import { restoreGlobalsAfter } from "./helpers/restore-globals.js";
restoreGlobalsAfter(["CustomEvent", "document", "window"], afterAll);

const NOTES = Object.freeze({
  id: "org.example.QuickNotes", name: "Quick Notes", icon: "notes", category: "Utility",
  launchMode: "component", component: "QuickNotesApp", route: "/quick-notes", launchPolicy: "singleton",
  width: 640, height: 480,
  window: { resident: true, modes: { normal: { width: 640, height: 480 }, mini: { width: 300, height: 200, position: "bottom-right" } } },
});
const PLAIN = Object.freeze({ id: "org.example.Plain", name: "Plain", launchMode: "component", component: "PlainApp", route: "/plain", launchPolicy: "singleton", width: 800, height: 600 });

describe("ResidentWindows (budget, eviction, modes)", () => {
  test("modes come from the manifest; an older launch.mini is the mini mode", () => {
    expect(ResidentWindows.modesOf(NOTES).mini).toEqual({ width: 300, height: 200, position: "bottom-right" });
    expect(ResidentWindows.modesOf({ width: 500, height: 400, mini: { width: 200, height: 160 } }))
      .toEqual({ normal: { width: 500, height: 400 }, mini: { width: 200, height: 160 } });
    expect(ResidentWindows.isResident(NOTES)).toBe(true);
    expect(ResidentWindows.isResident(PLAIN)).toBe(false);
  });

  test("prewarm only resident apps, not turned off, within the app budget", () => {
    const r = new ResidentWindows();
    const many = ["a", "b", "c", "d"].map((x) => ({ ...NOTES, id: `org.example.${x}` }));
    const budget = { maxApps: 2, maxMemoryMb: 1000 };
    expect(r.toPrewarm([PLAIN, ...many], { budget, disabled: ["org.example.a"] }).map((a) => a.id)).toEqual(["org.example.b", "org.example.c"]);
    r.report({ appId: "org.example.b", windowInstanceId: "w-b", hidden: true });
    expect(r.toPrewarm(many, { budget }).map((a) => a.id)).toEqual(["org.example.a"]);
  });

  test("evicts hidden windows least recently shown first, never a shown one; all hidden under pressure", () => {
    let t = 0;
    const r = new ResidentWindows({ now: () => ++t });
    r.report({ appId: "a", windowInstanceId: "1", hidden: false, memoryMb: 200 });
    r.report({ appId: "b", windowInstanceId: "2", hidden: false, memoryMb: 200 });
    r.report({ appId: "c", windowInstanceId: "3", hidden: false, memoryMb: 200 });
    r.report({ appId: "b", windowInstanceId: "2", hidden: true });
    r.report({ appId: "a", windowInstanceId: "1", hidden: true });
    expect(r.toEvict({ budget: { maxApps: 3, maxMemoryMb: 1000 } })).toEqual([]);
    // Over memory: the hidden one shown longest ago (a) goes first, then b; c is shown.
    expect(r.toEvict({ budget: { maxApps: 3, maxMemoryMb: 400 } }).map((w) => w.appId)).toEqual(["a"]);
    expect(r.toEvict({ budget: { maxApps: 1, maxMemoryMb: 1000 } }).map((w) => w.appId)).toEqual(["a", "b"]);
    expect(r.toEvict({ pressure: true }).map((w) => w.appId).sort()).toEqual(["a", "b"]);
    expect(r.toEvict({ disabled: ["b"] }).map((w) => w.appId)).toEqual(["b"]);
  });

  test("a show is acknowledged by the page, or times out and forgets the window", async () => {
    const r = new ResidentWindows();
    r.report({ appId: "x", windowInstanceId: "w", hidden: true });
    const ok = r.waitShown("x", 200);
    r.report({ appId: "x", windowInstanceId: "w", hidden: false });
    expect(await ok).toBe(true);
    r.report({ appId: "x", windowInstanceId: "w", hidden: true });
    expect(await r.waitShown("x", 20)).toBe(false);
    expect(r.get("x")).toBe(null);
  });
});

describe("manifest window declaration", () => {
  test("accepts resident and named modes; rejects unknown keys and bad sizes", () => {
    expect(validWindowSpec(undefined)).toBe(true);
    expect(validWindowSpec(NOTES.window)).toBe(true);
    expect(validWindowSpec({ resident: "yes" })).toBe(false);
    expect(validWindowSpec({ resident: true, extra: 1 })).toBe(false);
    expect(validWindowSpec({ modes: { mini: { width: 10, height: 200 } } })).toBe(false);
    expect(validWindowSpec({ modes: { Mini: { width: 300, height: 200 } } })).toBe(false);
    expect(validWindowSpec({ modes: { mini: { width: 300, height: 200, position: "somewhere" } } })).toBe(false);
  });
});

function fakeServer() {
  const emitted = [];
  const placements = [];
  const services = {
    DesktopWindowService: { prepareLaunchPlacement: async (app, opts) => placements.push([app.id, opts]), windowModes: () => ({ forLaunch: async () => ({ mode: "normal" }) }), listWindows: async () => [] },
    OSConfigurationService: { getSettings: async () => ({}), saveSettings: async () => ({ success: true }) },
    AppMageCompositorService: { call: async () => ({ success: true }) },
    OSIdentityService: { requireCurrentUser: () => ({ name: "u", uid: "1000", home: "/home/u" }), getCurrentUser: () => ({ name: "u", uid: "1000", home: "/home/u" }), readPasswdUsers: () => [] },
    AppCenterService: { listInstalled: async () => [] },
  };
  const server = {
    getService: async (name) => services[name] || null,
    getEventManager: () => ({ emit() {}, on() {} }),
    io: { emit: (event, data) => emitted.push([event, data]) },
    contextManager: { get: () => null },
  };
  return { server, emitted, placements, services };
}

describe("launching a resident app (fake second app)", () => {
  let registry, fake;
  beforeEach(async () => {
    fake = fakeServer();
    registry = new DesktopAppRegistryService(fake.server, { watch: false, manifestPath: "/nonexistent/manifest.json" });
    await registry.initialize();
    registry.getApps = async () => [NOTES, PLAIN];
  });

  test("a warm start creates the window hidden, marked resident, in normal mode", async () => {
    await registry.launchApp(NOTES.id, { startupIntent: "warm" });
    const [, launch] = fake.emitted.find(([e]) => e === "desktop-launch-app");
    expect(launch.visible).toBe(false);
    const url = new URL(launch.url);
    expect([url.searchParams.get("resident"), url.searchParams.get("warm"), url.searchParams.get("mode")]).toEqual(["1", "1", "normal"]);
    expect(fake.placements).toEqual([]); // nothing placed or focused for a hidden window
  });

  test("a non-resident app is never started warm or hidden", async () => {
    await registry.launchApp(PLAIN.id, { startupIntent: "warm" });
    const [, launch] = fake.emitted.find(([e]) => e === "desktop-launch-app");
    expect(launch.visible).toBe(undefined);
    expect(new URL(launch.url).searchParams.get("resident")).toBe(null);
  });

  test("prewarm starts each resident app the person keeps ready, once", async () => {
    const r1 = await registry.prewarmResidentApps();
    expect(r1.started).toEqual([NOTES.id]);
    registry.residentWindows().report({ appId: NOTES.id, windowInstanceId: `singleton-${NOTES.id}`, hidden: true });
    expect((await registry.prewarmResidentApps()).started).toEqual([]);
    fake.services.OSConfigurationService.getSettings = async () => ({ notReadyApps: NOTES.id });
    registry.residentWindows().report({ appId: NOTES.id, windowInstanceId: "x", gone: true });
    expect((await registry.prewarmResidentApps()).started).toEqual([]);
  });

  test("a warm hidden window is shown in the requested mode instead of being started again", async () => {
    const id = `singleton-${NOTES.id}`;
    registry.residentWindows().report({ appId: NOTES.id, windowInstanceId: id, hidden: true });
    const io = fake.server.io.emit;
    fake.server.io.emit = (event, data) => {
      io(event, data);
      if (event === "app:resident-show") registry.reportResidentWindow({ appId: data.appId, windowInstanceId: data.windowInstanceId, hidden: false });
    };
    const result = await registry.launchApp(NOTES.id, { intent: { type: "voice", source: "wake-word" } });
    expect(result.resident).toBe(true);
    const shows = fake.emitted.filter(([e]) => e === "app:resident-show").map(([, d]) => [d.appId, d.mode, d.width, d.height]);
    expect(shows).toEqual([[NOTES.id, "mini", 300, 200]]);
    expect(fake.emitted.some(([e]) => e === "desktop-launch-app")).toBe(false);
    expect(fake.placements).toEqual([[NOTES.id, { startsMini: true, reuse: false }]]);
  });

  test("a hidden window whose page does not answer is opened the ordinary way", async () => {
    registry.residentWindows().report({ appId: NOTES.id, windowInstanceId: `singleton-${NOTES.id}`, hidden: true });
    registry.residentWindows().waitShown = (appId, _ms) => Promise.resolve(false);
    await registry.launchApp(NOTES.id, {});
    expect(fake.emitted.some(([e]) => e === "desktop-launch-app")).toBe(true);
  });

  test("hiding past the budget evicts the least recently shown hidden window", async () => {
    let t = 0;
    const r = registry._residentWindows = new ResidentWindows({ now: () => ++t });
    for (const x of ["a", "b", "c"]) await registry.reportResidentWindow({ appId: `org.example.${x}`, windowInstanceId: x, hidden: false });
    await registry.reportResidentWindow({ appId: NOTES.id, windowInstanceId: "n", hidden: false });
    await registry.reportResidentWindow({ appId: "org.example.a", windowInstanceId: "a", hidden: true });
    await registry.reportResidentWindow({ appId: NOTES.id, windowInstanceId: "n", hidden: true });
    expect(fake.emitted.filter(([e]) => e === "app:resident-evict").map(([, d]) => d.windowInstanceId)).toEqual(["a"]);
    expect(r.get("org.example.a")).toBe(null);
  });
});

describe("the page side (fake second app)", () => {
  function setupWindow() {
    const posted = [];
    const order = [];
    globalThis.window = {
      webkit: { messageHandlers: { desktop: { postMessage: (m) => { const msg = JSON.parse(m); posted.push(msg); order.push(`desktop:${JSON.stringify(msg.properties)}`); } } } },
      innerWidth: 640, innerHeight: 480, Logger: class { info() {} warn() {} debug() {} },
      dispatchEvent() {}, AppMageWindow: { control: (a) => order.push(`control:${a}`), onClose: () => () => {} },
    };
    globalThis.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
    globalThis.document = { visibilityState: "hidden", addEventListener() {}, removeEventListener() {} };
    return { posted, order };
  }

  test("show lays out and sizes the mode while hidden, then maps; close hides and reports", async () => {
    const { order } = setupWindow();
    const reports = [];
    const rpc = async (method, params) => {
      if (method === "DesktopAppRegistryRpc.reportResidentWindow") reports.push([params.hidden ?? null, params.gone ?? null]);
      if (method === "DesktopWindowRpc.setWindowMode") order.push(`compositor:${params.mode}`);
      return {};
    };
    const root = { setAttribute: (k, v) => order.push(`attr:${k}=${v}`) };
    const modes = new WindowModeControl({ appId: NOTES.id, windowInstanceId: "w", mini: { width: 300, height: 200 }, rpc, root, normal: { width: 640, height: 480 } });
    const listeners = {};
    const socket = { on: (e, f) => { listeners[e] = f; }, off() {} };
    const control = new ResidentWindowControl({ appId: NOTES.id, windowInstanceId: "w", rpc, socket, modeControl: () => modes,
      mountMode: async (mode) => order.push(`mount:${mode}`), now: () => 0 });
    await control.start({ warm: true });
    expect(reports).toEqual([[true, null]]);
    order.length = 0;
    await control.show({ mode: "mini" });
    // Mode's view, layout and size first; the window maps after; the compositor part last.
    expect(order).toEqual(["mount:mini", 'desktop:{"width":300,"height":200}', "attr:data-window-mode=mini", 'desktop:{"visible":true}', "compositor:mini"]);
    expect(reports.at(-1)).toEqual([false, null]);
    order.length = 0;
    expect(await window.__appRequestClose()).toBe(false); // the close button hides instead
    expect(order).toEqual(['desktop:{"visible":false}']);
    expect(reports.at(-1)).toEqual([true, null]);
    order.length = 0;
    await control.quit();
    expect(order).toEqual(["control:close"]);
    expect(reports.at(-1)).toEqual([null, true]);
  });

  test("a window opened in mini mode starts mini (no full layout first)", () => {
    setupWindow();
    const modes = new WindowModeControl({ appId: NOTES.id, windowInstanceId: "w", mini: { width: 300, height: 200 }, rpc: async () => ({}), root: null, initialMode: "mini" });
    expect(modes.mode).toBe("mini");
  });
});
