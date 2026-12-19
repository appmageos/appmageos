// The Focus tile in Quick Settings turns the last mode on or off and lists every mode.
import test from "node:test";
import assert from "node:assert/strict";
import { OsQuickSettings } from "../src/client/components/overlays/OsQuickSettings.js";

function fakeRoot() {
  const small = { textContent: "" };
  const icon = { className: "" };
  const classes = new Set();
  const tile = { classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) }, querySelector: (s) => (s === ".toggle-label small" ? small : s === ".toggle-icon i" ? icon : null) };
  const detail = { dataset: {}, classList: { contains: () => true } };
  return { root: { querySelector: (s) => (s === "#toggle-focus" ? tile : s === "#quick-detail" ? detail : null) }, small, icon, classes };
}

test("the Focus tile switches through NotificationRpc and shows the mode on now", async () => {
  const qs = Object.create(OsQuickSettings.prototype);
  const calls = [];
  qs.t = (s) => s;
  qs.log = { warn() {} };
  qs.rpc = async (m, i) => { calls.push([m, i]); return i.mode === "off" ? { active: null } : { active: { id: "work", name: "Work", icon: "bi-briefcase-fill" }, source: "manual" }; };
  const prior = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  try {
    const { root, small, icon, classes } = fakeRoot();
    await qs.setFocusFromQuick("work", root);
    assert.deepEqual(calls.at(-1), ["NotificationRpc.setFocusMode", { mode: "work" }]);
    assert.equal(small.textContent, "Work");
    assert.equal(icon.className, "bi bi-briefcase-fill");
    assert.ok(classes.has("active"));
    assert.equal(store.get("appmage.focus.last"), "work", "the main half turns this one on next time");
    await qs.setFocusFromQuick("off", root);
    assert.equal(small.textContent, "Off");
    assert.ok(!classes.has("active"));
  } finally { globalThis.localStorage = prior; }
});

test("Quick Settings can open a focus view listing the modes", () => {
  const src = OsQuickSettings.prototype.selectQuickView.toString();
  assert.match(src, /view === "focus"/u);
  assert.equal(typeof OsQuickSettings.prototype.renderFocusDetail, "function");
});
