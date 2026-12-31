// The magnifier follows the text caret. First-party surfaces report the caret (client
// CaretFollow.js) only while the magnifier is on and follows focus; the server adds the window's
// place from the compositor and sends {center} in global layout coordinates to appmage-a11y.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import CaretFollow, { caretPoint, globalCaretPoint, viewForInstance } from "../src/server/desktop/CaretFollow.js";
import Accessibility, { followsCaret } from "../src/server/helpers/os-config/Accessibility.js";
import { createCaretSender, caretRect, isEditable, CaretFollow as ClientCaretFollow, installCaretFollow } from "../src/client/core/CaretFollow.js";

// ---- coordinate conversion (server) -------------------------------------------------------

const MAIL = { id: 7, toplevel: true, activated: true, minimized: false, output: "DP-2", title: "Inbox - Mail | mail-1 - AppMageOS - org.appmage.Mail", x: 2120, y: 140, width: 1000, height: 700 };
const OTHER = { ...MAIL, id: 8, activated: false, title: "Notes | notes-1 - AppMageOS - org.appmage.Notes", x: 0, y: 0 };
const TARGETS = [
  { output: "DP-1", current: true, layoutX: 0, layoutY: 0 },
  { output: "DP-2", current: true, layoutX: 1920, layoutY: 0 },
];

test("a caret report becomes the centre of its rectangle; malformed reports are dropped", () => {
  assert.deepEqual(caretPoint({ rect: { x: 100, y: 40, width: 2, height: 20 } }), { x: 101, y: 50 });
  assert.equal(caretPoint({ rect: { x: "1", y: 0, width: 1, height: 1 } }), null);
  assert.equal(caretPoint({ rect: { x: NaN, y: 0, width: 1, height: 1 } }), null);
  assert.equal(caretPoint({ rect: { x: 1e9, y: 0, width: 1, height: 1 } }), null);
  assert.equal(caretPoint({}), null);
});

test("an app window's caret is placed by the compositor's global view geometry", () => {
  assert.equal(viewForInstance(MAIL, "mail-1"), true);
  assert.equal(viewForInstance(MAIL, "mail"), false, "an instance id is matched whole, not as a prefix");
  const point = { x: 101, y: 50 };
  assert.deepEqual(globalCaretPoint({ point, windowInstanceId: "mail-1", viewport: { width: 1000, height: 700 }, views: [OTHER, MAIL] }), { x: 2221, y: 190 });
});

test("a native title bar above the page (the installer's GTK header bar) is added", () => {
  const point = { x: 10, y: 10 };
  assert.deepEqual(globalCaretPoint({ point, windowInstanceId: "mail-1", viewport: { width: 1000, height: 654 }, views: [MAIL] }), { x: 2130, y: 196 });
});

test("only the window with the keyboard moves the magnifier", () => {
  const point = { x: 10, y: 10 };
  assert.equal(globalCaretPoint({ point, windowInstanceId: "notes-1", views: [OTHER, MAIL] }), null, "a background window");
  assert.equal(globalCaretPoint({ point, windowInstanceId: "gone-1", views: [MAIL] }), null, "a window the compositor does not have");
  assert.equal(globalCaretPoint({ point, windowInstanceId: "mail-1", views: [{ ...MAIL, minimized: true }] }), null);
});

test("a point outside the window is kept inside it", () => {
  assert.deepEqual(globalCaretPoint({ point: { x: 5000, y: -40 }, windowInstanceId: "mail-1", viewport: { width: 1000, height: 700 }, views: [MAIL] }), { x: 3120, y: 140 });
});

test("a layer-shell surface is output-relative: the focused output's origin plus the overlay's panel insets", () => {
  const point = { x: 300, y: 20 };
  assert.deepEqual(globalCaretPoint({ point, views: [MAIL], targets: TARGETS }), { x: 2220, y: 20 });
  assert.deepEqual(globalCaretPoint({ point, views: [MAIL], targets: TARGETS, insets: { top: 48, left: 0 } }), { x: 2220, y: 68 });
  assert.deepEqual(globalCaretPoint({ point, views: [], targets: TARGETS }), { x: 300, y: 20 }, "no focused window: the current output");
  assert.equal(globalCaretPoint({ point, views: [], targets: [] }), null);
});

test("caret following is on only while the magnifier is on and follows focus", () => {
  assert.equal(followsCaret({ magnifier: true, magnifierFollow: "focus" }), true);
  assert.equal(followsCaret({ magnifier: true, magnifierFollow: "pointer" }), false);
  assert.equal(followsCaret({ magnifier: false, magnifierFollow: "focus" }), false);
  assert.equal(followsCaret({}), false);
});

// ---- the server side ----------------------------------------------------------------------

function serverFixture({ views = [MAIL], registration = { surface: "app:mail", windowInstanceId: "mail-1" }, now } = {}) {
  const io = new EventEmitter();
  io.sockets = { sockets: new Map() };
  io.emitted = [];
  io.emit = function (name, payload) { this.emitted.push({ name, payload }); return EventEmitter.prototype.emit.call(this, name, payload); };
  const calls = [];
  let listCalls = 0;
  const compositor = {
    async listViews() { listCalls += 1; return views; },
    getState: () => ({ targets: TARGETS }),
    async call(method, data) { calls.push({ method, data }); return { result: "ok" }; },
  };
  const socket = new EventEmitter();
  socket.id = "s1";
  socket.sent = [];
  socket.emit = function (name, payload) { this.sent.push({ name, payload }); return true; };
  const services = {
    UiControllerService: { clients: new Map([[socket.id, registration]]) },
    AppMageCompositorService: compositor,
    DesktopWindowService: { transientHostSocketId: null, transientViewportInsets: { top: 48 } },
  };
  const appServer = { io, getService: async (name) => services[name] };
  const follow = new CaretFollow(appServer, now ? { now } : {});
  return { io, socket, follow, calls, services, listCalls: () => listCalls };
}

const report = (socket, rect) => socket.listeners("a11y:caret")[0]({ rect, viewport: { width: 1000, height: 700 } });

test("nothing is sent while caret following is off; turning it on tells every surface", async () => {
  const { io, socket, follow, calls } = serverFixture();
  follow.attach();
  io.sockets.sockets.set(socket.id, socket);
  io.emit("connection", socket);
  socket.listeners("a11y:caret-follow:query")[0]();
  assert.deepEqual(socket.sent, [], "a surface asking while it is off gets no answer");
  assert.equal(report(socket, { x: 10, y: 10, width: 2, height: 20 }), null);
  assert.deepEqual(calls, []);
  follow.setActive(true);
  assert.deepEqual(io.emitted.at(-1), { name: "a11y:caret-follow", payload: { active: true } });
  socket.listeners("a11y:caret-follow:query")[0]();
  assert.deepEqual(socket.sent, [{ name: "a11y:caret-follow", payload: { active: true } }]);
  follow.setActive(false);
  assert.deepEqual(io.emitted.at(-1), { name: "a11y:caret-follow", payload: { active: false } });
});

test("a caret report reaches the plugin as {center} in global coordinates, once per new point", async () => {
  const { io, socket, follow, calls } = serverFixture();
  follow.attach();
  io.emit("connection", socket);
  follow.setActive(true);
  await report(socket, { x: 100, y: 40, width: 2, height: 20 });
  assert.deepEqual(calls, [{ method: "appmage-a11y/set", data: { center: { x: 2221, y: 190 } } }]);
  await report(socket, { x: 100, y: 40, width: 2, height: 20 });
  assert.equal(calls.length, 1, "the same point is not sent again");
});

test("a report after the surface got the keyboard back is sent even at the same point", async () => {
  // Live 2026-12-07: back in a field after another window had focus (the compositor centred that
  // window), the unchanged caret was dropped as already sent and the view stayed off the caret.
  const { io, socket, follow, calls } = serverFixture();
  follow.attach();
  io.emit("connection", socket);
  follow.setActive(true);
  await report(socket, { x: 100, y: 40, width: 2, height: 20 });
  await socket.listeners("a11y:caret")[0]({ rect: { x: 100, y: 40, width: 2, height: 20 }, viewport: { width: 1000, height: 700 }, refocus: true });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].data, { center: { x: 2221, y: 190 } });
});

test("reports arriving while one is in flight: only the latest is sent next", async () => {
  const { io, socket, follow, calls } = serverFixture();
  follow.attach();
  io.emit("connection", socket);
  follow.setActive(true);
  const first = report(socket, { x: 0, y: 0, width: 0, height: 0 });
  report(socket, { x: 10, y: 0, width: 0, height: 0 });
  report(socket, { x: 20, y: 0, width: 0, height: 0 });
  await first;
  assert.deepEqual(calls.map((c) => c.data.center.x), [2120, 2140]);
});

test("view geometry is read at most once per 300 ms of typing", async () => {
  let t = 1000;
  const { io, socket, follow, listCalls } = serverFixture({ now: () => t });
  follow.attach();
  io.emit("connection", socket);
  follow.setActive(true);
  await report(socket, { x: 1, y: 0, width: 0, height: 0 });
  t += 100;
  await report(socket, { x: 2, y: 0, width: 0, height: 0 });
  assert.equal(listCalls(), 1);
  t += 400;
  await report(socket, { x: 3, y: 0, width: 0, height: 0 });
  assert.equal(listCalls(), 2);
});

test("a surface the UI Controller does not know is ignored; the transient host gets its insets", async () => {
  const { io, socket, follow, calls, services } = serverFixture({ registration: { surface: "shell:system_overlay", windowInstanceId: null } });
  follow.attach();
  io.emit("connection", socket);
  follow.setActive(true);
  services.DesktopWindowService.transientHostSocketId = "s1";
  await report(socket, { x: 300, y: 20, width: 0, height: 0 });
  assert.deepEqual(calls.at(-1).data, { center: { x: 2220, y: 68 } });
  services.UiControllerService.clients.clear();
  await report(socket, { x: 400, y: 20, width: 0, height: 0 });
  assert.equal(calls.length, 1);
});

test("the Accessibility helper switches caret following with the settings", async () => {
  const emitted = [];
  const appServer = { io: { emit: (name, payload) => emitted.push({ name, payload }) }, getService: async () => ({ call: async () => ({ result: "ok" }) }) };
  const helper = new Accessibility({ appServer });
  const focus = { magnifier: true, magnifierZoom: 3, magnifierFollow: "focus" };
  await helper.onSettingsChanged(focus, { previous: {} });
  assert.equal(helper.caretFollow.active, true);
  await helper.onSettingsChanged({ ...focus, magnifierFollow: "pointer" }, { previous: focus });
  assert.equal(helper.caretFollow.active, false);
  assert.deepEqual(emitted.map((e) => e.payload.active), [true, false]);
});

// ---- the client side ----------------------------------------------------------------------

function fakeFrames() {
  const queue = new Map();
  let next = 1;
  return {
    requestAnimationFrame: (fn) => { const id = next++; queue.set(id, fn); return id; },
    cancelAnimationFrame: (id) => queue.delete(id),
    runFrame() { const fns = [...queue.values()]; queue.clear(); for (const fn of fns) fn(); },
    get queued() { return queue.size; },
  };
}

test("the sender measures once per animation frame and sends only when the caret moved", () => {
  const win = fakeFrames();
  let measured = 0;
  let rect = { x: 10.4, y: 20, width: 1, height: 18 };
  const sent = [];
  const sender = createCaretSender({ win, measure: () => { measured += 1; return rect; }, send: (r) => sent.push(r) });
  sender.schedule(); sender.schedule(); sender.schedule();
  assert.equal(win.queued, 1, "many events in one frame ask for one frame");
  win.runFrame();
  assert.equal(measured, 1);
  assert.deepEqual(sent, [{ x: 10, y: 20, width: 1, height: 18 }]);
  rect = { x: 10.2, y: 20, width: 1, height: 18 };
  sender.schedule(); win.runFrame();
  assert.equal(sent.length, 1, "the same rounded rectangle is not sent again");
  rect = { x: 18, y: 20, width: 1, height: 18 };
  sender.schedule(); win.runFrame();
  assert.equal(sent.length, 2);
  rect = null;
  sender.schedule(); win.runFrame();
  assert.equal(sent.length, 2, "no editable field focused: nothing is sent");
  sender.schedule(); sender.cancel(); win.runFrame();
  assert.equal(measured, 4, "a cancelled frame does not measure");
  rect = { x: 18, y: 20, width: 1, height: 18 };
  sender.reset(); sender.schedule(); win.runFrame();
  assert.equal(sent.length, 3, "after reset the current caret is sent again");
});

function fakeElement({ tagName = "DIV", type, contentEditable = false, rect = { left: 0, top: 0, width: 0, height: 0 }, selectionStart } = {}) {
  return {
    tagName, type, isContentEditable: contentEditable,
    getBoundingClientRect: () => ({ ...rect, x: rect.left, y: rect.top }),
    get selectionStart() { if (selectionStart === undefined) throw new Error("no selection"); return selectionStart; },
    get selectionEnd() { if (selectionStart === undefined) throw new Error("no selection"); return selectionStart; },
  };
}

function fakeWindow({ active, focused = true, selectionRect = null, vv = null } = {}) {
  const listeners = new Map();
  const doc = {
    activeElement: active,
    hasFocus: () => focused,
    getSelection: () => (selectionRect ? { rangeCount: 1, focusNode: { nodeType: 3, parentElement: active }, focusOffset: 0 } : { rangeCount: 0 }),
    createRange: () => ({ setStart() {}, collapse() {}, getClientRects: () => (selectionRect ? [selectionRect] : []), getBoundingClientRect: () => selectionRect }),
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener: (name) => listeners.delete(name),
  };
  return Object.assign(fakeFrames(), { document: doc, visualViewport: vv, innerWidth: 800, innerHeight: 600, listeners });
}

test("only text fields count as places with a caret", () => {
  assert.equal(isEditable(fakeElement({ tagName: "INPUT", type: "text" })), true);
  assert.equal(isEditable(fakeElement({ tagName: "INPUT", type: "checkbox" })), false);
  assert.equal(isEditable(fakeElement({ tagName: "TEXTAREA" })), true);
  assert.equal(isEditable(fakeElement({ tagName: "BUTTON" })), false);
  assert.equal(isEditable(fakeElement({ contentEditable: true })), true);
  assert.equal(isEditable(Object.assign(fakeElement({ tagName: "INPUT", type: "text" }), { readOnly: true })), false);
});

test("the caret rectangle: the selection's caret in editable content, scaled by pinch zoom; nothing without focus", () => {
  const editor = fakeElement({ contentEditable: true, rect: { left: 0, top: 0, width: 400, height: 300 } });
  const caret = { left: 120, top: 64, width: 1, height: 18 };
  assert.deepEqual(caretRect(fakeWindow({ active: editor, selectionRect: caret })), { x: 120, y: 64, width: 1, height: 18 });
  assert.deepEqual(caretRect(fakeWindow({ active: editor, selectionRect: caret, vv: { scale: 2, offsetLeft: 100, offsetTop: 50 } })), { x: 40, y: 28, width: 2, height: 36 });
  assert.equal(caretRect(fakeWindow({ active: editor, selectionRect: caret, focused: false })), null, "the page does not have the keyboard");
  assert.equal(caretRect(fakeWindow({ active: fakeElement({ tagName: "BUTTON", rect: { left: 1, top: 1, width: 9, height: 9 } }) })), null);
});

test("a field whose caret cannot be measured falls back to the field's rectangle", () => {
  const email = fakeElement({ tagName: "INPUT", type: "email", rect: { left: 30, top: 40, width: 200, height: 24 } });
  assert.deepEqual(caretRect(fakeWindow({ active: email })), { x: 30, y: 40, width: 200, height: 24 });
});

test("the page listens to the caret only while the server says to", () => {
  const win = fakeWindow({ active: fakeElement({ tagName: "INPUT", type: "email", rect: { left: 30, top: 40, width: 200, height: 24 } }) });
  const socket = new EventEmitter();
  socket.connected = true;
  socket.sent = [];
  const on = socket.on.bind(socket);
  socket.on = (name, fn) => on(name, fn);
  socket.emit = function (name, payload) { this.sent.push({ name, payload }); return true; };
  const follow = installCaretFollow({ socket }, win);
  assert.ok(follow instanceof ClientCaretFollow);
  assert.deepEqual(socket.sent, [{ name: "a11y:caret-follow:query", payload: undefined }], "it asks once on install");
  assert.equal(win.listeners.size, 0, "no DOM listener while off");
  socket.listeners("a11y:caret-follow")[0]({ active: true });
  assert.deepEqual([...win.listeners.keys()].sort(), ["focusin", "input", "scroll", "selectionchange"]);
  win.runFrame();
  assert.deepEqual(socket.sent.at(-1), { name: "a11y:caret", payload: { rect: { x: 30, y: 40, width: 200, height: 24 }, viewport: { width: 800, height: 600 } } });
  socket.listeners("a11y:caret-follow")[0]({ active: false });
  assert.equal(win.listeners.size, 0, "listeners removed when it turns off");
  assert.equal(win.queued, 0, "no frame left waiting");
  assert.equal(installCaretFollow({ socket }, win), follow, "installed once per page");
});

test("focus sends the caret again, marked refocus, even when it did not move", () => {
  const field = fakeElement({ tagName: "INPUT", type: "text", rect: { left: 30, top: 40, width: 200, height: 24 } });
  const win = fakeWindow({ active: field });
  const winListeners = new Map();
  win.addEventListener = (name, fn) => winListeners.set(name, fn);
  win.removeEventListener = (name) => winListeners.delete(name);
  const sent = [];
  const follow = new ClientCaretFollow(win, (payload) => sent.push(payload));
  follow.setActive(true);
  win.runFrame();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].refocus, undefined, "turning on is not a refocus");
  win.listeners.get("selectionchange")();
  win.runFrame();
  assert.equal(sent.length, 1, "an unchanged caret is not sent again");
  win.listeners.get("focusin")();
  win.runFrame();
  assert.equal(sent.length, 2, "back in the field: sent again");
  assert.equal(sent[1].refocus, true);
  assert.deepEqual(sent[1].rect, sent[0].rect);
  winListeners.get("focus")();
  win.runFrame();
  assert.equal(sent.length, 3, "the window getting the keyboard back: sent again");
  win.listeners.get("input")();
  win.runFrame();
  assert.equal(sent.length, 3, "typing without moving sends nothing");
  follow.setActive(false);
  assert.equal(winListeners.size, 0, "the window listener goes when it turns off");
});

test("every first-party surface installs it, through the UI Controller", async () => {
  const source = await readFile(new URL("../src/client/core/UiController.js", import.meta.url), "utf8");
  assert.match(source, /import \{ installCaretFollow \} from "\.\/CaretFollow\.js";/u);
  assert.match(source, /installCaretFollow\(appClient, win\);/u);
});
