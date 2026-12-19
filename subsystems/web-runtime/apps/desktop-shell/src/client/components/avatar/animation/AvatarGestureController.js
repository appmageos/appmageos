// shell/avatar/animation/AvatarGestureController.js
//
// Dynamic gesture and animation controller connecting ProceduralAnimator
// with the AvatarAnimationRegistry. Supports one-shot triggers, continuous
// locomotion/poses, and dynamic catalog discovery.

import { AvatarAnimationRegistry } from "@appmage/app-sdk/avatar-data";
import { AvatarProceduralAnimator } from "./AvatarProceduralAnimator.js";

export class AvatarGestureController {
  constructor({ log } = {}) {
    this.log = log || null;
    this.registry = new AvatarAnimationRegistry();
    this.animator = new AvatarProceduralAnimator({ log });
    this._vrm = null;
    this._active = null;
  }

  setVrm(vrm) {
    this._vrm = vrm || null;
    this.animator.setVrm(vrm);
    this._active = null;
  }

  static availableGestures() {
    return new AvatarAnimationRegistry().listKeys();
  }

  availableAnimations() {
    return this.registry.list();
  }

  availableCategories() {
    return this.registry.listCategories();
  }

  get isPlaying() {
    return Boolean(this._active?.isOneShot) || Boolean(this.animator?.isOneShot);
  }

  /**
   * Play any registered animation or gesture
   * @param {string} name ID from registry.listKeys()
   * @param {() => void} [onComplete]
   * @returns {boolean}
   */
  play(name, onComplete) {
    const item = this.registry.get(name);
    if (!item || !this._vrm?.humanoid) {
      // If not in registry, still attempt procedural play if humanoid exists
      if (!this._vrm?.humanoid) return false;
    }
    const duration = item?.duration || 2.0;
    const isOneShot = item ? item.category !== "idles" : false;

    this._active = { name, duration, isOneShot };
    this.animator.play(name, {
      oneShot: isOneShot,
      duration,
      onComplete: () => {
        this._active = null;
        onComplete?.();
      },
    });
    return true;
  }


  cancel() {
    this._active = null;
    this.animator.play("idle_natural", { oneShot: false });
  }

  update(deltaSeconds, isMoving = false) {
    if (!this._vrm?.humanoid) return;
    this.animator.update(deltaSeconds, isMoving);
  }
}
