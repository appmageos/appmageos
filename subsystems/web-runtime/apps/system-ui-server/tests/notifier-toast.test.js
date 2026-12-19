// 2026-12-09 showcase takes: the Assistant window showed a transparent, ever-growing stack of
// "Assistant reply ready: ..." toasts over its title and sidebar. Notifier.toast built Bootstrap
// toast markup and called `new bootstrap.Toast`, but no surface loads Bootstrap: the CSS never
// applied and the constructor threw after the toast was appended, so nothing ever hid it.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { restoreGlobalsAfter } from "./helpers/restore-globals.js";

restoreGlobalsAfter(["document", "window", "bootstrap"], after);

class El {
  constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.parentNode = null; this.attributes = {}; this.style = {}; this.listeners = {}; this._text = ""; this.className = ""; }
  get classList() {
    const el = this;
    return {
      contains: (c) => el.className.split(/\s+/).includes(c),
      add: (c) => { if (!el.classList.contains(c)) el.className = `${el.className} ${c}`.trim(); },
    };
  }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
  set innerHTML(v) { throw new Error("toast content must not be parsed as HTML"); }
  appendChild(c) { c.parentNode = this; this.children.push(c); return c; }
  remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this); this.parentNode = null; }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k] ?? null; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  click() { for (const fn of this.listeners.click || []) fn(); }
  querySelector(sel) {
    const cls = sel.replace(/^\./, "");
    for (const c of this.children) { if (c.classList.contains(cls)) return c; const hit = c.querySelector(sel); if (hit) return hit; }
    return null;
  }
}

function setup() {
  const head = new El("head");
  const body = new El("body");
  globalThis.document = { createElement: (t) => new El(t), head, body };
  globalThis.window = globalThis.window || {};
  delete globalThis.bootstrap; // as on every AppMageOS surface
}

async function notifier() {
  setup();
  const { Notifier } = await import("../src/client/core/Notifier.js");
  const n = new Notifier({ tx: { t: (k) => k } });
  await n.initialize();
  return n;
}

const toasts = (n) => n.container.children.filter((c) => c.classList.contains("toast"));

test("a toast shows without Bootstrap, with its text as text, and hides itself after its duration", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const n = await notifier();
  await n.toast("Hey <b>k</b>, done", { title: "Assistant", type: "info", duration: 4000 });
  assert.equal(toasts(n).length, 1);
  const el = toasts(n)[0];
  assert.ok(el.classList.contains("show"));
  assert.match(el.textContent, /Hey <b>k<\/b>, done/);
  t.mock.timers.tick(3999);
  assert.equal(toasts(n).length, 1);
  t.mock.timers.tick(1);
  assert.equal(toasts(n).length, 0, "auto-hidden");
});

test("the stack is capped: the oldest toast goes when another arrives", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const n = await notifier();
  for (let i = 1; i <= 7; i++) await n.toast(`reply ${i}`, { duration: 60000 });
  const shown = toasts(n).map((el) => el.querySelector(".toast-body").textContent);
  assert.equal(shown.length, n.constructor.MAX_TOASTS);
  assert.deepEqual(shown, ["reply 5", "reply 6", "reply 7"]);
});

test("the close button removes the toast", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const n = await notifier();
  await n.toast("closing", { duration: 60000 });
  toasts(n)[0].querySelector(".notifier-toast-close").click();
  assert.equal(toasts(n).length, 0);
});

test("the toast's own styles give it a surface and a logical (RTL-safe) corner", async () => {
  const src = await readFile(new URL("../src/client/core/Notifier.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /new bootstrap\.Toast\(/);
  const rule = src.match(/#notifier-container \.toast \{[^}]*\}/)?.[0] || "";
  assert.match(rule, /background: var\(--bs-body-bg\)/);
  assert.match(src, /insetInlineEnd: "1rem"/);
});
