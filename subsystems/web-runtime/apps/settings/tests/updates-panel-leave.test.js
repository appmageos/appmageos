// 2026-12-06: after opening Updates and moving to another panel, Updates came back by itself:
// its 4 s refresh was never stopped and kept drawing into the shared panel container.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ window: {} });

test("leaving Updates stops its refresh and it never draws over the next panel", async () => {
  const { default: UpdatesPanel } = await import("../src/client/components/panels/UpdatesPanel.js");
  const timers = [];
  const realSet = globalThis.setInterval, realClear = globalThis.clearInterval;
  globalThis.setInterval = (fn) => { const t = { fn, cleared: false }; timers.push(t); return t; };
  globalThis.clearInterval = (t) => { if (t) t.cleared = true; };
  try {
    const container = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [], addEventListener() {} };
    const shell = { t: (k) => k, escapeHtml: (s) => s, rpc: async () => ({}), activePanelInstance: null, log: { warn() {}, debug() {} } };
    const panel = new UpdatesPanel();
    shell.activePanelInstance = panel;
    panel._wire = () => {};
    await panel.render(shell, container);
    assert.equal(timers.length, 1);
    // Settings moves to another panel: the shell retires this one, and the other panel draws.
    panel.destroy?.();
    shell.activePanelInstance = { other: true };
    container.innerHTML = "OTHER PANEL";
    assert.equal(timers[0].cleared, true, "the refresh timer is stopped");
    await timers[0].fn();
    assert.equal(container.innerHTML, "OTHER PANEL");
  } finally {
    globalThis.setInterval = realSet; globalThis.clearInterval = realClear;
  }
});
