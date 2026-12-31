// The print helper of every app window: a text page is loaded before anyone can wait for it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { OsAppShellBase } from "../src/client/components/app-shell/OsAppShellBase.js";

async function printed(readyState, act = () => {}) {
  const before = [globalThis.document, globalThis.window], timer = globalThis.setTimeout, view = new EventTarget(), times = [], waits = [];
  Object.assign(view, { focus() {}, print: () => times.push("print") });
  const iframe = { style: {}, contentWindow: view, contentDocument: { readyState, open() {}, write() {}, close() {}, fonts: { ready: Promise.resolve() } }, remove() {} };
  globalThis.document = { createElement: () => iframe, body: { appendChild() {} } }; globalThis.window = new EventTarget();
  globalThis.setTimeout = (run, ms) => { waits.push(ms); return timer(run, ms > 1000 ? ms : 0).unref(); };
  try {
    OsAppShellBase.prototype._printPreview.call({}, { innerHTML: "<p>Hello</p>" });
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    assert.deepEqual(times, [], "print() stops the page: the command's answer goes out first");
    await wait(5); const early = times.length;
    act(view); await wait(5);
    assert.ok(waits[0] >= 100, "time enough for the answer to leave the page");
    return [early, times.length];
  } finally { [globalThis.document, globalThis.window] = before; globalThis.setTimeout = timer; }
}

test("a page that is loaded already is printed, once", async () => {
  assert.deepEqual(await printed("complete"), [1, 1]);
});

test("a page with pictures is printed when they are there", async () => {
  assert.deepEqual(await printed("interactive", (view) => view.dispatchEvent(new Event("load"))), [0, 1]);
});
