// The after-capture card: it sits in the overlay's toast column, its close button and
// Escape dismiss it, and once the pointer has been on it, it stays until it is dismissed.
import test from "node:test";
import assert from "node:assert/strict";
import { CaptureCard } from "../src/client/components/CaptureCard.js";

/** Just enough DOM for the card: innerHTML becomes a flat list of nodes with classes and attributes. */
class FakeNode {
  constructor(tag = "div", attrs = {}) {
    this.tagName = tag.toUpperCase();
    this.attrs = attrs;
    this.listeners = {};
    this.children = [];
    this.dataset = {};
    for (const [key, value] of Object.entries(attrs)) if (key.startsWith("data-")) this.dataset[key.slice(5).replace(/-(\w)/gu, (_, c) => c.toUpperCase())] = value;
    this.classList = { set: new Set(String(attrs.class || "").split(/\s+/u).filter(Boolean)), add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); }, contains(c) { return this.set.has(c); } };
    this.isConnected = true;
    this.style = {};
    this.tabIndex = 0;
  }
  set innerHTML(html) {
    for (const child of this.children) child.isConnected = false;
    this.children = [...String(html).matchAll(/<([a-z]+)([^>]*)>/gu)].map(([, tag, raw]) => new FakeNode(tag, Object.fromEntries([...raw.matchAll(/([\w-]+)="([^"]*)"/gu)].map(m => [m[1], m[2]]))));
    this._html = String(html);
  }
  get innerHTML() { return this._html || ""; }
  matches(selector) {
    if (selector.startsWith(".")) return this.classList.contains(selector.slice(1));
    const attr = selector.match(/^\[([\w-]+)(?:=([\w-]+))?\]$/u);
    if (attr) return attr[1] in this.attrs && (attr[2] === undefined || this.attrs[attr[1]] === attr[2]);
    const tagClass = selector.match(/^([a-z]+)\.([\w-]+)$/u);
    return Boolean(tagClass) && this.tagName === tagClass[1].toUpperCase() && this.classList.contains(tagClass[2]);
  }
  querySelector(selector) { return this.children.find(node => node.matches(selector)) || null; }
  querySelectorAll(selector) { return this.children.filter(node => node.matches(selector)); }
  contains(node) { return node === this || this.children.includes(node); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  fire(type, event = {}) { for (const fn of this.listeners[type] || []) fn({ type, target: this, preventDefault() {}, stopPropagation() {}, ...event }); }
  // Laid out at (10, 20) 300x200, measured mid entry motion: translateY(12px) scale(.97).
  getBoundingClientRect() { return { left: 14.5, top: 35, width: 291, height: 194 }; }
  get offsetWidth() { return 300; }
  get offsetHeight() { return 200; }
  get offsetLeft() { return 10; }
  get offsetTop() { return 20; }
  get offsetParent() { return null; }
}

function withDom(run) {
  const saved = { requestAnimationFrame: globalThis.requestAnimationFrame, document: globalThis.document };
  globalThis.requestAnimationFrame = fn => { fn(); return 1; };
  globalThis.document = { createElement: tag => new FakeNode(tag), head: { appendChild() {} }, getElementById: () => null, documentElement: { dataset: {} } };
  return Promise.resolve(run()).finally(() => Object.assign(globalThis, saved));
}

function card(config = {}) {
  const calls = { regions: [], keyboard: [], closed: [] };
  const component = Object.create(CaptureCard.prototype);
  Object.assign(component, {
    request: null, timers: new Set(), hover: false, pinned: false, busy: false,
    toastSlot: config.slot === false ? null : new FakeNode("div", { class: "os-capture-card-slot" }),
    element: new FakeNode("div", { class: "os-capture-card-host" }),
    content: new FakeNode("div", { class: "os-capture-card-content" }),
    setRegion: rect => calls.regions.push(rect),
    setKeyboard: mode => calls.keyboard.push(mode),
    requestClose: target => calls.closed.push(target),
    readViewportGeometry: () => ({ insets: {} }),
    t: s => s,
    log: { info() {}, warn() {} },
  });
  return { component, calls };
}

const shot = { requestId: "r1", generation: 1, props: { kind: "screenshot", path: "/home/u/Pictures/Screenshots/a.png" } };

test("the thumbnail goes into the toast column, so it stacks with the notification toasts", () => withDom(() => {
  const { component, calls } = card();
  component.activate(shot);
  const thumb = component.toastSlot.querySelector(".cc-thumb");
  assert.ok(thumb, "in the toast slot");
  assert.equal(component.content.querySelector(".cc-thumb"), null, "not floating on its own");
  // The toast region sync registers its rectangle; the card does not claim a second one.
  assert.deepEqual(calls.regions.filter(Boolean), []);
  component.clearTimers();
}));

test("once the pointer has been on it, the card stays until it is dismissed", () => withDom(() => {
  const { component, calls } = card();
  component.activate(shot);
  assert.ok(component.stayTimer, "auto-hide armed while nobody touched it");
  const thumb = component.toastSlot.querySelector(".cc-thumb");
  thumb.fire("pointerenter");
  assert.equal(component.stayTimer, null, "hover cancels the auto-hide");
  thumb.fire("pointerleave");
  assert.equal(component.stayTimer, null, "leaving does not bring it back: it waits to be dismissed");
  component.scheduleStay();
  assert.equal(component.stayTimer, null, "an action finishing does not re-arm it either");
  assert.deepEqual(calls.closed, []);
}));

test("the close button and Escape dismiss it; a click gives it the keyboard on demand", () => withDom(() => {
  const { component, calls } = card();
  component.activate(shot);
  const host = component.toastSlot;
  const close = host.querySelector("[data-action=close]");
  assert.ok(close, "a close button");
  assert.match(host.innerHTML, /class="cc-close"[^>]*title="Close"/u, "labelled, always shown");
  close.fire("click");
  assert.deepEqual(calls.closed, [{ requestId: "r1", generation: 1 }]);
  const thumb = host.querySelector(".cc-thumb");
  thumb.fire("pointerdown");
  assert.deepEqual(calls.keyboard, ["on-demand"]);
  thumb.fire("keydown", { key: "Escape" });
  assert.equal(calls.closed.length, 2, "Escape closes it");
  component.deactivate();
  assert.equal(calls.keyboard.at(-1), "none", "the keyboard goes back when it closes");
  assert.equal(host.children.length, 0, "and the toast column is empty again");
}));

test("floating on its own (no toast column) it registers its untransformed box", () => withDom(() => {
  const { component, calls } = card({ slot: false });
  component.activate(shot);
  assert.deepEqual(calls.regions.filter(Boolean).at(-1), { x: 10, y: 20, width: 300, height: 200 });
  component.clearTimers();
}));
