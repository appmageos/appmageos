// Nobody is watched without seeing it: where no panel certainly shows the sign of an open remote session, it has a
// small surface of its own on every monitor, above every window.
import test from "node:test";
import assert from "node:assert/strict";
import { OS_PRESETS } from "@appmage/app-sdk/presets";
import { RemoteSignSurfaces, signOutputs } from "../src/client/RemoteSignSurfaces.js";

const outputs = [{ name: "eDP-1", main: true }, { name: "HDMI-A-1", main: false }];
const both = ["eDP-1", "HDMI-A-1"];
const layout = (right) => ({ left: ["launcher"], center: ["dock"], right });
const status = { id: "main", layout: layout(["tray", "clock"]) };
const dock = { id: "dock", layout: layout([]) };
const sessions = [{ sessionId: "s1", mode: "shadow", viewer: "yes" }];
const film = (output, extra = {}) => ({ fullscreen: true, active: true, workspace: { output, x: 0, y: 0 }, ...extra });
const state = { targets: both.map((output) => ({ output, workspaceX: 0, workspaceY: 0, current: true })) };
const on = ({ panels = [status], second = panels, ...known }) => signOutputs({ sessions, panels: (output) => (output.main ? panels : second), outputs, state, ...known });

test("a visible panel with a status area is enough on its own monitor; every other monitor shows the sign itself", () => {
  const rows = [
    [{}, [], "in the panel"],
    [{ panels: [dock, status] }, [], "one of the panels has it"],
    [{ sessions: [], panels: [] }, [], "no session"],
    [{ panels: [] }, both, "no panel at all"],
    [{ panels: [dock] }, both, "no status area"],
    [{ panels: [{ ...status, autoHide: true }] }, both, "a panel that hides itself"],
    [{ panels: [{ id: "old" }] }, both, "a panel whose layout is not known"],
    [{ windows: [film("eDP-1")] }, ["eDP-1"], "a full-screen window over one panel"],
    [{ windows: [film("HDMI-A-1")] }, ["HDMI-A-1"], "full screen on the other monitor"],
    [{ windows: [film("eDP-1"), film("HDMI-A-1")] }, both, "full screen on both"],
    [{ second: [] }, ["HDMI-A-1"], "no panel on the second monitor, which can be watched too"],
    [{ second: [dock] }, ["HDMI-A-1"], "a panel of its own without a status area"],
    [{ panels: [], second: [status] }, ["eDP-1"], "the panel is only on the second monitor"],
    [{ windows: [film("eDP-1", { minimized: true })] }, [], "a minimized one"],
    [{ experience: true }, both, "a full-screen Experience"],
    [{ sessions: [{ sessionId: "s1", mode: "shadow", viewer: null }], panels: [] }, both, "not known who watches"],
  ];
  for (const [known, want, label] of rows) assert.deepEqual(on(known), want, label);
});

test("every desktop style shows it: in a panel, or by itself", () => {
  for (const [name, preset] of Object.entries(OS_PRESETS)) {
    const panels = Object.entries(preset?.panels || preset?.panel?.panels || {}).map(([id, panel]) => ({ id, ...panel }));
    const inPanel = panels.some((panel) => !panel.autoHide && ["left", "center", "right"].some((s) => (panel.layout?.[s] || []).some((id) => ["tray", "quicksettings", "clock"].includes(id))));
    assert.equal(on({ panels }).length > 0, !inPanel, name);
  }
});

function desk({ panels = [status], answers = {}, left = null } = {}) {
  const heard = {}, open = new Map(left ? [[left, {}]] : []), view = new EventTarget();
  view.__appmageOutputs = outputs;
  const windowManager = {
    createWindow: ({ id, ...config }) => { assert.equal(open.has(id), false, "never twice"); open.set(id, config); },
    configureWindow: (id, properties) => Object.assign(open.get(id), properties),
    destroyWindow: (id) => open.delete(id),
  };
  const now = { panels };
  const surfaces = new RemoteSignSurfaces({ rpc: async (method) => answers[method] ?? null, panels: () => now.panels, windowManager, view });
  const started = surfaces.start({ on: (event, handler) => { heard[event] = handler; } });
  return { heard, open, view, now, surfaces, started, ids: () => [...open.keys()] };
}
const signs = both.map((name) => `remote_sign_${name}`);

test("it follows the session, the windows, the panels and the monitors", async () => {
  const d = desk();
  await d.started;
  d.heard["remote-sign-changed"]({ sessions });
  assert.deepEqual(d.ids(), [], "the panel shows it");
  d.heard["desktop-window-state-changed"]([film("eDP-1")]);
  assert.deepEqual(d.ids(), signs.slice(0, 1), "the other monitor's panel shows it");
  d.heard["desktop-window-state-changed"]([film("eDP-1"), film("HDMI-A-1")]);
  assert.deepEqual(d.ids().sort(), [...signs].sort());
  for (const name of both) {
    const sign = d.open.get(`remote_sign_${name}`);
    assert.deepEqual([sign.layer, sign.output, sign.visible], ["overlay", name, true], "above every window, on its own monitor");
  }
  d.heard["desktop-window-state-changed"]([]);
  assert.deepEqual(d.ids(), []);
  d.now.panels = [];
  d.surfaces.update();
  assert.deepEqual(d.ids(), signs, "the panels were turned off");
  d.view.__appmageOutputs = [outputs[0]];
  d.view.dispatchEvent(new Event("appmage-outputs"));
  assert.deepEqual(d.ids(), signs.slice(0, 1), "a monitor was unplugged");
  d.heard["remote-sign-changed"]({ sessions: [] });
  assert.deepEqual(d.ids(), [], "the session ended");
});

test("a desktop that starts while a session is open asks for it, and an unanswered question hides nothing", async () => {
  const answers = { "RemoteSignRpc.getSessions": { sessions }, "DesktopWindowRpc.listWindows": [film("eDP-1"), film("HDMI-A-1")] };
  const d = desk({ answers });
  await d.started;
  assert.deepEqual(d.ids(), signs);
  delete answers["RemoteSignRpc.getSessions"];
  await d.surfaces.refresh();
  assert.deepEqual(d.ids(), signs);
});

test("an Experience over the whole monitor covers the panel, also one that ran before the page was loaded again", async () => {
  for (const surfaceMode of ["fullscreen", "overlay"]) {
    const answers = { "RemoteSignRpc.getSessions": { sessions }, "ExperienceRuntimeRpc.listSessions": { ok: true, data: [{ id: "e1", surfaceMode }] } };
    const d = desk({ answers });
    await d.started;
    assert.deepEqual(d.ids(), signs, `${surfaceMode}: running already`);
    d.heard["experience:destroy"]({ sessionId: "e1" });
    assert.deepEqual(d.ids(), [], "the panel shows it again");
    d.heard["experience:create"]({ surfaceMode });
    assert.deepEqual(d.ids(), signs, surfaceMode);
    answers["ExperienceRuntimeRpc.listSessions"] = { ok: false };
    await d.surfaces.refresh();
    assert.deepEqual(d.ids(), signs, "not known is not none");
  }
  const window = desk({ answers: { "RemoteSignRpc.getSessions": { sessions }, "ExperienceRuntimeRpc.listSessions": { ok: true, data: [{ surfaceMode: "window" }] } } });
  await window.started;
  assert.deepEqual(window.ids(), [], "an Experience in a window leaves the panel free");
});

test("a sign left by the page before is closed when no session is open", async () => {
  const d = desk({ left: "remote_sign_HDMI-A-1" });
  await d.started;
  assert.deepEqual(d.ids(), []);
  const late = desk({ left: "remote_sign_HDMI-A-1" });
  late.view.__appmageOutputs = undefined;
  await late.started;
  late.view.__appmageOutputs = outputs;
  late.view.dispatchEvent(new Event("appmage-outputs"));
  assert.deepEqual(late.ids(), [], "the monitors were known only later");
});

test("a full-screen Experience opens above everything: the sign opens again, above it", async () => {
  const d = desk({ panels: [] });
  await d.started;
  d.heard["remote-sign-changed"]({ sessions });
  const before = d.open.get(signs[0]);
  d.heard["experience:create"]({ surfaceMode: "fullscreen" });
  assert.notEqual(d.open.get(signs[0]), before);
  assert.deepEqual(d.ids(), signs);
});
