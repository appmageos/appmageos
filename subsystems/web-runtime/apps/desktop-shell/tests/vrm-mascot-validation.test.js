// subsystems/web-runtime/apps/system-ui-server/tests/vrm-mascot-validation.test.js
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Set up minimal browser globals for three-vrm parser
global.self = global;
global.createImageBitmap = async () => ({ width: 128, height: 128, close() {} });
global.document = {
  createElement: (tag) => {
    if (tag === "img") return { set src(v) { setTimeout(() => this.onload && this.onload(), 1); } };
    if (tag === "canvas") return { getContext: () => ({ drawImage: () => {}, getImageData: () => ({ data: new Uint8Array(128 * 128 * 4) }) }) };
    return {};
  }
};
global.URL = global.URL || { createObjectURL: () => "blob:test", revokeObjectURL: () => {} };

import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { VRMLoaderPlugin } from "@pixiv/three-vrm";
import { AvatarAnimationRegistry } from "@appmage/app-sdk/avatar-data";
import { AvatarProceduralAnimator } from "../src/client/components/avatar/animation/AvatarProceduralAnimator.js";
import { AvatarLipSyncController } from "../src/client/components/avatar/animation/AvatarLipSyncController.js";
import { AvatarModelRegistry } from "../src/client/components/avatar/models/AvatarModelRegistry.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SPARK_VRM_PATH = path.join(__dirname, "../assets/avatar/models/AppMage_Spark_v2.vrm");

test("AppMage Spark VRM binary exists and has non-zero size", () => {
  assert.ok(fs.existsSync(SPARK_VRM_PATH), "AppMage_Spark_v2.vrm must exist in assets");
  const stats = fs.statSync(SPARK_VRM_PATH);
  assert.ok(stats.size > 100 * 1024, `Size should be > 100KB, got ${stats.size} bytes`);
});

test("AppMage Spark VRM is registered in AvatarModelRegistry", () => {
  const registry = new AvatarModelRegistry();
  assert.ok(registry.hasAny(), "Model registry should have models");
  const spark = registry.get("appmage-spark-v2");
  assert.ok(spark, "Spark V2 model must exist in registry");
  assert.equal(spark.displayName, "AppMage Spark V2 (Enhanced & Articulated)");
  assert.equal(spark.builtIn, true);
  assert.equal(registry.getDefault()?.id, "appmage-spark-v2", "Spark V2 must be default avatar");
});

test("AppMage Spark VRM parses with @pixiv/three-vrm and validates humanoid bones and model-sheet expressions", async () => {
  const buf = fs.readFileSync(SPARK_VRM_PATH);
  const arrayBuf = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);

  const loader = new GLTFLoader();
  loader.register((parser) => new VRMLoaderPlugin(parser));

  const gltf = await new Promise((resolve, reject) => {
    loader.parse(arrayBuf, "", resolve, reject);
  });

  const vrm = gltf.userData.vrm;
  assert.ok(vrm, "VRM instance must be present on gltf.userData");
  assert.equal(vrm.meta?.title || vrm.meta?.name, "AppMage Spark V2");

  // Validate Humanoid Rigging (Shoulders, Arms, Hands, Legs/Thruster)
  const requiredBones = [
    "hips", "spine", "chest", "neck", "head",
    "leftShoulder", "leftUpperArm", "leftLowerArm", "leftHand",
    "rightShoulder", "rightUpperArm", "rightLowerArm", "rightHand",
    "leftUpperLeg", "leftLowerLeg", "rightUpperLeg", "rightLowerLeg"
  ];
  for (const bone of requiredBones) {
    const node = vrm.humanoid?.getNormalizedBoneNode(bone);
    assert.ok(node, `Bone '${bone}' must be mapped in AppMage Spark humanoid skeleton`);
  }

  // Validate Official Model Sheet Expressions
  const exprManager = vrm.expressionManager;
  assert.ok(exprManager, "VRM expression manager must be present");

  const modelSheetExpressions = [
    "neutral", "happy", "Excited", "Thinking", "Surprised", "Warning", "Sleepy",
    "blink", "aa", "ih", "ou", "ee", "oh",
    "lookUp", "lookDown", "lookLeft", "lookRight"
  ];

  for (const exprName of modelSheetExpressions) {
    const expr = exprManager.getExpression(exprName);
    assert.ok(expr, `Expression '${exprName}' from model sheet must exist in Spark VRM`);
  }

  // Test setting model-sheet expression weights
  exprManager.setValue("Excited", 1.0);
  exprManager.setValue("Thinking", 1.0);
  exprManager.setValue("Warning", 1.0);
  exprManager.update();

  assert.equal(exprManager.getValue("Excited"), 1.0);
  assert.equal(exprManager.getValue("Thinking"), 1.0);
  assert.equal(exprManager.getValue("Warning"), 1.0);

  // Test Procedural Animations (Wave, Pointing, Cheer)
  const animator = new AvatarProceduralAnimator();
  animator.setVrm(vrm);
  animator.play("cheer");
  animator.update(0.1);
  assert.equal(animator.currentAnim, "cheer");

  // Test Lip-sync Controller
  const lipSync = new AvatarLipSyncController();
  lipSync.setVrm(vrm);
  lipSync.setAmplitude(0.9);
  lipSync.update(0.05);
  assert.ok(lipSync._isSpeaking);

  vrm.update(0.016);
});

test("AppMage Spark V2 VRM binary exists, parses with articulated limbs, themes and patterns", async () => {
  const SPARK_V2_PATH = path.join(__dirname, "../assets/avatar/models/AppMage_Spark_v2.vrm");
  assert.ok(fs.existsSync(SPARK_V2_PATH), "AppMage_Spark_v2.vrm must exist in assets");
  const stats = fs.statSync(SPARK_V2_PATH);
  assert.ok(stats.size > 500 * 1024, `Size should be > 500KB, got ${stats.size} bytes`);

  const buf = fs.readFileSync(SPARK_V2_PATH);
  const arrayBuf = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);

  const loader = new GLTFLoader();
  loader.register((parser) => new VRMLoaderPlugin(parser));

  const gltf = await new Promise((resolve, reject) => {
    loader.parse(arrayBuf, "", resolve, reject);
  });

  const vrm = gltf.userData.vrm;
  assert.ok(vrm, "VRM instance must be present");
  assert.equal(vrm.meta?.title || vrm.meta?.name, "AppMage Spark V2");

  // Validate theme application
  const { AVATAR_THEMES, AVATAR_PATTERNS, AVATAR_SIZES, applyThemeToVrm, applyPatternToVrm } = await import(
    "../../system-ui-server/src/client/core/avatar/AvatarThemeCatalog.js"
  );
  assert.ok(AVATAR_THEMES.length >= 12, "Should have 12 or more curated themes");
  assert.equal(AVATAR_PATTERNS.length, 11, "Should have 11 pattern options (10 styles + clean)");
  assert.equal(AVATAR_SIZES.length, 4, "Should have 4 size presets (Compact 50%, Mini 70%, Standard 100%, Grand 130%)");
  assert.equal(AVATAR_SIZES[0].id, "compact", "Compact 50% should be default");

  // Apply theme
  applyThemeToVrm(vrm, "imperial_gold", THREE);
  // Apply pattern
  applyPatternToVrm(vrm, "clean");
  applyPatternToVrm(vrm, "continents");

  vrm.update(0.016);
});

test("AppMage Halo VRM binary exists, registers in catalog, parses with full humanoid skeleton and all emotions", async () => {
  const HALO_VRM_PATH = path.join(__dirname, "../assets/avatar/models/AppMage_Halo.vrm");
  assert.ok(fs.existsSync(HALO_VRM_PATH), "AppMage_Halo.vrm must exist in assets");
  const stats = fs.statSync(HALO_VRM_PATH);
  assert.ok(stats.size > 500 * 1024, `Size should be > 500KB, got ${stats.size} bytes`);

  const registry = new AvatarModelRegistry();
  const halo = registry.get("appmage-halo");
  assert.ok(halo, "Halo model must exist in AvatarModelRegistry");
  assert.equal(halo.displayName, "AppMage Halo (Glowing Energy Ring)");
  assert.equal(halo.builtIn, true);

  const buf = fs.readFileSync(HALO_VRM_PATH);
  const arrayBuf = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);

  const loader = new GLTFLoader();
  loader.register((parser) => new VRMLoaderPlugin(parser));

  const gltf = await new Promise((resolve, reject) => {
    loader.parse(arrayBuf, "", resolve, reject);
  });

  const vrm = gltf.userData.vrm;
  assert.ok(vrm, "VRM instance must be present");
  assert.equal(vrm.meta?.title || vrm.meta?.name, "AppMage Halo");

  // Validate Humanoid skeleton
  const requiredBones = [
    "hips", "spine", "chest", "neck", "head",
    "leftShoulder", "leftUpperArm", "leftLowerArm", "leftHand",
    "rightShoulder", "rightUpperArm", "rightLowerArm", "rightHand",
    "leftUpperLeg", "leftLowerLeg", "leftFoot",
    "rightUpperLeg", "rightLowerLeg", "rightFoot"
  ];
  for (const bone of requiredBones) {
    const node = vrm.humanoid?.getNormalizedBoneNode(bone);
    assert.ok(node, `Bone '${bone}' must be mapped in AppMage Halo skeleton`);
  }

  // Validate Expressions
  const exprManager = vrm.expressionManager;
  assert.ok(exprManager, "ExpressionManager must exist");

  const expressions = [
    "neutral", "happy", "angry", "sad", "relaxed",
    "Excited", "Thinking", "Warning", "Sleepy", "HeartEyes",
    "DeadEyes", "EvilGrin", "Cry", "Frustrated",
    "blink", "blinkLeft", "blinkRight",
    "aa", "ih", "ou", "ee", "oh",
    "lookUp", "lookDown", "lookLeft", "lookRight",
    "TwistCW", "TwistCCW", "WarpWave", "WarpStretchX", "WarpStretchY"
  ];

  for (const expr of expressions) {
    assert.ok(exprManager.getExpression(expr), `Expression '${expr}' must exist in Halo VRM`);
  }

  vrm.update(0.016);
});


