// One surface stacked above another in the system overlay. Quick Look opened from the
// launcher's file results must not close the launcher; Escape ends only Quick Look and the launcher
// comes back as it was, with focus where it was.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as overlayModule from "../src/client/components/overlays/OsSystemOverlay.js";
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

const question = { requestId: "D", generation: 4, component: "dialog", lane: "modal", behavior: { keyboard: "exclusive" } };

for (const over of [
  { ...launcherRequest, requestId: "O", generation: 5 },
  { requestId: "O", generation: 5, component: "context_menu", lane: "interactive", behavior: { keyboard: "exclusive" }, props: {} },
]) {
  test(`a question covered by the ${over.component} comes back unanswered when that closes`, async () => {
    const { overlay, log, closes } = overlayWithLauncher();
    for (const key of ["dialog", "context_menu"]) { overlay.instances[key] = instance(key, log); overlay.containers[key] = container(); }
    await overlay._showTransientSurface(question, null);
    await overlay._showTransientSurface(over, null);
    assert.equal(overlay.activeOverlay, over.component);
    assert.equal(overlay.containers.dialog.style.display, "none", "only one of them is on the screen");
    assert.ok(!overlay.containers.dialog.classList.contains("active"), "the active class would show it anyway");
    assert.ok(!log.includes("dialog.deactivate"), "what was typed stays");
    await Promise.all([overlay.closeActiveSurface(), overlay.closeActiveSurface()]); // an outside click and the surface's own close
    assert.deepEqual(closes, ["O"], "nobody answered the question");
    assert.equal(overlay.activeOverlay, "dialog");
    assert.equal(overlay.activeTransient.requestId, "D");
    assert.notEqual(overlay.containers.dialog.style.display, "none", "the question is on the screen again");
    assert.ok(overlay.containers.dialog.classList.contains("active"));
  });
}

const menu = { requestId: "O", generation: 5, component: "context_menu", lane: "interactive", behavior: { keyboard: "exclusive" }, props: {} };
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

/** A question covered by a menu that has just closed, on a page whose key listeners the test can call. */
async function returnedQuestion(t, over = menu) {
  const listeners = [], before = globalThis.document, focused = [];
  const button = { isConnected: true, focus: () => focused.push("answer") };
  globalThis.document = {
    body: {}, activeElement: button, hidden: false,
    addEventListener: (type, fn) => listeners.push([type, fn]),
    removeEventListener: (type, fn) => { const at = listeners.findIndex(([name, own]) => name === type && own === fn); if (at >= 0) listeners.splice(at, 1); },
  };
  t.after(() => { overlay._stack.settle(); globalThis.document = before; });
  const { overlay, log, closes } = overlayWithLauncher();
  for (const key of ["dialog", "context_menu"]) { overlay.instances[key] = instance(key, log); overlay.containers[key] = container(); }
  await overlay._showTransientSurface(question, null);
  await overlay._showTransientSurface(over, null);
  await overlay.closeActiveSurface();
  const key = (type, repeat = false) => { const event = { type, key: "Enter", repeat, stopped: false, preventDefault() { this.stopped = true; }, stopImmediatePropagation() {} }; for (const [name, fn] of [...listeners]) if (name === type) fn(event); return event.stopped; };
  return { overlay, log, closes, focused, key, listeners };
}

test("a question that has just come back can't be answered by the second half of the double click", async (t) => {
  const { overlay, closes, focused } = await returnedQuestion(t);
  assert.equal(overlay.activeOverlay, "dialog");
  assert.equal(overlay.containers.dialog.inert, true, "its buttons take no click yet");
  assert.deepEqual(focused, [], "and no key");
  await pause(200);
  await overlay.closeActiveSurface(); // the second click, outside the card
  assert.deepEqual(closes, ["O"]);
  assert.equal(overlay.containers.dialog.inert, true);
  await pause(260);
  assert.equal(overlay.containers.dialog.inert, false, "then it can be answered");
  assert.deepEqual(focused, ["answer"], "with the focus where it was");
});

test("Enter held since before never answers the question; a new press does", async (t) => {
  const { key, listeners } = await returnedQuestion(t);
  assert.equal(key("keydown", true), true, "a repeat is dropped");
  await pause(450);
  assert.equal(key("keydown", true), true, "also when the question can be answered again");
  key("keyup");
  assert.equal(key("keydown"), false);
  assert.equal(key("keydown", true), false, "holding a key pressed since then works as always");
  assert.deepEqual(listeners, []);
});

test("a question the server ends right after its return is closed", async (t) => {
  const { overlay, closes } = await returnedQuestion(t);
  await overlay.endedByServer({ requestId: "D", generation: 4 });
  assert.equal(overlay.activeOverlay, null);
  assert.equal(overlay.containers.dialog.style.display, "none");
  assert.equal(overlay.containers.dialog.inert, false, "the next question in the same place can be answered");
  assert.deepEqual(closes, ["O", "D"]);
});

test("a question covered a second time at once keeps its focus, and the server can still end it there", async (t) => {
  const { overlay, focused } = await returnedQuestion(t);
  globalThis.document.activeElement = globalThis.document.body;
  await overlay._showTransientSurface({ ...menu, requestId: "P", generation: 6 }, null);
  await overlay.closeActiveSurface();
  assert.equal(overlay.activeOverlay, "dialog");
  await pause(450);
  assert.deepEqual(focused, ["answer"]);
  await overlay._showTransientSurface({ ...menu, requestId: "R", generation: 7 }, null);
  await overlay.endedByServer({ requestId: "D", generation: 4 });
  assert.equal(overlay.activeOverlay, null);
});

test("the passphrase window doesn't step aside: a menu opened over it closes it", async () => {
  const { overlay, log } = overlayWithLauncher();
  for (const key of ["keyring_prompt", "context_menu"]) { overlay.instances[key] = instance(key, log); overlay.containers[key] = container(); }
  await overlay._showTransientSurface({ ...question, component: "keyring_prompt" }, null);
  await overlay._showTransientSurface(menu, null);
  assert.equal(overlay._stack.active, false);
  assert.ok(log.includes("keyring_prompt.deactivate"));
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

test("the file window's dimmed area is not cut to a part of the screen", () => {
  const rules = [...OsSystemOverlay.styles.matchAll(/([^{}]+)\{([^{}]*max-width: min\(90vw[^{}]*)\}/gu)].map(([, selector]) => selector);
  assert.equal(rules.length, 1);
  assert.doesNotMatch(rules[0], /container-resource-picker > \*/u, "the picker (.orp) fills the screen and sizes its own card");
});

test("a press inside Quick Look's card is Quick Look's own; its backdrop is outside", () => {
  const source = readFileSync(new URL("../../files/src/client/components/QuickLook.js", import.meta.url), "utf8");
  assert.match(source, /oql-card/u, "Quick Look still calls its card this");
  const cards = String(overlayModule.OVERLAY_CARDS).split(",").map((part) => part.trim());
  assert.ok(cards.includes(".oql-card"), "a press on the card does not close it");
  assert.ok(!cards.includes(".oql-backdrop"), "a press beside it does");
});
