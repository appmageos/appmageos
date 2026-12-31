// The server names the monitor every overlay opens on. The kept compositor state still says the left monitor
// (HDMI-A-1) is active: a click on another monitor's panel, or a move of the pointer and a click there, sends no event.
import test from "node:test";
import assert from "node:assert/strict";
import DesktopWindowService from "../src/server/services/DesktopWindowService.js";
import { openAssistantVoice, VOICE_OVERLAY_EVENT } from "../src/server/desktop/AssistantVoiceSurface.js";
import { windowAnchorInHost } from "../src/server/desktop/TransientAnchorSpace.js";
import { windowAnchorInPage } from "../../desktop-shell/src/client/CoordinateSpace.js";

const targets = [
  { output: "HDMI-A-1", current: true, logicalWidth: 1366, logicalHeight: 768, scale: 1, windows: [{ id: 1, appId: "org.appmage.Files", title: "Files", x: 10, y: 20 }] },
  { output: "eDP-1", current: true, logicalWidth: 1536, logicalHeight: 864, scale: 1.25, windows: [] }
];

function fixture({ refresh } = {}) {
  const sent = [];
  const host = { emit: (name, payload) => sent.push({ name, payload }) };
  const compositor = {
    state: { activeOutput: "HDMI-A-1", targets }, reads: 0,
    refresh: refresh || async function () { this.reads += 1; return (this.state = { activeOutput: "eDP-1", targets }); }
  };
  const service = Object.create(DesktopWindowService.prototype);
  Object.assign(service, {
    transientGeneration: 0, activeTransientByLane: new Map(), transientTarget: () => host, listAvailableApps: async () => [],
    log: { debug() {}, warn() {}, info() {} },
    sessionLock: { locked: false, known: true, isLocked: async () => false },
    appServer: { io: { emit() {} }, getService: async name => (name === "AppMageCompositorService" ? compositor : name === "DesktopWindowService" ? service : null) }
  });
  const open = async request => { await service.openTransientSurface({ placement: "center", source: { coordinateSpace: "screen" }, ...request }); return sent.at(-1).payload; };
  return { service, compositor, sent, open };
}

test("a request from a panel opens on the panel's monitor, whatever is active", async () => {
  const { open } = fixture();
  assert.deepEqual((await open({ component: "quick", source: { coordinateSpace: "screen", surface: "panel_top" } })).place, { surface: "panel_top" });
});

test("a request from the keyboard opens on the monitor that is active now, not the last known one", async () => {
  const { open, compositor } = fixture();
  assert.deepEqual((await open({ component: "launcher" })).place, { output: "eDP-1" });
  assert.equal(compositor.reads, 1);
});

test("an app window's popup opens on the window's monitor and carries its own rectangle", async () => {
  const { open } = fixture();
  const record = await open({ component: "browser_panel", placement: "bottom-start", source: { coordinateSpace: "window", appId: "org.appmage.Files", devicePixelRatio: 2 }, anchor: { x: 5, y: 6, width: 7, height: 8 } });
  assert.deepEqual(record.place, { output: "HDMI-A-1" });
  assert.deepEqual(record.anchorSpace, { origin: { x: 10, y: 20 }, rect: { x: 5, y: 6, width: 7, height: 8 }, sourceDpr: 2 });
});

test("a compositor that does not answer delays an overlay only briefly", async () => {
  const { open } = fixture({ refresh: () => new Promise(() => {}) });
  const started = Date.now();
  assert.deepEqual((await open({ component: "launcher" })).place, { output: "HDMI-A-1" }, "the last known one");
  assert.ok(Date.now() - started < 1500);
});

test("the Assistant's pill: the pressed orb's monitor, the active one from the keyboard, unmoved from the avatar or on closing", async () => {
  const { service, sent } = fixture();
  const place = async options => { await openAssistantVoice(service.appServer, options); const last = sent.at(-1); assert.equal(last.name, VOICE_OVERLAY_EVENT); return last.payload.place; };
  assert.deepEqual(await place({ source: "panel", surface: "panel_top" }), { surface: "panel_top" });
  assert.deepEqual(await place({ source: "shortcut", action: "toggle" }), { output: "eDP-1" });
  assert.equal(await place({ source: "avatar" }), undefined);
  assert.equal(await place({ source: "panel", surface: "panel_top", action: "close" }), undefined);
});

test("the page converts a window's popup exactly as the server does", () => {
  for (const k of [1, 1.18, 0.8]) for (const dpr of [1, 1.693, 2]) {
    const space = { origin: { x: 210, y: 99 }, rect: { x: 12, y: 34, width: 56, height: 78 }, sourceDpr: 2 }, insets = { top: 48, left: 16 };
    assert.deepEqual(windowAnchorInPage({ ...space, insets, cssPerLogical: k, dpr }),
      windowAnchorInHost({ ...space, insets, hostScale: { cssPerLogical: k, devicePixelRatio: dpr } }));
  }
});
