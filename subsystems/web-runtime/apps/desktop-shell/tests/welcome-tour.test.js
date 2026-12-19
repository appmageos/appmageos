// The welcome tour on the "show me how" card: Next, Back and Skip, keyboard, Reduce
// motion, translated, shown even when Assistant actions are hidden; the panel outlines the real
// control. The tour starts by itself once, never on a phone-sized screen.
import test from "node:test";
import assert from "node:assert/strict";
import { findTourTarget, findTourTargets, TourHighlighter, TOUR_TARGET_CLASS, TOUR_HIGHLIGHT_STYLES } from "../src/client/components/panel/tourHighlight.js";
import { TOUR_STEPS, tourStepPayload } from "../../system-ui-server/src/server/desktop/WelcomeTour.js";
import { OS_PRESETS, getEffectivePanelSettings } from "../../system-ui-server/src/client/core/Presets.js";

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
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(e, h) { (this.listeners[e] ||= []).push(h); }
  matches(sel) { return sel.split(",").some((s) => { s = s.trim(); if (s.startsWith("[data-")) return s.slice(6, -1) in this.dataset; return s.startsWith(".") && this.classList.contains(s.slice(1)); }); }
  closest(sel) { let n = this; while (n) { if (n.matches(sel)) return n; n = n.parent; } return null; }
  all(pred, out = []) { for (const c of this.children) { if (pred(c)) out.push(c); c.all(pred, out); } return out; }
  byClass(c) { return this.all((n) => n.classList.contains(c)); }
  getBoundingClientRect() { return { x: 100, y: 600, width: 460, height: 40 }; }
  get offsetWidth() { return 360; }
  get offsetHeight() { return 120; }
  focus() { globalThis.__focused = this; }
  querySelector() { return null; }
  click() { for (const h of (this.listeners.click || [])) h({ target: this }); let n = this.parent; while (n) { for (const h of (n.listeners.click || [])) h({ target: this }); n = n.parent; } }
}
globalThis.window = globalThis.window || globalThis;
globalThis.document = { createElement: (tag) => new El(tag), createElementNS: (_ns, tag) => new El(tag) };
globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
window.innerWidth = 1280; window.innerHeight = 800;
window.Logger = class { warn() {} info() {} };

async function overlay({ behavior = {}, undo = { ok: true }, width = 1280 } = {}) {
  window.innerWidth = width;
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
const step = (index, count = 6) => ({ caption: "Open the launcher", title: "Find anything", translate: true, targets: ["applet:launcher"], tour: { index, count, step: "s", last: index === count - 1 } });
const buttons = (card) => Object.fromEntries(card.all((n) => n.dataset?.tour).map((b) => [b.dataset.tour, b]));

test("a tour step is a card with its title, caption, count, and Skip, Back and Next", async () => {
  const o = await overlay({ behavior: { showAssistantActions: false } });
  o.emit("assistant:show-how", step(0));
  const card = o.root.byClass("os-assist-card")[0];
  assert.equal(card.hidden, false, "shows even with Assistant actions switched off");
  assert.ok(card.classList.contains("is-tour"));
  assert.equal(card.byClass("os-assist-tour-title")[0].textContent, "Find anything");
  assert.equal(card.byClass("os-assist-caption")[0].textContent, "Open the launcher");
  assert.equal(card.byClass("os-assist-tour-count")[0].textContent, "Step {n} of {count}", "a translated \"Step 1 of 6\"");
  const b = buttons(card);
  assert.deepEqual(Object.keys(b).sort(), ["back", "next", "skip"]);
  assert.equal(card.attrs["aria-labelledby"], "os-assist-tour-title", "screen readers read the title");
  assert.equal(card.attrs["aria-describedby"], "os-assist-tour-caption");
  assert.equal(card.byClass("os-assist-tour-count")[0].attrs["aria-label"], "Step {n} of {count}");
  const close = card.byClass("os-assist-close")[0];
  assert.equal(close.dataset.tour, "skip", "the × skips the tour");
  assert.equal(close.attrs["aria-label"], "Close the tour");
  assert.equal(b.back.disabled, true, "nothing before the first step");
  assert.equal(globalThis.__focused, b.next, "Next has the keyboard focus");
  assert.ok(o.regions.has("assistant-show-how"), "the card takes clicks");
  o.view.dispose();
});

test("Next, Back and Done move through it over RPC; Done and Skip mark it seen", async () => {
  const o = await overlay();
  o.emit("assistant:show-how", step(1));
  const card = o.root.byClass("os-assist-card")[0];
  buttons(card).next.click(); await flush();
  buttons(card).back.click(); await flush();
  assert.deepEqual(o.calls.filter(([m]) => m.includes("Tour")), [["DesktopWindowRpc.welcomeTourStep", { index: 2 }], ["DesktopWindowRpc.welcomeTourStep", { index: 0 }]]);
  o.emit("assistant:show-how", step(5));
  const last = buttons(card);
  assert.ok(last.done && !last.next, "the last step ends with Done");
  assert.ok(last.skip?.classList.contains("os-assist-close"), "and can still be skipped with its ×");
  last.done.click(); await flush();
  assert.equal(card.hidden, true);
  assert.deepEqual(o.calls.at(-1), ["DesktopWindowRpc.endWelcomeTour", { completed: true, step: 5 }]);
  o.view.dispose();
});

test("keyboard: Right goes on, Left goes back, Escape skips (mirrored in RTL)", async () => {
  const o = await overlay();
  o.emit("assistant:show-how", step(2));
  const card = o.root.byClass("os-assist-card")[0];
  const key = (k) => { let prevented = false; for (const h of card.listeners.keydown) h({ key: k, preventDefault: () => (prevented = true) }); return prevented; };
  assert.equal(key("ArrowRight"), true); await flush();
  assert.deepEqual(o.calls.at(-1), ["DesktopWindowRpc.welcomeTourStep", { index: 3 }]);
  key("ArrowLeft"); await flush();
  assert.deepEqual(o.calls.at(-1), ["DesktopWindowRpc.welcomeTourStep", { index: 1 }]);
  document.dir = "rtl";
  key("ArrowLeft"); await flush();
  assert.deepEqual(o.calls.at(-1), ["DesktopWindowRpc.welcomeTourStep", { index: 3 }]);
  document.dir = "";
  key("Escape"); await flush();
  assert.deepEqual(o.calls.at(-1), ["DesktopWindowRpc.endWelcomeTour", { completed: false, step: 2 }]);
  assert.equal(card.hidden, true);
  o.view.dispose();
});

test("the tour ends everywhere when it ends anywhere", async () => {
  const o = await overlay();
  o.emit("assistant:show-how", step(0));
  o.emit("assistant:show-how-end", { tour: true });
  assert.equal(o.root.byClass("os-assist-card")[0].hidden, true);
  o.view.dispose();
});

test("it asks to start by itself once the desktop is up, but not on a phone-sized screen", async () => {
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms) => realTimeout(fn, ms > 1000 ? 0 : ms);
  try {
    const wide = await overlay();
    await new Promise((r) => realTimeout(r, 10));
    assert.ok(wide.calls.some(([m, p]) => m === "DesktopWindowRpc.startWelcomeTour" && p.auto === true));
    wide.view.dispose();
    const phone = await overlay({ width: 400 });
    await new Promise((r) => realTimeout(r, 10));
    assert.ok(!phone.calls.some(([m]) => m === "DesktopWindowRpc.startWelcomeTour"));
    phone.view.dispose();
  } finally {
    globalThis.setTimeout = realTimeout;
    window.innerWidth = 1280;
  }
});

test("tour buttons and highlight follow Reduce motion and theme colours", async () => {
  const { ASSISTANT_ACTION_STYLES } = await import("../src/client/components/overlays/AssistantActionOverlay.js");
  assert.match(ASSISTANT_ACTION_STYLES, /\.os-assist-card\.is-tour/u);
  assert.doesNotMatch(ASSISTANT_ACTION_STYLES, /#[0-9a-f]{3,6}\b/iu);
  assert.match(TOUR_HIGHLIGHT_STYLES, /prefers-reduced-motion: reduce[\s\S]*animation: none/u);
  assert.match(TOUR_HIGHLIGHT_STYLES, /:root\[data-reduced-motion="true"\][^{]*\{ animation: none/u);
});

// --- the panel's outline on the real control ---------------------------------------------------

const box = (w = 30) => ({ isConnected: true, getBoundingClientRect: () => ({ width: w, height: w }) });
function classed() {
  const el = box(); const set = new Set();
  el.classList = { add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c) };
  return el;
}

test("the panel finds the first visible target: an applet, a dock icon or the apps button", () => {
  const launcher = box(0);
  const files = box();
  const dockEl = { querySelector: (sel) => (sel.includes("org.appmage.Files") ? files : null) };
  const applets = new Map([["launcher", { element: launcher }], ["dock", { element: dockEl }], ["clock", { element: box() }]]);
  assert.equal(findTourTarget(applets, ["applet:launcher", "dock:org.appmage.Files"]), files, "a hidden launcher is skipped");
  assert.equal(findTourTarget(applets, ["applet:clock"]), applets.get("clock").element);
  assert.equal(findTourTarget(applets, ["applet:nope", "dock:apps"]), null);
});

test("the highlighter outlines one control, keeps it for a tour step, and clears it", () => {
  const a = classed(); const b = classed();
  const applets = new Map([["launcher", { element: a }], ["agenttrigger", { element: b }]]);
  const doc = { head: { appendChild: () => {} }, getElementById: () => null, createElement: () => ({}) };
  const h = new TourHighlighter({ getApplets: () => applets, document: doc });
  h.show({ targets: ["applet:launcher"], tour: { index: 0 } });
  assert.ok(a.classList.contains(TOUR_TARGET_CLASS));
  h.show({ targets: ["applet:agenttrigger"], tour: { index: 1 } });
  assert.ok(!a.classList.contains(TOUR_TARGET_CLASS) && b.classList.contains(TOUR_TARGET_CLASS), "one at a time");
  h.show({ caption: "no target" });
  assert.ok(!b.classList.contains(TOUR_TARGET_CLASS), "a caption without a control clears it");
});

test("the panel listens for show me how and its end, and stops listening", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/client/components/panel/OsDesktopPanel.js", import.meta.url), "utf8");
  assert.match(source, /socket\.on\("assistant:show-how", this\._onShowHow\)/u);
  assert.match(source, /socket\.off\("assistant:show-how", this\._onShowHow\)/u);
});

test("the last step offers Try asking the Assistant chips; a chip asks over RPC and closes the card", async () => {
  const o = await overlay();
  o.emit("assistant:show-how", tourStepPayload(TOUR_STEPS.length - 1));
  const card = o.root.byClass("os-assist-card")[0];
  const chips = card.byClass("os-assist-chip");
  assert.deepEqual(chips.map((c) => c.dataset.chip), ["capabilities", "wallpaper", "shortcuts"]);
  assert.equal(chips[0].textContent, "What can you do?");
  assert.equal(card.byClass("os-assist-tour-try")[0].textContent, "Try asking the Assistant:");
  chips[1].click(); await flush();
  assert.deepEqual(o.calls.at(-1), ["DesktopWindowRpc.welcomeTourAsk", { chip: "wallpaper" }]);
  assert.equal(card.hidden, true);
  assert.equal(card.attrs["aria-labelledby"], undefined, "the tour's labels go with it");
  o.view.dispose();
});

test("chips and the card follow Reduce motion", async () => {
  const { ASSISTANT_ACTION_STYLES } = await import("../src/client/components/overlays/AssistantActionOverlay.js");
  assert.match(ASSISTANT_ACTION_STYLES, /\.os-assist-chip:hover/u);
  assert.match(ASSISTANT_ACTION_STYLES, /\.os-assist-chip:active/u);
  assert.match(ASSISTANT_ACTION_STYLES, /prefers-reduced-motion: reduce[\s\S]*\.os-assist-card\.is-tour \{ animation: none; \}/u);
  assert.match(ASSISTANT_ACTION_STYLES, /:root\[data-reduced-motion="true"\] \.os-assist-card\.is-tour \{ animation: none; \}/u);
});

// --- every step points at a real control, in every panel style a person can pick -------------

const DEFAULT_PINNED = ["org.appmage.Browser", "org.appmage.Terminal", "org.appmage.Files", "org.appmage.TextEditor", "org.appmage.Office"];

/** One panel as OsDesktopPanel builds it: its layout's applets, the dock holding the pinned icons. */
function panelApplets(layout) {
  const applets = new Map();
  for (const id of [...(layout.left || []), ...(layout.center || []), ...(layout.right || [])]) {
    const element = box();
    element.name = `applet:${id}`;
    if (id === "dock") {
      element.querySelector = (sel) => {
        const m = /data-app-id="([^"]+)"/u.exec(sel);
        if (m && DEFAULT_PINNED.includes(m[1])) return Object.assign(box(), { name: `dock:${m[1]}` });
        return null; // the nested dock has no show-apps button of its own
      };
    }
    applets.set(id, { element });
  }
  return applets;
}

const PRIMARY = { launcher: "applet:launcher", panel: "applet:dock", quicksettings: "applet:quicksettings", assistant: "applet:agenttrigger", wakeword: "applet:agenttrigger", settings: "applet:quicksettings", apps: "applet:launcher" };

for (const presetId of [...Object.keys(OS_PRESETS), "custom"]) {
  test(`every tour step outlines its real control in the ${presetId} panel style`, () => {
    const panels = getEffectivePanelSettings({}, presetId).panels;
    for (const step of TOUR_STEPS) {
      if (step.hello) continue; // the hello step points at nothing: Spark and the card greet
      const payload = tourStepPayload(TOUR_STEPS.indexOf(step));
      const outlined = panels.flatMap((panel) => findTourTargets(panelApplets(panel.layout), payload).map((el) => el.name));
      assert.ok(outlined.length > 0, `${presetId}: step "${step.id}" points at something`);
      assert.ok(outlined.includes(PRIMARY[step.id]), `${presetId}: step "${step.id}" outlines ${PRIMARY[step.id]} (got ${outlined.join(", ")})`);
    }
    // The dock-and-tray step outlines both, wherever each one is.
    const panelStep = tourStepPayload(TOUR_STEPS.findIndex((s) => s.id === "panel"));
    const both = panels.flatMap((panel) => findTourTargets(panelApplets(panel.layout), panelStep).map((el) => el.name));
    assert.deepEqual([...new Set(both)].sort(), ["applet:dock", "applet:tray"]);
  });
}

test("a pinned Settings or App Center icon is outlined in preference to the fallback", () => {
  const dockIcons = new Map([["org.appmage.Settings", Object.assign(box(), { name: "dock:org.appmage.Settings" })]]);
  const dock = Object.assign(box(), { querySelector: (sel) => dockIcons.get(/data-app-id="([^"]+)"/u.exec(sel)?.[1]) || null });
  const applets = new Map([["dock", { element: dock }], ["quicksettings", { element: Object.assign(box(), { name: "applet:quicksettings" }) }]]);
  const settings = tourStepPayload(TOUR_STEPS.findIndex((s) => s.id === "settings"));
  assert.equal(findTourTargets(applets, settings)[0].name, "dock:org.appmage.Settings");
});

test("the highlighter outlines every control of a step and clears them all", () => {
  const dock = classed(); const tray = classed();
  const applets = new Map([["dock", { element: dock }], ["tray", { element: tray }]]);
  const doc = { head: { appendChild: () => {} }, getElementById: () => null, createElement: () => ({}) };
  const h = new TourHighlighter({ getApplets: () => applets, document: doc });
  h.show({ targets: ["applet:dock", "applet:tray"], also: ["applet:tray"], tour: { index: 1 } });
  assert.ok(dock.classList.contains(TOUR_TARGET_CLASS) && tray.classList.contains(TOUR_TARGET_CLASS));
  h.clear();
  assert.ok(!dock.classList.contains(TOUR_TARGET_CLASS) && !tray.classList.contains(TOUR_TARGET_CLASS));
});
