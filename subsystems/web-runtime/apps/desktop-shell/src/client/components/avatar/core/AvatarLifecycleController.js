// shell/avatar/core/AvatarLifecycleController.js
//
// Owns enable/disable transitions (spec §90-92, §131-132), engine loading,
// rendering tick dispatch, multi-viseme lipsync, blend expressions, and
// dynamic animation coordination.

import { VrmModelLoader } from "../renderer/VrmModelLoader.js";
import { VrmAvatarRenderer } from "../renderer/VrmAvatarRenderer.js";
import { AvatarFrameScheduler, AvatarFrameTier } from "../renderer/AvatarFrameScheduler.js";
import { AvatarBlinkController } from "../animation/AvatarBlinkController.js";
import { AvatarGestureController } from "../animation/AvatarGestureController.js";
import { AvatarLipSyncController } from "../animation/AvatarLipSyncController.js";
import { AvatarSoundController } from "../animation/AvatarSoundController.js";

function prefersReducedMotion() {
  try {
    return typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false;
  } catch {
    return false;
  }
}

export class AvatarLifecycleController {
  /**
   * @param {{
   *   canvas: HTMLCanvasElement,
   *   modelRegistry: import("../models/AvatarModelRegistry.js").AvatarModelRegistry,
   *   state: import("./AgentAvatarState.js").AgentAvatarState,
   *   log?: object,
   * }} deps
   */
  constructor({ canvas, modelRegistry, state, log, rpc }) {
    this.canvas = canvas;
    this.modelRegistry = modelRegistry;
    this.state = state;
    this.log = log || null;
    this.rpc = rpc || null;

    this._modelLoader = null;
    this._renderer = null;
    this._scheduler = null;
    this._enabled = false;

    this._blinkController = new AvatarBlinkController({ log: this.log });
    this._gestureController = new AvatarGestureController({ log: this.log });
    this._lipsyncController = new AvatarLipSyncController({ log: this.log });
    this._soundController = new AvatarSoundController({ log: this.log, rpc: this.rpc });
  }

  get isEnabled() {
    return this._enabled;
  }

  get renderer() {
    return this._renderer;
  }

  get gestureController() {
    return this._gestureController;
  }

  /**
   * spec §131 enable lifecycle: lazy-load engine -> load selected model ->
   * restore position -> show -> begin idle loop.
   */
  async enable(modelId) {
    if (this._enabled) return true;

    this._modelLoader = this._modelLoader || new VrmModelLoader({ log: this.log });
    this._renderer = this._renderer || new VrmAvatarRenderer(this.canvas, { log: this.log });

    let descriptor = modelId ? this.modelRegistry.get(modelId) : null;
    descriptor = descriptor || this.modelRegistry.getDefault();
    if (!descriptor) {
      this.log?.warn?.("No avatar model available to enable", { operation: "enable", errorCode: "no_model" });
      return false;
    }

    try {
      const [THREE] = await Promise.all([import("three")]);
      await this._renderer.init(THREE);
      const { vrm } = await this._modelLoader.load(descriptor.resource);
      this._renderer.setVrm(vrm);
      const reducedMotion = prefersReducedMotion();
      this._blinkController.setReducedMotion(reducedMotion);
      this._blinkController.setVrm(vrm);
      this._gestureController.setVrm(vrm);
      this._lipsyncController.setVrm(vrm);
    } catch (err) {
      this.log?.error?.("Avatar enable failed; staying disabled", {
        operation: "enable",
        modelId: descriptor?.id,
        errorCode: err?.code || "enable_failed",
      });
      this._teardownEngine();
      return false;
    }

    this._currentYaw = 0;
    this._scheduler = this._scheduler || new AvatarFrameScheduler((dt) => {
      const isMoving = this.state.get().isMoving;
      const tier = this._scheduler?.tier;
      // Procedural animations & gestures
      this._gestureController.update(dt, isMoving);
      // Auto-blink
      this._blinkController.update(dt);
      // Multi-vowel viseme lip sync
      this._lipsyncController.update(dt);

      // Smooth yaw facing
      const targetYaw = this.state.get().facing || 0;
      this._currentYaw += (targetYaw - this._currentYaw) * Math.min(1, dt * 6);
      this._renderer.setYaw(this._currentYaw);

      this._renderer.render(dt, tier);
    }, { log: this.log });

    this._scheduler.start();
    this.wake(AvatarFrameTier.ACTIVE);
    this._gestureController.play("idle_natural");

    this._enabled = true;
    this.state.patch({ enabled: true, visible: true, modelId: descriptor.id });
    return true;
  }

  _armAutoFreeze() {
    clearTimeout(this._freezeTimer);
    clearTimeout(this._staticTimer);
    clearTimeout(this._dormantTimer);
    this._freezeTimer = setTimeout(() => {
      if (this._lipsyncController.isActive) { this._armAutoFreeze(); return; } // still speaking: keep the frame rate
      if (this._enabled && !this._gestureController.isPlaying) {
        this._scheduler?.setTier(AvatarFrameTier.IDLE);
      }
    }, 3000);
    this._staticTimer = setTimeout(() => {
      if (this._lipsyncController.isActive) { this._armAutoFreeze(); return; } // still speaking: keep the frame rate
      if (this._enabled && !this._gestureController.isPlaying) {
        this._scheduler?.setTier(AvatarFrameTier.STATIC);
      }
    }, 10000);
    this._dormantTimer = setTimeout(() => {
      if (this._enabled && !this._gestureController.isPlaying && !this.state.get().isSpeaking && !this.state.get().isMoving) {
        this._scheduler?.setTier(AvatarFrameTier.DORMANT);
      }
    }, 30000);
  }

  wake(tier = AvatarFrameTier.ACTIVE) {
    if (!this._enabled) return;
    this._scheduler?.setTier(tier);
    this._armAutoFreeze();
  }

  disable() {
    if (!this._enabled && !this._scheduler && !this._renderer) return;
    this._soundController?.dispose?.();
    clearTimeout(this._freezeTimer);
    clearTimeout(this._staticTimer);
    clearTimeout(this._dormantTimer);
    this._scheduler?.setTier(AvatarFrameTier.HIDDEN);
    this._scheduler?.stop();
    this._scheduler = null;

    const vrm = this._renderer?.currentVrm;
    if (vrm) this._modelLoader?.dispose(vrm);
    this._renderer?.dispose();
    this._renderer = null;
    this._blinkController.setVrm(null);
    this._gestureController.setVrm(null);
    this._lipsyncController.setVrm(null);

    this._enabled = false;
    this.state.patch({ enabled: false, visible: false, currentAnimation: null, isSpeaking: false });
  }


  _teardownEngine() {
    this._renderer?.dispose?.();
    this._renderer = null;
    this._scheduler?.stop?.();
  }

  setFrameTier(tier) {
    this._scheduler?.setTier(tier);
  }

  /** Mouth follows a pre-analysed line (AvatarVisemeTrack) from `startAt` (performance.now() ms). */
  playVisemeTrack(track, startAt) {
    this._lipsyncController.playTrack(track, startAt);
    this.wake(AvatarFrameTier.ACTIVE);
  }

  stopVisemeTrack() {
    this._lipsyncController.stopTrack();
  }

  setLipsyncLevel(level) {
    this._lipsyncController.setAmplitude(level);
  }

  setSpeaking(isSpeaking) {
    this._lipsyncController.setSpeaking(isSpeaking);
  }

  playGesture(name, onComplete, { silent = false } = {}) {
    if (!this._enabled) return false;
    this.wake(AvatarFrameTier.ACTIVE);
    const started = this._gestureController.play(name, () => { this.wake(AvatarFrameTier.STATIC); onComplete?.(); });
    if (!started) {
      this.wake(AvatarFrameTier.STATIC);
      return false;
    }
    if (!silent) this._soundController.play("gesture");
    return true;
  }

  availableAnimations() {
    return this._gestureController.availableAnimations();
  }

  availableCategories() {
    return this._gestureController.availableCategories();
  }

  /**
   * Set custom facial expression blendshape weight (0 to 1)
   */
  setExpression(name, value) {
    const expr = this._renderer?.currentVrm?.expressionManager;
    if (!expr) return false;
    expr.setValue(name, Math.max(0, Math.min(1, value)));
    this.wake(AvatarFrameTier.ACTIVE);
    return true;
  }

  /**
   * Apply emotional expression preset (happy, angry, sad, surprised, relaxed, HeartEyes, EvilGrin, etc.)
   */
  applyEmotion(emotion) {
    const expr = this._renderer?.currentVrm?.expressionManager;
    if (!expr) return false;

    const q = (emotion || "").toLowerCase();
    const aliasPriority = {
      happy: ["happy", "Joy", "joy", "fun"],
      joy: ["Joy", "joy", "happy"],
      sad: ["sad", "Sad", "sorrow", "Sorrow"],
      sorrow: ["sad", "Sad", "sorrow", "Sorrow"],
      angry: ["angry", "Angry", "warning", "Warning"],
      warning: ["Warning", "warning", "angry", "Angry"],
      excited: ["Excited", "excited", "fun", "Joy"],
      thinking: ["Thinking", "thinking"],
      surprised: ["Surprised", "surprised"],
      sleepy: ["Sleepy", "sleepy"],
      hearteyes: ["HeartEyes", "hearteyes"],
      deadeyes: ["DeadEyes", "deadeyes"],
      evilgrin: ["EvilGrin", "evilgrin"],
      cry: ["Cry", "cry"],
      frustrated: ["Frustrated", "frustrated"],
      neutral: ["neutral", "Neutral"],
      relaxed: ["relaxed", "Relaxed"]
    };

    const expressions = expr.expressions || [];
    const availableNames = expressions.map((p) => p.expressionName);
    let bestMatch = availableNames.find((n) => n.toLowerCase() === q);

    if (!bestMatch) {
      const priorities = aliasPriority[q] || [emotion];
      for (const p of priorities) {
        const found = availableNames.find((n) => n.toLowerCase() === p.toLowerCase());
        if (found) {
          bestMatch = found;
          break;
        }
      }
    }

    for (const p of expressions) {
      const eName = p.expressionName;
      const isTarget = bestMatch && eName.toLowerCase() === bestMatch.toLowerCase();
      expr.setValue(eName, isTarget ? 1.0 : 0.0);
    }
    this.wake(AvatarFrameTier.ACTIVE);
    return true;
  }

  getHeadScreenPosition(canvasPos) {
    return this._renderer?.getHeadScreenPosition(canvasPos) || null;
  }

  get isGesturePlaying() {
    return this._gestureController.isPlaying;
  }

  setTheme(themeIdOrValues) {
    this._renderer?.applyTheme(themeIdOrValues);
    this.wake(AvatarFrameTier.ACTIVE);
  }

  setPattern(patternId) {
    this._renderer?.applyPattern(patternId);
    this.wake(AvatarFrameTier.ACTIVE);
  }

  setSoundEnabled(enabled) {
    this._soundController.setEnabled(enabled);
  }

  playSoundCue(name) {
    this._soundController.play(name);
  }
}
