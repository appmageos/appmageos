// Spark points at something on screen (apps chapter, 2026-12-10): `gesture: "point"` with a side or a target x,
// through AiAgentRpc.controlAvatar and `os-cfg avatar gesture point --side|--at`.
import test from "node:test";
import assert from "node:assert/strict";
import { pointGesture, pointPose, POINT_DURATION } from "../src/client/components/avatar/animation/avatarPoint.js";
import { AvatarProceduralAnimator } from "../src/client/components/avatar/animation/AvatarProceduralAnimator.js";
// the shared catalogue in this tree (the package import resolves the installed copy)
import { AvatarAnimationRegistry } from "../../system-ui-server/src/client/core/avatar/AvatarAnimationRegistry.js";

globalThis.window ??= { innerWidth: 1536, innerHeight: 864 };
const { AgentAvatarController } = await import("../src/client/components/avatar/core/AgentAvatarController.js");
const { AvatarPositionController } = await import("../src/client/components/avatar/core/AvatarPositionController.js");
const { AgentAvatarLayer } = await import("../src/client/components/avatar/AgentAvatarLayer.js");

test("which way: the side wins, else the target from where Spark stands, else toward the middle", () => {
  assert.equal(pointGesture({ side: "left" }, 0.1), "point_left");
  assert.equal(pointGesture({ side: "right" }, 0.9), "point_right");
  assert.equal(pointGesture({ x: 0.5 }, 0.88), "point_left", "Spark right of the tiles points back at them");
  assert.equal(pointGesture({ x: 0.5 }, 0.2), "point_right");
  assert.equal(pointGesture({}, 0.8), "point_left");
  assert.equal(pointGesture({}, 0.3), "point_right");
});

test("the pose: the arm on the target's side rises out to that side, the head turns to it, and it eases in and out", () => {
  const mid = POINT_DURATION / 2;
  const left = pointPose("left", mid).bones, right = pointPose("right", mid).bones;
  // Spark faces the camera: its right arm (-X) is on the screen's left; arms rest down, so z < 0 raises the right arm out
  assert.ok(left.rightUpperArm[2] < -1.4 && left.rightUpperArm[2] > -1.9, `right arm out to the screen's left (${left.rightUpperArm[2]})`);
  assert.ok(left.head[1] < -0.2, "head turns toward -X");
  assert.ok(right.leftUpperArm[2] > 1.4 && right.leftUpperArm[2] < 1.9, "left arm out to the screen's right");
  assert.ok(right.head[1] > 0.2);
  assert.ok(Math.abs(left.leftUpperArm[2]) < 0.2 && Math.abs(right.rightUpperArm[2]) < 0.2, "the other arm stays near rest");
  assert.equal(pointPose("left", 0).weight, 0);
  assert.ok(pointPose("left", POINT_DURATION).weight < 1e-9);
  assert.equal(pointPose("left", 1).weight, 1);
});

function fakeHumanoid() {
  const bones = {};
  const node = name => (bones[name] ??= { rotation: { x: 0, y: 0, z: 0, set(x, y, z) { Object.assign(this, { x, y, z }); } }, position: { set() {}, copy() {}, clone() { return this; } }, scale: { set() {} } });
  return { bones, getNormalizedBoneNode: node };
}

test("the animator plays point_left/right as one-shot gestures that end back at idle", () => {
  const animator = new AvatarProceduralAnimator();
  const humanoid = fakeHumanoid();
  animator.setVrm({ humanoid, scene: { scale: { set() {} }, position: { set() {} }, rotation: { set() {} } } });
  let done = false;
  animator.play("point_left", { oneShot: true, onComplete: () => { done = true; } });
  animator.update(1.0);
  assert.ok(humanoid.bones.rightUpperArm.rotation.z < -1.4, `arm raised (${humanoid.bones.rightUpperArm.rotation.z})`);
  assert.ok(humanoid.bones.head.rotation.y < -0.2);
  for (let i = 0; i < 20 && !done; i++) animator.update(0.1);
  assert.equal(done, true, "completes after its duration");
  assert.equal(animator.currentAnim, "hover_idle");
});

test("the shared catalogue lists point_left/right as gestures (one-shot, so an awaited gesture returns)", () => {
  const registry = new AvatarAnimationRegistry();
  for (const id of ["point_left", "point_right"]) assert.equal(registry.get(id)?.category, "emotes", id);
});

test("pointAt aims from where the avatar stands", () => {
  const positionController = new AvatarPositionController();
  positionController.setFootprint(160, 250);
  const played = [];
  const fake = { positionController, state: { get: () => ({ position: { x: 1300, y: 400 } }) }, playAnimation: (id, done) => { played.push(id); return true; } };
  AgentAvatarController.prototype.pointAt.call(fake, { x: 0.5 });
  AgentAvatarController.prototype.pointAt.call(fake, { side: "right" });
  AgentAvatarController.prototype.pointAt.call(fake, {});
  assert.deepEqual(played, ["point_left", "point_right", "point_left"]);
});

test("a controlAvatar gesture point reaches pointAt with its side and target, and is awaited until played", async () => {
  const calls = [];
  const controller = {
    pointAt: (aim, done) => { calls.push(["point", aim]); setTimeout(done, 5); return true; },
    playAnimation: (id, done) => { calls.push(["play", id]); setTimeout(done, 5); return true; },
  };
  const fake = Object.assign(new AgentAvatarLayer({ mountRoot: {}, rpc: async () => ({}) }), { _enabledCached: true, controller });
  await AgentAvatarLayer.prototype._runAvatarControl.call(fake, { action: "gesture", gesture: "point", side: "left" });
  await AgentAvatarLayer.prototype._runAvatarControl.call(fake, { action: "gesture", gesture: "point", x: 0.3, y: 0.5 });
  await AgentAvatarLayer.prototype._runAvatarControl.call(fake, { action: "gesture", gesture: "point_right" });
  clearTimeout(fake._actionTimer);
  assert.deepEqual(calls, [["point", { side: "left", x: undefined }], ["point", { side: undefined, x: 0.3 }], ["play", "point_right"]]);
});
