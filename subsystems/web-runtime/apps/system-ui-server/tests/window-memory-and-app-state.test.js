// "snap to grid option enabled now in desktop so we can
// snap apps"; "reopening apps in their previously remembered size and position and workspace
// (separate options) must complement restoring apps on restart too"; Calculator "not remembering
// its previous settings. this applies to all apps and must be generic."
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GRID_SIZES, snapToGrid, slotRect } from "../src/server/desktop/WindowSlots.js";
import WindowMemory, { launchRequest, memoryOptions, onItsWorkspace } from "../src/server/desktop/WindowMemory.js";
import WindowPlaces from "../src/server/desktop/WindowPlaces.js";
import { snappingIni, withPlugin } from "../src/server/helpers/os-config/WindowSnapping.js";
import { readAppState, writeAppState, clearAppState, MAX_APP_STATE_BYTES } from "../src/server/helpers/app-state-store.js";
import { bindAppViewState, snapshotState } from "../src/client/components/app-shell/AppViewState.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const apps = path.resolve(here, "../..");
const workarea = { x: 0, y: 40, width: 1536, height: 824 };

// ---------------------------------------------------------------- the grid

test("grid: a moved window keeps its size and puts its nearer edges on grid lines", () => {
  const cell = workarea.width / 12; // 128
  const before = { x: 100, y: 100, width: 640, height: 400 };
  const after = { x: 250, y: 300, width: 640, height: 400 };
  const next = snapToGrid(workarea, before, after, GRID_SIZES.medium);
  assert.equal(next.width, 640, "a move never resizes");
  assert.equal(next.height, 400);
  assert.ok([next.x, next.x + next.width].some((v) => Math.abs(((v - workarea.x) / cell) - Math.round((v - workarea.x) / cell)) < 0.02), "an edge is on a vertical grid line");
  assert.equal(next.x, 256, "the nearer edge (left, 6 px off) goes to its line");
});

test("grid: a resize snaps the edges that moved and leaves the others", () => {
  const before = { x: 256, y: 40, width: 500, height: 400 };
  const after = { x: 256, y: 40, width: 700, height: 430 }; // right and bottom edges dragged
  const next = snapToGrid(workarea, before, after, GRID_SIZES.medium);
  assert.equal(next.x, 256, "the left edge did not move and stays");
  assert.equal(next.y, 40);
  assert.equal(next.x + next.width, 896, "the right edge goes to its line (7 cells)");
  assert.equal(next.y + next.height, 40 + Math.round(824 / 12 * 6), "the bottom edge too");
});

test("grid: a slot is already on the grid; a window partly off screen is left alone", () => {
  for (const slot of ["left", "right", "top-left", "bottom-right", "left-third", "right-two-thirds"]) {
    const r = slotRect(workarea, slot);
    assert.equal(snapToGrid(workarea, r, r, GRID_SIZES.medium), null, `${slot} stays`);
    assert.equal(snapToGrid(workarea, r, r, GRID_SIZES.fine), null, `${slot} stays on the fine grid`);
  }
  assert.equal(snapToGrid(workarea, null, { x: -200, y: 100, width: 600, height: 400 }), null);
});

// ---------------------------------------------------------------- remembered places

/** A compositor with views on a 2x1 workspace grid; WindowMemory fed its events by hand. */
function setup({ behavior = {}, stored = null, marker = "socket|1" } = {}) {
  const views = new Map();
  const calls = [];
  let current = { x: 0, y: 0 };
  const screen = { width: 1536, height: 864 };
  const compositor = {
    async call(method, data = {}) {
      calls.push([method, data]);
      if (method === "appmage/set-view-geometry") {
        const v = views.get(data.id);
        if (!data.query) Object.assign(v, { x: data.x, y: data.y, width: data.width, height: data.height });
        return { x: v.x, y: v.y, width: v.width, height: v.height, workarea };
      }
      if (method === "appmage/get-workspaces") {
        return { targets: [{ output: "Virtual-1", current: true, workspaceX: current.x, workspaceY: current.y, gridWidth: 2, gridHeight: 1, logicalWidth: screen.width, logicalHeight: screen.height }] };
      }
      if (method === "vswitch/send-view") { const v = views.get(data["view-id"]); v.workspace = { x: data.x, y: data.y }; return { result: "ok" }; }
      return { result: "ok" };
    },
    async setWorkspace(x, y) { calls.push(["setWorkspace", { x, y }]); current = { x, y }; },
  };
  let state = stored;
  const store = { async read() { return state ? structuredClone(state) : null; }, async write(next) { state = structuredClone(next); } };
  const session = Object.assign(new EventEmitter(), {
    async request(method) { return method === "appmage/list-views" ? { views: [] } : { result: "ok" }; },
    close() {},
  });
  const timers = [];
  const fake = { setTimeout: (fn, ms) => { const t = { fn, ms, done: false }; timers.push(t); return t; }, clearTimeout: (t) => { if (t) t.done = true; } };
  const run = async () => { for (let i = 0; i < 20; i++) { const due = timers.filter((t) => !t.done); if (!due.length) return; for (const t of due) { t.done = true; await t.fn(); } } };
  const launched = [];
  const memory = new WindowMemory({
    compositor: async () => compositor, openSession: () => session,
    appOf: async (view) => (view.title?.includes("AppMageOS - ") ? view.title.split("AppMageOS - ").pop() : null),
    behavior: async () => behavior, store, timers: fake, markerOf: async () => marker,
    launch: async (appId) => { launched.push(appId); return memory.launchPlacement({ id: appId, width: 470, height: 690 }); },
  });
  let nextId = 1;
  const open = async (appId, g, workspace = { x: 0, y: 0 }) => {
    const v = { id: nextId++, appId: "com.appmage.shell", title: `${appId} - AppMageOS - ${appId}`, toplevel: true, output: "Virtual-1", workspace, ...g };
    views.set(v.id, v);
    await memory.handle({ event: "appmage/view#", change: "mapped", view: { ...v } });
    return v;
  };
  const move = async (v, g) => { Object.assign(v, g); await memory.handle({ event: "appmage/view#", change: "geometry", view: { ...v } }); };
  const close = async (v) => { views.delete(v.id); await memory.handle({ event: "appmage/view#", change: "unmapped", view: { ...v } }); };
  return { memory, session, calls, views, open, move, close, run, launched, state: () => state, setCurrent: (c) => { current = c; } };
}

test("an app's last size, position and workspace are kept, relative to the screen", async () => {
  const t = setup();
  const files = await t.open("org.appmage.Files", { x: 300, y: 200, width: 700, height: 500 });
  await t.move(files, { x: 384, y: 246 });
  await t.run();
  const last = t.state().last["org.appmage.Files"];
  assert.deepEqual(last.rect, { x: 0.25, y: 0.2500, width: 0.4557, height: 0.6068 });
  assert.deepEqual(last.workspace, { x: 0, y: 0 });
  assert.deepEqual(t.state().open, ["org.appmage.Files"]);
});

test("a window on another workspace is stored as where it sits on that workspace", () => {
  // Wayfire reports x past the screen for a window on the workspace to the right.
  assert.deepEqual(onItsWorkspace({ x: 1536 + 100, y: 50, width: 400, height: 300 }, { x: 1, y: 0 }, { x: 0, y: 0 }, { width: 1536, height: 864 }), { x: 100, y: 50, width: 400, height: 300 });
});

test("reopening: size and position, size alone, position alone, or neither (separate options)", () => {
  const last = { rect: { x: 0.5, y: 0.25, width: 0.25, height: 0.5 }, workarea };
  assert.deepEqual(launchRequest("a", last, memoryOptions({ rememberPosition: true })), { appId: "a", relative: true, x: 0.5, y: 0.25, width: 0.25, height: 0.5 });
  assert.deepEqual(launchRequest("a", last, memoryOptions({ rememberPosition: false })), { appId: "a", relative: true, x: 0.375, y: 0.25, width: 0.25, height: 0.5 }, "size alone: centred");
  assert.deepEqual(launchRequest("a", last, memoryOptions({ rememberSize: false, rememberPosition: true }), { width: 470, height: 690 }), { appId: "a", x: 768, y: 246, width: 470, height: 690 }, "position alone: the app's own size");
  assert.equal(launchRequest("a", last, memoryOptions({ rememberSize: false, rememberPosition: false })), null);
});

test("reopening on its workspace: the new window is sent there as it maps, and the desktop follows", async () => {
  const t = setup({ behavior: { rememberWorkspace: true }, stored: { last: { "org.appmage.Files": { rect: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 }, workarea, workspace: { x: 1, y: 0 } } }, open: [] } });
  const request = await t.memory.launchPlacement({ id: "org.appmage.Files" });
  assert.equal(request.relative, true);
  await t.open("org.appmage.Files", { x: 150, y: 120, width: 768, height: 412 });
  assert.ok(t.calls.some(([m, d]) => m === "vswitch/send-view" && d.x === 1 && d.y === 0), "sent to workspace 2");
  assert.ok(t.calls.some(([m, d]) => m === "setWorkspace" && d.x === 1), "and the desktop switched there");
  // The workspace option off: it opens where the person is.
  const off = setup({ behavior: { rememberWorkspace: false }, stored: { last: { "org.appmage.Files": { rect: { x: 0, y: 0, width: 0.5, height: 1 }, workarea, workspace: { x: 1, y: 0 } } } } });
  await off.memory.launchPlacement({ id: "org.appmage.Files" });
  await off.open("org.appmage.Files", { x: 0, y: 40, width: 768, height: 824 });
  assert.ok(!off.calls.some(([m]) => m === "vswitch/send-view"));
});

test("closing an app removes it from the open apps; logging out (the compositor going) does not", async () => {
  const t = setup();
  const calc = await t.open("org.appmage.Calculator", { x: 10, y: 50, width: 470, height: 690 });
  const files = await t.open("org.appmage.Files", { x: 600, y: 50, width: 700, height: 500 });
  await t.close(calc);
  t.memory.session = t.session; // connected
  await t.run();
  assert.deepEqual(t.state().open, ["org.appmage.Files"], "a closed app is not reopened");
  await t.close(files);
  t.memory.compositorGone(); // logout: every window closes, then the compositor goes away
  t.memory.session = null;
  await t.run();
  assert.deepEqual(t.state().open, ["org.appmage.Files"], "still there for the next login");
});

test("after a restart the open apps reopen in their places, once per compositor start, only when asked", async () => {
  const stored = { last: { "org.appmage.Files": { rect: { x: 0.5, y: 0, width: 0.5, height: 1 }, workarea, workspace: { x: 1, y: 0 } } }, open: ["org.appmage.Files"], marker: "socket|old" };
  const off = setup({ stored });
  assert.deepEqual((await off.memory.reopenAfterRestart()).reopened, [], "off by default");
  const on = setup({ stored, behavior: { reopenAppsOnLogin: true, rememberSize: false, rememberPosition: false } });
  assert.deepEqual((await on.memory.reopenAfterRestart()).reopened, ["org.appmage.Files"]);
  assert.equal(on.memory.pendingWorkspace.get("org.appmage.Files").switchTo, false, "restoring places it without switching workspace");
  assert.deepEqual((await on.memory.reopenAfterRestart()).reopened, [], "a session-server restart does not reopen them again");
});

test("snap to grid: a window dragged with the pointer settles onto the grid; off when the option is off", async () => {
  const t = setup();
  const files = await t.open("org.appmage.Files", { x: 300, y: 200, width: 640, height: 400 });
  await t.memory.handle({ event: "appmage/button#", button: "left", state: "pressed" });
  await t.move(files, { x: 250, y: 300 });
  await t.memory.handle({ event: "appmage/button#", button: "left", state: "released" });
  await t.run();
  assert.equal(t.views.get(files.id).x, 256, "on a grid line");
  assert.equal(t.views.get(files.id).width, 640);
  const off = setup({ behavior: { snapToGrid: false } });
  const w = await off.open("org.appmage.Files", { x: 300, y: 200, width: 640, height: 400 });
  await off.memory.handle({ event: "appmage/button#", button: "left", state: "pressed" });
  await off.move(w, { x: 250, y: 300 });
  await off.memory.handle({ event: "appmage/button#", button: "left", state: "released" });
  await off.run();
  assert.equal(off.views.get(w.id).x, 250);
  // A window placed by the Assistant (no pointer press) is never snapped.
  const placed = setup();
  const p = await placed.open("org.appmage.Files", { x: 300, y: 200, width: 640, height: 400 });
  await placed.move(p, { x: 250, y: 300 });
  await placed.run();
  assert.equal(placed.views.get(p.id).x, 250);
});

test("snap to edges: wayfire.ini lists the grid plugin and the move plugin's snap follows the option", () => {
  const ini = "[core]\nplugins = \\\n  animate \\\n  move \\\n  place\n\n[animate]\nduration = 200\n";
  const on = snappingIni(ini, {});
  assert.match(on, /plugins = \\\n {2}grid \\\n {2}animate/);
  assert.match(on, /\[move\]\nenable_snap = true/);
  assert.equal(snappingIni(on, {}), on, "unchanged on a second save: wayfire.ini is not rewritten");
  assert.match(snappingIni(on, { snapToEdges: false }), /enable_snap = false/);
  assert.equal(withPlugin("plugins = move grid", "grid"), "plugins = move grid");
  const shipped = fs.readFileSync(path.resolve(here, "../../../../../mkosi.extra/etc/skel/.config/wayfire.ini"), "utf8");
  assert.equal(snappingIni(shipped, {}), shipped, "new users start with snapping on");
});

test("profiles: a saved layout keeps each window's workspace and restoring sends it back there", async () => {
  const views = new Map([["org.appmage.Files", { id: 7, appId: "org.appmage.Files", title: "org.appmage.Files - AppMageOS - org.appmage.Files", toplevel: true, x: 1536, y: 40, width: 768, height: 824, workspace: { x: 1, y: 0 } }]]);
  const calls = [];
  const compositor = {
    async listViews() { return [...views.values()]; },
    async call(method, data = {}) {
      calls.push([method, data]);
      const v = views.get("org.appmage.Files");
      if (method === "appmage/set-view-geometry") { if (!data.query) Object.assign(v, data); return { x: v.x, y: v.y, width: v.width, height: v.height, workarea }; }
      if (method === "appmage/get-workspaces") return { targets: [{ output: "Virtual-1", current: true, workspaceX: 0, workspaceY: 0, gridWidth: 2, gridHeight: 1, logicalWidth: 1536, logicalHeight: 864 }] };
      if (method === "vswitch/send-view") { v.workspace = { x: data.x, y: data.y }; v.x -= 1536 * (1 - data.x); }
      return { result: "ok" };
    },
  };
  const windows = { async listWindows() { return [...views.values()].map((v) => ({ id: `tl-${v.id}`, appId: v.appId, title: v.title })); }, async performWindowAction() { return { ok: true }; } };
  const store = {};
  const places = new WindowPlaces({ compositor: async () => compositor, windows, settings: async () => ({ async getSettings(n) { return store[n] || {}; }, async saveSettings(n, v) { store[n] = structuredClone(v); } }), launch: async () => {}, appByName: () => null, sleep: async () => {}, placeOptions: { settleMs: 0, sleep: async () => {} } });
  const saved = await places.saveLayout({ name: "work" });
  assert.deepEqual(saved.windows, [{ app: "org.appmage.Files", slot: "left", workspace: 2 }], "the left half of workspace 2");
  assert.deepEqual((await places.list()).layouts[0].workspaces, [2]);
  views.get("org.appmage.Files").workspace = { x: 0, y: 0 };
  const restored = await places.restoreLayout({ name: "work" });
  assert.equal(restored.ok, true);
  assert.ok(calls.some(([m, d]) => m === "vswitch/send-view" && d.x === 1), "sent back to workspace 2");
});

// ---------------------------------------------------------------- app state

test("app state store: per app per user, replaced whole, size-limited, cleared", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-state-"));
  assert.deepEqual(await readAppState(dir, "org.appmage.Calculator"), {});
  await writeAppState(dir, "org.appmage.Calculator", { isScientific: true, history: [{ formula: "1+1", result: "2" }] });
  assert.deepEqual(await readAppState(dir, "org.appmage.Calculator"), { isScientific: true, history: [{ formula: "1+1", result: "2" }] });
  await assert.rejects(writeAppState(dir, "org.appmage.Calculator", { big: "x".repeat(MAX_APP_STATE_BYTES) }), /at most/);
  await assert.rejects(writeAppState(dir, "../escape", {}), /app id/);
  await clearAppState(dir, "org.appmage.Calculator");
  assert.deepEqual(await readAppState(dir, "org.appmage.Calculator"), {});
});

test("an app only declares its keys: they are restored before it builds its view and saved when they change", async () => {
  const stored = { "org.example.App": { mode: "scientific", panelOpen: true, junk: 1 } };
  const rpc = async (method, params) => {
    if (method === "AppStateRpc.getAppState") return { ok: true, enabled: true, state: stored[params.appId] || {} };
    if (method === "AppStateRpc.setAppState") { stored[params.appId] = params.state; return { ok: true }; }
    throw new Error(method);
  };
  class App {
    static rememberedState = ["mode", "panelOpen"];
    constructor() { this.config = { appId: "org.example.App" }; this.mode = "basic"; this.panelOpen = false; this.rpc = rpc; this.viewState = bindAppViewState(this, { target: new EventTarget(), doc: null, intervalMs: 0 }); }
    async initialize() { this.builtWith = { mode: this.mode, panelOpen: this.panelOpen }; }
  }
  const app = new App();
  await app.initialize();
  assert.deepEqual(app.builtWith, { mode: "scientific", panelOpen: true }, "the view is built from the restored state");
  assert.equal(app.junk, undefined, "only declared keys are applied");
  app.mode = "basic";
  assert.equal(await app.viewState.save(), true);
  assert.deepEqual(stored["org.example.App"], { mode: "basic", panelOpen: true });
  assert.equal(await app.viewState.save(), false, "nothing changed: nothing written");
  class Plain { constructor() { this.config = { appId: "x" }; } async initialize() {} }
  assert.equal(bindAppViewState(new Plain()), null, "an app that declares nothing is untouched");
});

test("apps adopt it by declaring keys only: Calculator, Text Editor, Task Manager", () => {
  const declared = {
    "calculator/src/client/components/OsCalculatorApp.js": ["isScientific", "isHistoryOpen", "history"],
    "text-editor/src/client/components/OsTextEditorApp.js": ["_wordWrap"],
    "task-manager/src/client/components/OsTaskManagerApp.js": ["activeTab", "sort"],
  };
  for (const [file, keys] of Object.entries(declared)) {
    const source = fs.readFileSync(path.join(apps, file), "utf8");
    assert.match(source, new RegExp(`static rememberedState = ${JSON.stringify(keys).replace(/[[\]]/g, "\\$&").replace(/,/g, ", ")};`), file);
    assert.doesNotMatch(source, /AppStateRpc/, `${file} has no persistence code of its own`);
  }
  // Calculator's declared keys are readable and writable on the component.
  const calc = { model: { isScientific: true, isHistoryOpen: false, history: [] } };
  for (const key of declared["calculator/src/client/components/OsCalculatorApp.js"]) Object.defineProperty(calc, key, { get() { return this.model[key]; }, enumerable: true });
  assert.deepEqual(snapshotState(calc, ["isScientific", "isHistoryOpen", "history"]), { isScientific: true, isHistoryOpen: false, history: [] });
});

test("the options are settings the Assistant can read and change", () => {
  const schema = JSON.parse(fs.readFileSync(path.resolve(here, "../src/server/helpers/os-config/settings-schema.json"), "utf8"));
  const defaults = JSON.parse(fs.readFileSync(path.resolve(here, "../src/server/defaults/desktop-behavior.json"), "utf8"));
  for (const key of ["snapToEdges", "snapToGrid", "snapGrid", "rememberSize", "rememberPosition", "rememberWorkspace", "reopenAppsOnLogin", "rememberAppState"]) {
    const spec = schema.groups["desktop-behavior"].settings[key];
    assert.ok(spec?.intents?.length >= 3, `${key} has intents`);
    assert.ok(key in defaults, `${key} has a default`);
  }
  assert.equal(defaults.snapToGrid, true, "snap to grid is on now");
  assert.equal(defaults.reopenAppsOnLogin, false, "reopening after a restart is opt-in");
  // An app opened on workspace 2 was pulled back to workspace 1; place and
  // workspace memory are opt-in, size memory stays on.
  assert.equal(defaults.rememberPosition, false, "reopening where it was is opt-in");
  assert.equal(defaults.rememberWorkspace, false, "reopening on its last workspace is opt-in");
  assert.equal(memoryOptions({}).rememberWorkspace, false, "the code default matches");
});

test("a window whose title names its app only after it maps still goes to its workspace", async () => {
  const t = setup({ behavior: { rememberWorkspace: true }, stored: { last: { "org.appmage.Files": { rect: { x: 0.1, y: 0.1, width: 0.5, height: 0.5 }, workarea, workspace: { x: 1, y: 0 } } }, open: [] } });
  await t.memory.launchPlacement({ id: "org.appmage.Files" });
  const v = { id: 50, appId: "com.appmage.shell", title: "Loading", toplevel: true, output: "Virtual-1", workspace: { x: 0, y: 0 }, x: 150, y: 120, width: 768, height: 412 };
  t.views.set(v.id, v);
  await t.memory.handle({ event: "appmage/view#", change: "mapped", view: { ...v } });
  assert.ok(!t.calls.some(([m]) => m === "vswitch/send-view"), "not yet known");
  v.title = "Files - AppMageOS - org.appmage.Files";
  await t.memory.handle({ event: "appmage/view#", change: "title", view: { ...v } });
  assert.ok(t.calls.some(([m, d]) => m === "vswitch/send-view" && d.x === 1), "sent to its workspace once its title names it");
});
