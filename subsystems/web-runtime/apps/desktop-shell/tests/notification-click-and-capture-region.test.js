// Two owner-reported bugs (2026-12-08):
// - The Screenshot app's after-capture card showed but its buttons ignored real clicks: the panel
//   marked the ambient card as the open menu (then localStorage "activeOverlay", now overlayBus), so the overlay never
//   pushed the card's pointer rectangle to the compositor.
// - Clicking a notification did nothing useful: a toast only launched notif.appId (absent for D-Bus
//   notifications) and a card in the centre had no click at all. Both now open it as the freedesktop
//   spec says (NotificationRpc.open: default action, else the app at the right place).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { OsWindowManager, overlayBus } from "@appmage/app-sdk/hosting";
import * as regions from "../src/client/components/overlays/OverlayInteractionRegionManager.js";
const { registerOverlayRegion, releaseOverlayRegion } = regions;
import { OsSystemOverlay } from "../src/client/components/overlays/OsSystemOverlay.js";
import { OsNotificationCenter } from "../src/client/components/overlays/OsNotificationCenter.js";
import { TOAST_CARD_SELECTOR } from "../src/client/components/overlays/ToastRegionSync.js";

function withOpenMenu(name, run) {
  overlayBus().setOpenMenu(name);
  const calls = [];
  const original = OsWindowManager.configureWindow;
  OsWindowManager.configureWindow = (id, props) => calls.push([id, props]);
  return Promise.resolve(run(calls)).finally(() => { OsWindowManager.configureWindow = original; overlayBus().setOpenMenu(""); });
}

test("an ambient card named as the open menu still gets its pointer rectangle", () => withOpenMenu("capture_card", (calls) => {
  assert.equal(regions.menuOwnsRegion?.(), false);
  registerOverlayRegion("capture-card", { x: 1200, y: 40, width: 300, height: 260 });
  assert.deepEqual(calls.at(-1), ["system_overlay", { inputRegions: [{ x: 1200, y: 40, width: 300, height: 260 }] }]);
  releaseOverlayRegion("capture-card");
}));

test("a real menu still owns the full-screen region (no rectangle push under it)", () => withOpenMenu("launcher", (calls) => {
  assert.equal(regions.menuOwnsRegion?.() ?? true, true);
  registerOverlayRegion("capture-card", { x: 1, y: 1, width: 10, height: 10 });
  assert.deepEqual(calls, []);
  releaseOverlayRegion("capture-card");
}));

test("the panel does not take an ambient part for an open menu", async () => {
  const source = await readFile(new URL("../src/client/components/panel/OsDesktopPanel.js", import.meta.url), "utf8");
  assert.match(source, /if \(data\?\.lane === "passive" \|\| data\?\.lane === "ambient"\) return;/u);
});

test("the capture card stacks in the toast column and is synced like a toast", () => {
  assert.match(TOAST_CARD_SELECTOR, /\.os-capture-card-slot > \.os-capture-card/u);
  const overlay = Object.create(OsSystemOverlay.prototype);
  overlay.el = (tag, cls) => ({ tag, className: cls });
  const slot = overlay.captureCardSlot();
  assert.equal(slot.className, "os-capture-card-slot");
  assert.equal(overlay.captureCardSlot(), slot, "one slot");
});

test("the capture card asks for the keyboard on demand without taking the voice panel's", () => withOpenMenu("", (calls) => {
  const overlay = Object.create(OsSystemOverlay.prototype);
  overlay.setAmbientKeyboard("exclusive");
  overlay.setAmbientKeyboard("on-demand", "capture");
  assert.equal(overlay._ambientKeyboard, "exclusive", "the voice type box keeps it");
  overlay.setAmbientKeyboard("none");
  assert.equal(overlay._ambientKeyboard, "on-demand");
  overlay.setAmbientKeyboard("none", "capture");
  assert.equal(overlay._ambientKeyboard, "none");
  assert.deepEqual(calls.map(([, p]) => p.keyboardMode), ["exclusive", "exclusive", "on-demand", "none"]);
}));

/** A flat stand-in for a DOM element: innerHTML becomes nodes with attributes, enough for these cards. */
class FakeNode {
  constructor(attrs = {}) {
    this.attrs = attrs; this.listeners = {}; this.children = []; this.dataset = {}; this.textContent = "";
    for (const [k, v] of Object.entries(attrs)) if (k.startsWith("data-")) this.dataset[k.slice(5).replace(/-(\w)/gu, (_, c) => c.toUpperCase())] = v;
    this.classList = { set: new Set(String(attrs.class || "").split(/\s+/u).filter(Boolean)), add(c) { this.set.add(c); }, toggle() {}, contains(c) { return this.set.has(c); } };
  }
  set innerHTML(html) {
    this._html = String(html);
    this.children = [...this._html.matchAll(/<([a-z]+)([^>]*)>/gu)].map(([, tag, raw]) => Object.assign(new FakeNode(Object.fromEntries([...raw.matchAll(/([\w-]+)(?:="([^"]*)")?/gu)].map(m => [m[1], m[2] ?? ""]))), { tag }));
  }
  get innerHTML() { return this._html || ""; }
  matches(sel) {
    if (sel.startsWith(".")) return this.classList.contains(sel.slice(1));
    const attr = sel.match(/^\[([\w-]+)\]$/u);
    return attr ? attr[1] in this.attrs : this.tag === sel;
  }
  querySelector(sel) { return this.children.find(n => n.matches(sel)) || null; }
  querySelectorAll(sel) { return this.children.filter(n => n.matches(sel)); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  fire(type, target = this) { for (const fn of this.listeners[type] || []) fn({ type, target, currentTarget: this, stopPropagation() {}, preventDefault() {} }); }
  closest() { return null; }
  appendChild(node) { this.children.push(node); }
}

test("clicking a toast opens the notification; its default action is not a button", () => {
  const overlay = Object.create(OsSystemOverlay.prototype);
  const rpcs = [];
  const host = new FakeNode();
  Object.assign(overlay, { notificationToastHost: host, el: () => new FakeNode({ class: "os-notification-toast" }), t: s => s,
    log: { warn() {} }, rpc: (method, params) => { rpcs.push([method, params]); return Promise.resolve({ success: true }); },
    _deferOverlay() {}, _animateOverlay() {} });
  overlay.showNotificationToast({ id: "dbus-7", title: "Build done", text: "All green", appName: "notify-send", focus: {},
    actions: [{ id: "default", label: "Open" }, { id: "rerun", label: "Run again" }] });
  const toast = host.children[0];
  const buttons = toast.querySelectorAll("[data-notification-action]");
  assert.equal(buttons.length, 1, "only the real action is a button");
  assert.equal(buttons[0].textContent, "Run again");
  toast.fire("click");
  assert.deepEqual(rpcs, [["NotificationRpc.open", { id: "dbus-7" }]]);
  buttons[0].fire("click");
  assert.deepEqual(rpcs.at(-1), ["NotificationRpc.invokeAction", { id: "dbus-7", actionId: "rerun" }]);
});

test("clicking a card in the notification centre opens it and closes the centre", async () => {
  const cards = new FakeNode();
  const root = { querySelector: sel => (sel === ".notif-cards-container" ? cards : null) };
  const nc = Object.create(OsNotificationCenter.prototype);
  const rpcs = [];
  let closed = 0;
  const prevDoc = globalThis.document;
  globalThis.document = { documentElement: { dataset: {} } };
  try {
    Object.assign(nc, { root, releaseCommandBindings() {}, t: s => s, escapeHtml: s => String(s), groupByAppSetting: "off", config: {},
      requestClose: () => { closed += 1; }, log: { warn() {} },
      rpc: async (method, params) => { rpcs.push([method, params]); return method === "NotificationRpc.list" ? [] : { success: true }; } });
    nc.notifications = [{ id: "mail-1", title: "Anna", text: "Lunch?", appName: "Mail", actions: [{ id: "default", label: "Open" }] }];
    nc.updateNotificationCards(root);
    assert.doesNotMatch(cards.innerHTML, /data-notification-action="default"/u, "the default action is the click, not a button");
    const card = cards.querySelector(".notif-card");
    assert.ok(card, "a card");
    card.fire("click");
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(rpcs[0], ["NotificationRpc.open", { id: "mail-1" }]);
    assert.equal(closed, 1);
  } finally { globalThis.document = prevDoc; }
});

test("withdrawal and silent replacement disable only the matching toast", () => {
  const overlay = Object.create(OsSystemOverlay.prototype);
  const host = new FakeNode();
  const callbacks = [];
  Object.assign(overlay, { notificationToastHost: host, el: () => new FakeNode(), _animateOverlay() {},
    _deferOverlay(fn, ms) { if (ms > 250) callbacks.push(fn); } });
  const show = (id, toast = true) => overlay.showNotificationToast({ id, title: "Test", focus: {}, toast });
  show("dbus-7");
  show("dbus-8");
  show("dbus-7");
  assert.ok(host.children[0].inert);
  callbacks[0]();
  overlay.dismissNotificationToast("dbus-7");
  assert.ok(host.children[2].inert);
  assert.ok(!host.children[1].inert);
  show("dbus-8", false);
  assert.ok(host.children[1].inert);
  assert.equal(host.children.length, 3);
  assert.equal(overlay._notificationToasts.size, 0);
});
