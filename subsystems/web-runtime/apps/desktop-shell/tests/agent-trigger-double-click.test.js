// The panel's Assistant orb (design: mini-mode-and-one-assistant-surface.md §2): one click talks
// (voice starts at once, the pill grows out of the orb), a double click opens the Assistant window and takes
// the first click's voice back quietly, a click while active stops it. Counted from the clicks themselves,
// like the avatar, so clicks over a remote session and taps on a touch screen count too. Presses go to the
// overlay over the localStorage bus; the orb draws the Assistant's state from what the overlay sends back.
// The applet opts in to the panel's full height (generic panelSlot), which the panel turns into a data flag.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ISLAND_REQUEST_KEY, ISLAND_STATE_KEY, ISLAND_ANCHOR_KEY, DOUBLE_PRESS_MS, LONG_PRESS_MS } from "@appmage/app-sdk/voice";
import { AgentTriggerApplet } from "../src/client/components/applets/AgentTriggerApplet.js";

function withBus(run) {
  const prior = { localStorage: globalThis.localStorage, window: globalThis.window, raf: globalThis.requestAnimationFrame };
  const store = new Map();
  const writes = [];
  globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { store.set(k, String(v)); writes.push([k, JSON.parse(v)]); }, removeItem: (k) => store.delete(k) };
  globalThis.window = Object.assign(new EventTarget(), { innerWidth: 1536, innerHeight: 816 });
  globalThis.requestAnimationFrame = (f) => setTimeout(f, 0);
  return Promise.resolve(run({ store, writes })).finally(() => Object.assign(globalThis, { localStorage: prior.localStorage, window: prior.window, requestAnimationFrame: prior.raf }));
}

function applet({ open = false } = {}) {
  const calls = [];
  const a = new AgentTriggerApplet({});
  a.rpc = async (method, params) => { calls.push([method, params]); return {}; };
  a.element = { dataset: {}, style: { setProperty() {} } };
  if (open) a.island = { open: true, state: "listening" };
  const click = (x = 20, y = 10) => a._onClick({ clientX: x, clientY: y });
  return { a, calls, click };
}

const requests = (writes) => writes.filter(([k]) => k === ISLAND_REQUEST_KEY).map(([, v]) => v.action);

test("one click talks at once: the request goes out with no waiting, and the orb turns active before the overlay answers", () => withBus(async ({ writes }) => {
  const { a, calls, click } = applet();
  await click();
  assert.deepEqual(requests(writes), ["open"]);
  assert.deepEqual([a.element.dataset.active, a.element.dataset.state], ["true", "connecting"], "optimistic: active at once");
  const busId = writes.find(([k]) => k === ISLAND_REQUEST_KEY)[1].id;
  assert.deepEqual(calls, [["RealtimeAiRpc.openVoiceCard", { action: "open", view: "panel", source: "panel", surface: "desktop", requestId: busId }]],
    "the same press (same id) also goes through the server at once; never the window");
  clearTimeout(a._fallbackTimer);
}));

test("a double click opens the Assistant window and takes the first click's voice back quietly", () => withBus(async ({ writes }) => {
  const { a, calls, click } = applet();
  await click();
  await click(22, 11);
  assert.deepEqual(requests(writes), ["open", "cancel"]);
  assert.deepEqual(calls.map(([m, p]) => [m, p.action || p.id]), [["RealtimeAiRpc.openVoiceCard", "open"], ["RealtimeAiRpc.openVoiceCard", "cancel"], ["DesktopAppRegistryRpc.launchApp", "org.appmage.Agent"]]);
  await click();
  assert.equal(requests(writes).at(-1), "open", "a third click starts a new pair");
  clearTimeout(a._fallbackTimer);
}));

test("two clicks far apart in time are two single clicks", (t) => withBus(async ({ writes }) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { a, click } = applet();
  await click();
  t.mock.timers.tick(DOUBLE_PRESS_MS + 50);
  a.island = { open: true, state: "listening" };
  await click();
  assert.deepEqual(requests(writes), ["open", "close"], "the second, while active, stops it");
  clearTimeout(a._fallbackTimer);
}));

// 2026-12-10, live on default: WebKit localStorage stopped persisting writes for every shell page. The press
// written to the bus never reached the pill, and the orb's fallback opened the Assistant window and kept spinning.
test("with page storage dead, one click still opens the pill (through the server, with the orb's place); it never opens the window, and the orb stops spinning if nothing answers", (t) => withBus(async ({ store }) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  globalThis.localStorage.setItem = () => {}; // writes silently dropped, as on the VM
  const { a, calls, click } = applet();
  a.element = { dataset: {}, style: { setProperty() {} }, isConnected: true, getBoundingClientRect: () => ({ x: 175, y: 0, width: 40, height: 48 }), closest: () => ({ offsetHeight: 48, dataset: { panelPosition: "top" } }) };
  await click();
  assert.equal(store.size, 0, "nothing reached the bus");
  assert.equal(calls[0][0], "RealtimeAiRpc.openVoiceCard");
  assert.equal(calls[0][1].action, "open");
  assert.match(calls[0][1].requestId, /^[a-z0-9]+-[a-z0-9]+$/);
  assert.deepEqual([calls[0][1].anchor.x, calls[0][1].anchor.width, calls[0][1].anchor.edge, calls[0][1].anchor.thickness], [175, 40, "top", 48], "the press carries where the orb is now");
  t.mock.timers.tick(10000);
  assert.ok(!calls.some(([m]) => m === "DesktopAppRegistryRpc.launchApp"), "a single click never opens the Assistant window");
  assert.deepEqual([a.element.dataset.active, a.element.dataset.state], ["false", "idle"], "no answer: the orb stops showing connecting");
}));

test("the orb hears the pill's state through the server relay too, and an older state never overrides a newer one", () => withBus(async () => {
  const { a } = applet();
  const handlers = new Map();
  a.appClient = { socket: { on: (e, f) => handlers.set(e, f), off: (e) => handlers.delete(e) } };
  a.panelContext = { position: "top" };
  a.el = (tag, cls) => ({ tagName: tag, className: cls, dataset: {}, style: { setProperty() {} }, setAttribute() {}, getAttribute() { return null; }, addEventListener() {}, appendChild() {}, querySelector() { return null; } });
  a.applyStyles = () => {};
  await a.render();
  const relay = handlers.get("assistant:voice-pill");
  assert.equal(typeof relay, "function");
  relay({ kind: "state", value: { open: true, state: "listening", voice: true, at: 2000 } });
  assert.deepEqual([a.islandOpen, a.element.dataset.state], [true, "listening"]);
  relay({ kind: "state", value: { open: false, state: "idle", at: 1000 } });
  assert.equal(a.islandOpen, true, "a stale state (e.g. the frozen bus) is ignored");
  a.destroy?.();
}));

test("the orb draws the Assistant's state from the overlay's, with no neck (the pill sits beside the panel), and moves with the voice level only while active", () => withBus(async () => {
  const { a } = applet();
  const handlers = new Map();
  a.appClient = { socket: { on: (e, f) => handlers.set(e, f), off: (e) => handlers.delete(e) } };
  a._applyIsland({ open: true, attached: true, state: "speaking", voice: true });
  assert.deepEqual([a.element.dataset.state, a.element.dataset.active, a.element.dataset.neck], ["speaking", "true", undefined]);
  assert.ok(handlers.has("agent:voice-level"), "level listened to while active");
  a._applyIsland({ open: true, attached: false, state: "listening", voice: true });
  assert.equal(a.element.dataset.state, "listening");
  a._applyIsland({ open: false, state: "idle" });
  assert.equal(a.element.dataset.state, "idle");
  assert.ok(!handlers.has("agent:voice-level"), "nothing listened to at rest");
}));

test("active looks nothing like idle: a flag the styles key on, a ring per state, and the level from the right source", () => withBus(async () => {
  const { a } = applet();
  const handlers = new Map();
  const levels = [];
  a.appClient = { socket: { on: (e, f) => handlers.set(e, f), off: (e) => handlers.delete(e) } };
  a.element.style.setProperty = (k, v) => { if (k === "--orb-level") levels.push(Number(v)); };
  a._applyIsland({ open: false, state: "idle" });
  assert.equal(a.element.dataset.active, "false");
  a._applyIsland({ open: true, attached: true, state: "listening", voice: true });
  assert.equal(a.element.dataset.active, "true");
  const flush = () => new Promise((r) => setTimeout(r, 5));
  levels.length = 0;
  handlers.get("agent:voice-level")({ rms: 0.1, source: "playback" }); await flush();
  assert.deepEqual(levels, [], "listening ignores the voice that plays");
  handlers.get("agent:voice-level")({ rms: 0.1, source: "capture" }); await flush();
  assert.equal(levels.at(-1), 0.6);
  a._applyIsland({ open: true, attached: true, state: "speaking", voice: true });
  handlers.get("agent:voice-level")({ rms: 0.05, source: "capture" }); await flush();
  assert.equal(levels.at(-1), 0.6, "speaking ignores the microphone");
  handlers.get("agent:voice-level")({ rms: 0.15, source: "playback" }); await flush();
  assert.equal(levels.at(-1), 0.9, "speaking pulses with the voice that plays");
  const src = await readFile(new URL("../src/client/components/applets/AgentTriggerApplet.js", import.meta.url), "utf8");
  // Idle is small, muted and still; active is larger, brighter and glows; each state has its own ring motion.
  assert.match(src, /\.os-orb-disc \{[^}]*filter: saturate\(\.72\) brightness\(\.9\)/);
  assert.match(src, /\[data-active="true"\] \.os-orb-disc \{ filter: saturate\(1\.3\) brightness\(1\.12\); transform: scale\(1\.2\)/);
  for (const state of ["connecting", "listening", "working", "speaking", "approval", "muted"]) assert.match(src, new RegExp(`\\[data-state="${state}"\\] \\.os-orb-ring`), state);
  assert.match(src, /\[data-state="thinking"\][^{]*\.os-orb-ring \{[^}]*conic-gradient[^}]*os-orb-spin/s, "thinking: a swirl");
  assert.doesNotMatch(src, /data-state="idle"[^{]*\{[^}]*animation/, "idle never animates");
}));

test("right-click, a touch long press and the menu key open the Assistant menu", async () => {
  const src = await readFile(new URL("../src/client/components/applets/AgentTriggerApplet.js", import.meta.url), "utf8");
  assert.match(src, /addEventListener\("contextmenu"[\s\S]{0,120}this\._openMenu\(\)/);
  assert.match(src, /pointerType !== "touch"[\s\S]{0,200}LONG_PRESS_MS/);
  assert.ok(LONG_PRESS_MS >= 450 && LONG_PRESS_MS <= 700);
  const opened = [];
  const a = new AgentTriggerApplet({ panel: { openShellOverlay: (n) => opened.push(n) } });
  a._openMenu();
  assert.deepEqual(opened, ["agent"]);
});

test("commands: talk (one click) and open (double click) do what the clicks do", () => withBus(async ({ writes }) => {
  const { a, calls } = applet();
  const { ApplicationContract } = await import("../../system-ui-server/src/client/core/ApplicationContract.js");
  const { mountComponentCapabilities } = await import("../../system-ui-server/src/client/core/ComponentCapabilities.js");
  mountComponentCapabilities(a, new ApplicationContract());
  await a.talk();
  assert.deepEqual(requests(writes), ["open"]);
  await a.openChat();
  assert.deepEqual(calls.at(-1), ["DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Agent" }]);
  assert.equal(a.orbState().state, "idle");
  clearTimeout(a._fallbackTimer);
}));

test("generic full-height opt-in: declared on the class, applied by the panel, styled in the theme", async () => {
  assert.equal(new AgentTriggerApplet({}).panelSlot, "full-height");
  // Read through a proxy like the component manager's (functions bound, so statics would be lost).
  const proxied = new Proxy({}, { get: (_t, p) => { const v = new AgentTriggerApplet({})[p]; return typeof v === "function" ? v.bind({}) : v; } });
  assert.equal(proxied.panelSlot, "full-height");
  const panel = await readFile(new URL("../src/client/components/panel/OsDesktopPanel.js", import.meta.url), "utf8");
  assert.match(panel, /applet\.panelSlot === "full-height"\) applet\.element\.dataset\.panelSlot = "full-height"/);
  const css = await readFile(new URL("../../system-ui-server/src/client/assets/themes.css", import.meta.url), "utf8");
  assert.match(css, /:has\(> \[data-panel-slot="full-height"\]\) \{[^}]*align-self: stretch !important;\s*align-items: center !important;\s*overflow: visible !important;/);
  assert.match(css, /\[data-panel-position="top"\] \[data-panel-slot="full-height"\] \{\s*margin-block-end: calc\(-1 \* var\(--os-border-width, 1px\)\);/);
  assert.equal(ISLAND_ANCHOR_KEY, "appmage.assistantIsland.anchor");
  assert.equal(ISLAND_STATE_KEY, "appmage.assistantIsland");
});
