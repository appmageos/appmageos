// shell/avatar/core/AgentAvatarController.js
//
// The single public coordinator for the avatar system (spec §7). Everything
// else — Settings, demo controls, and eventually the Agent runtime — talks
// to this class, never to Three.js/VRM objects directly (spec §136).
//
// Phase 1/2 scope: enable/disable/show/hide/setAvatar/moveTo/getState are
// real. playAnimation/setExpression/speak/playSound/showBubble/hideBubble
// are Phase 3/5/6/7 — present here as stable, safely-no-op stubs so the
// public contract does not change shape later (spec §7, §135).

import { AgentAvatarState } from "./AgentAvatarState.js";
import { AvatarLifecycleController } from "./AvatarLifecycleController.js";
import { AvatarPositionController } from "./AvatarPositionController.js";
import { AvatarModelRegistry } from "../models/AvatarModelRegistry.js";
import { AvatarNavigationContext } from "../routines/AvatarNavigationContext.js";
import { AvatarRoutineController } from "../routines/AvatarRoutineController.js";
import { AvatarGestureController } from "../animation/AvatarGestureController.js";
import { pointGesture } from "../animation/avatarPoint.js";

export class AgentAvatarController {
  /**
   * @param {{ canvas: HTMLCanvasElement, rpc?: Function, log?: object }} deps
   */
  constructor({ canvas, rpc, log }) {
    this.log = log || null;
    this.rpc = rpc || null;
    this.state = new AgentAvatarState();
    // Built-in models are only the package-owned ones AvatarModelRegistry
    // registers. An old "sample-a" entry pointed at a VRM that no
    // source, build or sync step ever shipped, so enabling it could only
    // 404; a stored "sample-a" choice now falls back to the default model.
    this.modelRegistry = new AvatarModelRegistry();
    this.positionController = new AvatarPositionController({ log: this.log });
    // Matches the canvas's actual footprint (AgentAvatarLayer._mountDom) --
    // the position controller's own default (120x200) predates the
    // walkable-avatar work and would let clamp() place the real 320x500
    // canvas partially off-screen at the right/bottom edges.
    this.positionController.setFootprint(320, 500);
    this.lifecycle = new AvatarLifecycleController({
      canvas,
      modelRegistry: this.modelRegistry,
      state: this.state,
      log: this.log,
      rpc: this.rpc,
    });
    this.routine = this.rpc
      ? new AvatarRoutineController({
          controller: this,
          lifecycle: this.lifecycle,
          navigation: new AvatarNavigationContext({ rpc: this.rpc, log: this.log }),
          log: this.log,
        })
      : null;
  }

  // -- Lifecycle -----------------------------------------------------------

  async enable(modelId) {
    const ok = await this.lifecycle.enable(modelId);
    if (ok) {
      const pos = this.positionController.defaultPosition();
      this.state.patch({ position: pos });
      this.log?.info?.("Avatar enabled", { operation: "enable", modelId: this.state.get().modelId });
      // Autonomous wander/idle life (spec ai-agent-architecture.md §7) --
      // no-op if this controller was built without an `rpc` (tests, or any
      // future embedding that can't reach DesktopWindowRpc).
      this.routine?.start();
    }
    return ok;
  }

  disable() {
    this.routine?.stop();
    this.lifecycle.disable();
    this.log?.info?.("Avatar disabled", { operation: "disable" });
  }

  show() {
    if (!this.lifecycle.isEnabled) return;
    this.state.patch({ visible: true });
    this.lifecycle.wake("active"); // a hidden canvas loses its picture, and an idle avatar draws no new one by itself
  }

  hide() {
    this.state.patch({ visible: false });
  }

  // -- Model -----------------------------------------------------------

  async setAvatar(modelId) {
    if (!this.lifecycle.isEnabled) return this.enable(modelId);
    // Phase 2 scope keeps model switching a full re-enable (no crossfade
    // yet — that lands with Phase 3's animation system, spec §23).
    this.lifecycle.disable();
    return this.enable(modelId);
  }

  registerModel(descriptor) {
    this.modelRegistry.register(descriptor);
  }

  // -- Position --------------------------------------------------------

  moveTo(position, facing) {
    const clamped = this.positionController.clamp(position);
    const resolvedFacing = facing !== undefined ? facing : this.state.get().facing;
    this.state.patch({ position: clamped, facing: resolvedFacing });
    this.onPositionChange?.(clamped, resolvedFacing);
    return clamped;
  }

  /**
   * Points at something on screen: toward `side` ("left"/"right", the screen's), else toward a target `x` (fraction
   * of the desktop) from where the avatar's centre is now, else toward the middle of the screen. Returns whether the
   * gesture started; `onComplete` runs when it has played.
   */
  pointAt({ side, x } = {}, onComplete) {
    const vw = window.innerWidth || 1920;
    const pos = this.state.get().position ?? {};
    const centreX = Number.isFinite(pos.x) ? (pos.x + this.positionController.footprint.width / 2) / vw : 0.5;
    return this.playAnimation(pointGesture({ side, x }, centreX), onComplete);
  }

  /**
   * Directed glide to a point given as fractions of the desktop (0..1; where the avatar's centre goes), so one
   * script works at any resolution. Pauses wandering while it holds the spot (`holdMs`).
   */
  async glideTo({ x, y, durationMs, holdMs = 60_000 } = {}) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const vp = { width: window.innerWidth || 1920, height: window.innerHeight || 1080 };
    const fp = this.positionController.footprint;
    const target = this.positionController.clamp({ x: x * vp.width - fp.width / 2, y: y * vp.height - fp.height / 2 }, vp);
    if (this.routine) await this.routine.requestMoveTo(target, holdMs, { durationMs });
    else this.moveTo(target);
    return this.state.get().position;
  }

  setMoving(isMoving) {
    this.state.patch({ isMoving: Boolean(isMoving) });
  }

  setFacing(facing) {
    this.state.patch({ facing });
    this.lifecycle?.wake?.("active");
  }

  /** Bumps the render loop back to full rate -- called on hover/pointer entry
   * so the avatar feels responsive the instant it's interacted with, even
   * after auto-freeze has fully stopped rendering while idle. */
  wake() {
    this.lifecycle?.wake?.("active");
  }

  /**
   * Instant relocate with a pop-out/pop-in flourish (AgentAvatarLayer owns
   * the actual DOM/CSS animation via onPopOut/onPopIn, set the same way
   * onPositionChange is) -- AvatarRoutineController's "teleport" wander
   * variant, and available to a future agent avatar_control action too.
   */
  async popOut() {
    await this.onPopOut?.();
  }

  popIn() {
    this.onPopIn?.();
  }

  // -- Semantic state / animation (Phase 3 stubs) -----------------------

  setState(semanticState) {
    // No AI logic here — purely a semantic label passthrough (spec §8, §27).
    this.state.patch({ semanticState });
  }

  playAnimation(animationId, onComplete, { silent = false } = {}) {
    const started = this.lifecycle.playGesture(animationId, onComplete, { silent });
    if (started) this.state.patch({ currentAnimation: animationId });
    return started;
  }

  static availableAnimations() {
    return AvatarGestureController.availableGestures();
  }

  availableAnimations() {
    return this.lifecycle.availableAnimations();
  }

  availableCategories() {
    return this.lifecycle.availableCategories();
  }

  setTheme(themeIdOrValues) {
    this.lifecycle.setTheme(themeIdOrValues);
  }

  setPattern(patternId) {
    this.lifecycle.setPattern(patternId);
  }

  applyEmotion(emotion) {
    this.lifecycle.applyEmotion(emotion);
  }

  setExpression(name, value) {
    this.lifecycle.setExpression(name, value);
  }

  setSoundEnabled(enabled) {
    this.lifecycle.setSoundEnabled(enabled);
  }

  setWanderEnabled(enabled) {
    this.routine?.setWanderEnabled(enabled);
  }

  /** Explicit voice from Avatar Settings (AvatarSettingsPanel's "Voice" field)
   * always wins over the gender-based preset once set. */
  setVoiceOverride(voice) {
    this._voiceOverride = voice || null;
  }

  /** Dismiss on request ("go away") -- pops out, stays gone a while, then
   * pops back in on its own. See AvatarRoutineController.goAway(). */
  goAway(cooldownMs) {
    return this.routine?.goAway(cooldownMs);
  }

  /** Drag support: called continuously while the user is dragging, and once
   * more (with `quiet`) on release so the autonomous wander loop doesn't
   * immediately walk the avatar away from where it was just placed. */
  dragTo(position, { quiet = false } = {}) {
    this.moveTo(position, this.state.get().facing);
    if (quiet) this.routine?.requestMoveTo(position, 20_000).catch(() => {});
  }

  /** Click-to-cycle: play the next gesture in rotation. */
  cycleAnimation() {
    const list = this.availableAnimations();
    if (!list.length) return false;
    this._cycleIndex = ((this._cycleIndex ?? -1) + 1) % list.length;
    return this.playAnimation(list[this._cycleIndex].id);
  }

  /**
   * Set custom facial expression blendshape weight
   */
  setExpression(expression, weight = 1.0) {
    return this.lifecycle.setExpression(expression, weight);
  }

  /**
   * Apply emotional preset: happy, angry, sad, surprised, relaxed
   */
  applyEmotion(emotion) {
    return this.lifecycle.applyEmotion(emotion);
  }

  /**
   * Calculates 2D screen coordinate of the avatar's head top
   */
  getHeadScreenPosition(canvasScreenPos) {
    return this.lifecycle.getHeadScreenPosition(canvasScreenPos);
  }

  lookAt(target) {
    this.log?.debug?.("lookAt target updated", { operation: "lookAt", target });
  }

  // -- Speech / sound -----------------------------------------------------

  /**
   * Real TTS playback (2026-08-27, OpenAI wired via AiAgentRpc.synthesizeAvatarSpeech)
   * -- fetches synthesized audio, plays it, and drives amplitude-based
   * lipsync (AgentAvatarLayer.onSpeak owns the actual <audio>/analyser
   * plumbing, mirroring the onPositionChange/onPopOut callback pattern).
   * @param {{ text: string, voice?: string }} request
   */
  async speak(request) {
    if (!this.rpc || !this.onSpeak) return null;
    const text = typeof request === "string" ? request : request?.text;
    if (!text) return null;
    const voice = (typeof request === "object" && request.voice) || this._voiceOverride || this._defaultVoiceForCurrentModel();
    this.state.patch({ isSpeaking: true });
    try {
      await this.onSpeak(text, voice);
    } catch (err) {
      this.log?.warn?.("Avatar speak() failed", { operation: "speak", error: err?.message });
    } finally {
      this.state.patch({ isSpeaking: false });
      this.lifecycle.setLipsyncLevel(0);
    }
    return null;
  }

  cancelSpeech() {
    this.onCancelSpeech?.();
    this.onStopSpeaking?.();
    this.state.patch({ isSpeaking: false });
    this.lifecycle.setLipsyncLevel(0);
  }

  // Gender -> default TTS voice, consulted only when Avatar Settings hasn't
  // set an explicit voice override -- see AvatarSettingsPanel.js's "Voice"
  // field, which always wins once set. Not a hard rule, just a reasonable
  // default so a newly-enabled avatar doesn't speak in a mismatched voice
  // before anyone has visited Settings.
  static GENDER_VOICE_PRESETS = { female: "nova", male: "onyx", neutral: "alloy" };

  _defaultVoiceForCurrentModel() {
    const modelId = this.state.get().modelId;
    const descriptor = modelId ? this.modelRegistry.get(modelId) : null;
    return AgentAvatarController.GENDER_VOICE_PRESETS[descriptor?.gender] || "alloy";
  }

  playSound(soundId) {
    this.log?.debug?.("playSound is a Phase 6 stub", { operation: "playSound", soundId });
  }

  // -- Speech / thought bubble --------------------------------------------

  /** Toggleable, positioned bubble (AgentAvatarLayer owns the DOM/CSS) --
   * speak() already shows one automatically with the spoken text; this is
   * for showing text without necessarily speaking it (a "thought"). */
  showBubble(content) {
    this.onShowBubble?.(content);
    this.state.patch({ bubbleVisible: true });
  }

  hideBubble() {
    this.onHideBubble?.();
    this.state.patch({ bubbleVisible: false });
  }

  // -- State -------------------------------------------------------------

  getState() {
    return this.state.get();
  }
}
