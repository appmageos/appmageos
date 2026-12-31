// Window positions for people and the Assistant: any slot or size anywhere, tiling, remembered
// places, saved layouts, and windows that open in their place instead of jumping there
// (2026-12-05: the wake word's mini window appeared centred, then moved to its corner).
import test from "node:test";
import assert from "node:assert/strict";
import { SLOTS, slotName, slotRect, slotOf, placeOf, placeRect, relativeOf } from "../src/server/desktop/WindowSlots.js";
import { placeWindow } from "../src/server/desktop/WindowPlacement.js";
import WindowPlaces, { tileRects } from "../src/server/desktop/WindowPlaces.js";

const workarea = { x: 0, y: 40, width: 1536, height: 824 };
const quick = { settleMs: 0, sleep: async () => {} };

/** A desktop: open windows (by app id) with geometry; apps that launch add a window. */
function desktop(open = {}) {
  let nextId = 10;
  const views = new Map(Object.entries(open).map(([appId, g]) => [appId, { id: nextId++, appId, title: `${appId} - AppMageOS - ${appId}`, toplevel: true, ...g }]));
  const calls = [];
  const settingsStore = {};
  const compositor = {
    async listViews() { return [...views.values()]; },
    async call(method, data = {}) {
      calls.push([method, data]);
      if (method === "appmage/set-view-geometry") {
        const v = [...views.values()].find((w) => w.id === data.id);
        if (!data.query) Object.assign(v, { x: data.x, y: data.y, width: data.width, height: data.height });
        return { id: v.id, x: v.x, y: v.y, width: v.width, height: v.height, workarea };
      }
      return { result: "ok" };
    },
  };
  const windows = {
    async listWindows() { return [...views.values()].map((v) => ({ id: `tl-${v.id}`, appId: v.appId, title: v.title })); },
    async performWindowAction() { return { ok: true }; },
  };
  const settings = {
    async getSettings(name) { return settingsStore[name] ? structuredClone(settingsStore[name]) : {}; },
    async saveSettings(name, value) { settingsStore[name] = structuredClone(value); },
  };
  const launched = [];
  const places = new WindowPlaces({
    compositor: async () => compositor, windows, settings: async () => settings,
    // A launch maps a window wherever the launch placement says (the compositor's place-next).
    launch: async (appId) => {
      launched.push(appId);
      const at = await places.launchPlacement(appId);
      const r = at ? { x: Math.round(workarea.x + at.x * workarea.width), y: Math.round(workarea.y + at.y * workarea.height), width: Math.round(at.width * workarea.width), height: Math.round(at.height * workarea.height) } : { x: 400, y: 200, width: 700, height: 500 };
      views.set(appId, { id: nextId++, appId, title: `${appId} - AppMageOS - ${appId}`, toplevel: true, ...r });
    },
    appByName: (name) => ({ files: { id: "org.appmage.Files" }, browser: { id: "org.appmage.Browser" } })[name] || null,
    sleep: async () => {}, placeOptions: quick,
  });
  return { places, views, calls, settingsStore, launched, compositor, windows };
}

test("slots: every named part of the screen, neighbours share edges, words people use", () => {
  assert.deepEqual(slotRect(workarea, "top-right"), { x: 768, y: 40, width: 768, height: 412 });
  assert.deepEqual(slotRect(workarea, "right-third"), { x: 1024, y: 40, width: 512, height: 824 });
  const l = slotRect(workarea, "left-third"), c = slotRect(workarea, "center-third");
  assert.equal(l.x + l.width, c.x, "no gap and no overlap");
  assert.equal(slotName("Upper Right"), "top-right");
  assert.equal(slotName("left half"), "left");
  assert.equal(slotName("nowhere"), null);
  for (const s of SLOTS) assert.equal(slotOf(workarea, slotRect(workarea, s)), s, `${s} is recognised back`);
  const odd = { x: 100, y: 140, width: 600, height: 400 };
  assert.ok(placeOf(workarea, odd).rect, "a free rectangle is kept relative");
  assert.deepEqual(placeRect(workarea, placeOf(workarea, odd)), odd, "and comes back the same");
  assert.deepEqual(relativeOf({ slot: "bottom" }), { x: 0, y: 0.5, width: 1, height: 0.5 });
});

test("placeWindow: any slot and any rectangle, confirmed on all four edges", async () => {
  const { windows, compositor, views } = desktop({ "org.appmage.Files": { x: 300, y: 200, width: 900, height: 600 } });
  const quarter = await placeWindow(windows, compositor, { app: "org.appmage.Files", slot: "bottom-left" }, quick);
  assert.deepEqual([quarter.ok, quarter.slot, quarter.geometry], [true, "bottom-left", { x: 0, y: 452, width: 768, height: 412 }]);
  const exact = await placeWindow(windows, compositor, { app: "org.appmage.Files", rect: { x: 200, y: 100, width: 800, height: 600 } }, quick);
  assert.deepEqual(exact.geometry, { x: 200, y: 100, width: 800, height: 600 });
  const shares = await placeWindow(windows, compositor, { app: "org.appmage.Files", rect: { x: 0.5, y: 0, width: 0.5, height: 0.25, relative: true } }, quick);
  assert.deepEqual(shares.geometry, { x: 768, y: 40, width: 768, height: 206 });
  assert.equal((await placeWindow(windows, compositor, { app: "org.appmage.Files", slot: "sideways" }, quick)).code, "INVALID_INPUT");
  // A window that keeps its old height is not reported as placed.
  const stubborn = views.get("org.appmage.Files");
  const set = compositor.call;
  compositor.call = async (m, d) => (m === "appmage/set-view-geometry" && !d.query ? set(m, { ...d, height: stubborn.height }) : set(m, d));
  assert.equal((await placeWindow(windows, compositor, { app: "org.appmage.Files", slot: "top" }, quick)).code, "NOT_CONFIRMED");
});

test("tile: halves, columns, quarters, a grid past four; apps not open are opened into place", async () => {
  assert.deepEqual(tileRects(3).map((p) => p.slot), ["left-third", "center-third", "right-third"]);
  assert.equal(tileRects(6).length, 6);
  const { places, views } = desktop({ a: { x: 1, y: 50, width: 300, height: 300 }, b: { x: 5, y: 60, width: 300, height: 300 } });
  const r = await places.tile({ apps: ["a", "b"] });
  assert.deepEqual(r.tiled, ["a", "b"]);
  assert.deepEqual([views.get("a").x, views.get("b").x, views.get("b").width], [0, 768, 768]);
  // An app that is not open is opened straight into its place (2026-12-07).
  const opened = await places.tile({ apps: ["a", "zzz"] });
  assert.deepEqual([opened.ok, views.get("zzz").x, views.get("zzz").width], [true, 768, 768]);
});

test("remember: the app's next window opens in its place (given to the compositor before it maps)", async () => {
  const { places, settingsStore } = desktop();
  const r = await places.remember({ app: "files", slot: "left" });
  assert.deepEqual([r.ok, r.app, r.place], [true, "org.appmage.Files", { slot: "left" }]);
  assert.deepEqual(settingsStore["window-places"].apps["org.appmage.Files"].slot, "left", "kept in the user's settings");
  assert.deepEqual(await places.launchPlacement("org.appmage.Files"), { appId: "org.appmage.Files", relative: true, x: 0, y: 0, width: 0.5, height: 1 });
  assert.equal(await places.launchPlacement("org.appmage.Other"), null, "other apps open where the desktop puts them");
  await places.forget({ app: "files" });
  assert.equal(await places.launchPlacement("org.appmage.Files"), null);
});

test("remember with no place keeps where the window is now", async () => {
  const { places } = desktop({ "org.appmage.Files": { ...slotRect(workarea, "bottom-right") } });
  assert.deepEqual((await places.remember({ app: "files" })).place, { slot: "bottom-right" });
  assert.equal((await desktop().places.remember({ app: "files" })).code, "NO_WINDOW");
});

test("layouts: save, then restore moves open windows and opens missing apps straight into place", async () => {
  const d = desktop({ a: { ...slotRect(workarea, "left") }, b: { x: 100, y: 140, width: 600, height: 400 } });
  const saved = await d.places.saveLayout({ name: "work" });
  assert.deepEqual(saved.windows, [{ app: "a", slot: "left" }, { app: "b", rect: placeOf(workarea, { x: 100, y: 140, width: 600, height: 400 }).rect }]);
  // Things move, and b closes.
  Object.assign(d.views.get("a"), { x: 900, y: 300 });
  d.views.delete("b");
  const restored = await d.places.restoreLayout({ name: "work" });
  assert.deepEqual([restored.ok, restored.restored], [true, ["a", "b"]]);
  assert.deepEqual(d.launched, ["b"]);
  assert.deepEqual([d.views.get("a").x, d.views.get("a").y], [0, 40]);
  assert.deepEqual([d.views.get("b").x, d.views.get("b").y, d.views.get("b").width], [100, 140, 600], "opened in its place");
  assert.deepEqual((await d.places.list()).layouts.map((l) => l.name), ["work"]);
  assert.equal((await d.places.restoreLayout({ name: "nope" })).code, "NOT_FOUND");
  assert.equal((await d.places.deleteLayout({ name: "work" })).ok, true);
  assert.equal((await d.places.list()).layouts.length, 0);
});

test("launch: a mini start (wake word) and a remembered place go to the compositor before the window exists", async () => {
  const { default: DesktopWindowService } = await import("../src/server/services/DesktopWindowService.js");
  const sent = [];
  let methods = ["appmage/place-next"];
  let open = [];
  const lastMini = new Map();
  const remembered = { "org.appmage.Files": { appId: "org.appmage.Files", relative: true, x: 0, y: 0, width: 0.5, height: 1 } };
  const self = {
    log: { warn() {}, info() {} },
    appServer: { getService: async () => ({ call: async (m, d) => (m === "list-methods" ? { methods } : (sent.push([m, d]), { pending: true })) }) },
    listWindows: async () => open,
    miniAnchorFor: async () => "top-right",
    windowModes: () => ({ lastMini }),
    windowPlaces: () => ({ launchPlacement: async (id) => remembered[id] || null }),
  };
  const launch = (app, opts) => DesktopWindowService.prototype.prepareLaunchPlacement.call(self, app, opts);
  const assistant = { id: "org.appmage.Agent", mini: { width: 360, height: 250 } };

  await launch(assistant, { startsMini: true, reuse: true });
  assert.deepEqual(sent.pop(), ["appmage/place-next", { appId: "org.appmage.Agent", corner: "top-right", margin: 24, width: 360, height: 250 }]);
  lastMini.set("org.appmage.Agent", { x: 50, y: 500, anchor: "top-right" });
  await launch(assistant, { startsMini: true, reuse: true });
  assert.deepEqual(sent.pop()[1], { appId: "org.appmage.Agent", x: 50, y: 500, width: 360, height: 250 }, "where the user last dragged it");
  await launch({ id: "org.appmage.Files" }, {});
  assert.equal(sent.pop()[1].width, 0.5, "a remembered place");
  await launch({ id: "org.appmage.Calculator" }, {});
  assert.equal(sent.length, 0, "nothing remembered: the desktop places it");
  open = [{ appId: "org.appmage.Agent" }];
  await launch(assistant, { startsMini: true, reuse: true });
  assert.equal(sent.length, 0, "an open window is reused, not placed");
  methods = [];
  open = [];
  assert.equal(await launch(assistant, { startsMini: true, reuse: true }), null, "an older compositor plugin: nothing sent");
});

test("regression: a relative rect outside 0..1 is refused with the slot to use, not saved", async () => {
  // 2026-12-06 g.place.remember3: {relative: true, width: 500, height: 500} was saved for "the top-left corner".
  const { places } = desktop();
  const out = await places.remember({ app: "files", rect: { x: 0, y: 0, width: 500, height: 500, relative: true } });
  assert.equal(out.code, "INVALID_INPUT");
  assert.match(out.error, /slot/u);
  assert.equal((await places.list()).apps.length, 0);
  assert.equal((await places.remember({ app: "files", rect: { x: 0, y: 0, width: 0.5, height: 0.5, relative: true } })).ok, true);
});

test("regression: forgetting where an app goes forgets its chosen place and its last position together", async () => {
  // 2026-12-06 g.place.forget1/2: forgetWindowMemory was called, the chosen place stayed, the reply said forgotten.
  const { default: DesktopWindowService } = await import("../src/server/services/DesktopWindowService.js");
  const { places } = desktop();
  await places.remember({ app: "files", slot: "left" });
  const memoryForgot = [];
  const svc = Object.create(DesktopWindowService.prototype);
  Object.assign(svc, {
    windowMemory: () => ({ forget: async (id) => { memoryForgot.push(id); return { ok: true, verified: true, forgotten: id || "all" }; } }),
    _places: async () => places,
    getRegisteredApps: async () => [{ id: "org.appmage.Files", name: "Files" }],
  });
  const out = await svc.forgetWindowMemory({ app: "files" });
  assert.equal(out.placeForgotten, true);
  assert.deepEqual((await places.list()).apps, []);
  await places.remember({ app: "files", slot: "left" });
  await svc.forgetWindowPlace({ app: "files" });
  assert.deepEqual(memoryForgot, ["org.appmage.Files", "org.appmage.Files"], "and the other way round");
});

/** Two windows of one app with one title, as Files makes them; only viewId tells them apart. */
function twins() {
  const d = desktop({ a: { x: 100, y: 100, width: 500, height: 400 }, b: { x: 200, y: 200, width: 500, height: 400 } });
  for (const v of d.views.values()) Object.assign(v, { appId: "org.appmage.Files", title: "Home - AppMageOS - org.appmage.Files" });
  d.windows.listWindows = async () => [...d.views.values()].map((v) => ({ id: `tl-${v.id}`, appId: v.appId, title: "Home", viewId: v.id, nativeIncarnation: `i${v.id}`, active: v.id === 10 }));
  return d;
}

test("a window named by its id is that window, never another one of the same app", async () => {
  const { places, views, launched } = twins();
  const placed = await places.place({ windowId: "tl-11", expectedIncarnation: "i11", slot: "right" });
  assert.equal(placed.ok, true);
  assert.deepEqual([views.get("a").x, views.get("b").x], [100, 768]);
  for (const gone of [{ windowId: "tl-99" }, { windowId: "tl-11", expectedIncarnation: "other" }, { app: "org.appmage.Files", windowId: "tl-99" }]) {
    assert.equal((await places.place({ ...gone, slot: "left" })).code, "NO_WINDOW");
  }
  assert.deepEqual([views.get("a").x, views.get("b").x, launched], [100, 768, []], "nothing moved and nothing was started");
});

test("two windows of one app tile, and Always open here keeps the place of the one that was asked", async () => {
  const { places, views } = twins();
  const tiled = await places.tile({ windowIds: ["tl-11", "tl-10"] });
  assert.deepEqual(tiled.tiled, ["tl-11", "tl-10"]);
  assert.deepEqual([views.get("b").x, views.get("a").x], [0, 768]);
  assert.deepEqual((await places.remember({ app: "org.appmage.Files", windowId: "tl-11" })).place, { slot: "left" });
  const half = await places.tile({ windowIds: ["tl-10", "tl-99"] });
  assert.deepEqual([half.ok, half.failed[0].code], [false, "NO_WINDOW"]);
});
