// The Assistant's steps on screen -- an outline where a window changed, a strip with
// each step's result and Undo for a settings change -- and the "show me how" caption.
// It can be switched off in Settings (desktop-behavior.showAssistantActions).
import test from "node:test";
import assert from "node:assert/strict";
import { initialActionState, applyAction, applySettingsChange, markUndone, working, changeLabel, MAX_STEPS } from "../src/client/components/overlays/assistantActionState.js";

// --- a small DOM, enough for the overlay ----------------------------------------------------
class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase(); this.children = []; this.parent = null; this.dataset = {}; this.style = {}; this.attrs = {};
    this.listeners = {}; this.hidden = false; this.disabled = false; this._text = ""; this.className = "";
    const self = this;
    this.classList = { add: (c) => { if (!self.className.split(" ").includes(c)) self.className = `${self.className} ${c}`.trim(); }, remove: (c) => { self.className = self.className.split(" ").filter((x) => x !== c).join(" "); }, contains: (c) => self.className.split(" ").includes(c), toggle: (c, on) => (on ?? !self.classList.contains(c)) ? self.classList.add(c) : self.classList.remove(c) };
  }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
  appendChild(c) { c.parent = this; this.children.push(c); return c; }
  append(...cs) { cs.forEach((c) => this.appendChild(c)); }
  insertBefore(c, ref) { c.parent = this; const i = this.children.indexOf(ref); this.children.splice(i < 0 ? this.children.length : i, 0, c); return c; }
  replaceChildren(...cs) { this.children = []; this._text = ""; this.append(...cs); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener(e, h) { (this.listeners[e] ||= []).push(h); }
  matches(sel) { return sel.split(",").some((s) => s.trim().startsWith(".") && this.classList.contains(s.trim().slice(1))); }
  closest(sel) { let n = this; while (n) { if (n.matches(sel)) return n; n = n.parent; } return null; }
  all(pred, out = []) { for (const c of this.children) { if (pred(c)) out.push(c); c.all(pred, out); } return out; }
  byClass(c) { return this.all((n) => n.classList.contains(c)); }
  getBoundingClientRect() { return { x: 100, y: 600, width: 460, height: 40 }; }
  get offsetWidth() { return 360; }
  get offsetHeight() { return 120; }
  click() { for (const h of (this.listeners.click || [])) h({ target: this }); let n = this.parent; while (n) { for (const h of (n.listeners.click || [])) h({ target: this }); n = n.parent; } }
}
globalThis.window = globalThis.window || globalThis;
globalThis.document = { createElement: (tag) => new El(tag), createElementNS: (_ns, tag) => new El(tag) };
globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
window.innerWidth = 1280; window.innerHeight = 800;
window.Logger = class { warn() {} info() {} };

async function overlay({ behavior = {}, undo = { ok: true } } = {}) {
  const { AssistantActionOverlay } = await import("../src/client/components/overlays/AssistantActionOverlay.js");
  const handlers = {};
  const calls = [];
  const regions = new Map();
  const root = new El("div");
  const view = new AssistantActionOverlay({
    mountRoot: root,
    socket: { on: (e, h) => (handlers[e] = h), off: (e) => delete handlers[e] },
    rpc: async (method, params) => { calls.push([method, params]); return method === "OSConfigurationRpc.getSettings" ? behavior : undo; },
    t: (key) => key,
    registerRegion: (n, r) => regions.set(n, r), clearRegion: (n) => regions.delete(n),
  });
  await new Promise((r) => setImmediate(r));
  return { view, root, handlers, calls, regions, emit: (e, p) => handlers[e](p) };
}
const flush = () => new Promise((r) => setImmediate(r));

// --- state ------------------------------------------------------------------------------------

test("root work is told in full: its plain words are never cut to one line", async () => {
  const words = "Installs the printing service. Deletes the folder photos with everything in it, which cannot be undone.";
  const { root, emit } = await overlay();
  emit("assistant:action", { threadId: "t", callId: "r", label: words, whole: true, status: "working", target: { kind: "step" } });
  emit("assistant:action", { threadId: "t", callId: "s", label: "Open Files", status: "working", target: { kind: "step" } });
  await flush();
  const [first, second] = root.byClass("os-assist-label");
  assert.equal(first.textContent, words);
  assert.deepEqual([first.classList.contains("is-whole"), second.classList.contains("is-whole")], [true, false]);
});

test("steps update in place and only the last few are kept", () => {
  let s = initialActionState();
  s = applyAction(s, { callId: "a", threadId: "t", label: "Place window · files", status: "working", target: { kind: "window" } });
  assert.equal(working(s), true);
  s = applyAction(s, { callId: "a", status: "done" });
  assert.deepEqual([s.steps.length, s.steps[0].label, s.steps[0].status, s.steps[0].threadId], [1, "Place window · files", "done", "t"]);
  for (const id of ["b", "c", "d", "e"]) s = applyAction(s, { callId: id, label: id, status: "done" });
  assert.deepEqual(s.steps.map((x) => x.callId), ["c", "d", "e"].slice(-MAX_STEPS));
  assert.equal(working(s), false);
});

test("a recorded settings change gives the step its Undo and plain words; an undo marks it", () => {
  let s = applyAction(initialActionState(), { callId: "a", label: "Turn on reduced motion", status: "done", target: { kind: "setting", group: "appearance", key: "reducedMotion" } });
  const change = { id: "0a1b2c3d", group: "appearance", changes: [{ setting: "appearance.reducedMotion", label: "Reduce motion", from: "false", to: "true" }] };
  s = applySettingsChange(s, change);
  assert.deepEqual([s.steps.length, s.steps[0].undoId, s.steps[0].label], [1, "0a1b2c3d", "Reduce motion: off → on"]);
  s = applySettingsChange(s, { id: "ffffffff", undoOf: "0a1b2c3d", group: "appearance", changes: [] });
  assert.equal(s.steps[0].undone, true);
  // A change from a command the strip did not see is its own step.
  const alone = applySettingsChange(initialActionState(), { id: "11112222", group: "dock", changes: [{ setting: "dock.position", from: '"bottom"', to: '"left"' }, { setting: "dock.size", from: "48", to: "40" }] });
  assert.deepEqual([alone.steps[0].label, alone.steps[0].undoId], ["Position: bottom → left (+1)", "11112222"]);
  assert.equal(markUndone(alone, "11112222").steps[0].undone, true);
  assert.equal(changeLabel({}), "");
  assert.equal(changeLabel({ changes: [{ label: "Reduce motion (animations off when true)", from: "false", to: "true" }] }), "Reduce motion: off → on");
});

test("the change's words stay when the step's finished event comes after the change (seen live)", () => {
  let s = applyAction(initialActionState(), { callId: "a", label: "Turn on reduced motion", status: "working", target: { kind: "setting", group: "appearance" } });
  s = applySettingsChange(s, { id: "0a1b2c3d", group: "appearance", changes: [{ setting: "appearance.reducedMotion", label: "Reduce motion", from: "false", to: "true" }] });
  s = applyAction(s, { callId: "a", label: "Turn on reduced motion", status: "done", target: { kind: "setting", group: "appearance" } });
  assert.deepEqual([s.steps[0].label, s.steps[0].status, s.steps[0].undoId], ["Reduce motion: off → on", "done", "0a1b2c3d"]);
});

// --- the overlay ------------------------------------------------------------------------------

test("a finished window step outlines the window and shows ✓ in the strip", async () => {
  const o = await overlay();
  o.emit("assistant:action", { threadId: "t", callId: "a", label: "Place window · files · left", status: "working", target: { kind: "window", app: "files" } });
  let strip = o.root.byClass("os-assist-strip")[0];
  assert.equal(strip.hidden, false);
  assert.equal(strip.byClass("os-assist-row")[0].dataset.status, "working");
  assert.ok(strip.all((n) => n.dataset.action === "stop").length, "Stop while it runs");
  o.emit("assistant:action", { threadId: "t", callId: "a", label: "Place window · files · left", status: "done", target: { kind: "window", app: "files" }, rect: { x: 10, y: 40, width: 900, height: 600 } });
  strip = o.root.byClass("os-assist-strip")[0];
  assert.equal(strip.byClass("os-assist-state")[0].textContent, "✓");
  assert.equal(strip.byClass("os-assist-label")[0].textContent, "Place window · files · left");
  const outline = o.root.byClass("os-assist-outline")[0];
  assert.ok(outline, "the window is outlined");
  assert.deepEqual([outline.style.left, outline.style.top, outline.style.width, outline.style.height], ["7px", "37px", "906px", "606px"]);
  assert.ok(o.regions.has("assistant-strip"), "the strip takes clicks");
  o.view.dispose();
  assert.equal(o.regions.size, 0);
});

test("Undo on a settings step puts the change back through undoSettingsChange", async () => {
  const o = await overlay();
  o.emit("assistant:action", { threadId: "t", callId: "s", label: "Turn on reduced motion", status: "done", target: { kind: "setting", group: "appearance" } });
  o.emit("assistant:settings-change", { id: "0a1b2c3d", group: "appearance", changes: [{ setting: "appearance.reducedMotion", label: "Reduce motion", from: "false", to: "true" }] });
  const undo = o.root.all((n) => n.dataset.action === "undo")[0];
  assert.equal(undo.textContent, "Undo");
  undo.click();
  await flush();
  assert.deepEqual(o.calls.at(-1), ["OSConfigurationRpc.undoSettingsChange", { id: "0a1b2c3d" }]);
  const after = o.root.all((n) => n.dataset.action === "undo")[0];
  assert.deepEqual([after.textContent, after.disabled], ["Undone", true]);
  assert.ok(o.root.byClass("is-undone").length);
  o.view.dispose();
});

test("a failed step shows ✗", async () => {
  const o = await overlay();
  o.emit("assistant:action", { threadId: "t", callId: "x", label: "Window action · files · close", status: "failed", target: { kind: "window" } });
  assert.equal(o.root.byClass("os-assist-state")[0].textContent, "✗");
  o.view.dispose();
});

test("switched off in Settings: nothing is shown", async () => {
  const o = await overlay({ behavior: { showAssistantActions: false } });
  o.emit("assistant:action", { callId: "a", label: "x", status: "done", target: { kind: "window" }, rect: { x: 0, y: 0, width: 10, height: 10 } });
  o.emit("assistant:show-how", { caption: "Open Settings" });
  assert.equal(o.root.byClass("os-assist-strip")[0].hidden, true);
  assert.equal(o.root.byClass("os-assist-card")[0].hidden, true);
  assert.equal(o.root.byClass("os-assist-outline").length, 0);
  o.emit("SETTINGS_CHANGED", { name: "desktop-behavior", settings: { showAssistantActions: true } });
  o.emit("assistant:action", { callId: "a", label: "x", status: "done", target: { kind: "step" } });
  assert.equal(o.root.byClass("os-assist-strip")[0].hidden, false, "back on when switched on");
  o.view.dispose();
});

test("show me how: a caption card with its steps and an outline on what it points at; Close removes it", async () => {
  const o = await overlay();
  o.emit("assistant:show-how", { caption: "Open Files, then drag the window to the left edge.", steps: ["Open Files", "Drag it to the left edge"], window: { app: "files", x: 10, y: 40, width: 900, height: 600 } });
  const card = o.root.byClass("os-assist-card")[0];
  assert.equal(card.hidden, false);
  assert.equal(card.byClass("os-assist-caption")[0].textContent, "Open Files, then drag the window to the left edge.");
  assert.deepEqual(card.byClass("os-assist-steps")[0].children.map((li) => li.textContent), ["Open Files", "Drag it to the left edge"]);
  const guide = o.root.byClass("is-guide")[0];
  assert.ok(guide, "the window is outlined while the caption is up");
  assert.ok(o.regions.has("assistant-show-how"));
  assert.ok(!o.calls.some(([m]) => m !== "OSConfigurationRpc.getSettings"), "it never acts");
  card.byClass("os-assist-close")[0].click();
  assert.equal(card.hidden, true);
  assert.equal(o.root.byClass("is-guide").length, 0);
  assert.equal(o.regions.has("assistant-show-how"), false);
  o.view.dispose();
});

test("reduced motion: no pulse, no spin, no slide", async () => {
  const { ASSISTANT_ACTION_STYLES } = await import("../src/client/components/overlays/AssistantActionOverlay.js");
  assert.match(ASSISTANT_ACTION_STYLES, /@media \(prefers-reduced-motion: reduce\)[\s\S]*is-guide[\s\S]*animation: none/u);
  assert.match(ASSISTANT_ACTION_STYLES, /:root\[data-reduced-motion="true"\] \.os-assist-outline\.is-guide/u);
  assert.doesNotMatch(ASSISTANT_ACTION_STYLES, /#[0-9a-f]{6}/iu, "theme tokens, no fixed colours");
});

test("the system overlay mounts it and disposes it", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/client/components/overlays/OsSystemOverlay.js", import.meta.url), "utf8");
  assert.match(source, /new AssistantActionOverlay\(\{ mountRoot: root, socket: overlaySocket/u);
  assert.match(source, /this\.assistantActions\?\.dispose\(\)/u);
});

// 2026-12-10 showcase frames: the strip read "Assistant appearance.themeId: orion → redmond-mic… ✓
// Undo". It names the setting and its values plainly, as the history recorded them.
test("regression: a style change reads as plain names, never the setting id or value ids", async () => {
  const { plainNamesOf, addEntry, describeEntry } = await import("../../system-ui-server/src/server/helpers/settings-history.js");
  const schema = JSON.parse(await (await import("node:fs/promises")).readFile(new URL("../../system-ui-server/src/server/helpers/os-config/settings-schema.json", import.meta.url), "utf8"));
  const { labels, names } = plainNamesOf(schema.groups.appearance);
  names.themeId = { orion: "Orion", "redmond-mica": "Windows" };
  const [entry] = addEntry([], { group: "appearance", by: "assistant", labels, names,
    changes: [{ key: "gtkThemeLight", from: "Adwaita", to: "Fluent" }, { key: "themeId", from: "orion", to: "redmond-mica" }] });
  const label = changeLabel(describeEntry(entry));
  assert.equal(label, "Desktop style: Orion → Windows (+1)");
  assert.doesNotMatch(label, /appearance\.|themeId|orion|redmond/u);
});
