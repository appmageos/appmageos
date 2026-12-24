// One surface stacked above another in the system overlay. Quick Look opened from the
// launcher's file results must not close the launcher; Escape ends only Quick Look and the launcher
// comes back as it was, with focus where it was.
import test from "node:test";
import assert from "node:assert/strict";
import { OsSystemOverlay } from "../src/client/components/overlays/OsSystemOverlay.js";
import { OsAppLauncher } from "../src/client/components/overlays/OsAppLauncher.js";

const native = [];
globalThis.window ||= {};
globalThis.window.webkit = { messageHandlers: { desktop: { postMessage: (m) => native.push(JSON.parse(m)) } } };
globalThis.localStorage ||= { store: {}, getItem(k) { return this.store[k] ?? null; }, setItem(k, v) { this.store[k] = String(v); } };

function container() {
  const classes = new Set();
  const attrs = {};
  return {
    inert: false,
    style: { display: "none", removeProperty(name) { this[name] = ""; }, setProperty(name, value) { this[name] = value; } },
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
    setAttribute(k, v) { attrs[k] = v; }, removeAttribute(k) { delete attrs[k]; }, attrs,
    get offsetHeight() { return 10; },
    querySelector: () => null,
  };
}

function instance(name, log) {
  return {
    activate: () => log.push(`${name}.activate`), deactivate: () => log.push(`${name}.deactivate`),
    suspend: () => log.push(`${name}.suspend`), resume: () => log.push(`${name}.resume`),
  };
}

function overlayWithLauncher() {
  const overlay = new OsSystemOverlay({});
  const log = [], closes = [];
  overlay.log = { info() {}, warn() {}, error() {}, debug() {} };
  overlay.rpc = async (method, params) => { if (method === "DesktopWindowRpc.closeTransientSurface") closes.push(params.requestId); return { success: true }; };
  overlay.initPromise = null;
  overlay.instances = { launcher: instance("launcher", log), quick_look: instance("quick_look", log), quick: instance("quick", log) };
  overlay.containers = { launcher: container(), quick_look: container(), quick: container() };
  overlay._root = null;
  return { overlay, log, closes };
}

const launcherRequest = { requestId: "L", generation: 1, component: "launcher", lane: "interactive", behavior: { keyboard: "exclusive" } };
const lookRequest = { requestId: "Q", generation: 2, component: "quick_look", lane: "stacked", behavior: { keyboard: "exclusive" }, props: { items: [{ path: "/home/u/a.png" }] } };

async function openBoth(overlay) {
  await overlay._showTransientSurface(launcherRequest, null);
  await overlay._showTransientSurface(lookRequest, null);
}

test("a stacked surface opens above the launcher: the launcher stays shown, inert and suspended", async () => {
  const { overlay, log } = overlayWithLauncher();
  await openBoth(overlay);
  assert.equal(overlay.activeOverlay, "quick_look");
  assert.ok(!log.includes("launcher.deactivate"), "the launcher is not deactivated");
  assert.ok(log.includes("launcher.suspend"), "the launcher stops taking keys");
  assert.notEqual(overlay.containers.launcher.style.display, "none", "the launcher stays drawn underneath");
  assert.equal(overlay.containers.launcher.inert, true);
  assert.equal(overlay.containers.launcher.attrs["aria-hidden"], "true");
  assert.notEqual(overlay.containers.quick_look.style.display, "none");
});

test("closing ends only the stacked surface; the launcher is active again", async () => {
  const { overlay, log, closes } = overlayWithLauncher();
  await openBoth(overlay);
  await overlay.closeActiveSurface();
  assert.deepEqual(closes, ["Q"], "only Quick Look is reported closed");
  assert.equal(overlay.activeOverlay, "launcher");
  assert.equal(overlay.activeTransient.requestId, "L");
  assert.equal(overlay.containers.quick_look.style.display, "none");
  assert.equal(overlay.containers.launcher.inert, false);
  assert.ok(log.includes("launcher.resume"));
  assert.ok(!log.includes("launcher.deactivate"));
  const last = native.filter(m => m.id === "system_overlay").at(-1);
  assert.equal(last.properties.visible, true, "the overlay window stays up for the launcher");
});

test("a click on Quick Look's backdrop closes Quick Look, and is not also a click outside the launcher", async () => {
  const { overlay, closes } = overlayWithLauncher();
  await openBoth(overlay);
  await overlay.closeActiveSurface(); // Quick Look's own backdrop handler runs first
  const inside = (key) => ({ closest: () => overlay.containers[key] });
  assert.equal(overlay.clickBelongsToClosedSurface(inside("quick_look")), true, "the overlay's outside-click check then ignores it");
  assert.equal(overlay.clickBelongsToClosedSurface(inside("launcher")), false);
  assert.equal(overlay.clickBelongsToClosedSurface({ closest: () => null }), false, "the empty area is still outside");
  assert.deepEqual(closes, ["Q"]);
  assert.equal(overlay.activeOverlay, "launcher");
});

test("an ordinary surface opening replaces both", async () => {
  const { overlay, log, closes } = overlayWithLauncher();
  await openBoth(overlay);
  await overlay._showTransientSurface({ requestId: "S", generation: 3, component: "quick", lane: "interactive", behavior: {} }, null);
  assert.equal(overlay.activeOverlay, "quick");
  assert.ok(closes.includes("Q"), "Quick Look is reported closed");
  assert.ok(log.includes("launcher.deactivate"), "the launcher is deactivated as the previous surface");
  assert.equal(overlay.containers.launcher.style.display, "none");
  assert.equal(overlay._stack.active, false);
});

test("a stacked request with nothing open opens normally", async () => {
  const { overlay } = overlayWithLauncher();
  await overlay._showTransientSurface(lookRequest, null);
  assert.equal(overlay.activeOverlay, "quick_look");
  assert.equal(overlay._stack.active, false);
});

test("the launcher: Space on a file result opens Quick Look stacked, over the files among the results", async () => {
  const launcher = Object.create(OsAppLauncher.prototype);
  const calls = [];
  launcher.rpc = async (method, params) => { calls.push({ method, params }); return { success: true }; };
  launcher.omniResults = [
    { id: "app:calc", title: "Calculator", payload: { appId: "org.appmage.Calculator" } },
    { id: "path:/home/u/a.png", title: "a.png", payload: { filePath: "/home/u/a.png", isDir: false } },
    { id: "path:/home/u/Docs", title: "Docs", payload: { filePath: "/home/u/Docs", isDir: true } },
  ];
  await launcher.quickLook(launcher.omniResults[2]);
  assert.equal(calls.length, 1);
  const { method, params } = calls[0];
  assert.equal(method, "DesktopWindowRpc.openTransientSurface");
  assert.equal(params.component, "quick_look");
  assert.equal(params.lane, "stacked", "not the modal lane, which closes the launcher");
  assert.deepEqual(params.props.items.map(i => i.path), ["/home/u/a.png", "/home/u/Docs"]);
  assert.equal(params.props.index, 1);
  assert.equal(await launcher.quickLook(launcher.omniResults[0]), null, "an app result has nothing to preview");
});

test("the launcher takes no keys while suspended under Quick Look", () => {
  const launcher = Object.create(OsAppLauncher.prototype);
  let keys = 0;
  launcher.active = true;
  launcher.root = {};
  launcher.onKeyDown = () => { keys++; };
  launcher.focusInput = () => {};
  const added = [];
  const original = globalThis.window;
  globalThis.window = { addEventListener: (type, fn) => added.push([type, fn]), removeEventListener() {} };
  globalThis.document ||= { addEventListener() {}, removeEventListener() {}, hidden: false };
  try {
    launcher.registerActiveListeners();
    const onKey = added.find(([type]) => type === "keydown")[1];
    onKey({ key: "a" });
    launcher.suspend();
    onKey({ key: "a" });
    launcher.resume();
    onKey({ key: "a" });
    assert.equal(keys, 2);
  } finally {
    globalThis.window = original;
  }
});
