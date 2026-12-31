// An overlay opens on the monitor it was called from. The layout where it did not: an external monitor on the left
// (HDMI-A-1 at 0,0, 1366x768, scale 1), the laptop's own on the right (eDP-1 at 1366,0, 1920x1080, scale 1.25) with
// the panel. The overlay had followed a window to the left monitor; a click on the panel makes the laptop's monitor
// active, but no event says so, and the launcher and Quick Settings opened on the left one.
import test from "node:test";
import assert from "node:assert/strict";
import { OsSystemOverlay } from "../src/client/components/overlays/OsSystemOverlay.js";

const OUTPUTS = {
  "HDMI-A-1": { logicalWidth: 1366, logicalHeight: 768, scale: 1, layoutX: 0, workarea: { x: 0, y: 0, width: 1366, height: 768 } },
  "eDP-1": { logicalWidth: 1536, logicalHeight: 864, scale: 1.25, layoutX: 1366, workarea: { x: 0, y: 48, width: 1536, height: 816 } }
};
const state = activeOutput => ({ activeOutput, targets: Object.entries(OUTPUTS).map(([output, rest]) => ({ output, current: true, workspaceX: 0, workspaceY: 0, windows: [], ...rest })) });
const WINDOWS = { panel_top: "eDP-1", desktop: "eDP-1" };

/** The native shell's part: moves the overlay, tells the page when it is there, and keeps what was asked, in order. */
function nativeShell(t, { on = "HDMI-A-1", enterMs = 30 } = {}) {
  const listeners = new Map();
  const log = [];
  const shell = { on, log };
  // A test may end while the overlay is still on its way: what is pending then must not find the next test's window, or none.
  const timers = new Set();
  const later = (callback, ms) => { const timer = setTimeout(callback, ms); timers.add(timer); return timer; };
  const size = output => ({ innerWidth: OUTPUTS[output].workarea.width, innerHeight: OUTPUTS[output].workarea.height });
  const fire = (type, detail) => [...(listeners.get(type) || [])].forEach(cb => cb({ type, detail }));
  const report = () => fire("appmage-overlay-output", { output: shell.on });
  const configure = p => {
    const wanted = p.output || WINDOWS[p.outputOf];
    const moves = wanted && wanted !== shell.on;
    if (moves) {
      later(() => {
        shell.on = wanted;
        Object.assign(globalThis.window, size(wanted));
        log.push({ entered: wanted });
        report();
        fire("resize");
      }, enterMs);
    } else if (p.reportOutput) later(report, 0);
    if (p.visible) log.push({ visible: shell.on });
  };
  const prior = { window: globalThis.window, raf: globalThis.requestAnimationFrame };
  globalThis.window = {
    ...size(on), devicePixelRatio: 1, screen: { width: 1366, height: 768 },
    webkit: { messageHandlers: { desktop: { postMessage: raw => { const m = JSON.parse(raw); if (m.action === "configure_window" && m.id === "system_overlay") configure(m.properties); } } } },
    addEventListener: (type, cb) => { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(cb); },
    removeEventListener: (type, cb) => listeners.get(type)?.delete(cb),
    dispatchEvent: event => fire(event.type, event.detail)
  };
  globalThis.requestAnimationFrame = cb => later(cb, 0);
  t.after(() => { timers.forEach(clearTimeout); globalThis.window = prior.window; globalThis.requestAnimationFrame = prior.raf; });
  return shell;
}

/** The overlay page with stand-in surfaces that note which monitor they were drawn on. */
function overlayPage(shell) {
  const container = () => ({ style: { removeProperty() {}, setProperty() {} }, classList: { add() {}, remove() {} }, querySelector: () => null, getBoundingClientRect: () => ({ width: 0, height: 0 }) });
  const surface = name => ({ activate(data) { shell.log.push({ drew: name, on: shell.on, width: globalThis.window.innerWidth, ...(name === "context_menu" ? { x: data.x, y: data.y } : {}) }); }, deactivate() {} });
  const view = Object.assign(Object.create(OsSystemOverlay.prototype), {
    activeOverlay: null, activeTransient: null, log: { debug() {}, info() {}, warn(message) { shell.log.push({ warned: message }); } },
    rpc: async () => ({}), updateAlignment() {}, reportMenuGeometry() {},
    containers: {}, instances: {}
  });
  for (const name of ["launcher", "quick", "calendar", "workspaces", "context_menu", "window_preview", "assistant_voice"]) {
    view.containers[name] = container();
    view.instances[name] = surface(name);
  }
  view.instances.assistant_voice.handleRequest = () => shell.log.push({ drew: "assistant_voice", on: shell.on });
  view.bindOverlayOutput();
  return view;
}

let generation = 0;
const request = (component, place, more = {}) => ({ requestId: `r${++generation}`, generation, component, lane: "interactive", place, props: {}, behavior: { keyboard: "exclusive" }, openedAt: Date.now(), ...more });
const show = (view, ...args) => view._showTransientSurface(request(...args), {});
const settle = ms => new Promise(resolve => setTimeout(resolve, ms));

/** On the left monitor, where a window was used last; the page knows no newer active monitor. */
async function leftBehind(t, options) {
  const shell = nativeShell(t, options);
  const view = overlayPage(shell);
  await settle(5);
  view.noteCompositorState(state("HDMI-A-1"));
  assert.equal(view._overlayOutput, "HDMI-A-1");
  shell.log.length = 0;
  return { shell, view };
}

for (const component of ["launcher", "quick", "calendar", "workspaces"]) {
  test(`${component}, clicked on the right monitor's panel, opens there and is drawn only once it is there`, async t => {
    const { shell, view } = await leftBehind(t);
    await show(view, component, { surface: "panel_top" });
    assert.deepEqual(shell.log, [{ entered: "eDP-1" }, { drew: component, on: "eDP-1", width: 1536 }, { visible: "eDP-1" }]);
    assert.equal(view._compositorTarget.output, "eDP-1", "with that monitor's geometry");
  });
}

test("opened again on the same monitor it does not move", async t => {
  const { shell, view } = await leftBehind(t);
  await show(view, "launcher", { surface: "panel_top" });
  shell.log.length = 0;
  await show(view, "quick", { surface: "panel_top" });
  assert.deepEqual(shell.log, [{ drew: "quick", on: "eDP-1", width: 1536 }, { visible: "eDP-1" }]);
});

test("from the keyboard it opens on the active monitor the request names", async t => {
  const { shell, view } = await leftBehind(t);
  await show(view, "launcher", { output: "eDP-1" });
  assert.equal(shell.log.find(entry => entry.drew).on, "eDP-1");
});

test("a context menu waits too, and a window's popup is placed for the monitor it moved to", async t => {
  const { shell, view } = await leftBehind(t);
  await show(view, "context_menu", { output: "eDP-1" }, {
    placement: "bottom-start", resolvedAnchor: { x: 999, y: 999, width: 10, height: 20 },
    anchorSpace: { origin: { x: 100, y: 148 }, rect: { x: 30, y: 40, width: 10, height: 20 }, sourceDpr: 1 }
  });
  // The window is at 100,148 and the overlay starts under the panel's 48 pixels.
  assert.deepEqual(shell.log.find(entry => entry.drew), { drew: "context_menu", on: "eDP-1", width: 1536, x: 130, y: 160 });
});

// Two monitors that differ in width, scale and panel edge. The overlay followed the person to the small one before the
// menu was asked for, and the page got its new size before the shell said on which monitor it is.
test("a window's menu is at its button when the overlay had already moved, page size first", async t => {
  const shell = nativeShell(t, { on: "eDP-1" });
  const view = overlayPage(shell);
  const registered = [];
  view.rpc = async (method, input) => { if (method === "DesktopWindowRpc.registerTransientSurfaceHost") registered.push(input); return {}; };
  view._registerTransientHost = () => view.rpc("DesktopWindowRpc.registerTransientSurfaceHost", { viewportInsets: view.readViewportGeometry().insets, viewportScale: view.computeViewportScale() });
  const targets = state("HDMI-A-1").targets;
  // The small monitor has its panel on the left and gives this page 1.25 CSS pixels to a logical one.
  Object.assign(targets[0], { workarea: { x: 60, y: 0, width: 1306, height: 768 } });
  await settle(5);
  view.noteCompositorState({ activeOutput: "eDP-1", targets });
  Object.assign(globalThis.window, { innerWidth: 1306 * 1.25, innerHeight: 768 * 1.25, devicePixelRatio: 1.25 });
  await view._registerTransientHost(); // as the page's resize does
  assert.notDeepEqual(registered.at(-1).viewportInsets, { top: 0, bottom: 0, left: 60, right: 0 }, "still measured for the monitor before");
  shell.on = "HDMI-A-1";
  view.noteOverlayOutput("HDMI-A-1");
  assert.deepEqual(registered.at(-1).viewportInsets, { top: 0, bottom: 0, left: 60, right: 0 }, "registered again for this monitor");
  assert.equal(registered.at(-1).viewportScale.cssPerLogical, 1.25);
  const menu = { placement: "bottom-start", resolvedAnchor: { x: 1, y: 1, width: 1, height: 1 }, anchorSpace: { origin: { x: 160, y: 100 }, rect: { x: 8, y: 6, width: 24, height: 30 }, sourceDpr: 1.25 } };
  shell.log.length = 0;
  await show(view, "context_menu", { output: "HDMI-A-1" }, menu);
  await show(view, "context_menu", null, { ...menu, resolvedAnchor: { x: 1, y: 1, width: 1, height: 1 } });
  // 100 logical right of the panel is 125 here, and the button is 8 into the window; under it at 125 + 6 + 30.
  assert.deepEqual(shell.log.filter(entry => entry.drew).map(({ x, y }) => [x, y]), [[133, 161], [133, 161]]);
  assert.ok(!shell.log.some(entry => entry.entered), "it did not move for this");
});

test("the dock's preview, on hover alone, opens beside the dock", async t => {
  const { shell, view } = await leftBehind(t);
  await show(view, "window_preview", { surface: "panel_top" }, { lane: "passive" });
  assert.equal(shell.log.find(entry => entry.drew === "window_preview").on, "eDP-1");
  // A window event names the other monitor as active: the card stays.
  view.noteCompositorState(state("HDMI-A-1"));
  await settle(50);
  assert.equal(shell.on, "eDP-1");
});

test("a menu open on one monitor is not dragged to another by a hover", async t => {
  const { shell, view } = await leftBehind(t);
  await show(view, "quick", { surface: "panel_top" });
  await view.closeActiveSurface();
  await show(view, "launcher", { output: "HDMI-A-1" });
  shell.log.length = 0;
  await show(view, "window_preview", { surface: "panel_top" }, { lane: "passive" });
  assert.deepEqual(shell.log, []);
  assert.equal(shell.on, "HDMI-A-1");
});

test("the Assistant's pill opens on the monitor whose orb was pressed", async t => {
  const { shell, view } = await leftBehind(t);
  await view.showAssistantVoice({ action: "open", view: "panel", source: "panel", place: { surface: "panel_top" } });
  assert.deepEqual(shell.log, [{ entered: "eDP-1" }, { drew: "assistant_voice", on: "eDP-1" }]);
});

test("a click while the overlay is still following a window to the left monitor ends on the clicked one", async t => {
  const shell = nativeShell(t, { on: "eDP-1" });
  const view = overlayPage(shell);
  await settle(5);
  view.noteCompositorState(state("HDMI-A-1")); // sets off, and is not there yet
  shell.log.length = 0;
  setTimeout(() => { shell.on = "HDMI-A-1"; }, 0); // on its way: neither answer is "already there"
  await settle(2);
  await show(view, "launcher", { surface: "panel_top" });
  assert.equal(shell.log.find(entry => entry.drew).on, "eDP-1");
});

test("a shell that never answers does not keep the launcher shut", async t => {
  const { shell, view } = await leftBehind(t);
  globalThis.window.webkit.messageHandlers.desktop.postMessage = () => {};
  await show(view, "launcher", { surface: "panel_top" });
  assert.ok(shell.log.some(entry => entry.drew === "launcher"));
  assert.ok(shell.log.some(entry => entry.warned));
});
