import test from "node:test";
import assert from "node:assert/strict";

import { AvatarAnimationRegistry, ANIMATION_CATEGORIES } from "@appmage/app-sdk/avatar-data";
import { AvatarLipSyncController } from "../src/client/components/avatar/animation/AvatarLipSyncController.js";
import { AvatarProceduralAnimator } from "../src/client/components/avatar/animation/AvatarProceduralAnimator.js";
import { AvatarGestureController } from "../src/client/components/avatar/animation/AvatarGestureController.js";

test("AvatarAnimationRegistry registers all 20+ motions across categories", () => {
  const registry = new AvatarAnimationRegistry();
  const list = registry.list();
  assert.ok(list.length >= 20, `Expected at least 20 animations, got ${list.length}`);

  const categories = registry.listCategories();
  assert.ok(categories.length >= 4, "Expected at least 4 categories (emotes, idles, locomotion, dances)");

  const emotes = registry.listByCategory("emotes");
  assert.ok(emotes.some(a => a.id === "wave"));
  assert.ok(emotes.some(a => a.id === "cheer"));
  assert.ok(emotes.some(a => a.id === "salute"));
  assert.ok(emotes.some(a => a.id === "shrug"));

  const dances = registry.listByCategory("dances");
  assert.ok(dances.some(a => a.id === "dance"));
  assert.ok(dances.some(a => a.id === "idol_dance"));
  assert.ok(dances.some(a => a.id === "victory_pose"));
});

test("AvatarLipSyncController computes smooth multi-vowel visemes from amplitude", () => {
  const lipSync = new AvatarLipSyncController();
  const values = {};
  const mockVrm = {
    expressionManager: {
      setValue: (name, val) => { values[name] = val; },
    },
  };

  lipSync.setVrm(mockVrm);
  lipSync.setAmplitude(0.85);
  lipSync.update(0.05);

  assert.ok(values.aa !== undefined, "Viseme 'aa' must be set");
  assert.ok(values.ih !== undefined, "Viseme 'ih' must be set");
  assert.ok(values.ou !== undefined, "Viseme 'ou' must be set");
  assert.ok(values.ee !== undefined, "Viseme 'ee' must be set");
  assert.ok(values.oh !== undefined, "Viseme 'oh' must be set");

  lipSync.setAmplitude(0);
  lipSync.setSpeaking(false);
  for (let i = 0; i < 20; i++) {
    lipSync.update(0.05);
  }
  assert.equal(values.aa, 0, "Viseme 'aa' must close to 0 when speech ends");
});

test("AvatarGestureController plays dynamic animations and cancels cleanly", () => {
  const gestures = new AvatarGestureController();
  const list = gestures.availableAnimations();
  assert.ok(list.length >= 20);

  const mockBones = {};
  const mockVrm = {
    humanoid: {
      getNormalizedBoneNode: (name) => {
        if (!mockBones[name]) {
          mockBones[name] = {
            position: { x: 0, y: 0.85, z: 0, set(x, y, z) { this.x = x; this.y = y; this.z = z; }, copy(v) { this.x = v.x; this.y = v.y; this.z = v.z; }, clone() { return { ...this }; } },
            rotation: { x: 0, y: 0, z: 0, set(x, y, z) { this.x = x; this.y = y; this.z = z; } },
          };
        }
        return mockBones[name];
      },
    },
  };

  gestures.setVrm(mockVrm);
  const started = gestures.play("cheer");
  assert.equal(started, true);
  assert.equal(gestures.isPlaying, true);

  gestures.update(0.1);
  assert.ok(mockBones.hips.position.y >= 0.85, "Hips should not drop below bind height");

  gestures.cancel();
  assert.equal(gestures.isPlaying, false);
});
