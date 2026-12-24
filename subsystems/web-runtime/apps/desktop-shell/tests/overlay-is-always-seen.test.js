// What was asked for is seen: when the overlay does not get to the monitor it was called from, or is on no monitor at
// all, it goes to the main one within about a second; and a question is reported only when it is on a screen.
import test from "node:test";
import assert from "node:assert/strict";
import { OverlayPlacement } from "../src/client/components/overlays/OverlayPlacement.js";
import { OsSystemOverlay } from "../src/client/components/overlays/OsSystemOverlay.js";

/** A shell whose overlay gets to the `reachable` monitors only. */
function shell({ on = null, reachable = [] } = {}) {
  const sent = [];
  const world = { on, sent };
  world.placement = new OverlayPlacement({
    view: () => ({ innerWidth: 1, innerHeight: 1 }), layoutMs: 1, arriveMs: 40,
    currentOutput: () => world.on,
    configure: (properties) => {
      sent.push(properties);
      const wanted = properties.output || { desktop: "eDP-1", panel_top: "HDMI-A-1" }[properties.outputOf] || world.on;
      if (!wanted || !(wanted === world.on || reachable.includes(wanted))) return;
      setTimeout(() => { world.on = wanted; world.placement.arrived(wanted); }, 5);
    }
  });
  return world;
}

test("a monitor that is not reached: the overlay is shown on the main one", async () => {
  const world = shell({ reachable: ["eDP-1"] });
  assert.deepEqual(await world.placement.place({ surface: "panel_top" }), { placed: false, moved: true });
  assert.equal(world.on, "eDP-1");
  assert.equal(world.sent.at(-1).visible, true);
});

test("an overlay on no monitor is put on the main one; on one, it stays", async () => {
  const lost = shell({ reachable: ["eDP-1"] });
  assert.equal(await lost.placement.onScreen(), true);
  assert.equal(lost.on, "eDP-1");
  const fine = shell({ on: "HDMI-A-1", reachable: ["eDP-1"] });
  assert.equal(await fine.placement.onScreen(), true);
  assert.equal(fine.on, "HDMI-A-1");
  assert.equal(await shell().placement.onScreen(), false);
});

test("a question is reported as shown only from a screen, and only while it is the open one", async () => {
  const report = async (world, active) => {
    const calls = [];
    const view = Object.assign(Object.create(OsSystemOverlay.prototype), {
      _placement: world.placement, activeTransient: { requestId: active }, log: { warn() {} }, rpc: async (...call) => { calls.push(call); }
    });
    await view.reportShown({ requestId: "q", generation: 3 });
    return calls;
  };
  assert.deepEqual(await report(shell({ on: "eDP-1" }), "q"), [["DesktopWindowRpc.reportTransientShown", { requestId: "q", generation: 3 }]]);
  assert.deepEqual(await report(shell({ on: "eDP-1" }), "other"), []);
  assert.deepEqual(await report(shell(), "q"), []);
});
