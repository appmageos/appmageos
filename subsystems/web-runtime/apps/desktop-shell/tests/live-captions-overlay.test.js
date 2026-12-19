// Live captions on screen. Hidden while captions are off; while on, a badge says they
// are listening and to what, and the last two lines of what was said show near the bottom.
import test from "node:test";
import assert from "node:assert/strict";

class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase(); this.children = []; this.parent = null; this.dataset = {}; this.attrs = {};
    this.hidden = false; this._text = ""; this.className = "";
  }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(" "); }
  appendChild(c) { c.parent = this; this.children.push(c); return c; }
  replaceChildren(...cs) { this.children = []; this._text = ""; cs.forEach((c) => this.appendChild(c)); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
}
globalThis.window = globalThis.window || globalThis;
globalThis.document = { createElement: (tag) => new El(tag) };
window.Logger = class { warn() {} info() {} debug() {} };

const { LiveCaptionsOverlay, captionView, badgeText } = await import("../src/client/components/overlays/LiveCaptionsOverlay.js");

async function overlay(initial = { enabled: false, listening: false, source: "system", lines: [], partial: "" }) {
  const handlers = {};
  const root = new El("div");
  const view = new LiveCaptionsOverlay({ mountRoot: root, socket: { on: (e, h) => (handlers[e] = h), off: (e) => delete handlers[e] }, rpc: async () => initial, t: (k) => k });
  await new Promise((r) => setImmediate(r));
  return { view, root, emit: (e, p) => handlers[e](p), handlers };
}

test("nothing is drawn while captions are off", async () => {
  const { view } = await overlay();
  assert.equal(view.layer.hidden, true);
  assert.equal(view.box.children.length, 0);
});

test("on: the badge says captions are listening and to what, and the words show", async () => {
  const { view, emit } = await overlay({ enabled: true, listening: true, source: "system", lines: [], partial: "" });
  assert.equal(view.layer.hidden, false);
  assert.equal(view.layer.dataset.listening, "true");
  assert.match(view.box.textContent, /Live captions · listening to this computer's sound/u);
  emit("live-captions:text", { lines: ["first line", "second line", "third line"], partial: "and now" });
  const text = view.box.children.slice(1).map((c) => c.textContent);
  assert.deepEqual(text, ["third line", "and now"], "the last two lines, the spoken one last");
  assert.equal(view.box.attrs["aria-live"], "polite", "a screen reader hears them too");
  view.dispose();
});

test("turning captions off in Settings clears the screen at once", async () => {
  const { view, emit } = await overlay({ enabled: true, listening: true, source: "microphone", lines: ["x"], partial: "" });
  assert.match(view.box.textContent, /the microphone/u);
  emit("SETTINGS_CHANGED", { name: "accessibility", settings: { liveCaptions: false } });
  assert.equal(view.layer.hidden, true);
  view.dispose();
});

test("an error says captions can't listen", () => {
  assert.equal(badgeText({ error: "no account" }), "Captions can't listen right now");
  assert.equal(badgeText({ listening: false, source: "system" }), "Live captions · starting");
  assert.deepEqual(captionView({ lines: ["a", "b", "c"], partial: "" }), [{ text: "b", partial: false }, { text: "c", partial: false }]);
});
