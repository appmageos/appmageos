// STUDIO-capture: an extension widget whose card was built before the desktop was in the page stayed an empty
// frame (a test laptop's "Countdown Test", 2026-12-09): the mount gave up on a card that was not attached yet.
import test from "node:test";
import assert from "node:assert/strict";
import { createCanvasFixture } from "./helpers/desktop-canvas-fixture.js";

function fakeDom() {
  const make = tag => {
    const el = { tagName: tag, dataset: {}, style: {}, attributes: {}, children: [], className: "", classList: { add() {} },
      setAttribute(k, v) { this.attributes[k] = v; }, addEventListener(type, fn) { if (type === "load") queueMicrotask(fn); },
      replaceChildren(...nodes) { this.children = nodes; }, get childElementCount() { return this.children.length; }, textContent: "" };
    return el;
  };
  globalThis.document = { createElement: make, documentElement: { dataset: {}, classList: { contains: () => false } } };
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => "" });
  globalThis.CSS = { escape: s => s };
}

function card(id, { connected = false } = {}) {
  const body = { children: [], classList: { add() {} }, isConnected: connected, textContent: "", replaceChildren(...n) { this.children = n; }, get childElementCount() { return this.children.length; }, get firstChild() { return this.children[0] ?? null; } };
  return { dataset: { widgetId: id }, isConnected: connected, body, querySelector: sel => (sel === ".widget-body" ? body : null) };
}

function canvas(cards) {
  const owner = createCanvasFixture();
  owner.rpc = async method => (method === "UserExtensionRpc.read" ? { extension: { id: "countdown-test" }, url: "/api/extensions/frame?id=countdown-test" } : null);
  owner.element = { querySelector: sel => cards.find(c => sel.includes(`"${c.dataset.widgetId}"`)) ?? null };
  owner.extensionData = () => ({ attach() {} });
  owner.widgetTitle = () => "Countdown Test";
  owner.t = s => s;
  return owner;
}

test("a widget card not yet in the page still gets its extension frame", async () => {
  fakeDom();
  const c = card("w1", { connected: false });
  const owner = canvas([c]);
  await owner.mountExtensionWidget({ id: "w1", type: "ext:countdown-test" }, c);
  assert.equal(c.body.children.length, 1, "the frame was put in the card");
  assert.equal(c.body.children[0].tagName, "iframe");
});

test("a card replaced by a re-render while the extension was read is left alone", async () => {
  fakeDom();
  const old = card("w1"), fresh = card("w1", { connected: true });
  const owner = canvas([fresh]);
  await owner.mountExtensionWidget({ id: "w1", type: "ext:countdown-test" }, old);
  assert.equal(old.body.children.length, 0);
});

test("empty extension cards are mounted again once the extensions are loaded", async () => {
  fakeDom();
  const empty = card("w1", { connected: true }), filled = card("w2", { connected: true });
  filled.body.children = [{}];
  const owner = canvas([empty, filled]);
  owner.layout = { widgets: [{ id: "w1", type: "ext:countdown-test" }, { id: "w2", type: "ext:countdown-test" }, { id: "w3", type: "clock" }] };
  owner.extensionWidgets = { "ext:countdown-test": {} };
  const mounted = [];
  owner.mountExtensionWidget = async (widget) => { mounted.push(widget.id); };
  owner.remountEmptyExtensionWidgets();
  await Promise.resolve();
  assert.deepEqual(mounted, ["w1"]);
});
