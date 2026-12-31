// settings-app.md, "Stored is not yet in force": a choice in quick settings that did not work is said in its view.
import test from "node:test";
import assert from "node:assert/strict";
import { OsQuickSettings } from "../src/client/components/overlays/OsQuickSettings.js";

test("a sound output that is not switched says why, once", (t) => {
  const lines = [];
  const previous = globalThis.document;
  globalThis.document = { createElement: () => ({ attributes: {}, setAttribute(name, value) { this.attributes[name] = value; }, remove() { lines.splice(lines.indexOf(this), 1); } }) };
  t.after(() => { globalThis.document = previous; });
  const list = { parentElement: { querySelector: () => lines[0] || null }, after: (line) => lines.push(line) };
  const view = { querySelector: (selector) => (selector === ".quick-detail-list" ? list : null) };
  const quick = Object.assign(Object.create(OsQuickSettings.prototype), { t: (key, values = {}) => key.replace(/\{(\w+)\}/gu, (_, name) => values[name]) });
  const refused = { code: "SETTINGS_NOT_APPLIED", details: { reason: "SOUND_NOT_CHANGED", saved: false } };
  quick.sayNotInForce(view, refused);
  quick.sayNotInForce(view, refused);
  assert.deepEqual(lines.map(({ textContent, attributes }) => [textContent, attributes.role]), [["That did not work, so the earlier setting is back. The sound system did not accept it.", "alert"]]);
  quick.sayNotInForce(view, new Error("/home/x: English"));
  assert.equal(lines[0].textContent, "Could not save that change.");
});

test("a power mode the computer did not take is not shown as chosen", async () => {
  const classes = new Set(), small = {};
  const button = { classList: { contains: (name) => classes.has(name), toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) }, querySelector: () => small };
  let answer = { ok: false, observed: { powerMode: "performance" } }, read = 0;
  const quick = Object.assign(Object.create(OsQuickSettings.prototype), { t: (key) => key, _powerMode: "performance", rpc: async () => { if (!answer) throw new Error("raw"); return answer; }, refreshLiveControls: () => { read += 1; } });
  await quick.switchPowerMode(button);
  assert.deepEqual([classes.has("active"), small.textContent, read], [false, "Performance", 1]);
  answer = null;
  await quick.switchPowerMode(button);
  assert.deepEqual([classes.has("active"), small.textContent, read], [false, "Performance", 2]);
  answer = { ok: true };
  await quick.switchPowerMode(button);
  assert.deepEqual([classes.has("active"), small.textContent, read], [true, "Power Saver", 2]);
});
