// Owner's coordinator, 2026-12-17: the avatar floated over a full-screen film while the panel and dock were gone. It
// steps aside on an output a full-screen window covers, comes back after, and still shows when the Assistant is called.
import test from "node:test";
import assert from "node:assert/strict";
import { fullscreenCovers } from "../src/client/FullscreenWindows.js";
import { AgentAvatarLayer } from "../src/client/components/avatar/AgentAvatarLayer.js";
import { AgentAvatarController } from "../src/client/components/avatar/core/AgentAvatarController.js";
import { OsSystemOverlay } from "../src/client/components/overlays/OsSystemOverlay.js";
import { registerAvatarRegion, computeRegions } from "../src/client/components/overlays/OverlayInteractionRegionManager.js";

globalThis.window ??= { innerWidth: 1536, innerHeight: 864 };
const ws = (output, x = 0) => ({ output, x, y: 0 });
const film = (extra = {}) => ({ id: "film", fullscreen: true, active: true, workspace: ws("eDP-1"), ...extra });
const other = (extra = {}) => ({ id: "other", fullscreen: false, active: false, workspace: ws("eDP-1"), ...extra });
const state = (current = 0, activeOutput = "eDP-1") => ({ activeOutput, targets: ["eDP-1", "HDMI-A-1"].flatMap(output => [0, 1].map(x => ({ output, workspaceX: x, workspaceY: 0, current: output === "eDP-1" ? x === current : x === 0 }))) });

test("a full-screen window covers its own output's current workspace only", () => {
  const rows = [
    [[film()], "eDP-1", 0, true, "the film's screen"],
    [[film()], "HDMI-A-1", 0, false, "the other screen has nothing full screen"],
    [[film({ active: false }), other({ active: true, workspace: ws("HDMI-A-1") })], "eDP-1", 0, true, "working on the other screen does not uncover the film"],
    [[film({ active: false })], "eDP-1", 0, true, "a menu took the keyboard: still covered"],
    [[film({ active: false }), other({ active: true })], "eDP-1", 0, false, "another window in front: the panel is back, so is the avatar"],
    [[film({ active: false })], "eDP-1", 1, false, "another workspace"],
    [[film({ minimized: true })], "eDP-1", 0, false, "minimized"],
    [[film({ workspace: undefined })], "eDP-1", 0, true, "output unknown: the active window counts"],
    [[film({ workspace: undefined, active: false })], "eDP-1", 0, false, "output unknown and not active"],
    [null, "eDP-1", 0, false, "no window list yet"],
  ];
  for (const [windows, output, current, want, label] of rows) assert.equal(fullscreenCovers(windows, { output, state: state(current) }), want, label);
  assert.equal(fullscreenCovers([film()]), true, "the orb's page knows no output: the active window");
  assert.equal(fullscreenCovers([film({ active: false })]), false);
});

function avatar() {
  const handlers = {};
  const layer = new AgentAvatarLayer({ mountRoot: {}, rpc: async () => ({}), socket: { on: (n, f) => { handlers[n] = f; }, off() {} } });
  let visible = true;
  layer.controller = { getState: () => ({ visible, position: { x: 1, y: 2 } }), hide: () => { visible = false; }, show: () => { visible = true; }, speak: async () => {}, goAway() {}, disable() {} };
  layer._dom = { layer: { style: { display: "" }, remove() {} }, canvas: { style: {}, width: 0 }, bubble: null };
  layer._positionBubble = () => {};
  layer._enabledCached = true;
  layer._followAssistantVoice();
  const shown = () => { assert.equal(layer._dom.layer.style.display === "", visible, "drawn and recorded agree"); return visible; };
  return { layer, shown, pill: open => handlers["assistant:voice-pill"]({ kind: "state", value: { open } }), layout: handlers["desktop-window-layout-changed"] };
}

test("hidden with its click region while covered, back afterwards", () => {
  const { layer, shown } = avatar();
  registerAvatarRegion("avatar", { x: 1, y: 2, width: 320, height: 500 });
  layer.setCovered(true);
  assert.equal(shown(), false);
  assert.equal(computeRegions().length, 0, "no dead click area over the film");
  layer.setCovered(false);
  assert.equal(shown(), true);
  layer.dispose();
});

test("calling the Assistant shows it over the film until the conversation ends", () => {
  const { layer, shown, pill } = avatar();
  layer.setCovered(true);
  pill(true); assert.equal(shown(), true);
  pill(false); assert.equal(shown(), false);
  layer.setCovered(false); assert.equal(shown(), true);
  layer.dispose();
});

test("what the Assistant has it do is seen, then it steps aside again; asked to show, it stays", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { layer, shown } = avatar();
  layer.setCovered(true);
  await layer._runAvatarControl({ action: "speak", text: "Hello" });
  assert.equal(shown(), true, "still there as the line ends");
  t.mock.timers.tick(4000); assert.equal(shown(), false);
  await layer._runAvatarControl({ action: "show" });
  t.mock.timers.tick(60000); assert.equal(shown(), true);
  layer.setCovered(false); layer.setCovered(true); assert.equal(shown(), false, "the next film hides it again");
  layer.dispose();
});

test("the end of a film never brings back an avatar that was hidden or stepped out", async () => {
  const { layer, shown, pill, layout } = avatar();
  layer.setCovered(true);
  await layer._runAvatarControl({ action: "hide" });
  pill(true); assert.equal(shown(), false, "hidden on request stays hidden");
  pill(false); layer.setCovered(false); assert.equal(shown(), false);
  await layer._runAvatarControl({ action: "show" }); clearTimeout(layer._actionTimer); layer._call("action", false);
  layer.setCovered(true); assert.equal(shown(), false, "a show from before the film does not count over it");
  layout({ layout: "side-by-side", placed: ["a"] });
  layer.setCovered(false); assert.equal(shown(), false, "still stepped out");
  layout({ layout: "restore" }); assert.equal(shown(), true);
  layer._enabledCached = false; layer.setCovered(true); layer._dom.layer.style.display = "none"; layer.setCovered(false);
  assert.equal(layer._dom.layer.style.display, "none", "turned off stays off");
  layer.dispose();
});

test("the overlay feeds it the windows, the workspaces and its own output", () => {
  const seen = [];
  const view = Object.assign(Object.create(OsSystemOverlay.prototype), { activeOverlay: "menu", avatarLayer: { setCovered: v => seen.push(v) } });
  view.noteWindows([film()]);
  view.noteCompositorState(state(0));
  view.noteCompositorState(state(1)); // switched workspace
  view.noteCompositorState(state(0));
  view._overlayOutput = "HDMI-A-1"; view.updateAvatarCover();
  view.noteWindows([]);
  assert.deepEqual(seen, [true, true, false, true, false, false]);
});

test("an avatar that is shown again is drawn again, also after its drawing went to sleep", () => {
  const controller = Object.create(AgentAvatarController.prototype);
  let tier = "dormant"; // 30 s without anything to do: no more frames, the last picture stands until the layer is hidden
  Object.assign(controller, { state: { patch() {} }, lifecycle: { isEnabled: true, wake: (next) => { tier = next || "active"; } } });
  controller.hide();
  assert.equal(tier, "dormant");
  controller.show();
  assert.equal(tier, "active");
});
