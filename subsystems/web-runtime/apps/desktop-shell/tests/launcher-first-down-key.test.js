// While a person types, the first result is chosen already (Enter opens it). The first Down key chose
// that same one again, so it seemed to do nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { OsAppLauncher } from "../src/client/components/overlays/OsAppLauncher.js";

async function launcher(names, run) {
  const saved = { document: globalThis.document, window: globalThis.window };
  const listeners = {};
  const element = (extra = {}) => ({ dataset: {}, style: {}, classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, addEventListener() {}, setAttribute() {}, scrollIntoView() {}, querySelectorAll: () => [], querySelector: () => null, focus() { document.activeElement = this; }, ...extra });
  const input = element({ value: "", selectionStart: 0 });
  const rows = names.map((name, index) => element({ name, offsetTop: index * 50 }));
  const grid = element({ querySelectorAll: () => rows });
  const root = element({ addEventListener: (event, listener) => { listeners[event] = listener; },
    querySelector: selector => ({ ".os-launcher-search": input, ".os-launcher-grid": grid })[selector] || null });
  globalThis.window = globalThis.window || { addEventListener() {}, removeEventListener() {} };
  globalThis.document = { documentElement: { dir: "ltr" }, activeElement: input, addEventListener() {}, removeEventListener() {} };
  try {
    const view = Object.assign(Object.create(OsAppLauncher.prototype), { active: true, selectedIndex: -1, activeActionMenuIndex: -1, applyStyles() {}, el: () => root, t: key => key, escapeHtml: text => text,
      loadApps: async () => {}, appClient: { socket: null }, config: {}, omniResults: [], filteredApps: [], _searchGeneration: 0, showSpinner() {}, hideSpinner() {}, renderOmniResults() {}, closeActionMenu() {},
      rpc: async () => ({ results: names.map(name => ({ id: name, title: name, payload: {} })), categories: [] }) });
    await view.render().catch(() => {});   // what follows the keys (sections, sockets) is not needed here
    await view.onSearchInput("no");
    const press = key => listeners.keydown({ key, preventDefault() {}, stopPropagation() {} });
    await run({ view, press, input, chosen: () => names[view.selectedIndex] ?? null, focused: () => document.activeElement.name ?? "search" });
  } finally { Object.assign(globalThis, saved); }
}

test("Down in the search box goes to the second result, and on from there", () => launcher(["Notes", "Node", "Norway"], ({ view, press, chosen, focused }) => {
  assert.equal(chosen(), "Notes", "chosen while typing");
  press("ArrowDown");
  assert.deepEqual([chosen(), focused(), view.selectedItemId], ["Node", "Node", "Node"]);
  press("ArrowDown");
  assert.equal(chosen(), "Norway");
  press("ArrowUp"); press("ArrowUp");
  assert.equal(chosen(), "Notes");
  press("ArrowUp");
  assert.deepEqual([chosen(), focused()], [null, "search"]);
  press("ArrowDown");
  assert.equal(chosen(), "Notes", "back from the search box with nothing chosen");
}));

test("with one result Down stays on it", () => launcher(["Notes"], ({ press, chosen, focused }) => {
  press("ArrowDown");
  assert.deepEqual([chosen(), focused()], ["Notes", "Notes"]);
}));
