// A right-click menu opens at the pointer: in every app, on any monitor, at any scale, and whole on the screen.
import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { OsAppShellBase } from "../../system-ui-server/src/client/components/app-shell/OsAppShellBase.js";
import DesktopWindowService from "../../system-ui-server/src/server/services/DesktopWindowService.js";
import { OsContextMenu } from "../src/client/components/overlays/OsContextMenu.js";
import { OsDesktopRoot } from "../src/client/components/desktop/OsDesktopRoot.js";

const usual = [
  { output: "eDP-1", windows: [{ id: 1, appId: "org.appmage.Files", title: "Files", x: 420, y: 204 }] },
  { output: "HDMI-A-1", windows: [{ id: 2, appId: "org.appmage.TaskManager", title: "Resources", x: 100, y: 50 }] }
];

/** The real server side of a menu: returns what the overlay is given. */
function server(hostScale, targets = usual) {
  const sent = [];
  const compositor = { state: { activeOutput: "eDP-1", targets }, async refresh() { return this.state; } };
  const service = Object.create(DesktopWindowService.prototype);
  Object.assign(service, {
    transientGeneration: 0, activeTransientByLane: new Map(), transientTarget: () => ({ emit: (name, payload) => sent.push(payload) }),
    listAvailableApps: async () => [], isSessionLocked: async () => false, transientViewportScale: hostScale, log: { debug() {}, warn() {}, info() {} },
    appServer: { io: { emit() {} }, getService: async name => (name === "AppMageCompositorService" ? compositor : null) }
  });
  return { sent, open: request => service.openTransientSurface(request) };
}

function withPage(run, { dpr = 1 } = {}) {
  const prior = { window: globalThis.window, location: globalThis.location, document: globalThis.document };
  Object.assign(globalThis, { window: { devicePixelRatio: dpr, innerWidth: 1280, innerHeight: 720, addEventListener() {}, removeEventListener() {} },
    location: { search: "?windowInstanceId=w1" }, document: { title: "Files", documentElement: { dir: "ltr" } } });
  return Promise.resolve(run()).finally(() => Object.assign(globalThis, prior));
}

test("an app's menu opens at the pointer wherever its window is, and runs the chosen entry", () => withPage(async () => {
  const { sent, open } = server();
  const app = Object.create(OsAppShellBase.prototype);
  let finish;
  Object.assign(app, { config: { appId: "org.appmage.Files" }, log: { warn(...args) { throw new Error(args.join(" ")); } },
    transients: { async open(options) { await open(options); return { closed: new Promise(resolve => { finish = resolve; }) }; } } });
  const ran = [];
  // A Wayland page reports its window's own coordinates as screenX/Y.
  const pending = app.openPointerMenu({ clientX: 637, clientY: 424, screenX: 637, screenY: 424 }, [
    { label: "Open", action: "open", _fn: () => ran.push("open") },
    { type: "submenu", label: "Open With", children: [{ label: "Photos", action: "photos", _fn: () => ran.push("photos") }] }
  ], "file");
  await new Promise(resolve => setImmediate(resolve));
  const { resolvedAnchor, place, props } = sent.at(-1);
  assert.deepEqual([resolvedAnchor.x, resolvedAnchor.y], [1057, 628], "the click of the report: window at 420,204");
  assert.deepEqual(place, { output: "eDP-1" });
  assert.deepEqual(props.items, [{ label: "Open", action: "open" }, { type: "submenu", label: "Open With", children: [{ label: "Photos", action: "photos" }] }]);
  finish({ reason: "action", action: "photos" });
  await pending;
  assert.deepEqual(ran, ["photos"]);
}));

test("with two windows of one app the menu opens in the one that was clicked, also when that one is maximised or an app's own native window", async () => {
  const titled = (id) => `Files | ${id} - AppMageOS - org.appmage.Files`;
  const windows = [{ id: 1, appId: "shell", title: titled("w1"), x: 420, y: 204 }, { id: 2, appId: "shell", title: titled("w2"), x: 0, y: 48, active: true }, { id: 3, appId: "org.appmage.Installer", title: "Installer", x: 300, y: 90 }];
  const at = async (source) => { const { sent, open } = server(undefined, [{ output: "eDP-1", windows }]); await open({ component: "context_menu", lane: "interactive", source: { ...source, coordinateSpace: "window" }, anchor: { x: 10, y: 20 }, props: {} }); const { x, y } = sent.at(-1).resolvedAnchor; return [x, y]; };
  assert.deepEqual(await at({ appId: "org.appmage.Files", windowInstanceId: "w1" }), [430, 224]);
  assert.deepEqual(await at({ appId: "org.appmage.Files", windowInstanceId: "w2" }), [10, 68], "the second one, maximised below the panel");
  assert.deepEqual(await at({ appId: "org.appmage.Files" }), [10, 68], "without an id: the active one of the app");
  assert.deepEqual(await at({ appId: "org.appmage.Installer", windowInstanceId: "w9" }), [310, 110]);
});

test("the window menu goes the same way, on a second monitor and at 125%", () => withPage(async () => {
  const { sent, open } = server({ devicePixelRatio: 1.5, cssPerLogical: 1.25 });
  const app = Object.create(OsAppShellBase.prototype);
  let request;
  Object.assign(app, { config: { appId: "org.appmage.TaskManager" }, log: { warn() {} }, rpc: async (method, payload) => { request = payload; } });
  await app.showWindowMenu({ clientX: 30, clientY: 12, screenX: 30, screenY: 12 }, "Resources");
  const root = Object.create(OsDesktopRoot.prototype);
  Object.assign(root, { log: { info() {}, warn() {} }, rpc: (method, payload) => open(payload) });
  root.showRequestedWindowContextMenu(request);
  for (let i = 0; i < 20 && !sent.length; i += 1) await new Promise(resolve => setTimeout(resolve, 5));
  const { resolvedAnchor, place } = sent.at(-1);
  assert.deepEqual(place, { output: "HDMI-A-1" });
  // window origin in logical pixels x 1.25, the click through device pixels 2 / 1.5
  assert.deepEqual([resolvedAnchor.x, resolvedAnchor.y], [165, 78.5]);
}, { dpr: 2 }));

test("a menu is whole on the screen also when the overlay gets its real size after the menu was drawn", () => withPage(() => {
  const menu = { style: {}, offsetWidth: 220, offsetHeight: 400, getBoundingClientRect: () => ({ width: 211, height: 384 }) };
  const overlay = Object.create(OsContextMenu.prototype);
  // Held by its top, or by the bottom edge of the screen when it does not fit below the pointer.
  const top = () => (menu.style.top === "auto" ? window.innerHeight - Number.parseFloat(menu.style.bottom) - menu.offsetHeight : Number.parseFloat(menu.style.top));
  window.innerHeight = 1200; // the size of its last use
  overlay.placeMenu(menu, { x: 700, y: 430 });
  assert.equal(top(), 430, "at the pointer");
  window.innerHeight = 720;
  overlay.placeMenu(menu, { x: 700, y: 430 });
  assert.equal(top(), 720 - 400 - 8, "its full height, not the smaller one of the opening animation");
  overlay.placeMenu(menu, { x: 3, y: 2 });
  assert.deepEqual([menu.style.left, menu.style.top], ["8px", "8px"]);
}));

test("no app asks for a menu at a screen position it cannot know", async () => {
  const apps = fileURLToPath(new URL("../../", import.meta.url));
  const wrong = [];
  for (const app of await readdir(apps)) {
    const files = await readdir(`${apps}${app}/src/client`, { recursive: true }).catch(() => []);
    for (const file of files.filter(name => name.endsWith(".js") && !name.includes("vendor"))) {
      const source = await readFile(`${apps}${app}/src/client/${file}`, "utf8");
      for (const call of source.matchAll(/(?:requestContextMenu"|transients\.open\()[\s\S]{0,400}/gu)) if (/\bscreen[XY]\b/u.test(call[0].split(/\n\s*\}\)/u)[0])) wrong.push(`${app}/${file}`);
    }
  }
  assert.deepEqual(wrong, []);
});
