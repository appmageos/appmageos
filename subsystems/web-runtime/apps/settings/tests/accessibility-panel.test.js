// Settings > Accessibility. Each control is one accessibility.* setting, saved through
// setSetting (the same call the Assistant makes), and every control has a label a screen
// reader can read.
import test from "node:test";
import assert from "node:assert/strict";
import { ownGlobals } from "./helpers/own-globals.js";

ownGlobals({ window: globalThis, Logger: class { warn() {} info() {} debug() {} } });

const { default: AccessibilityPanel, COLOR_FILTERS, POINTER_SIZES, MAGNIFIER_FOLLOW, MAGNIFIER_MODES } = await import("../src/client/components/panels/AccessibilityPanel.js");

function fakeContainer() {
  const els = new Map();
  const make = (id, extra = {}) => {
    const el = { id, dataset: {}, listeners: {}, addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn); }, setAttribute() {}, fire(ev) { for (const fn of this.listeners[ev] || []) fn(); }, ...extra };
    els.set(id, el);
    return el;
  };
  const switches = [make("a11y-magnifier", { dataset: { key: "magnifier" }, checked: true }), make("a11y-live-captions", { dataset: { key: "liveCaptions" }, checked: false })];
  const selects = [make("a11y-color-filter", { dataset: { key: "colorFilter" }, value: "tritanopia" }), make("a11y-cursor-size", { dataset: { key: "cursorSize" }, value: "largest" }), make("a11y-captions-source", { dataset: { key: "liveCaptionsSource" }, value: "microphone" }), make("a11y-magnifier-follow", { dataset: { key: "magnifierFollow" }, value: "focus" }), make("a11y-magnifier-mode", { dataset: { key: "magnifierMode" }, value: "lens" })];
  make("a11y-magnifier-zoom", { value: "5" });
  make("a11y-magnifier-zoom-value", { textContent: "" });
  make("a11y-magnifier-lens-size", { value: "600" });
  make("a11y-magnifier-lens-size-value", { textContent: "" });
  make("a11y-lens-size-row", { hidden: true });
  make("a11y-open-appearance");
  make("a11y-open-assistant-settings");
  make("a11y-captions-status", { dataset: {}, textContent: "" });
  return {
    innerHTML: "",
    els,
    querySelector: (sel) => els.get(sel.replace(/^#/u, "")) || null,
    querySelectorAll: (sel) => (sel === ".a11yp-switch" ? switches : sel === ".a11yp-select" ? selects : []),
  };
}

test("the panel shows the saved choices", async () => {
  const panel = new AccessibilityPanel();
  const container = fakeContainer();
  const shell = { t: (s) => s, rpc: async (m) => (m === "OSConfigurationRpc.getSettings" ? { magnifier: true, magnifierZoom: 4, colorFilter: "grayscale", cursorSize: "large", liveCaptions: false, liveCaptionsSource: "system", screenReader: true, magnifierFollow: "focus", magnifierMode: "lens", magnifierLensSize: 500 } : { enabled: false }) };
  await panel.render(shell, container);
  const html = container.innerHTML;
  assert.match(html, /id="a11y-magnifier" data-key="magnifier" checked/u);
  assert.match(html, /<option value="grayscale" selected>/u);
  assert.match(html, /<option value="large" selected>/u);
  assert.match(html, /value="4" aria-valuetext="4×"/u);
  assert.doesNotMatch(html, /id="a11y-live-captions" data-key="liveCaptions" checked/u);
  assert.match(html, /id="a11y-screen-reader" data-key="screenReader" checked/u, "the screen reader switch shows it is on");
  assert.match(html, /<option value="focus" selected>The pointer and keyboard focus<\/option>/u, "magnifier follows keyboard focus");
  assert.match(html, /<option value="lens" selected>Lens around the pointer<\/option>/u, "magnifier lens");
  assert.match(html, /id="a11y-magnifier-lens-size" data-key="magnifierLensSize" min="200" max="800" step="50" value="500"/u);
  assert.doesNotMatch(html, /id="a11y-lens-size-row"[^>]*hidden/u, "the lens size shows in lens mode");
  // Every control has a <label for> (or is a labelled button): a screen reader can name it.
  for (const id of ["a11y-screen-reader", "a11y-magnifier", "a11y-magnifier-zoom", "a11y-magnifier-follow", "a11y-magnifier-mode", "a11y-magnifier-lens-size", "a11y-color-filter", "a11y-cursor-size", "a11y-live-captions", "a11y-captions-source"]) {
    assert.match(html, new RegExp(`<label class="a11yp-info" for="${id}">`, "u"), `${id} has a label`);
  }
  assert.equal(COLOR_FILTERS.length, 7);
  assert.equal(POINTER_SIZES.length, 4);
  assert.deepEqual(MAGNIFIER_FOLLOW.map(([v]) => v), ["pointer", "focus"]);
  assert.deepEqual(MAGNIFIER_MODES.map(([v]) => v), ["full", "lens"]);
});

test("the lens size only shows in lens mode", async () => {
  const panel = new AccessibilityPanel();
  const container = fakeContainer();
  await panel.render({ t: (s) => s, rpc: async (m) => (m === "OSConfigurationRpc.getSettings" ? { magnifier: true } : {}) }, container);
  assert.match(container.innerHTML, /id="a11y-lens-size-row"[^>]*hidden|hidden id="a11y-lens-size-row"/u);
});

test("each change is saved as its own accessibility setting, as the Assistant would", async () => {
  const panel = new AccessibilityPanel();
  const container = fakeContainer();
  const calls = [];
  const opened = [];
  const shell = { t: (s) => s, showStatus() {}, openPanel: (id) => opened.push(id), rpc: async (m, p) => { calls.push([m, p]); return { ok: true }; } };
  await panel.bindEvents(shell, container);
  for (const id of ["a11y-magnifier", "a11y-live-captions", "a11y-color-filter", "a11y-cursor-size", "a11y-captions-source", "a11y-magnifier-follow", "a11y-magnifier-mode"]) container.els.get(id).fire("change");
  container.els.get("a11y-magnifier-zoom").fire("change");
  container.els.get("a11y-magnifier-lens-size").fire("change");
  container.els.get("a11y-open-appearance").fire("click");
  await new Promise((r) => setImmediate(r));
  const saved = calls.filter(([m]) => m === "OSConfigurationRpc.setSetting").map(([, p]) => [p.group, p.key, p.value]);
  assert.deepEqual(saved, [
    ["accessibility", "magnifier", true],
    ["accessibility", "liveCaptions", false],
    ["accessibility", "colorFilter", "tritanopia"],
    ["accessibility", "cursorSize", "largest"],
    ["accessibility", "liveCaptionsSource", "microphone"],
    ["accessibility", "magnifierFollow", "focus"],
    ["accessibility", "magnifierMode", "lens"],
    ["accessibility", "magnifierZoom", 5],
    ["accessibility", "magnifierLensSize", 600],
  ]);
  assert.equal(container.els.get("a11y-lens-size-row").hidden, false, "choosing the lens shows its size");
  assert.deepEqual(opened, ["appearance"]);
});
