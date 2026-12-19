// Directed avatar moves (for scripted tours and videos): fractions of the desktop -> a clamped glide that
// pauses wandering, with the caller's timing.
import test from "node:test";
import assert from "node:assert/strict";
import { AvatarPositionController } from "../src/client/components/avatar/core/AvatarPositionController.js";
import { AvatarRoutineController } from "../src/client/components/avatar/routines/AvatarRoutineController.js";

globalThis.window ??= { innerWidth: 1536, innerHeight: 864 };
const { AgentAvatarController } = await import("../src/client/components/avatar/core/AgentAvatarController.js");

test("glideTo places the avatar's centre at the given fraction, clamped, through the routine", async () => {
  const positionController = new AvatarPositionController();
  positionController.setFootprint(160, 250);
  const calls = [];
  const fake = {
    positionController,
    routine: { requestMoveTo: async (point, holdMs, opts) => calls.push({ point, holdMs, opts }) },
    state: { get: () => ({ position: calls.at(-1)?.point }) },
  };
  await AgentAvatarController.prototype.glideTo.call(fake, { x: 0.5, y: 0.5, durationMs: 1500 });
  assert.equal(calls[0].point.x, 1536 / 2 - 80);
  assert.equal(calls[0].point.y, 864 / 2 - 125);
  assert.deepEqual(calls[0].opts, { durationMs: 1500 });
  assert.equal(calls[0].holdMs, 60000);
  await AgentAvatarController.prototype.glideTo.call(fake, { x: 1, y: 1 });
  assert.ok(calls[1].point.x <= 1536 - 160 && calls[1].point.y <= 864 - 250, "never off screen");
  assert.equal(await AgentAvatarController.prototype.glideTo.call(fake, { x: "left" }), null);
});

test("a directed glide takes the requested time; wandering keeps walking speed", () => {
  const moves = [];
  const routine = Object.create(AvatarRoutineController.prototype);
  routine._running = true;
  routine.lifecycle = { wake() {} };
  routine.controller = { getState: () => ({ position: { x: 0, y: 0 } }), setMoving() {}, moveTo: p => moves.push(p) };
  let started = null;
  globalThis.performance ??= { now: () => 0 };
  globalThis.requestAnimationFrame = fn => { started ??= fn; return 1; };
  routine._hoverGlideTo({ x: 600, y: 0 }, 3000);
  started(performance.now() + 1500); // halfway through a 3 s glide
  assert.ok(Math.abs(moves.at(-1).x - 300) < 1, `expected the midpoint at half time, got ${moves.at(-1).x}`);
});

test("an awaited action is reported done only after it has finished (speech played to the end)", async () => {
  const { AgentAvatarLayer } = await import("../src/client/components/avatar/AgentAvatarLayer.js");
  const order = [];
  const fake = { _runAvatarControl: async () => { await new Promise(r => setTimeout(r, 20)); order.push("spoken"); },
    rpc: async (method, params) => { order.push([method, params.requestId, params.error]); } };
  await AgentAvatarLayer.prototype._handleAvatarControl.call(fake, { action: "speak", text: "hi", requestId: "r1" });
  assert.deepEqual(order, ["spoken", ["AiAgentRpc.avatarActionDone", "r1", undefined]]);
  order.length = 0;
  fake._runAvatarControl = async () => { throw new Error("no model"); };
  await AgentAvatarLayer.prototype._handleAvatarControl.call(fake, { action: "show", requestId: "r2" });
  assert.deepEqual(order, [["AiAgentRpc.avatarActionDone", "r2", "no model"]]);
  order.length = 0;
  fake._runAvatarControl = async () => order.push("ran");
  await AgentAvatarLayer.prototype._handleAvatarControl.call(fake, { action: "show" });
  assert.deepEqual(order, ["ran"], "nothing reported when nobody waits");
});
