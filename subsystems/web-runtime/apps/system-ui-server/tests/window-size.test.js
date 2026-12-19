// An app window that resizes itself (a mode change, mini mode) asks through one path,
// and a window that grows past the screen's edge is slid back onto it by the compositor.
// Seen live: Calculator at x=803 on a 1536 px screen grew to 880 px for scientific + tape and its
// tape ran off the right edge.
import test from "node:test";
import assert from "node:assert/strict";
import { clampWindowSize, onScreenRect, keepWindowOnScreen } from "../src/client/components/app-shell/WindowSize.js";

const screen = { width: 1536, height: 864 };

test("a window that still fits stays where it is", () => {
  assert.equal(onScreenRect({ localX: 803, localY: 202 }, { width: 600, height: 580 }, screen), null);
});

test("a window that grows past the right edge slides left, keeping its size", () => {
  assert.deepEqual(onScreenRect({ localX: 803, localY: 202 }, { width: 880, height: 580 }, screen), { x: 656, y: 202, width: 880, height: 580 });
});

test("past the bottom it slides up; larger than the screen it is capped", () => {
  assert.deepEqual(onScreenRect({ localX: 10, localY: 500 }, { width: 400, height: 580 }, screen), { x: 10, y: 284, width: 400, height: 580 });
  assert.deepEqual(onScreenRect({ localX: 10, localY: 10 }, { width: 2000, height: 900 }, screen), { x: 0, y: 0, width: 1536, height: 864 });
});

test("sizes are whole pixels and never under the shell's minimum", () => {
  assert.deepEqual(clampWindowSize({ width: 100.4, height: 50 }), { width: 240, height: 200 });
});

test("keepWindowOnScreen places only its own window, only when it runs off", async () => {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push([method, params]);
    if (method === "DesktopWindowRpc.listCompositorViews") return { views: [
      { title: "Files | singleton-org.appmage.Files", localX: 1400, localY: 0 },
      { title: "Calculator | singleton-org.appmage.Calculator - AppMageOS", localX: 803, localY: 202 }] };
    return { ok: true };
  };
  const placed = await keepWindowOnScreen({ rpc, appId: "org.appmage.Calculator", windowInstanceId: "singleton-org.appmage.Calculator", width: 880, height: 580, screen: { availWidth: 1536, availHeight: 864 } });
  assert.deepEqual(placed, { x: 656, y: 202, width: 880, height: 580 });
  assert.deepEqual(calls[1], ["DesktopWindowRpc.placeWindow", { app: "org.appmage.Calculator", rect: placed }]);
  calls.length = 0;
  assert.equal(await keepWindowOnScreen({ rpc, appId: "org.appmage.Calculator", windowInstanceId: "singleton-org.appmage.Calculator", width: 360, height: 580, screen: { availWidth: 1536, availHeight: 864 } }), null);
  assert.equal(calls.length, 1, "no placement when it fits");
});
