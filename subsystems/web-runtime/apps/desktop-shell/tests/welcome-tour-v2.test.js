// Welcome tour v2 (review 2026-12-17): the card's × took no clicks on a 125% screen, the card was small and
// the panel outline went unnoticed; Spark now hosts it, an arrow and a dim point at the control, a real click on the
// control moves on, and a wake-word step offers the panel menu's own switch.
// Design: project/docs/architecture/design/ui/settings-history-and-privacy-indicators.md ("Welcome tour v2").
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { OsWindowManager, overlayBus } from "@appmage/app-sdk/hosting";
import * as regions from "../src/client/components/overlays/OverlayInteractionRegionManager.js";
import { targetInOverlay, targetSide, arrowTip, tourCardSpot, tourArrow, dimPath, TOUR_STAGE_STYLES } from "../src/client/components/overlays/tourStage.js";
import { narrationMode, sparkSpot, TourSpark, TOUR_NARRATE_KEY } from "../src/client/components/overlays/tourSpark.js";
import { TourHighlighter, tourTargetScreenRect, TOUR_TARGET_KEY, TOUR_CLICKED_KEY, TOUR_CLOSED_KEY, TOUR_HIGHLIGHT_STYLES } from "../src/client/components/panel/tourHighlight.js";
import { tourStepPayload, TOUR_STEPS } from "../../system-ui-server/src/server/desktop/WelcomeTour.js";

// --- a small DOM -------------------------------------------------------------------------------
class El {
  constructor(tag) {
    this.tagName = tag.toUpperCase(); this.children = []; this.parent = null; this.dataset = {}; this.style = {}; this.attrs = {};
    this.listeners = {}; this.hidden = false; this.disabled = false; this._text = ""; this.className = ""; this.rect = null;
    const self = this;
    this.classList = {
      add: (c) => { if (!self.className.split(" ").includes(c)) self.className = `${self.className} ${c}`.trim(); },
      remove: (...cs) => { self.className = self.className.split(" ").filter((x) => !cs.includes(x)).join(" "); },
      contains: (c) => self.className.split(" ").includes(c),
      toggle: (c, on) => ((on ?? !self.classList.contains(c)) ? self.classList.add(c) : self.classList.remove(c)),
    };
  }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
  appendChild(c) { c.parent = this; this.children.push(c); return c; }
  append(...cs) { cs.forEach((c) => this.appendChild(c)); }
  insertBefore(c, ref) { c.parent = this; const i = this.children.indexOf(ref); this.children.splice(i < 0 ? this.children.length : i, 0, c); return c; }
  replaceChildren(...cs) { this.children = []; this._text = ""; this.append(...cs); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(e, h) { (this.listeners[e] ||= []).push(h); }
  removeEventListener(e, h) { this.listeners[e] = (this.listeners[e] || []).filter((x) => x !== h); }
  matches(sel) { return sel.split(",").some((s) => { s = s.trim(); if (s.startsWith("[data-")) return s.slice(6, -1) in this.dataset; return s.startsWith(".") && this.classList.contains(s.slice(1)); }); }
  closest(sel) { let n = this; while (n) { if (n.matches(sel)) return n; n = n.parent; } return null; }
  all(pred, out = []) { for (const c of this.children) { if (pred(c)) out.push(c); c.all(pred, out); } return out; }
  byClass(c) { return this.all((n) => n.classList.contains(c) || String(n.attrs.class || "").split(" ").includes(c)); }
  getBoundingClientRect() {
    if (this.rect) return this.rect;
    const left = parseFloat(this.style.left) || 0;
    const top = parseFloat(this.style.top) || 0;
    return { x: left, y: top, left, top, width: 460, height: 260 };
  }
  get offsetWidth() { return 460; }
  get offsetHeight() { return 260; }
  focus() {}
  click() { for (const h of (this.listeners.click || [])) h({ target: this }); let n = this.parent; while (n) { for (const h of (n.listeners.click || [])) h({ target: this }); n = n.parent; } }
}
const store = new Map();
globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
globalThis.window = globalThis.window || globalThis;
const winListeners = {};
window.addEventListener = (e, h) => (winListeners[e] ||= []).push(h);
window.removeEventListener = (e, h) => { winListeners[e] = (winListeners[e] || []).filter((x) => x !== h); };
const fireStorage = (key) => (winListeners.storage || []).forEach((h) => h({ key }));
globalThis.document = { createElement: (tag) => new El(tag), createElementNS: (_ns, tag) => new El(tag), documentElement: { lang: "en", dataset: {} } };
globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
window.innerWidth = 1814; window.innerHeight = 963;
window.Logger = class { warn() {} info() {} debug() {} };

// --- the × on a 125% screen (the root cause) ---------------------------------------------------

function capture(run) {
  const calls = [];
  const original = OsWindowManager.configureWindow;
  OsWindowManager.configureWindow = (id, props) => calls.push([id, props]);
  overlayBus().setOpenMenu("");
  try { return run(calls); } finally { OsWindowManager.configureWindow = original; regions.setOverlayRegionScale?.(() => 1); }
}

test("regression: the card's input region is pushed in logical pixels, so its × is inside it at 125%", () => capture((calls) => {
  // Measured live on a test VM (2026-12-17): output 1536x864 logical, the overlay 1814 CSS px wide.
  const k = 1814 / 1536;
  regions.setOverlayRegionScale?.(() => k);
  const card = { x: 707, y: 649, width: 400, height: 165 }; // the card in CSS pixels
  regions.registerOverlayRegion("assistant-show-how", card);
  const pushed = calls.at(-1)[1].inputRegions[0];
  // The × sits in the card's top-right corner: 28 px in from the right, 20 px down (CSS) -> logical.
  const close = { x: (card.x + card.width - 28) / k, y: (card.y + 20) / k };
  const inside = (p, r) => p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height;
  assert.ok(inside(close, pushed), `the × at ${JSON.stringify(close)} must be inside the native region ${JSON.stringify(pushed)}`);
  // and the region covers the whole card, rounded outwards
  assert.ok(pushed.x <= card.x / k && pushed.y <= card.y / k);
  assert.ok(pushed.x + pushed.width >= (card.x + card.width) / k && pushed.y + pushed.height >= (card.y + card.height) / k);
  regions.releaseOverlayRegion("assistant-show-how");
}));

test("at 100% the region is the box itself", () => capture((calls) => {
  regions.registerOverlayRegion("assistant-show-how", { x: 10, y: 20, width: 30, height: 40 });
  assert.deepEqual(calls.at(-1)[1].inputRegions, [{ x: 10, y: 20, width: 30, height: 40 }]);
  regions.releaseOverlayRegion("assistant-show-how");
}));

test("the system overlay gives the region manager its scale and lets a closed card release its region", async () => {
  const source = await readFile(new URL("../src/client/components/overlays/OsSystemOverlay.js", import.meta.url), "utf8");
  assert.match(source, /setOverlayRegionScale\(\(\) => this\.computeViewportScale\(\)\?\.cssPerLogical \|\| 1\)/u);
  assert.match(source, /registerRegion: registerOverlayRegion, clearRegion: releaseOverlayRegion,/u);
});

// --- the arrow and the dim ---------------------------------------------------------------------

test("a panel control is placed in the overlay's CSS pixels, beyond the edge it sits on", () => {
  // A top panel's launcher at logical (8, 6) 34x34; the workarea starts 49 logical px down; 1.18 CSS px per logical.
  const t = targetInOverlay({ x: 8, y: 6, width: 34, height: 34 }, { insets: { top: 49 }, cssPerLogical: 1.18 });
  assert.ok(t.y + t.height < 0, "above the viewport");
  assert.equal(targetSide(t, 1814, 963), "top");
  const tip = arrowTip(t, 1814, 963);
  assert.equal(tip.side, "top");
  assert.ok(tip.y > 0 && tip.y < 20 && Math.abs(tip.x - (t.x + t.width / 2)) < 13, "the tip lands just inside the top edge under the control");
});

test("the card sits across from the control with room for the arrow; the arrow nudges toward the control", () => {
  const target = { x: 1500, y: -40, width: 40, height: 40 };
  const spot = tourCardSpot({ vw: 1814, vh: 963, width: 460, height: 260, target });
  assert.ok(spot.top >= 100, "leaves room for the arrow below a top panel");
  assert.ok(spot.left + 460 <= 1814 - 16, "inside the viewport");
  const arrow = tourArrow({ x: spot.left, y: spot.top, width: 460, height: 260 }, arrowTip(target, 1814, 963), { vw: 1814 });
  assert.ok(arrow && arrow.body.startsWith("M") && arrow.head.split("L").length === 3, "a curve and a chevron head");
  assert.ok(arrow.nudge.y < 0, "the tip nudges up toward a top-panel control");
  assert.equal(tourArrow({ x: 0, y: 0, width: 100, height: 100 }, { x: 120, y: 50 }), null, "too close for an arrow");
  assert.match(dimPath(100, 100, { x: 10, y: 10, width: 20, height: 20 }), /Z.*Z/u, "a hole around an on-screen target");
});

test("the arrow is still with Reduce motion and takes no clicks", () => {
  assert.match(TOUR_STAGE_STYLES, /pointer-events: none/u);
  assert.match(TOUR_STAGE_STYLES, /prefers-reduced-motion: reduce[\s\S]*\.os-tour-tip, \.os-tour-glint \{ animation: none; \}/u);
  assert.match(TOUR_STAGE_STYLES, /:root\[data-reduced-motion="true"\] \.os-tour-arrow \{ animation: none; stroke-dashoffset: 0; \}/u);
  assert.doesNotMatch(TOUR_STAGE_STYLES, /#[0-9a-f]{3,6}\b/iu, "theme colours only");
  assert.match(TOUR_HIGHLIGHT_STYLES, /0 0 0 3px var\(--os-accent\)/u, "a ring the eye catches");
});

// --- the panel's side -------------------------------------------------------------------------

test("the panel reports the control on its output in logical pixels (125%, a top panel)", () => {
  const view = { innerWidth: 1814, innerHeight: 58, screen: { width: 1536, height: 864 } };
  const el = { getBoundingClientRect: () => ({ left: 10, top: 7, width: 40, height: 40 }) };
  const r = tourTargetScreenRect(el, { edge: "top", view });
  assert.deepEqual(r, { x: 8, y: 6, width: 34, height: 34 });
  const bottom = tourTargetScreenRect(el, { edge: "bottom", view });
  assert.equal(bottom.y, Math.round(864 - 58 / (1814 / 1536) + 7 / (1814 / 1536)));
});

test("the panel publishes the control, reports a real click on it, and clears when the card closes", () => {
  const listeners = {};
  const view = { innerWidth: 1814, innerHeight: 58, screen: { width: 1536, height: 864 }, addEventListener: (e, h) => (listeners[e] = h), removeEventListener: () => {} };
  const el = new El("button"); el.rect = { left: 10, top: 7, width: 40, height: 40 };
  const applets = new Map([["launcher", { element: el }]]);
  const doc = { head: { appendChild: () => {} }, getElementById: () => null, createElement: () => ({}) };
  const h = new TourHighlighter({ getApplets: () => applets, getEdge: () => "top", document: doc, view, storage: localStorage });
  el.isConnected = true;
  const payload = tourStepPayload(TOUR_STEPS.findIndex((s) => s.id === "launcher"));
  h.show(payload);
  const published = JSON.parse(localStorage.getItem(TOUR_TARGET_KEY));
  assert.equal(published.id, payload.id);
  assert.deepEqual(published.rect, { x: 8, y: 6, width: 34, height: 34 });
  el.listeners.click[0]({});
  assert.equal(JSON.parse(localStorage.getItem(TOUR_CLICKED_KEY)).id, payload.id, "the click is reported for this step");
  localStorage.setItem(TOUR_CLOSED_KEY, JSON.stringify({ id: payload.id, at: 1 }));
  listeners.storage({ key: TOUR_CLOSED_KEY, newValue: localStorage.getItem(TOUR_CLOSED_KEY) });
  assert.ok(!el.classList.contains("os-tour-target"), "the ring goes with the card");
  assert.equal((el.listeners.click || []).length, 0, "and stops listening");
});

// --- the overlay: placement, click to go on, the wake word, Spark ------------------------------

async function overlay({ avatar = null } = {}) {
  const { AssistantActionOverlay } = await import("../src/client/components/overlays/AssistantActionOverlay.js");
  const handlers = {};
  const calls = [];
  const regionsSeen = new Map();
  const root = new El("div");
  const view = new AssistantActionOverlay({
    mountRoot: root,
    socket: { on: (e, h) => (handlers[e] = h), off: (e) => delete handlers[e] },
    rpc: async (method, params) => { calls.push([method, params]); return method === "WakeWordRpc.setEnabled" ? { success: true, enabled: true } : {}; },
    t: (key) => key,
    registerRegion: (n, r) => regionsSeen.set(n, r), clearRegion: (n) => regionsSeen.delete(n),
    readViewport: () => ({ insets: { top: 49 }, cssPerLogical: 1814 / 1536 }),
    avatar,
  });
  await new Promise((r) => setImmediate(r));
  return { view, root, handlers, calls, regions: regionsSeen, emit: (e, p) => handlers[e](p), card: root.byClass("os-assist-card")[0] };
}
const tourButtons = (card) => Object.fromEntries(card.all((n) => n.dataset?.tour).map((b) => [b.dataset.tour, b]));
const flush = () => new Promise((r) => setImmediate(r));

test("a step with a reported control: the card moves near it, the rest dims and an arrow points at it", async () => {
  const o = await overlay();
  const payload = tourStepPayload(1, { wakeEnabled: false, voiceReady: false });
  localStorage.setItem(TOUR_TARGET_KEY, JSON.stringify({ id: payload.id, edge: "top", rect: { x: 8, y: 6, width: 34, height: 34 }, at: Date.now() }));
  o.emit("assistant:show-how", payload);
  assert.ok(parseFloat(o.card.style.top) >= 100, "below the top panel, with room for the arrow");
  const stage = o.root.byClass("os-tour-stage")[0];
  assert.equal(stage.hidden, false);
  assert.equal(stage.byClass("os-tour-dim").length, 1);
  assert.equal(stage.byClass("os-tour-arrow").length, 1);
  assert.equal(stage.byClass("os-tour-head").length, 1);
  assert.ok(o.regions.has("assistant-show-how"), "only the card takes clicks");
  overlayBus().setOpenMenu("launcher");
  assert.equal(stage.hidden, true, "the launcher the person opened is not dimmed");
  overlayBus().setOpenMenu("");
  o.view.dispose();
});

test("clicking the real control ticks the step and goes on by itself", async () => {
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms) => realTimeout(fn, ms > 1000 ? 0 : ms);
  try {
    const o = await overlay();
    const payload = tourStepPayload(1);
    o.emit("assistant:show-how", payload);
    assert.match(o.card.byClass("os-assist-tour-do")[0].textContent, /Try it/u);
    localStorage.setItem(TOUR_CLICKED_KEY, JSON.stringify({ id: payload.id, at: Date.now() })); fireStorage(TOUR_CLICKED_KEY);
    assert.match(o.card.byClass("os-assist-tour-do")[0].textContent, /That's it/u);
    await new Promise((r) => realTimeout(r, 10));
    assert.deepEqual(o.calls.filter(([m]) => m === "DesktopWindowRpc.welcomeTourStep").at(-1), ["DesktopWindowRpc.welcomeTourStep", { index: 2 }]);
    o.view.dispose();
  } finally { globalThis.setTimeout = realTimeout; }
});

test("the × closes the card and tells the panels; the hello step offers Show me around and Not now", async () => {
  const o = await overlay();
  o.emit("assistant:show-how", tourStepPayload(0));
  const b = tourButtons(o.card);
  assert.equal(b.next.textContent, "Show me around");
  assert.equal(b.skip.textContent, "Not now");
  o.card.byClass("os-assist-close")[0].click(); await flush();
  assert.equal(o.card.hidden, true);
  assert.ok(!o.regions.has("assistant-show-how"), "the region is released");
  assert.ok(JSON.parse(localStorage.getItem(TOUR_CLOSED_KEY)).id.startsWith("tour-"), "the panels clear their ring");
  assert.deepEqual(o.calls.at(-1), ["DesktopWindowRpc.endWelcomeTour", { completed: false, step: 0 }]);
  o.view.dispose();
});

test("the wake-word step turns it on through WakeWordRpc.setEnabled and shows Heard you", async () => {
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms) => realTimeout(fn, ms > 1000 ? 0 : ms);
  try {
    const at = TOUR_STEPS.findIndex((s) => s.id === "wakeword");
    const o = await overlay();
    o.emit("assistant:show-how", tourStepPayload(at, { wakeEnabled: false, voiceReady: true, mic: "ok" }));
    const on = tourButtons(o.card)["wake-on"];
    assert.equal(on.disabled, false);
    on.click(); await flush(); await flush();
    assert.deepEqual(o.calls.find(([m]) => m === "WakeWordRpc.setEnabled"), ["WakeWordRpc.setEnabled", { enabled: true }]);
    assert.match(o.card.byClass("os-assist-tour-wake-status")[0].textContent, /The wake word is on/u);
    o.emit("wake-word:heard", { activationId: "a" });
    assert.match(o.card.byClass("os-assist-tour-wake-status")[0].textContent, /Heard you/u);
    await new Promise((r) => realTimeout(r, 10));
    assert.equal(o.calls.at(-1)[0], "DesktopWindowRpc.welcomeTourStep");
    o.view.dispose();
    const muted = await overlay();
    muted.emit("assistant:show-how", tourStepPayload(at, { wakeEnabled: false, voiceReady: true, mic: "missing" }));
    assert.equal(tourButtons(muted.card)["wake-on"].disabled, true);
    assert.match(muted.card.byClass("os-assist-tour-wake-status")[0].textContent, /No microphone found/u);
    muted.view.dispose();
  } finally { globalThis.setTimeout = realTimeout; }
});

// --- Spark and the fallbacks ----------------------------------------------------------------------

test("the narration mode is always stated, and never voice without readiness, a voice language and Spark", () => {
  assert.equal(narrationMode({ sparkAvailable: false, voice: { ready: true } }).mode, "text");
  assert.match(narrationMode({ sparkAvailable: false }).note, /Spark is off/u);
  const notReady = narrationMode({ sparkAvailable: true, voice: { ready: false, why: "sign-in", message: "Voice needs your AppMage Account or your own Deepgram account." } });
  assert.equal(notReady.mode, "silent");
  assert.equal(notReady.note, "Sign in to your AppMage Account to hear Spark. For now I'll show the steps as text.");
  assert.doesNotMatch(notReady.note, /Deepgram/u, "a newcomer never reads a provider's name in the welcome");
  assert.match(narrationMode({ sparkAvailable: true, voice: { ready: false, why: "offline" } }).note, /You're offline/u);
  assert.match(narrationMode({ sparkAvailable: true, voice: { ready: false } }).note, /can't speak right now/u);
  assert.match(narrationMode({ sparkAvailable: true, voice: { ready: true }, language: "ta" }).note, /isn't available in your language/u);
  assert.equal(narrationMode({ sparkAvailable: true, voice: { ready: true }, language: "es-ES" }).mode, "voice");
  assert.equal(narrationMode({ sparkAvailable: true, voice: { ready: true }, muted: true }).mode, "muted");
});

test("Spark speaks only in voice mode, never when off, and Read instead is remembered", async () => {
  const hosted = [];
  const avatar = { isAvailable: () => true, host: async (opts) => { hosted.push(opts); return true; }, stopHosting: () => hosted.push("stop") };
  const spark = new TourSpark({ avatar, storage: localStorage });
  const card = { x: 600, y: 200, width: 460, height: 260 };
  await spark.present({ mode: "voice", text: "Find anything", card, target: { x: 10, y: -40, width: 40, height: 40 }, vw: 1814, vh: 963 });
  assert.equal(hosted.at(-1).text, "Find anything");
  assert.ok(hosted.at(-1).pointX < 0.05, "points toward the launcher");
  await spark.present({ mode: "silent", text: "Find anything", card, vw: 1814, vh: 963 });
  assert.equal(hosted.at(-1).text, null, "silent: points, says nothing");
  spark.setMuted(true);
  assert.equal(localStorage.getItem(TOUR_NARRATE_KEY), "off");
  assert.equal(spark.muted, true);
  spark.setMuted(false);
  const off = new TourSpark({ avatar: { isAvailable: () => false, host: async () => assert.fail("never turns Spark on") } });
  assert.equal(await off.present({ mode: "voice", text: "x", card, vw: 1814, vh: 963 }), false);
});

test("the card says the mode and has Read instead while Spark speaks", async () => {
  const avatar = { isAvailable: () => true, host: async () => true, stopHosting: () => {} };
  const o = await overlay({ avatar });
  o.emit("assistant:show-how", tourStepPayload(1, { voiceReady: true }));
  const line = o.card.byClass("os-assist-tour-voice")[0];
  assert.equal(line.dataset.mode, "voice");
  assert.equal(tourButtons(o.card).voice.textContent, "Read instead");
  tourButtons(o.card).voice.click(); await flush();
  assert.equal(o.card.byClass("os-assist-tour-voice")[0].dataset.mode, "muted");
  assert.equal(tourButtons(o.card).voice.textContent, "Read aloud");
  localStorage.removeItem(TOUR_NARRATE_KEY);
  o.view.dispose();
});

test("while a menu the step asked for is open, the card neither takes the focus nor skips on its Escape", async () => {
  const o = await overlay();
  let focused = 0;
  overlayBus().setOpenMenu("launcher");
  o.emit("assistant:show-how", tourStepPayload(2));
  for (const b of o.card.all((n) => n.dataset?.tour)) b.focus = () => { focused += 1; };
  o.view._renderTour({ focus: true });
  assert.equal(focused, 0, "the launcher keeps the keyboard");
  let prevented = false;
  for (const h of o.card.listeners.keydown) h({ key: "Escape", preventDefault: () => (prevented = true) });
  await flush();
  assert.equal(prevented, false);
  assert.equal(o.card.hidden, false, "Escape closed the launcher, not the tour");
  overlayBus().setOpenMenu("");
  o.view.dispose();
});

test("the dim and arrow come back when the menu closes, also on this same page", async () => {
  const o = await overlay();
  const payload = tourStepPayload(2);
  localStorage.setItem(TOUR_TARGET_KEY, JSON.stringify({ id: payload.id, edge: "top", rect: { x: 600, y: 6, width: 300, height: 34 }, at: Date.now() }));
  overlayBus().setOpenMenu("launcher");
  o.emit("assistant:show-how", payload);
  const stage = o.root.byClass("os-tour-stage")[0];
  assert.equal(stage.hidden, true);
  overlayBus().setOpenMenu(""); // the launcher closed itself on this same page
  assert.equal(stage.hidden, false);
  assert.equal(stage.byClass("os-tour-arrow").length, 1);
  o.view.dispose();
});

test("Spark parks in clear space beside the card or the target, never over an open window's content", () => {
  // Live 2026-12-17 (test VM, 125%): the installer window filled the middle and Spark stood on its text.
  const vw = 1814, vh = 963;
  const installer = { x: 269, y: 57, width: 1276, height: 850 };
  const size = { width: 210, height: 260 };
  for (const card of [{ x: 20, y: 220, width: 560, height: 330 }, { x: 637, y: 220, width: 560, height: 330 }]) {
    const spot = sparkSpot({ card, target: { x: 7, y: -40, width: 40, height: 40 }, windows: [installer], vw, vh, size });
    assert.equal(spot.covered, 0, `Spark stands clear of the window (card at ${card.x})`);
    assert.equal(spot.blocked, 0, "nor on the card or the target");
    const box = { x: spot.x * vw - 105, y: spot.y * vh - 130 };
    assert.ok(box.x >= 0 && box.x + 210 <= vw && box.y >= 0 && box.y + 260 <= vh, "on screen");
  }
  const centred = sparkSpot({ card: { x: 597, y: 293, width: 620, height: 266 }, windows: [installer], vw, vh, size });
  assert.ok(centred.x > 0.5, "between two clear gutters, the one away from the desktop icons");
  // No windows: right beside the card, not across the screen.
  const card = { x: 600, y: 300, width: 560, height: 300 };
  const free = sparkSpot({ card, windows: [], vw, vh, size });
  assert.ok(Math.abs(free.x * vw - (card.x + card.width / 2)) < 560 / 2 + 16 + 105 + 1, "next to the card");
  // A maximized window leaves no clear space: Spark still keeps off the card and target.
  const full = sparkSpot({ card, target: { x: 7, y: -40, width: 40, height: 40 }, windows: [{ x: 0, y: 0, width: vw, height: vh }], vw, vh, size });
  assert.equal(full.blocked, 0);
});

test("TourSpark sends the spot it chose, sized by Spark's real footprint", async () => {
  const hosted = [];
  const avatar = { isAvailable: () => true, footprint: () => ({ width: 210, height: 260 }), host: async (o) => { hosted.push(o); return true; }, stopHosting: () => {} };
  const spark = new TourSpark({ avatar, storage: localStorage });
  await spark.present({ mode: "silent", text: "x", card: { x: 637, y: 220, width: 560, height: 330 }, windows: [{ x: 269, y: 57, width: 1276, height: 850 }], vw: 1814, vh: 963 });
  const at = hosted.at(-1).at;
  const box = { x: at.x * 1814 - 105, y: at.y * 963 - 130, width: 210, height: 260 };
  assert.ok(box.x + box.width <= 269 || box.x >= 269 + 1276, `beside the window, not over it (${JSON.stringify(box)})`);
});
