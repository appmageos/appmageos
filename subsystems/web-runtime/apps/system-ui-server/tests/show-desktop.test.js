// "Show me the desktop" (corpus run 7, 2026-12-05): the result said showingDesktop: false
// right after hiding every window, the agent toggled again, and the windows came back. With
// show: true asking twice changes nothing, and the answer is read back from the windows.
import { test } from "node:test";
import assert from "node:assert/strict";
import DesktopWindowService from "../src/server/services/DesktopWindowService.js";

function fakeService(windows) {
  const service = Object.create(DesktopWindowService.prototype);
  service.log = { warn() {}, info() {}, debug() {}, error() {} };
  service.minimizedByShowDesktop = [];
  service.listCompositorWindows = async () => windows.map((w) => ({ ...w }));
  service.performWindowAction = async ({ id, action }) => { windows.find((w) => w.id === id).minimized = action === "minimize"; };
  return service;
}

test("showing the desktop reports showingDesktop: true, and asking again changes nothing", async () => {
  const windows = [{ id: "a", minimized: false }, { id: "b", minimized: false }];
  const service = fakeService(windows);
  const first = await service.toggleShowDesktop({ show: true });
  assert.equal(first.showingDesktop, true);
  assert.equal(first.verified, true);
  const again = await service.toggleShowDesktop({ show: true });
  assert.equal(again.showingDesktop, true);
  assert.equal(again.changed, false);
  assert.ok(windows.every((w) => w.minimized), "the windows stay hidden");
  const back = await service.toggleShowDesktop({ show: false });
  assert.equal(back.showingDesktop, false);
  assert.ok(windows.every((w) => !w.minimized), "the hidden windows come back");
});

test("without show it still toggles (the keyboard shortcut and the panel button)", async () => {
  const windows = [{ id: "a", minimized: false }];
  const service = fakeService(windows);
  assert.equal((await service.toggleShowDesktop()).showingDesktop, true);
  assert.equal((await service.toggleShowDesktop()).showingDesktop, false);
});
