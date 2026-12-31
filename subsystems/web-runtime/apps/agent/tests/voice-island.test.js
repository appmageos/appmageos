// The Assistant's voice pill, grown out of the panel orb (design: mini-mode-and-one-assistant-surface.md §2).
// These tests drive the overlay component and the pill on a small fake DOM: the pill's geometry
// against the panel (attached, flush, detached), the bus to the panel, the rectangle and keyboard it takes,
// voice starting with no added latency, a double click taking the first click back, and every control the
// old floating voice card had (the parity table in the design, one test per capability).
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { ISLAND_ANCHOR_KEY, ISLAND_GAP, ISLAND_GAP_TOKEN, ISLAND_MAX_SHARE, ISLAND_STATE_KEY, ISLAND_WIDTHS, ISLAND_TIMING, OrbPress, DOUBLE_PRESS_MS, islandGeometry, islandRadius, validAnchor } from "@appmage/app-sdk/voice";
import { overlayBus } from "@appmage/app-sdk/hosting";
import { ISLAND_STYLES } from "../src/client/components/AssistantIsland.js";
import { VOICE_THREAD_ID } from "../src/client/components/voiceCard.js";
import { voiceUnavailableMessage, voiceUnavailableAction, AssistantVoiceSession, readinessActionTarget, sayVoiceNotice, waitWhileConnecting } from "../src/client/components/voiceSession.js";
import { ApplicationContract } from "../../system-ui-server/src/client/core/ApplicationContract.js";
import { mountComponentCapabilities } from "../../system-ui-server/src/client/core/ComponentCapabilities.js";

const VP = { width: 1536, height: 816 };
const TOP = { x: 175, width: 40, edge: "top", thickness: 48, visible: true };

// ---- geometry (pure) ----

test("beside a top panel: a gap below its edge (never on it), centred on the orb, all corners rounded", () => {
  const g = islandGeometry({ anchor: TOP, size: { width: 360, height: 64 }, viewport: VP });
  assert.equal(g.attached, true);
  assert.equal(g.y, ISLAND_GAP, "the overlay's viewport starts at the panel's edge; the pill sits a gap below it");
  assert.equal(g.x + g.width / 2, 195, "centred on the orb");
  assert.deepEqual(g.column, { x: 175, width: 40 });
  assert.deepEqual(Object.values(g.corners), [22, 22, 22, 22]);
  assert.equal(islandRadius(g), "22px 22px 22px 22px");
});

test("beside a bottom panel: a gap above its edge", () => {
  const g = islandGeometry({ anchor: { ...TOP, edge: "bottom" }, size: { width: 360, height: 70 }, viewport: VP });
  assert.equal(g.y + g.height, VP.height - ISLAND_GAP);
});

test("an orb at the screen's side: the pill stays on screen with a side lined up exactly with the orb's slot", () => {
  const g = islandGeometry({ anchor: { x: 10, width: 40, edge: "bottom", thickness: 48 }, size: { width: 360, height: 64 }, viewport: VP });
  assert.equal(g.x, 10, "not 8 (a 2 px sliver off the orb's column): lined up with it");
});

test("the gap is the theme's spacing token", async () => {
  const { readFile } = await import("node:fs/promises");
  const themes = await readFile(new URL("../../system-ui-server/src/client/assets/themes.css", import.meta.url), "utf8");
  assert.equal(ISLAND_GAP_TOKEN, "--os-space-2");
  assert.match(themes, new RegExp(`${ISLAND_GAP_TOKEN}: ${ISLAND_GAP}px;`));
  assert.equal(islandGeometry({ anchor: TOP, size: { width: 360, height: 64 }, viewport: VP, gap: 12 }).y, 12, "a theme with another spacing moves it");
});

test("detached without a visible panel (fullscreen app, auto-hidden, none, a side panel): a whole pill", () => {
  for (const anchor of [{ ...TOP, visible: false }, null, { ...TOP, edge: "left" }, { x: NaN, width: 40, edge: "top", thickness: 48 }]) {
    const g = islandGeometry({ anchor, size: { width: 360, height: 64 }, viewport: VP });
    assert.equal(g.attached, false, JSON.stringify(anchor));
    assert.equal(g.column, null);
    assert.equal(g.y, 8);
    assert.deepEqual(Object.values(g.corners), [22, 22, 22, 22]);
  }
  assert.equal(validAnchor({ ...TOP, edge: "left" }), null);
});

test("a phone-sized viewer: the pill fits the screen with 8 px each side", () => {
  const g = islandGeometry({ anchor: { x: 20, width: 40, edge: "top", thickness: 48 }, size: { width: ISLAND_WIDTHS.wide, height: 90 }, viewport: { width: 390, height: 800 } });
  assert.deepEqual([g.x, g.width], [8, 374]);
});

test("alignment: at every panel height, display scale and orb position the pill never overlaps the panel, sits exactly one gap from it, parallel, and is centred on the orb's column or lined up with its side", () => {
  let cases = 0;
  for (const thickness of [32, 40, 44, 48, 56, 64]) for (const scale of [1, 1.25, 1.5, 1.75, 2]) for (const edge of ["top", "bottom"])
  for (const vw of [390, 1280, 1536, 2560]) for (const ax of [0, 8, 8.5, 137.265625, 175.265625, 600.4, vw / 2 - 20, vw - 48, vw - 40])
  for (const size of [{ width: 360, height: 59 }, { width: 420, height: 85 }, { width: 420, height: 213 }]) for (const gap of [ISLAND_GAP, 4, 12]) {
    const screenH = Math.round(1080 / scale);
    const vh = screenH - thickness;
    const anchor = { x: ax, width: thickness - 8, edge, thickness, visible: true };
    if (ax + anchor.width > vw) continue;
    const g = islandGeometry({ anchor, size, viewport: { width: vw, height: vh }, gap });
    const at = JSON.stringify({ thickness, scale, edge, vw, ax, size, gap });
    cases += 1;
    assert.equal(g.attached, true, at);
    // In screen coordinates: the panel's rectangle, and the pill's (the overlay starts at the panel's inner edge).
    const panel = edge === "top" ? { y0: 0, y1: thickness } : { y0: screenH - thickness, y1: screenH };
    const pill = edge === "top" ? { y0: thickness + g.y, y1: thickness + g.y + g.height } : { y0: g.y, y1: g.y + g.height };
    assert.ok(pill.y1 <= panel.y0 || pill.y0 >= panel.y1, `overlaps the panel: ${at}`);
    // The gap, exactly the token, the whole width along (both edges horizontal: parallel).
    assert.equal(edge === "top" ? pill.y0 - panel.y1 : panel.y0 - pill.y1, gap, at);
    assert.ok(Number.isInteger(g.height) && Number.isInteger(g.width), at);
    const centred = g.x + g.width / 2 === anchor.x + anchor.width / 2;
    const startLined = g.x === anchor.x, endLined = g.x + g.width === anchor.x + anchor.width;
    const kept = g.x === 8 || g.x === vw - g.width - 8;
    assert.ok(centred || startLined || endLined || kept, `neither centred nor lined up nor kept on screen: ${at} x=${g.x}`);
    // No sliver: a side is either exactly on the column's side or clearly off it.
    const near = Math.min(14, Math.min(22, Math.floor(g.height / 2)));
    if (!startLined) assert.ok(Math.abs(anchor.x - g.x) >= near - 1e-9, `start side a sliver off the column: ${at}`);
    if (!endLined) assert.ok(Math.abs(g.x + g.width - anchor.x - anchor.width) >= near - 1e-9, `end side a sliver off the column: ${at}`);
  }
  assert.ok(cases > 9000);
});

test("long content (an approval with details, a multi-line result) is shown in full: the pill grows to a share of the work area, then scrolls inside with a fade, and Approve/Deny stay in view", () => withOverlay(async ({ overlay, opened }) => {
  await opened();
  const pill = overlay.island.container;
  pill.offsetHeight = 2000;
  overlay._layout();
  const max = Math.floor(VP.height * ISLAND_MAX_SHARE);
  assert.equal(overlay.geometry.height, max, "capped at the share of the work area");
  assert.ok(overlay.geometry.y + overlay.geometry.height <= VP.height, "never past the screen");
  const sc = overlay.island.scrollEl;
  Object.assign(sc, { scrollTop: 0, scrollHeight: 1900, clientHeight: max - 60 });
  overlay.island.markScroll();
  assert.deepEqual([pill.dataset.moreAbove, pill.dataset.moreBelow], ["false", "true"], "a fade says there is more below");
  sc.scrollTop = 1900 - (max - 60);
  overlay.island.markScroll();
  assert.deepEqual([pill.dataset.moreAbove, pill.dataset.moreBelow], ["true", "false"]);
  pill.offsetHeight = 120;
  overlay._layout();
  assert.equal(overlay.geometry.height, 120, "short content: the pill is only as tall as it");
  // The styles: the details wrap in full (no ellipsis), the actions stick in view, the old 360 px cap is gone.
  assert.match(ISLAND_STYLES, /\.aga-vc-approval-detail \{[^}]*white-space: pre-wrap/);
  assert.doesNotMatch(ISLAND_STYLES, /\.aga-vc-approval-detail \{[^}]*text-overflow: ellipsis/);
  assert.match(ISLAND_STYLES, /\.aga-vc-approval-actions \{[^}]*position: sticky/);
  assert.match(ISLAND_STYLES, /\.aiv-scroll \{[^}]*overflow-y: auto/);
  // The bottom fade never ghosts Approve / Deny: under an approval it is a fade above the sticky bar instead of a mask.
  assert.match(ISLAND_STYLES, /\.aiv-pill\[data-state="approval"\]\[data-more-below="true"\] \.aiv-scroll \{ -webkit-mask: none; mask: none; \}/);
  assert.match(ISLAND_STYLES, /\.aga-vc-approval-actions::before \{[^}]*inset-block-end: 100%/);
  assert.doesNotMatch(ISLAND_STYLES, /max-block-size: 360px/);
}));

test("alignment: the overlay places the pill at exactly the geometry's rectangle (no rounding of its own)", () => withOverlay(async ({ overlay, opened }) => {
  await opened();
  const g = overlay.geometry;
  assert.equal(g.x + g.width / 2, g.column.x + g.column.width / 2);
  assert.equal(g.x, 175.265625 + 20 - g.width / 2, "centred on a slot laid out at a fractional x");
  assert.equal(overlay.island.container.style.transform, `translate(${g.x}px, ${g.y}px)`);
}, { anchor: { x: 175.265625, width: 40, edge: "top", thickness: 48, visible: true, at: Date.now() } }));

// ---- presses (pure) ----

test("one press talks at once; a second within the double-click window opens the Assistant and takes the first back", () => {
  const press = new OrbPress();
  assert.deepEqual(press.press({ x: 10, y: 10, time: 1000 }), { kind: "single", action: "talk" });
  assert.deepEqual(press.press({ x: 12, y: 11, time: 1000 + DOUBLE_PRESS_MS - 1 }), { kind: "double", action: "open", undo: "talk" });
  assert.equal(press.press({ x: 12, y: 11, time: 3000 }).kind, "single", "a third press starts a new pair");
  assert.equal(press.press({ x: 12, y: 11, time: 3000 + DOUBLE_PRESS_MS + 1 }).kind, "single", "far apart in time: two singles");
  assert.equal(press.press({ x: 80, y: 11, time: 3000 + DOUBLE_PRESS_MS + 2 }).kind, "single", "far apart in place: two singles");
  assert.deepEqual(new OrbPress().press({ time: 5, active: true }), { kind: "single", action: "stop" }, "active: a press stops it");
});

test("why voice cannot start is said, never a silent no", () => {
  assert.equal(voiceUnavailableMessage({ voiceMode: { available: true } }), null);
  // Every hint points to the AppMage Account: voice also names one's own
  // Deepgram account (the only other way to voice), never another provider or a settings page.
  for (const config of [{ voiceMode: { available: false, missing: ["chat"] } }, { voiceMode: { available: false, missing: ["stt-realtime"] } }, { sttRealtimeAvailable: false }]) {
    const said = voiceUnavailableMessage(config);
    assert.match(said, /AppMage Account/);
    assert.doesNotMatch(said, /Online Accounts|OpenAI|Gemini|ElevenLabs/);
  }
});

test("Readiness says why voice can't start (offline, network sign-in, no account), in its own words", () => {
  const ready = { voiceMode: { available: true } };
  assert.equal(voiceUnavailableMessage({ ...ready, readiness: { reason: "ready", chat: true, voice: true, message: null } }), null);
  assert.equal(voiceUnavailableMessage({ ...ready, readiness: { reason: "offline", chat: false, voice: false, message: "I can't reach the internet right now." } }), "I can't reach the internet right now.");
  assert.equal(voiceUnavailableMessage({ ...ready, readiness: { reason: "needs-account", chat: false, voice: false, message: "Choose how the Assistant gets its AI: sign in to your AppMage Account, add your own AI account, or use on-device AI." } }), "Choose how the Assistant gets its AI: sign in to your AppMage Account, add your own AI account, or use on-device AI.");
  // Chat works on the on-device model, voice does not: a voice sentence, not "ready".
  assert.match(voiceUnavailableMessage({ voiceMode: { available: false, missing: ["stt-realtime"] }, readiness: { reason: "local-only", chat: true, voice: false, message: null } }), /^On-device AI is answering chat\. For voice, sign in to your AppMage Account or add your own Deepgram account\.$/);
  assert.equal(voiceUnavailableMessage({ ...ready, readiness: {} }), null, "a malformed readiness is ignored");
});

test("The server's voice sentence wins (signed out, or an own account without voice) with its own action", () => {
  const signedOut = { reason: "needs-account", chat: false, voice: false, action: "account-sign-in", message: "Choose how the Assistant gets its AI: sign in to your AppMage Account, add your own AI account, or use on-device AI.",
    voiceMessage: "Voice needs your AppMage Account or your own Deepgram account.", voiceAction: "account-sign-in" };
  assert.equal(voiceUnavailableMessage({ voiceMode: { available: false, missing: ["chat"] }, readiness: signedOut }), signedOut.voiceMessage);
  assert.equal(voiceUnavailableAction(signedOut), "account-sign-in");
  const ownNoVoice = { reason: "ready", chat: true, voice: false, action: null, message: null,
    voiceMessage: "Voice needs a Deepgram account. Add one in Settings, or sign in to your AppMage Account.", voiceAction: "account-sign-in" };
  assert.equal(voiceUnavailableMessage({ voiceMode: { available: false, missing: ["stt-realtime"] }, readiness: ownNoVoice }), ownNoVoice.voiceMessage);
  assert.equal(voiceUnavailableAction(ownNoVoice), "account-sign-in", "Sign in, not nothing (readiness.action is null when chat works)");
  assert.equal(voiceUnavailableAction({ reason: "ready", voice: true }), null);
});

test("A readiness action opens the right place", () => {
  assert.deepEqual(readinessActionTarget("account-sign-in"), { method: "DesktopAppRegistryRpc.launchApp", params: { id: "org.appmage.Settings", tab: "appmage-account" } });
  assert.deepEqual(readinessActionTarget("network-sign-in", { captivePortalUrl: "http://portal.example/login" }), { method: "DesktopAppRegistryRpc.openUrl", params: { url: "http://portal.example/login" } });
  // Offline: the Wi-Fi page, the same one the availability resolver's "Open Wi-Fi settings" opens.
  assert.deepEqual(readinessActionTarget("network-settings"), { method: "DesktopAppRegistryRpc.launchApp", params: { id: "org.appmage.Settings", tab: "wifi" } });
  assert.equal(readinessActionTarget("network-sign-in").params.tab, "wifi");
  assert.equal(readinessActionTarget("retry"), null);
  assert.equal(readinessActionTarget(null), null);
});

// ---- a small fake DOM: elements created on demand by selector, listeners that tests fire ----

function fakeElement(tag = "div") {
  const listeners = new Map();
  const classes = new Set();
  const parts = new Map();
  const el = {
    tagName: String(tag).toUpperCase(), dataset: {}, children: [], attributes: {}, innerHTML: "", textContent: "", dir: "", title: "", hidden: false, value: "",
    offsetHeight: 64, scrollTop: 0, clientHeight: 40, parentElement: null,
    style: { setProperty(k, v) { this[k] = v; }, removeProperty(k) { delete this[k]; } },
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c), toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) },
    set className(v) { classes.clear(); String(v).split(/\s+/).filter(Boolean).forEach((c) => classes.add(c)); },
    get className() { return [...classes].join(" "); },
    append(...c) { this.children.push(...c); }, appendChild(c) { this.children.push(c); return c; }, replaceChildren(...c) { this.children = c; },
    addEventListener(t, f) { (listeners.get(t) || listeners.set(t, []).get(t)).push(f); }, removeEventListener() {},
    setAttribute(k, v) { this.attributes[k] = v; }, toggleAttribute(k, on) { if (on) this.attributes[k] = ""; else delete this.attributes[k]; }, getAttribute(k) { return this.attributes[k] ?? null; },
    querySelector(sel) { if (!parts.has(sel)) { const p = fakeElement(); p.parentElement = fakeElement(); parts.set(sel, p); } return parts.get(sel); },
    querySelectorAll: () => [], focus() {}, animate: undefined,
    fire(t, e = {}) { for (const f of listeners.get(t) || []) f({ preventDefault() {}, stopPropagation() {}, key: "", ...e }); },
  };
  return el;
}

async function withOverlay(run, { anchor = TOP, agentSettings = { name: "Assistant", voiceMode: { available: true } } } = {}) {
  const prior = { window: globalThis.window, document: globalThis.document, localStorage: globalThis.localStorage, raf: globalThis.requestAnimationFrame };
  const store = new Map(anchor ? [[ISLAND_ANCHOR_KEY, JSON.stringify(anchor)]] : []);
  globalThis.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) };
  globalThis.window = Object.assign(new EventTarget(), { innerWidth: VP.width, innerHeight: VP.height });
  const docListeners = new Map();
  globalThis.document = { createElement: fakeElement, getElementById: () => ({}), documentElement: { dir: "", dataset: {} }, head: { appendChild() {} },
    addEventListener: (t, f) => docListeners.set(t, f), removeEventListener: (t) => docListeners.delete(t) };
  let frames = [];
  globalThis.requestAnimationFrame = (f) => { frames.push(f); return frames.length; };
  const flushFrames = async () => { for (let i = 0; i < 4; i++) { const fs = frames; frames = []; fs.forEach((f) => f()); await new Promise((r) => setTimeout(r, 0)); } };
  const { AssistantVoiceOverlay } = await import("../src/client/components/AssistantVoiceOverlay.js");
  const regions = [], keyboard = [], rpcs = [];
  const socketHandlers = new Map();
  const socket = { on: (e, f) => socketHandlers.set(e, f), off: (e) => socketHandlers.delete(e) };
  const overlay = new AssistantVoiceOverlay({ appClient: { socket }, setRegion: (r) => regions.push(r), setKeyboard: (m) => keyboard.push(m) });
  overlay.applyStyles = () => {};
  overlay.rpc = async (method, params) => {
    rpcs.push([method, params]);
    if (method === "AiAgentRpc.getAgentSettings") return agentSettings;
    if (method === "RealtimeAiRpc.startVoiceSession") return { success: true, voiceSessionId: "vs1" };
    if (method === "AiAgentRpc.chat") return { type: "message", message: { content: "Done." } };
    if (method === "AiAgentRpc.resumeToolApproval") return { type: "message", message: { content: "Deleted." } };
    return {};
  };
  await overlay.render();
  mountComponentCapabilities(overlay, new ApplicationContract());
  const bus = () => JSON.parse(store.get(ISLAND_STATE_KEY) || "null");
  const opened = async (request = { action: "open", source: "panel" }) => { const p = overlay.handleRequest(request); await flushFrames(); return p; };
  try {
    await run({ overlay, regions, keyboard, rpcs, socketHandlers, store, bus, opened, flushFrames, frames: () => frames, docListeners });
  } finally {
    overlay.destroy();
    Object.assign(globalThis, { window: prior.window, document: prior.document, localStorage: prior.localStorage, requestAnimationFrame: prior.raf });
  }
}

const pill = (overlay) => overlay.island.container;
const part = (overlay, sel) => pill(overlay).querySelector(sel);

test("a press opens the pill under the orb, takes the pointer only inside it, and talks on the Voice conversation", () => withOverlay(async ({ overlay, regions, keyboard, rpcs, socketHandlers, bus, opened }) => {
  assert.equal(overlay.view, "hidden");
  await opened({ action: "open", source: "wake-word", activationId: "a1" });
  assert.equal(overlay.view, "pill");
  const g = overlay.geometry;
  assert.deepEqual(regions.at(-1), { x: g.x, y: ISLAND_GAP, width: g.width, height: g.height }, "exactly the pill's rectangle, a gap from the panel's edge");
  assert.equal(g.attached, true);
  assert.ok(!keyboard.includes("exclusive"), "no keyboard without the type box");
  const start = rpcs.find(([m]) => m === "RealtimeAiRpc.startVoiceSession");
  assert.equal(start?.[1].threadId, VOICE_THREAD_ID);
  assert.equal(start?.[1].activationId, "a1");
  assert.ok(socketHandlers.has("agent:turn-outcome"), "listens while shown");
  assert.ok(!rpcs.some(([m]) => m === "DesktopAppRegistryRpc.launchApp" || m === "DesktopWindowRpc.setWindowMode"), "no window is opened or resized");
  const state = bus();
  assert.equal(state.open, true);
  assert.equal(state.attached, true);
  assert.equal(state.neck, undefined, "no neck: the pill is beside the panel, not joined to it");
}));

test("no added latency: voice is asked for before the pill's first frame is drawn", () => withOverlay(async ({ overlay, rpcs, flushFrames }) => {
  const pending = overlay.handleRequest({ action: "open", source: "panel" });
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.ok(rpcs.some(([m]) => m === "RealtimeAiRpc.startVoiceSession"), "voice started without waiting for a frame");
  await flushFrames();
  await pending;
}));

test("a double click takes the first click back quietly: voice stops, the pill goes at once, the cost is recorded", () => withOverlay(async ({ overlay, regions, rpcs, bus, opened }) => {
  await opened();
  await overlay.handleRequest({ action: "cancel", source: "panel" });
  assert.equal(overlay.view, "hidden");
  assert.equal(regions.at(-1), null);
  assert.ok(rpcs.some(([m]) => m === "RealtimeAiRpc.stopVoiceSession"));
  assert.ok(Number.isFinite(overlay.timing.cancel.afterMs));
  assert.equal(bus().open, false, "the panel lets the neck go");
}));

test("close retracts the pill, gives the pointer and keyboard back and ends voice", () => withOverlay(async ({ overlay, regions, keyboard, rpcs, socketHandlers, opened }) => {
  await opened();
  overlay.island.setTyping(true);
  assert.equal(keyboard.at(-1), "exclusive", "typing takes the keyboard");
  await overlay.close();
  assert.equal(overlay.view, "hidden");
  assert.equal(regions.at(-1), null);
  assert.equal(keyboard.at(-1), "none");
  assert.ok(rpcs.some(([m]) => m === "RealtimeAiRpc.stopVoiceSession"));
  assert.ok(!socketHandlers.has("agent:turn-outcome"), "silent while hidden");
  assert.ok(Number.isFinite(overlay.timing.closeMs));
}));

test("a press on an active orb (toggle) and an older 'orb' view request both retract the pill", () => withOverlay(async ({ overlay, opened }) => {
  await opened();
  await overlay.handleRequest({ action: "toggle" });
  assert.equal(overlay.view, "hidden");
  await opened();
  await overlay.handleRequest({ action: "open", view: "orb" });
  assert.equal(overlay.view, "hidden");
}));

test("the pill follows the orb: a new anchor from the panel moves it; a fullscreen app detaches it", () => withOverlay(async ({ overlay, opened }) => {
  await opened();
  window.dispatchEvent(Object.assign(new Event("storage"), { key: ISLAND_ANCHOR_KEY, newValue: JSON.stringify({ ...TOP, x: 600 }) }));
  assert.equal(overlay.geometry.x + overlay.geometry.width / 2, 620);
  window.dispatchEvent(Object.assign(new Event("storage"), { key: ISLAND_ANCHOR_KEY, newValue: JSON.stringify({ ...TOP, x: 600, visible: false }) }));
  assert.equal(overlay.geometry.attached, false);
  assert.equal(pill(overlay).dataset.attached, "false", "its own small orb shows");
}));

// ---- parity: every control the voice card had, through the pill's own buttons ----

test("parity: mute / unmute (primary while listening), and its command", () => withOverlay(async ({ overlay, rpcs, opened }) => {
  await opened();
  overlay.session._client = { setMuted: async (m) => rpcs.push(["setMuted", m]), stop: async () => {}, active: true };
  overlay.session.enabled = true; overlay.session.status = "listening";
  overlay.island.update();
  overlay.island.primaryBtn.fire("click");
  assert.equal(overlay.session.muted, true);
  await overlay.muteVoice({ muted: false });
  assert.equal(overlay.session.muted, false);
  assert.deepEqual(rpcs.filter(([m]) => m === "setMuted").map(([, v]) => v), [true, false]);

  // A computer microphone that the person switched off: the command leaves it off, the person's own button switches it on.
  overlay.session.microphoneOff = true;
  const switchedOn = () => rpcs.filter(([m]) => m === "SystemRpc.setSystemControl").length;
  await assert.rejects(overlay.muteVoice({ muted: false }), { code: "CONTROL_NOT_ACTIONABLE" });
  assert.equal(switchedOn(), 0);
  await overlay.setVoiceMuted(false);
  assert.equal(switchedOn(), 1);
}));

test("parity: interrupt while speaking (primary), and its command", () => withOverlay(async ({ overlay, rpcs, opened }) => {
  await opened();
  overlay.session._client = { interrupt: async () => rpcs.push(["interrupt"]), stop: async () => {}, active: true };
  overlay.session.enabled = true; overlay.session.status = "speaking";
  overlay.island.update();
  assert.equal(overlay.island.primaryBtn.attributes["aria-label"], "Interrupt");
  overlay.island.primaryBtn.fire("click");
  await new Promise((r) => setTimeout(r, 0));
  overlay.session.status = "speaking";
  await overlay.interruptVoiceCommand();
  assert.equal(rpcs.filter(([m]) => m === "interrupt").length, 2);
}));

test("parity: talk again with voice off (primary), and the 'say Hey AppMage' hint", () => withOverlay(async ({ overlay, rpcs, flushFrames }) => {
  const p = overlay.openVoice({ voice: false });
  await flushFrames();
  await p;
  await new Promise((r) => setTimeout(r, 0));
  assert.match(part(overlay, ".aga-vc-caption").textContent, /Hey AppMage/);
  const before = rpcs.filter(([m]) => m === "RealtimeAiRpc.startVoiceSession").length;
  overlay.island.primaryBtn.fire("click");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(rpcs.filter(([m]) => m === "RealtimeAiRpc.startVoiceSession").length, before + 1);
}));

test("parity: type instead (keyboard only while typing, released after 20 s idle), send to the Voice conversation, Escape leaves the field", () => withOverlay(async ({ overlay, keyboard, rpcs, opened }) => {
  await opened();
  overlay.island.typeBtn.fire("click");
  assert.equal(overlay.island.typing, true);
  assert.equal(keyboard.at(-1), "exclusive");
  assert.equal(overlay.island.view.wide, true, "the pill widens for the type box");
  overlay.island.input.value = "what time is it";
  overlay.island.form.fire("submit");
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(rpcs.find(([m]) => m === "AiAgentRpc.chat")[1], { threadId: VOICE_THREAD_ID, message: "what time is it", steer: true });
  assert.equal(overlay.messages.at(-1).content, "Done.");
  overlay.island.input.fire("keydown", { key: "Escape" });
  assert.equal(overlay.island.typing, false);
  assert.equal(keyboard.at(-1), "none");
  const realSetTimeout = globalThis.setTimeout;
  let idle = null;
  globalThis.setTimeout = (fn, ms) => { if (ms === 20000) { idle = fn; return 1; } return realSetTimeout(fn, ms); };
  try { await overlay.typeVoice({ on: true }); } finally { globalThis.setTimeout = realSetTimeout; }
  assert.equal(keyboard.at(-1), "exclusive");
  idle();
  assert.equal(keyboard.at(-1), "none");
  await overlay.sendVoiceText({ text: "and the date" });
  assert.equal(rpcs.filter(([m]) => m === "AiAgentRpc.chat").at(-1)[1].message, "and the date");
}));

test("parity: an approval during voice shows inline (Approve / Deny, human-only), widens the pill and pins the controls", () => withOverlay(async ({ overlay, rpcs, socketHandlers, opened, bus }) => {
  await opened();
  socketHandlers.get("agent:turn-outcome")({ threadId: VOICE_THREAD_ID, outcome: { type: "pendingApproval", approval: { id: "ap1", toolName: "run_shell_command", description: "Delete 14 old installers", formattedInput: "rm ~/Downloads/*.AppImage" } } });
  assert.equal(pill(overlay).dataset.state, "approval");
  assert.equal(pill(overlay).dataset.pinned, "true");
  assert.equal(overlay.island.view.wide, true);
  assert.equal(bus().state, "approval", "the orb turns amber too");
  assert.equal(part(overlay, ".aga-vc-approval-title").textContent, "Delete 14 old installers");
  overlay.island.approveBtn.fire("click");
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(rpcs.find(([m]) => m === "AiAgentRpc.resumeToolApproval")[1], { threadId: VOICE_THREAD_ID, approvalId: "ap1", approved: true, persist: false });
  socketHandlers.get("agent:turn-outcome")({ threadId: VOICE_THREAD_ID, outcome: { type: "pendingApproval", approval: { id: "ap2", toolName: "write_file", description: "Save it" } } });
  overlay.island.denyBtn.fire("click");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(rpcs.filter(([m]) => m === "AiAgentRpc.resumeToolApproval").at(-1)[1].approved, false);
  // Approvals are never a command: only the rendered buttons answer them.
  assert.ok(!Object.values(overlay).some((v) => v?.metadata?.id?.includes?.("approv")), "no approval command");
}));

test("parity: an administrator approval sends the person to the full window", () => withOverlay(async ({ overlay, rpcs, socketHandlers, opened }) => {
  await opened();
  socketHandlers.get("agent:turn-outcome")({ threadId: VOICE_THREAD_ID, outcome: { type: "pendingApproval", approval: { id: "ap3", toolName: "run_privileged", description: "Run id as administrator", elevation: "agent.run-privileged" } } });
  assert.equal(part(overlay, ".aga-vc-approve").parentElement.hidden, true);
  overlay.island.detailsBtn.fire("click");
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(rpcs.find(([m]) => m === "DesktopAppRegistryRpc.launchApp")[1], { id: "org.appmage.Agent", threadId: VOICE_THREAD_ID });
}));

test("parity: what the Assistant shows (`show`) appears in the pill and is dismissed by its close button or command", () => withOverlay(async ({ overlay, socketHandlers, opened }) => {
  await opened();
  socketHandlers.get("agent:voice-show")({ threadId: VOICE_THREAD_ID, item: { id: "s1", kind: "list", title: "Options", items: ["A", "B"] } });
  assert.equal(pill(overlay).dataset.shown, "true");
  assert.equal(overlay.snapshot().shown, true);
  part(overlay, ".aga-vc-shown-close").fire("click");
  assert.equal(overlay.voiceShown, null);
  socketHandlers.get("agent:voice-show")({ threadId: VOICE_THREAD_ID, item: { id: "s2", kind: "text", title: "Note", text: "x" } });
  await overlay.dismissShownCommand();
  assert.equal(overlay.voiceShown, null);
}));

test("parity: open the full Assistant (button, a tap on the words, the command); a running call stays in the pill", () => withOverlay(async ({ overlay, rpcs, opened }) => {
  await opened();
  overlay.session.enabled = true;
  overlay.island.expandBtn.fire("click");
  overlay.island.captionBtn.fire("click");
  await overlay.openTurn();
  assert.equal(rpcs.filter(([m, p]) => m === "DesktopAppRegistryRpc.launchApp" && p.threadId === VOICE_THREAD_ID).length, 3);
  assert.equal(overlay.view, "pill");
}));

test("Escape without the keyboard: the pill holds a compositor Escape while it is out (no app loses focus), lets go while typing, under a menu and when it closes; the server's escape close ends voice from any state", () => withOverlay(async ({ overlay, rpcs, opened, store }) => {
  const holds = () => rpcs.filter(([m]) => m === "RealtimeAiRpc.holdVoiceEscape").map(([, p]) => p.on);
  await opened();
  assert.deepEqual(holds(), [true], "held as soon as the pill is out");
  overlay.island.setTyping(true);
  assert.equal(holds().at(-1), false, "typing: the type box has the keyboard and its own Escape");
  overlay.island.setTyping(false);
  assert.equal(holds().at(-1), true);
  overlayBus().setOpenMenu("launcher");
  assert.equal(holds().at(-1), false, "a menu owns Escape");
  overlayBus().setOpenMenu("");
  assert.equal(holds().at(-1), true);
  // Speaking (a turn running): the compositor's Escape arrives as a close request with source "escape".
  overlay.session.status = "speaking";
  let stopped = 0;
  overlay.session.stop = async () => { stopped += 1; overlay.session.enabled = false; };
  overlay.session.enabled = true;
  await overlay.handleRequest({ action: "close", source: "escape" });
  assert.equal(overlay.view, "hidden");
  assert.equal(stopped, 1, "the speech stops and the turn's call ends, as the card's close did");
  assert.equal(holds().at(-1), false, "Escape is given back when the pill closes");
  assert.equal(holds().filter((on, i, a) => i && on === a[i - 1]).length, 0, "no repeated asks");
}));

test("parity: End closes and ends the call; Escape closes when no menu owns the keyboard", () => withOverlay(async ({ overlay, opened, docListeners, store }) => {
  await opened();
  overlay.island.endBtn.fire("click");
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(overlay.view, "hidden");
  await opened();
  overlayBus().setOpenMenu("launcher");
  docListeners.get("keydown")({ key: "Escape" });
  assert.equal(overlay.view, "pill", "a menu owns Escape");
  overlayBus().setOpenMenu("");
  docListeners.get("keydown")({ key: "Escape" });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(overlay.view, "hidden");
}));

test("parity: states, step, model download percent, background agents and a notice are all said", () => withOverlay(async ({ overlay, opened }) => {
  await opened();
  const s = overlay.session;
  s.enabled = true; s.status = "thinking"; s.step = "Searching the web";
  overlay.island.update();
  assert.equal(pill(overlay).dataset.state, "working");
  assert.equal(part(overlay, ".aga-vc-state").textContent, "Searching the web…");
  assert.match(part(overlay, ".aga-vc-hint").textContent, /still talk/);
  s.step = null; s.modelStatus = { phase: "downloading", percent: 41.6 };
  overlay.island.update();
  assert.equal(part(overlay, ".aga-vc-state").textContent, "Getting voice ready · 42%");
  s.modelStatus = null;
  overlay.subAgentsPanel = { agents: [{ status: "running" }, { status: "running" }], approvals: [] };
  overlay.island.update();
  assert.equal(part(overlay, ".aga-vc-bg").hidden, false);
  overlay.voiceNotice = "Voice mode requires an AI chat account.";
  overlay.island.update();
  assert.equal(pill(overlay).dataset.notice, "true");
  assert.match(part(overlay, ".aga-vc-caption").textContent, /AI chat account/);
}));

test("parity: voice that cannot start says why in the pill (no silent no)", () => withOverlay(async ({ overlay, opened, bus }) => {
  await opened();
  assert.match(overlay.voiceNotice, /AppMage Account/);
  assert.equal(bus().notice, true, "the orb shows it too");
}, { agentSettings: { voiceMode: { available: false, missing: ["chat"] } } }));

test("The wake word heard while the Assistant can't answer shows why and what to do; no call starts; tapping does it", () => withOverlay(async ({ overlay, rpcs, opened }) => {
  const readiness = { reason: "needs-account", chat: false, voice: false, action: "account-sign-in", message: "Choose how the Assistant gets its AI: sign in to your AppMage Account, add your own AI account, or use on-device AI." };
  await opened({ action: "open", source: "wake-word", notice: readiness.message, noticeAction: readiness.action, readiness });
  assert.equal(overlay.view, "pill");
  assert.equal(overlay.voiceNotice, readiness.message);
  assert.ok(!rpcs.some(([m]) => m === "RealtimeAiRpc.startVoiceSession"), "no voice call starts");
  const caption = part(overlay, ".aga-vc-caption");
  assert.equal(caption.dataset.action, "true", "the notice carries its action");
  assert.equal(pill(overlay).dataset.notice, "false", "a missing account is no fault: not red");
  const styles = await readFile(new URL("../src/client/components/AssistantIsland.js", import.meta.url), "utf8");
  assert.match(styles, /aga-vc-caption\[data-action="true"\] \{ display: block; -webkit-line-clamp: unset; \}/, "two lines of text never cut the button off");
  await overlay.openFull();
  assert.ok(rpcs.some(([m, p]) => m === "DesktopAppRegistryRpc.launchApp" && p?.tab === "appmage-account"), "tapping opens the AppMage Account sign-in");
}));

test("Pushed readiness (offline) stops a press from starting a call that can't work", () => withOverlay(async ({ overlay, rpcs, socketHandlers, opened }) => {
  socketHandlers.get("assistant-readiness-changed")({ reason: "offline", chat: false, voice: false, action: "network-settings", message: "I can't reach the internet right now." });
  await opened();
  assert.equal(overlay.voiceNotice, "I can't reach the internet right now.");
  assert.ok(!rpcs.some(([m]) => m === "RealtimeAiRpc.startVoiceSession"));
}));

test("transcript: an empty pill at first, the person's words as heard, then the reply word by word, then they fade a few seconds after the turn", () => withOverlay(async ({ overlay, opened }) => {
  overlay.session.messages.push({ id: "old", role: "assistant", content: "Sure" });
  await opened();
  assert.equal(overlay.island.faded, true, "an earlier turn's last line is not shown in a new call");
  const s = overlay.session;
  s.enabled = true; s.status = "listening";
  s._ensureRow().exchanges.push({ role: "user", content: "what's on today", isInterim: true });
  overlay._sessionChanged();
  assert.equal(part(overlay, ".aga-vc-caption").textContent, "what's on today");
  s.status = "speaking";
  s.active.exchanges.push({ role: "assistant", content: "Two meetings, the first at ten." });
  s.spoken = { utteranceId: "u1", text: "Two meetings, the first at ten.", charIndex: 4 };
  overlay._sessionChanged();
  assert.equal(part(overlay, ".aga-vc-caption").dataset.spoken, "true");
  const realSetTimeout = globalThis.setTimeout;
  let fade = null;
  globalThis.setTimeout = (fn, ms) => { if (ms === ISLAND_TIMING.fadeAfterTurn) { fade = fn; return 9; } return realSetTimeout(fn, ms); };
  try { s.status = "listening"; s.spoken = null; overlay._sessionChanged(); } finally { globalThis.setTimeout = realSetTimeout; }
  assert.ok(fade, "a fade is scheduled when the turn ends");
  fade();
  assert.equal(overlay.island.faded, true);
  assert.equal(part(overlay, ".aga-vc-caption").dataset.faded, "true");
  s.active.exchanges.push({ role: "user", content: "and tomorrow", isInterim: true });
  overlay._sessionChanged();
  assert.equal(overlay.island.faded, false, "new words bring the caption back");
}));

test("when voice ends the pill retracts into the orb, but never while an approval waits or the person types", () => withOverlay(async ({ overlay, opened }) => {
  const realSetTimeout = globalThis.setTimeout;
  const later = [];
  globalThis.setTimeout = (fn, ms) => { if (ms === ISLAND_TIMING.lingerAfterVoice || ms === ISLAND_TIMING.fadeAfterTurn) { later.push(fn); return 3; } return realSetTimeout(fn, ms); };
  try {
    await opened();
    overlay.session.enabled = false;
    overlay.pendingApproval = { id: "x" };
    overlay._afterVoiceEnded();
    later.pop()();
    assert.equal(overlay.view, "pill", "an approval keeps it out");
    overlay.pendingApproval = null;
    overlay._afterVoiceEnded();
    later.pop()();
    await new Promise((r) => realSetTimeout(r, 0));
    assert.equal(overlay.view, "hidden");
  } finally { globalThis.setTimeout = realSetTimeout; }
}));

test("the voice session states follow the server's voice events", async () => {
  const handlers = new Map();
  const client = { on: (e, f) => handlers.set(e, f), start: async () => handlers.get("start")(), stop: async () => {}, active: false };
  let changes = 0;
  const session = new AssistantVoiceSession({ client, onChange: () => changes++ });
  await session.start({ threadId: VOICE_THREAD_ID });
  assert.equal(session.status, "listening");
  handlers.get("status")("speaking");
  assert.equal(session.status, "speaking");
  handlers.get("transcript")({ speaker: "user", text: "hello", isFinal: true });
  assert.equal(session.messages[0].exchanges[0].content, "hello");
  handlers.get("stop")();
  assert.equal(session.enabled, false);
  assert.equal(session.messages[0].sessionActive, false);
  assert.ok(changes > 3);
});

test("the old floating card and its placement code are gone", async () => {
  const fs = await import("node:fs/promises");
  for (const f of ["AgentVoiceCard.js", "voiceOverlayPlace.js", "voiceOverlayDrag.js"]) {
    await assert.rejects(fs.access(new URL(`../src/client/components/${f}`, import.meta.url)), f);
  }
  const src = await fs.readFile(new URL("../src/client/components/AssistantVoiceOverlay.js", import.meta.url), "utf8");
  assert.doesNotMatch(src, /assistantPosition|agent\.voice\.orb|beginDrag/);
});

// 2026-12-10, live on default: after a look change the pill opened at the previous look's orb (the bus anchor froze
// when WebKit localStorage stopped persisting). Each press carries the orb's place, and the server relays a move.
test("after a look switch (Orion -> Mac -> Windows) the pill opens under the orb of the look now, never at a remembered place", () => withOverlay(async ({ overlay, opened, socketHandlers, store }) => {
  const looks = {
    orion: { x: 175.27, width: 40, edge: "top", thickness: 48, visible: true },
    mac: { x: 1225.88, width: 24, edge: "top", thickness: 32, visible: true },
    windows: { x: 640, width: 44, edge: "bottom", thickness: 48, visible: true },
  };
  // The bus froze on Orion's place (as on the VM): only the presses know better.
  store.set(ISLAND_ANCHOR_KEY, JSON.stringify({ ...looks.orion, at: 1 }));
  for (const [name, anchor] of Object.entries(looks)) {
    await opened({ action: "open", source: "panel", requestId: `r-${name}`, anchor: { ...anchor, at: Date.now() } });
    const g = overlay.geometry;
    const centre = g.x + g.width / 2, orb = anchor.x + anchor.width / 2;
    assert.ok(Math.abs(centre - orb) <= 2, `${name}: pill centre ${centre} under the orb ${orb} (±2 px)`);
    assert.equal(g.edge, anchor.edge, `${name}: beside its panel's edge`);
    await overlay.close({ quiet: true });
  }
  // While the pill is out, the orb moving (a theme, layout or scale change) moves it: the server's relay.
  await opened({ action: "open", source: "panel", requestId: "r-move", anchor: { ...looks.orion, at: Date.now() } });
  socketHandlers.get("assistant:voice-pill")({ kind: "anchor", value: { ...looks.mac, at: Date.now() + 5 } });
  const g = overlay.geometry;
  assert.ok(Math.abs(g.x + g.width / 2 - (looks.mac.x + looks.mac.width / 2)) <= 2, "follows the relayed place");
  socketHandlers.get("assistant:voice-pill")({ kind: "anchor", value: { ...looks.orion, at: 2 } });
  assert.ok(Math.abs(overlay.geometry.x + overlay.geometry.width / 2 - (looks.mac.x + looks.mac.width / 2)) <= 2, "an older place never wins");
}));

test("the pill's state also goes through the server relay (the orb never waits on page storage)", () => withOverlay(async ({ overlay, opened, rpcs }) => {
  await opened();
  const relayed = rpcs.filter(([m]) => m === "RealtimeAiRpc.relayVoicePill").map(([, p]) => p);
  assert.ok(relayed.some((p) => p.kind === "state" && p.value.open === true && Number.isFinite(p.value.at)));
  await overlay.close();
  assert.equal(rpcs.filter(([m]) => m === "RealtimeAiRpc.relayVoicePill").at(-1)[1].value.open, false);
}));

// A card shown in the pill (a result, an approval, a long result) came back in the next call.
test("a new call starts clean: the earlier turn's card is gone (it stays in the conversation), a still-pending request stays marked as earlier, a resolved one goes", () => withOverlay(async ({ overlay, opened, socketHandlers, rpcs }) => {
  await opened();
  socketHandlers.get("agent:voice-show")({ threadId: VOICE_THREAD_ID, item: { id: "s1", kind: "list", title: "Planets", items: ["Mercury"] } });
  assert.equal(overlay.island.view.shown?.id, "s1");
  overlay.pendingApproval = { id: "ap1", toolName: "files_move_to_trash", description: "Move 3 files to the Trash" };
  await overlay.close();
  // The server still holds ap1 (AgentToolLoop pauses the turn until it is answered or withdrawn).
  overlay.rpc = async (method, params) => { rpcs.push([method, params]); return method === "AiAgentRpc.getActiveTurnStatus" ? { status: "pendingApproval", approval: { id: "ap1", toolName: "files_move_to_trash", description: "Move 3 files to the Trash" } } : method === "RealtimeAiRpc.startVoiceSession" ? { success: true } : {}; };
  await opened();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(overlay.voiceShown, null, "the earlier turn's card is not carried into the new call");
  assert.equal(overlay.island.view.approval?.id, "ap1", "a request still waiting is never silently dropped");
  assert.equal(overlay.island.view.approval.earlier, true, "marked as from the earlier request");
  assert.match(part(overlay, ".aga-vc-approval-title").textContent, /^From your earlier request: Move 3 files/);
  // Answered or withdrawn meanwhile: the next call has nothing waiting.
  await overlay.close();
  overlay.rpc = async (method) => (method === "AiAgentRpc.getActiveTurnStatus" ? { status: "idle" } : method === "RealtimeAiRpc.startVoiceSession" ? { success: true } : {});
  await opened();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(overlay.pendingApproval, null);
  assert.equal(overlay.island.view.state === "approval", false);
}));

test("within a call, each turn replaces the previous turn's card; a request the server withdraws (the person moved on) says it was not done", () => withOverlay(async ({ overlay, opened, socketHandlers }) => {
  await opened();
  const said = (text) => { overlay.session.active.exchanges.push({ role: "user", content: text }); overlay._sessionChanged(); };
  said("show me the planets");
  socketHandlers.get("agent:voice-show")({ threadId: VOICE_THREAD_ID, item: { id: "s1", kind: "list", title: "Planets", items: ["Mercury"] } });
  assert.equal(overlay.island.view.shown?.id, "s1", "the card belongs to this turn");
  overlay._sessionChanged();
  assert.equal(overlay.island.view.shown?.id, "s1", "it stays while its turn goes on");
  said("what's the weather");
  assert.equal(overlay.island.view.shown, null, "turn N's card never sits next to turn N+1's answer");
  socketHandlers.get("agent:voice-show")({ threadId: VOICE_THREAD_ID, item: { id: "s2", kind: "text", title: "Weather", text: "Sunny" } });
  assert.equal(overlay.island.view.shown?.id, "s2");
  // A request waiting when the person asks something new: AgentToolLoop withdraws it (agent:approval-withdrawn).
  overlay.pendingApproval = { id: "ap9", toolName: "files_move_to_trash", description: "Move 3 files to the Trash" };
  said("never mind");
  socketHandlers.get("agent:approval-withdrawn")({ threadId: VOICE_THREAD_ID, approvalId: "ap9" });
  assert.equal(overlay.pendingApproval, null);
  assert.match(overlay.island.view.shown?.text || "", /not done: Move 3 files to the Trash/);
}));

test("a card that arrives late, after the person has already said something new, stays out of the pill (it belongs to the earlier turn)", () => withOverlay(async ({ overlay, opened, socketHandlers }) => {
  await opened();
  const t0 = Date.now();
  overlay.session.active.exchanges.push({ role: "user", content: "show me the planets", timestamp: t0 - 1000 });
  overlay._sessionChanged();
  overlay.session.active.exchanges.push({ role: "user", content: "what's two plus two", timestamp: t0 + 2000 });
  overlay._sessionChanged();
  // The planets turn began at t0; its card comes after the next question was asked.
  socketHandlers.get("agent:voice-show")({ threadId: VOICE_THREAD_ID, turnStartedAt: t0, item: { id: "late", kind: "list", title: "Planets", items: ["Mercury"] } });
  assert.equal(overlay.island.view.shown, null);
  // The current turn's card shows.
  socketHandlers.get("agent:voice-show")({ threadId: VOICE_THREAD_ID, turnStartedAt: t0 + 2100, item: { id: "now", kind: "text", title: "Sum", text: "4" } });
  assert.equal(overlay.island.view.shown?.id, "now");
}));

test("the pill's automation contract: data attributes, never class names (showcase tooling, approvals still clicked by a person or a rendered-button click)", () => withOverlay(async ({ overlay, opened, socketHandlers }) => {
  await opened();
  const c = overlay.island.container;
  assert.equal(c.dataset.assistantVoice, "");
  assert.deepEqual([c.dataset.open, c.dataset.state, c.dataset.turn, c.dataset.shown], ["true", "listening", "idle", "false"]);
  const sel = (q) => c.querySelector(q);
  assert.ok(sel('[data-voice-action="approve"]') && sel('[data-voice-action="deny"]') && sel('[data-voice-action="close-shown"]') && sel('[data-voice-action="end"]'));
  assert.ok(sel('[data-voice-part="approval-title"]') && sel('[data-voice-part="approval-detail"]'));
  const islandSrc = await readFile(new URL("../src/client/components/AssistantIsland.js", import.meta.url), "utf8");
  assert.match(islandSrc, /data-human-only><button type="button" class="aga-vc-approve" data-voice-action="approve">/, "approvals stay human-only");
  overlay.pendingApproval = { id: "a1", toolName: "files_move_to_trash", description: "Move 3 files to the Trash" };
  overlay.island.update();
  assert.equal(c.dataset.turn, "pendingApproval");
  const before = Number(c.dataset.turnId);
  overlay.session.active.exchanges.push({ role: "user", content: "next", timestamp: Date.now() });
  overlay._sessionChanged();
  assert.equal(Number(c.dataset.turnId), before + 1, "each thing said starts a new turn id");
  overlay.pendingApproval = null;
  socketHandlers.get("agent:voice-show")({ threadId: VOICE_THREAD_ID, item: { id: "s", kind: "text", title: "T", text: "x" } });
  assert.equal(c.dataset.shown, "true");
  await overlay.close();
  assert.equal(c.dataset.open, "false");
}));

test("the pill says why voice can't start from its pre-recorded clip (its message key; the clip key when the text has a time)", async () => {
  const calls = [];
  const rpc = async (method, params) => { calls.push([method, params]); return { played: true }; };
  assert.equal(await sayVoiceNotice(rpc, { voice: false, voiceMessage: "Voice needs your AppMage Account or your own Deepgram account." }, "Voice needs your AppMage Account or your own Deepgram account."), true);
  await sayVoiceNotice(rpc, { voice: false, voiceMessage: "You've used this week's AI. It's back on Monday.", voiceMessageKey: "You've used this week's AI. The time it's back is on your screen." }, "You've used this week's AI. It's back on Monday.");
  assert.deepEqual(calls.map(([m, p]) => [m, p.key]), [
    ["AiAgentRpc.saySystemSentence", "Voice needs your AppMage Account or your own Deepgram account."],
    ["AiAgentRpc.saySystemSentence", "You've used this week's AI. The time it's back is on your screen."],
  ]);
  assert.equal(await sayVoiceNotice(async () => { throw new Error("down"); }, null, "x"), false, "a failure never breaks the notice");
});

// Right after the AppMage Account sign-in, voice showed "Voice needs your AppMage
// Account…" for a while: the pill's settings copy (cached 60 s, read before the sign-in) still had
// voiceMode.available false, and it overrode the fresh readiness that said voice works.
const SIGNED_OUT_SETTINGS = { name: "Assistant", voiceMode: { available: false, missing: ["chat", "stt-realtime", "tts-streaming"] } };
const READY = { reason: "ready", chat: true, voice: true, action: null, message: null, voiceMessage: null, voiceAction: null, connecting: false };
const CONNECTING = { reason: "needs-account", chat: false, voice: false, action: null, message: "Connecting your AppMage Account…", voiceMessage: "Connecting your AppMage Account…", voiceAction: null, connecting: true };

test("readiness that says voice works wins over an older settings copy (stale voiceMode)", () => {
  assert.equal(voiceUnavailableMessage({ ...SIGNED_OUT_SETTINGS, readiness: READY }), null);
});

test("right after the sign-in: the pill starts voice from the pushed readiness, not the cached settings", () => withOverlay(async ({ overlay, rpcs, socketHandlers }) => {
  await overlay._agentSettings(); // read while signed out, cached
  socketHandlers.get("assistant-readiness-changed")(READY); // the sign-in finished
  assert.equal(await overlay.startVoiceMode({ source: "pill" }), true);
  assert.equal(overlay.voiceNotice, null, "no error shown");
  assert.ok(rpcs.some(([m]) => m === "RealtimeAiRpc.startVoiceSession"));
  assert.equal(rpcs.filter(([m]) => m === "AiAgentRpc.getAgentSettings").length, 2, "the settings copy is read again after the readiness change");
}, { agentSettings: SIGNED_OUT_SETTINGS }));

test("while the account is being connected: 'Connecting your AppMage Account…', then voice starts on the next readiness", () => withOverlay(async ({ overlay, rpcs, socketHandlers }) => {
  socketHandlers.get("assistant-readiness-changed")(CONNECTING);
  const started = overlay.startVoiceMode({ source: "pill" });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(overlay.voiceNotice, "Connecting your AppMage Account…");
  assert.equal(overlay.voiceNoticeAction, null, "no sign-in button while it connects");
  assert.ok(!rpcs.some(([m]) => m === "AiAgentRpc.saySystemSentence"), "no error sentence said");
  assert.ok(!rpcs.some(([m]) => m === "RealtimeAiRpc.startVoiceSession"), "voice waits");
  socketHandlers.get("assistant-readiness-changed")(READY);
  assert.equal(await started, true);
  assert.equal(overlay.voiceNotice, null);
  assert.ok(rpcs.some(([m]) => m === "RealtimeAiRpc.startVoiceSession"));
}, { agentSettings: SIGNED_OUT_SETTINGS }));

test("waiting for a sign-in under way has a deadline, and stops listening either way", async () => {
  const handlers = new Set();
  const subscribe = (cb) => { handlers.add(cb); return () => handlers.delete(cb); };
  const late = await waitWhileConnecting(CONNECTING, subscribe, { deadlineMs: 10 });
  assert.equal(late.connecting, true, "still connecting at the deadline: shown as it is");
  assert.equal(handlers.size, 0);
  const pending = waitWhileConnecting(CONNECTING, subscribe, { deadlineMs: 5000 });
  for (const cb of handlers) cb(READY);
  assert.equal((await pending).voice, true);
  assert.equal(handlers.size, 0);
  assert.equal(await waitWhileConnecting(READY, subscribe), READY, "nothing to wait for");
});

test("each voice command does what its button does, and says when it can't", () => withOverlay(async ({ overlay, rpcs, flushFrames }) => {
  // Each command by its id, as the Assistant calls it.
  const COMMANDS = { "agent.voice.open": overlay.openVoice, "agent.voice.close": overlay.closeVoice, "agent.voice.mute": overlay.muteVoice, "agent.voice.interrupt": overlay.interruptVoiceCommand,
    "agent.voice.type": overlay.typeVoice, "agent.voice.send": overlay.sendVoiceText, "agent.voice.shown.dismiss": overlay.dismissShownCommand, "agent.voice.open-chat": overlay.openTurn };
  const run = async (id, input = {}) => { const running = COMMANDS[id].call(overlay, input); running.catch(() => {}); await flushFrames(); return running; };
  const asked = (method) => rpcs.filter(([name]) => name === method).map(([, params]) => params);
  for (const [id, input] of [["agent.voice.mute", { muted: true }], ["agent.voice.interrupt", {}], ["agent.voice.type", { on: true }], ["agent.voice.send", { text: "x" }]]) await assert.rejects(run(id, input), { code: "CONTROL_NOT_ACTIONABLE" }, `${id} without a call`);

  assert.equal((await run("agent.voice.open")).verification.passed, true);
  assert.equal(asked("RealtimeAiRpc.startVoiceSession").length, 1);
  assert.equal(overlay.view, "pill");

  const client = overlay.session._client, heard = [];
  client.setMuted = async (muted) => { heard.push(muted); };
  client.interrupt = async () => { heard.push("interrupt"); };
  assert.equal((await run("agent.voice.mute", { muted: true })).verification.passed, true);
  overlay.session.status = "speaking";
  assert.equal((await run("agent.voice.interrupt")).verification.passed, true);
  assert.deepEqual(heard, [true, "interrupt"]);
  client.setMuted = async () => { throw new Error("lost"); };
  await assert.rejects(run("agent.voice.mute", { muted: false }), undefined, "a microphone that stays muted is not said to be on");
  client.interrupt = client.setMuted; overlay.session.status = "speaking";
  await assert.rejects(run("agent.voice.interrupt"), undefined, "still speaking");

  assert.equal((await run("agent.voice.type", { on: true })).verification.passed, true);
  assert.equal(overlay.island.typing, true);
  await run("agent.voice.send", { text: " what time is it " });
  assert.deepEqual(asked("AiAgentRpc.chat"), [{ threadId: VOICE_THREAD_ID, message: "what time is it", steer: true }]);
  await assert.rejects(run("agent.voice.send", { text: "  " }), { code: "OPERATION_FAILED" });

  overlay.voiceShown = { items: [] };
  assert.equal((await run("agent.voice.shown.dismiss")).verification.passed, true);
  assert.equal(overlay.voiceShown, null);

  await run("agent.voice.open-chat");
  assert.deepEqual(asked("DesktopAppRegistryRpc.launchApp"), [{ id: "org.appmage.Agent", threadId: VOICE_THREAD_ID }]);
  assert.equal(overlay.session.enabled, true, "a running call stays in the pill");
  const answer = overlay.rpc;
  overlay.rpc = async (method, params) => { if (/launchApp|\.chat$/u.test(method)) throw new Error("lost"); return answer(method, params); };
  await assert.rejects(run("agent.voice.open-chat"), { code: "OPERATION_FAILED" });
  await assert.rejects(run("agent.voice.send", { text: "again" }), { code: "OPERATION_FAILED" });

  assert.equal((await run("agent.voice.close")).verification.passed, true);
  assert.deepEqual([overlay.view, overlay.session.enabled], ["hidden", false]);
}));
