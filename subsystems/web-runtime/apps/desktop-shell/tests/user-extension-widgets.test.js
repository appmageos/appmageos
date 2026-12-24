// Widgets and panel applets a person (or the Assistant) writes are first-class widget
// types ("ext:<id>") on the desktop and applets in the panel, shown in a sandboxed iframe.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createCanvasFixture } from "./helpers/desktop-canvas-fixture.js";
import { createExtensionFrame, extensionId, themeCss } from "../src/client/components/extensions/ExtensionFrame.js";

const listed = [
  { id: "pomodoro", name: "Pomodoro", kind: "widget", icon: "hourglass", size: { w: 260, h: 180 } },
  { id: "cpu-dot", name: "CPU dot", kind: "applet", icon: "cpu" },
  { id: "broken", broken: true, errors: ["x"] },
];

function fixture(list = listed) {
  const owner = createCanvasFixture();
  owner.currentWorkspaceKey = "0,0";
  owner.installedWidgetTypes = new Set(["clock", "notes"]);
  owner.layout = { widgets: [], widgetFavorites: [] };
  owner.element = { querySelector: () => null, isConnected: false };
  owner.saveLayout = () => {};
  let saved = structuredClone(owner.layout);
  owner.flushLayout = async () => { saved = structuredClone(owner.layout); };
  owner.rpc = async (method) => (method === "UserExtensionRpc.list" ? list : saved);
  owner.initializeCapabilities();
  return owner;
}

test("installed widget extensions become widget types; applets and broken folders do not", async () => {
  const owner = fixture();
  try {
    await owner.loadExtensionWidgets(false);
    assert.deepEqual(Object.keys(owner.extensionWidgets), ["ext:pomodoro"]);
    assert.equal(owner.widgetCatalog["ext:pomodoro"].title, "Pomodoro");
    assert.equal(owner.widgetCatalog["ext:pomodoro"].w, 260);
    assert.ok(owner.widgetCatalog.clock, "the built-in catalogue is still there");
    assert.ok(owner.installedWidgetTypes.has("ext:pomodoro"));
    assert.equal(owner.widgetTitle("ext:pomodoro"), "Pomodoro");
  } finally { owner.applicationContract.destroy(); }
});

test("an extension widget is an installed type for the widget commands (favorite)", async () => {
  const owner = fixture();
  try {
    await owner.loadExtensionWidgets(false);
    const result = await owner.applicationContract.execute("desktop.widget.favorite.set", { type: "ext:pomodoro", workspace: "0,0", value: true });
    assert.equal(result.verification.passed, true);
    assert.deepEqual(owner.layout.widgetFavorites, ["ext:pomodoro"]);
    await assert.rejects(owner.applicationContract.execute("desktop.widget.favorite.set", { type: "ext:missing", workspace: "0,0", value: true }), { code: "CONTROL_NOT_ACTIONABLE" });
  } finally { owner.applicationContract.destroy(); }
});

test("uninstalling an extension takes its widgets off the desktop", async () => {
  const list = [...listed];
  const owner = fixture(list);
  try {
    await owner.loadExtensionWidgets(false);
    owner.layout.widgets = [{ id: "w1", type: "ext:pomodoro", workspace: "0,0" }, { id: "w2", type: "clock", workspace: "0,0" }];
    list.splice(0, 1);
    await owner.loadExtensionWidgets(false);
    assert.deepEqual(owner.layout.widgets.map((w) => w.id), ["w2"]);
    assert.equal(owner.installedWidgetTypes.has("ext:pomodoro"), false);
  } finally { owner.applicationContract.destroy(); }
});

test("the frame is sandboxed without same-origin and loads the server's page", async () => {
  const attributes = {};
  const frame = { dataset: {}, style: {}, setAttribute: (k, v) => { attributes[k] = v; }, addEventListener: (_e, fn) => queueMicrotask(fn) };
  globalThis.document = { createElement: () => frame, documentElement: { dataset: { theme: "dark" }, classList: { contains: () => false } } };
  globalThis.getComputedStyle = () => ({ getPropertyValue: (name) => (name === "--os-text-primary" ? "#fff" : "") });
  const calls = [];
  const { loaded } = await createExtensionFrame(async (method, params) => { calls.push([method, params]); return { extension: { name: "Pomodoro" }, url: "/api/extensions/frame?id=pomodoro" }; }, "pomodoro");
  await loaded;
  assert.equal(attributes.sandbox, "allow-scripts", "scripts only: never allow-same-origin");
  assert.equal(frame.src, "/api/extensions/frame?id=pomodoro");
  assert.equal(calls[0][0], "UserExtensionRpc.read");
  assert.match(calls[0][1].themeCss, /--os-text-primary:#fff/u);
  assert.equal(extensionId("ext:pomodoro"), "pomodoro");
  assert.equal(extensionId("clock"), null);
  delete globalThis.document; delete globalThis.getComputedStyle;
});

test("the panel shows placed applet extensions with the status area, through ExtensionApplet", () => {
  const panel = readFileSync(new URL("../src/client/components/panel/OsDesktopPanel.js", import.meta.url), "utf8");
  assert.match(panel, /id\.startsWith\("ext:"\)\) type = "ExtensionApplet"/u);
  assert.match(panel, /name: "user-extensions"/u);
  const manifest = JSON.parse(readFileSync(new URL("../app.json", import.meta.url), "utf8"));
  const component = JSON.stringify(manifest).includes("\"export\":\"ExtensionApplet\"");
  assert.ok(component, "ExtensionApplet is a registered panel component");
});

test("UserExtensionRpc.place for a widget: the desktop adds it once, on the workspace shown now", async () => {
  const owner = fixture();
  try {
    owner.rerender = () => {};
    owner.commitWidget = async () => {};
    owner.createWorkspaceWidget = async ({ type, workspace }) => { owner.layout.widgets.push({ id: `w${owner.layout.widgets.length}`, type, workspace }); return { widgetId: "w" }; };
    await owner.onUserExtensionsChanged({ action: "place-widget", id: "pomodoro" });
    await owner.onUserExtensionsChanged({ action: "place-widget", id: "pomodoro" });
    await owner.onUserExtensionsChanged({ action: "installed", id: "pomodoro" });
    assert.deepEqual(owner.layout.widgets.map(w => [w.type, w.workspace]), [["ext:pomodoro", "0,0"]]);
    owner.removeWidgetById = async (id) => { owner.layout.widgets = owner.layout.widgets.filter(w => w.id !== id); };
    await owner.onUserExtensionsChanged({ action: "unplace-widget", id: "pomodoro" });
    assert.deepEqual(owner.layout.widgets, []);
  } finally { owner.applicationContract.destroy(); }
});


test("a new widget is placed clear of the desktop icons, so they never get pushed", () => {
  const owner = fixture();
  try {
    owner.getDesktopWorkArea = () => ({ left: 0, top: 48, right: 1920, bottom: 1080 });
    owner.layout.positions = { "system:home": { x: 24, y: 80 }, "system:trash": { x: 24, y: 174 } };
    const point = owner.findAvailableWidgetPoint(300, 234, 40, 80);
    assert.ok(point.x >= 24 + 82 || point.y >= 174 + 94, `overlaps an icon at ${JSON.stringify(point)}`);
  } finally { owner.applicationContract.destroy(); }
});

test("widget frames get the type scale and spacing the creation guides name", () => {
  const values = { "--os-font-size-xxl": "28px", "--os-text-2xl": "28px", "--os-space-4": "16px", "--os-text-primary": "#fff" };
  const saved = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({ getPropertyValue: (name) => values[name] || "" });
  try {
    const css = themeCss({ dataset: {}, classList: { contains: () => false } });
    for (const [name, value] of Object.entries(values)) assert.ok(css.includes(`${name}:${value}`), `${name} reaches the frame`);
  } finally {
    globalThis.getComputedStyle = saved;
  }
});
