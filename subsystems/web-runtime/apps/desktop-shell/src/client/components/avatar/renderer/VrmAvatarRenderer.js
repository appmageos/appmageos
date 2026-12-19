// shell/avatar/renderer/VrmAvatarRenderer.js
//
// Owns the Three.js scene/camera/WebGLRenderer for the avatar (spec §10-14,
// §107-110). This is the only class besides VrmModelLoader that imports
// Three.js APIs directly. AgentAvatarController never touches THREE/VRM
// objects (spec §136 — future Agent code must only see the semantic
// controller).
//
// Phase 1/2 scope: static VRM smoke test — mount, size, alpha, render one
// frame per scheduler tick. No animation mixer, no lip sync, no spring-bone
// quality control yet (Phase 3/4/6).

// spec §106. A high pixel ratio + MSAA here was measured costing an entire
// steady 18-25% of a CPU core in WebKitGTK when the render loop ran
// continuously (software/virtio GL path has no cheap MSAA resolve) -- but
// that continuous-loop cost is now gone (AvatarLifecycleController's
// auto-freeze drops the scheduler to 0 FPS at rest), so pixel ratio only
// costs CPU during the avatar's genuinely-active windows (walking,
// gesturing, the first few seconds after enable), not forever. 1.0 read
// visibly blurry/pixelated on a real HiDPI display (confirmed live
// 2026-08-27) -- 1.5 is a better trade now that the "forever" cost is gone;
// antialias stays off (that was the bigger, still-relevant cost, and
// doesn't affect perceived sharpness anywhere near as much as resolution).
import { applyThemeToVrm, applyPatternToVrm } from "@appmage/app-sdk/avatar-data";

const DEFAULT_PIXEL_RATIO_CAP = 1.0;

export class VrmAvatarRenderer {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{log?: object}} [opts]
   */
  constructor(canvas, { log } = {}) {
    this.canvas = canvas;
    this.log = log || null;
    this._THREE = null;
    this._renderer = null;
    this._scene = null;
    this._camera = null;
    this._currentVrm = null;
    this._currentTheme = null;
    this._currentPattern = null;
    this._width = 1;
    this._height = 1;
  }

  /** Must be called after `three` has already been lazy-loaded by the caller. */
  async init(THREE) {
    if (this._renderer) return;
    this._THREE = THREE;

    const renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      alpha: true,
      // antialias MSAA is a major, avoidable per-frame GPU cost on the VM's
      // software/virtio GL path for a small overlay avatar -- see the
      // DEFAULT_PIXEL_RATIO_CAP comment above for the CPU measurement.
      antialias: false,
      powerPreference: "low-power",
      premultipliedAlpha: false,
    });
    renderer.setClearColor(0x000000, 0); // fully transparent clear (spec §11)
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, DEFAULT_PIXEL_RATIO_CAP));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    this._renderer = renderer;

    this._scene = new THREE.Scene();

    // Simple lighting only (spec §107) — no cinematic multi-light rig.
    const hemi = new THREE.HemisphereLight(0xffffff, 0x444455, 1.1);
    const dir = new THREE.DirectionalLight(0xffffff, 0.6);
    dir.position.set(0.4, 1, 0.6);
    this._scene.add(hemi, dir);

    // Proportional framing: 36 FOV at 2.9m distance gives clear head-to-toe
    // visibility filling the 320x500 canvas footprint crisply.
    this._camera = new THREE.PerspectiveCamera(36, (this.canvas.clientWidth || 320) / (this.canvas.clientHeight || 500), 0.1, 20);
    this._camera.position.set(0, 0.82, 2.9);
    this._camera.lookAt(0, 0.82, 0);

    this.resize(this.canvas.clientWidth || 320, this.canvas.clientHeight || 500);
  }

  resize(width, height) {
    if (!this._renderer || !width || !height) return;
    this._width = width;
    this._height = height;
    this._renderer.setSize(width, height, false);
    if (this._camera) {
      this._camera.aspect = width / height;
      this._camera.updateProjectionMatrix();
    }
  }

  /**
   * Calculates the exact 2D pixel coordinate of the avatar's head top on the screen.
   * @param {{x: number, y: number}} canvasScreenPos The 2D top-left position of the canvas on screen
   * @returns {{x: number, y: number}|null}
   */
  getHeadScreenPosition(canvasScreenPos) {
    if (!this._currentVrm?.humanoid || !this._camera || !canvasScreenPos) return null;
    const headNode = this._currentVrm.humanoid.getNormalizedBoneNode("head");
    if (!headNode || !this._THREE) return null;

    const headWorldPos = new this._THREE.Vector3();
    headNode.getWorldPosition(headWorldPos);
    headWorldPos.y += 0.22; // Offset just above the top of the skull

    headWorldPos.project(this._camera);

    const canvasWidth = this._width || this.canvas.clientWidth || 320;
    const canvasHeight = this._height || this.canvas.clientHeight || 500;

    const screenX = canvasScreenPos.x + (headWorldPos.x * 0.5 + 0.5) * canvasWidth;
    const screenY = canvasScreenPos.y + (-headWorldPos.y * 0.5 + 0.5) * canvasHeight;

    return { x: screenX, y: screenY };
  }

  /** Swap the currently displayed VRM. Caller (VrmModelLoader) owns disposal. */
  setVrm(vrm) {
    if (this._currentVrm && this._scene) {
      this._scene.remove(this._currentVrm.scene);
    }
    this._currentVrm = vrm || null;
    this._baseYaw = vrm?.scene?.rotation.y || 0;
    if (vrm && this._scene) {
      this._scene.add(vrm.scene);
      this.applyTheme(this._currentTheme || "appmage_classic");
      if (this._currentPattern) this.applyPattern(this._currentPattern);
    }
  }

  get currentVrm() {
    return this._currentVrm;
  }

  applyTheme(themeIdOrValues) {
    this._currentTheme = themeIdOrValues;
    if (this._currentVrm && this._THREE) {
      applyThemeToVrm(this._currentVrm, themeIdOrValues, this._THREE);
    }
  }

  applyPattern(patternId) {
    this._currentPattern = patternId;
    if (this._currentVrm) {
      applyPatternToVrm(this._currentVrm, patternId);
    }
  }

  setYaw(radians) {
    if (this._currentVrm?.scene) {
      this._currentVrm.scene.rotation.y = (this._baseYaw || 0) + radians;
    }
  }

  /** Called once per scheduled frame by AvatarFrameScheduler. */
  render(deltaSeconds, tier = "active") {
    if (!this._renderer || !this._scene || !this._camera) return;
    if (tier !== "static" && tier !== "dormant") {
      this._currentVrm?.update?.(deltaSeconds);
    }
    this._renderer.render(this._scene, this._camera);
  }


  dispose() {
    this.setVrm(null);
    this._renderer?.dispose?.();
    this._renderer = null;
    this._scene = null;
    this._camera = null;
  }
}
