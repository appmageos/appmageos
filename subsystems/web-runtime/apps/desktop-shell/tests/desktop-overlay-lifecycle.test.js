import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { OsSystemOverlay } from "../src/client/components/overlays/OsSystemOverlay.js";
import { OsQuickSettings } from "../src/client/components/overlays/OsQuickSettings.js";
import { AgentAvatarLayer } from "../src/client/components/avatar/AgentAvatarLayer.js";
import { OsNotificationCenter } from "../src/client/components/overlays/OsNotificationCenter.js";
import { OsCalendarPanel } from "../src/client/components/overlays/OsCalendarPanel.js";

test("replacing the overlay retires its independent cached child scopes", async () => {
  const root = new OsSystemOverlay({});
  const child = new OsQuickSettings({}); child.initializeCapabilities();
  root.instances = { quick: child };
  try {
    await root.destroy();
    assert.equal(child._componentDisposed, true);
    assert.equal(child.applicationContract.destroyed, true);
    assert.throws(() => child.readAudio({}), { code: "CONTRACT_CLOSED" });
  } finally { child.destroy(); }
});

test("avatar disposal while settings are pending never reattaches listeners or enables a renderer", async () => {
  const prior = globalThis.window;
  const listeners = new Set(), socket = new EventEmitter();
  globalThis.window = { addEventListener: name => listeners.add(name), removeEventListener: name => listeners.delete(name) };
  let finish, reads = 0;
  const layer = new AgentAvatarLayer({ mountRoot: {}, socket, rpc: async () => {
    reads++; if (reads === 1) return new Promise(resolve => { finish = resolve; }); return {};
  } });
  layer._mountDom = () => assert.fail("Retired avatar must not mount");
  try {
    const pending = layer.init(); layer.dispose(); finish({ avatar: { enabled: false } }); await pending;
    assert.equal(listeners.size, 0); assert.equal(socket.eventNames().length, 0);
    assert.equal(reads, 1, "Stop querying after retirement");
  } finally { layer.dispose(); socket.removeAllListeners(); globalThis.window = prior; }
});

test("overlay disposal removes only owned DOM/socket callbacks, frames, timers, observer and avatar", async () => {
  const root = new OsSystemOverlay({}), events = new EventTarget(), socket = new EventEmitter(); socket.io = new EventEmitter();
  const prior = { request: globalThis.requestAnimationFrame, cancel: globalThis.cancelAnimationFrame };
  const frames = new Map(); let next = 0, calls = 0, disconnected = 0, avatarClosed = 0, removed = 0, foreign = 0;
  globalThis.requestAnimationFrame = callback => { frames.set(++next, callback); return next; };
  globalThis.cancelAnimationFrame = id => frames.delete(id);
  root._listenOverlay(events, "owned", () => calls++);
  events.addEventListener("foreign", () => foreign++);
  root._overlaySocket = socket;
  root._registerTransientHost = () => calls++;
  socket.on("connect", root._registerTransientHost); socket.io.on("reconnect", root._registerTransientHost);
  socket.on("connect", () => foreign++);
  root._toastRegionObserver = { disconnect() { disconnected++; } };
  root.avatarLayer = { dispose() { avatarClosed++; } };
  root._root = { remove() { removed++; } };
  const heartbeat = root._transientHostHeartbeat = setInterval(() => calls++, 10000);
  root._deferOverlay(() => calls++, 5); root._animateOverlay(() => calls++);
  root._toastRegionFrame = requestAnimationFrame(() => calls++);
  try {
    const disposing = root.destroy(); assert.equal(root.destroy(), disposing); await disposing;
    await new Promise(resolve => setTimeout(resolve, 15));
    events.dispatchEvent(new Event("owned")); events.dispatchEvent(new Event("foreign")); socket.emit("connect"); socket.io.emit("reconnect");
    assert.equal(calls, 0); assert.equal(foreign, 2);
    assert.equal(socket.listenerCount("connect"), 1); assert.equal(socket.io.listenerCount("reconnect"), 0);
    assert.equal(frames.size, 0); assert.equal(root._overlayTimers.size, 0); assert.equal(root._overlayFrames.size, 0);
    assert.equal(disconnected, 1); assert.equal(avatarClosed, 1); assert.equal(removed, 1);
  } finally { clearInterval(heartbeat); globalThis.requestAnimationFrame = prior.request; globalThis.cancelAnimationFrame = prior.cancel; }
});

test("completed avatar initialization removes all owned listeners while preserving another listener", async () => {
  const prior = globalThis.window, callbacks = new Map(), socket = new EventEmitter();
  const foreign = () => {};
  globalThis.window = {
    addEventListener(name, fn) { if (!callbacks.has(name)) callbacks.set(name, new Set()); callbacks.get(name).add(fn); },
    removeEventListener(name, fn) { callbacks.get(name)?.delete(fn); }
  };
  window.addEventListener("ai-avatar-set-theme", foreign);
  const layer = new AgentAvatarLayer({ mountRoot: {}, socket, rpc: async () => ({ avatar: { enabled: false } }) });
  try {
    await layer.init(); assert.ok(socket.eventNames().length >= 4, "voice, layout and turn listeners attached");
    layer.dispose(); layer.dispose();
    assert.equal(socket.eventNames().length, 0);
    assert.equal([...callbacks.values()].reduce((count, set) => count + set.size, 0), 1);
    assert.equal(callbacks.get("ai-avatar-set-theme").has(foreign), true);
  } finally { layer.dispose(); globalThis.window = prior; }
});

test("late avatar enable cannot announce readiness, bind interaction or revive a retired renderer", async () => {
  const prior = globalThis.window; let finish, ready = 0, disabled = 0;
  globalThis.window = { dispatchEvent() { ready++; } };
  const layer = new AgentAvatarLayer({ mountRoot: {}, rpc: async () => ({}) });
  layer._mountDom = () => ({ canvas: {}, layer: { style: {} } });
  layer.controller = { enable: () => new Promise(resolve => { finish = resolve; }), disable() { disabled++; } };
  layer._bindPointerInteraction = () => assert.fail("Retired pointer interaction");
  layer._playPopIn = () => assert.fail("Retired animation");
  try {
    const pending = layer._applyEnabled(true); layer.dispose(); finish(true); await pending;
    assert.equal(ready, 0); assert.equal(disabled, 2); assert.equal(layer.controller, null);
  } finally { layer.dispose(); globalThis.window = prior; }
});

test("retiring Quick Settings closes its media channel/listener and ignores late state delivery", async () => {
  const previous = globalThis.BroadcastChannel, socket = new EventEmitter(); let closed = 0, rendered = 0, finish;
  globalThis.BroadcastChannel = class { postMessage() {} close() { closed++; } };
  const owner = new OsQuickSettings({ appClient: { socket } });
  owner.rpc = () => new Promise(resolve => { finish = resolve; });
  owner._updateMediaWidget = () => rendered++;
  const foreign = () => {}; socket.on("media-state-changed", foreign);
  try {
    owner._initMediaPlaybackSync();
    const listener = socket.listeners("media-state-changed").find(item => item !== foreign), message = owner.mediaChannel.onmessage;
    owner.destroy();
    finish({ status: "playing", track: { title: "owned" } }); await new Promise(resolve => setImmediate(resolve));
    listener({ status: "playing" }); message({ data: { type: "state", status: "playing" } });
    assert.equal(rendered, 0); assert.equal(closed, 1);
    assert.deepEqual(socket.listeners("media-state-changed"), [foreign]);
  } finally { owner.destroy(); globalThis.BroadcastChannel = previous; }
});

test("Notification renderer owns its actual Calendar child initialization and retirement", async () => {
  const previous = { storage: globalThis.localStorage, render: OsCalendarPanel.prototype.render };
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  const socket = new EventEmitter(), owner = new OsNotificationCenter({ appClient: { socket } });
  // Keep Calendar's real constructor/initialize/destroy and production parent
  // composition; this test isolates lifecycle rather than mocking locale DOM.
  OsCalendarPanel.prototype.render = async function () { return { remove() {} }; };
  const calendarHost = { appendChild() {} };
  const root = { addEventListener() {}, querySelector: selector => selector === "#calendar-panel-host" ? calendarHost : null };
  owner.el = () => root; owner.applyStyles = () => {}; owner.t = key => key;
  owner.rpc = async method => method === "NotificationRpc.list" ? [] : { enabled: false };
  try {
    await owner.render(); assert.equal(socket.listenerCount("SETTINGS_CHANGED"), 1);
    const child = owner.calendarPanel;
    owner.destroy();
    assert.equal(child._componentDisposed, true);
    assert.equal(socket.listenerCount("SETTINGS_CHANGED"), 0);
  } finally { owner.calendarPanel?.destroy(); OsCalendarPanel.prototype.render = previous.render; globalThis.localStorage = previous.storage; }
});
