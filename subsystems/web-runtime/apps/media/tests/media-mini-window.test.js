// Media's picture-in-picture is the OS mini window (no browser PiP in WebKitGTK).
import test from "node:test";
import assert from "node:assert/strict";
import { mediaComponent } from "./helpers/media-component-fixture.js";
import { UiController } from "../../system-ui-server/src/client/core/UiController.js";

test("the PiP command toggles the window's mini mode and back", async () => {
  const app = mediaComponent();
  assert.equal(app.config.mini?.width, 480, "Media opts in with a 480 px mini window");
  const controller = Object.create(UiController.prototype);
  controller.commands = new Map(); controller.controls = new Map();
  controller.semanticState = () => ({ controllerInstanceId: "fixture", generation: 1, readinessPhase: "ready" });
  app.uiController = controller;
  app.initializeCapabilities();
  app.markCapabilitiesReady();
  await assert.rejects(app.playbackPipToggle(), (e) => e.code === "CONTROL_NOT_ACTIONABLE", "nothing playing: nothing to show small");
  app.playbackState.currentTrack = { kind: "video", title: "clip" };
  const tabs = [];
  app.workspaceState = { activeTab: "music" };
  app.workspace = { navigateToTab: async (tab) => { tabs.push(tab); app.workspaceState.activeTab = tab; } };
  let mode = "normal";
  const calls = [];
  Object.defineProperty(app, "windowMode", { get: () => mode, configurable: true });
  app.setWindowMode = async (next) => { calls.push(next); mode = next; return next; };
  assert.deepEqual((await app.playbackPipToggle()).result, { wasMode: "normal" });
  assert.equal(mode, "mini");
  assert.deepEqual((await app.playbackPipToggle()).result, { wasMode: "mini" });
  assert.deepEqual(calls, ["mini", "normal"]);
  assert.deepEqual(tabs, ["video", "music"], "the video shows in the mini window; Expand goes back to the view it left");
  app.destroy();
});
