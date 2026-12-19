// shell/avatar/renderer/AvatarFrameScheduler.js
//
// Drives the avatar render loop at tiered frame rates instead of an
// unconditional requestAnimationFrame loop (spec §103-104, §166 anti-pattern
// "render continuously while hidden"). Supports a genuine 0-FPS state: when
// hidden, no rAF is scheduled at all, so a disabled/invisible avatar costs
// nothing (spec §150 Definition-of-Done item 15).

export const AvatarFrameTier = Object.freeze({
  HIDDEN: "hidden",     // 0 FPS — no rendering at all (disabled or closed)
  DORMANT: "dormant",   // 0 FPS — resting at sleep until interaction
  ACTIVE: "active",     // moving/speaking/gestures — 45 FPS
  IDLE: "idle",         // active idle breathing/sway — 20 FPS
  STATIC: "static",     // resting standby — 8 FPS
});

const TIER_INTERVAL_MS = Object.freeze({
  [AvatarFrameTier.HIDDEN]: Infinity,
  [AvatarFrameTier.DORMANT]: Infinity,
  [AvatarFrameTier.ACTIVE]: 1000 / 45,
  [AvatarFrameTier.IDLE]: 1000 / 20,
  [AvatarFrameTier.STATIC]: 1000 / 8,
});


export class AvatarFrameScheduler {
  /**
   * @param {(deltaSeconds:number) => void} onFrame
   * @param {{log?: object}} [opts]
   */
  constructor(onFrame, { log } = {}) {
    this._onFrame = typeof onFrame === "function" ? onFrame : () => {};
    this.log = log || null;
    this._tier = AvatarFrameTier.HIDDEN;
    this._rafHandle = null;
    this._timeoutHandle = null;
    this._lastFrameTime = 0;
    this._running = false;
  }

  get tier() {
    return this._tier;
  }

  get isRunning() {
    return this._running;
  }

  setTier(tier) {
    if (!TIER_INTERVAL_MS.hasOwnProperty(tier)) return;
    this._tier = tier;
    if (tier === AvatarFrameTier.HIDDEN || tier === AvatarFrameTier.DORMANT) {
      this.stop();
    } else if (!this._running) {
      this.start();
    }
  }

  start() {
    if (this._running || this._tier === AvatarFrameTier.HIDDEN || this._tier === AvatarFrameTier.DORMANT) return;
    this._running = true;
    this._lastFrameTime = 0;
    this._scheduleNext();
  }

  stop() {
    this._running = false;
    if (this._rafHandle !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this._rafHandle);
    }
    if (this._timeoutHandle !== null) {
      clearTimeout(this._timeoutHandle);
    }
    this._rafHandle = null;
    this._timeoutHandle = null;
  }

  _scheduleNext() {
    if (!this._running || this._tier === AvatarFrameTier.HIDDEN || this._tier === AvatarFrameTier.DORMANT) return;
    if (this._timeoutHandle !== null) {
      clearTimeout(this._timeoutHandle);
      this._timeoutHandle = null;
    }
    if (this._rafHandle !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this._rafHandle);
      this._rafHandle = null;
    }

    const interval = TIER_INTERVAL_MS[this._tier] ?? TIER_INTERVAL_MS[AvatarFrameTier.IDLE];
    if (this._tier === AvatarFrameTier.ACTIVE) {
      this._rafHandle = requestAnimationFrame((now) => this._tick(now));
    } else {
      const now = (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
      const elapsed = this._lastFrameTime ? now - this._lastFrameTime : interval;
      const delay = Math.max(0, Math.floor(interval - elapsed));

      if (delay > 6) {
        this._timeoutHandle = setTimeout(() => {
          this._timeoutHandle = null;
          if (this._running && this._tier !== AvatarFrameTier.HIDDEN) {
            this._rafHandle = requestAnimationFrame((ts) => this._tick(ts));
          }
        }, delay);
      } else {
        this._rafHandle = requestAnimationFrame((ts) => this._tick(ts));
      }
    }
  }

  _tick(now) {
    if (!this._running || this._tier === AvatarFrameTier.HIDDEN) return;
    const interval = TIER_INTERVAL_MS[this._tier] ?? TIER_INTERVAL_MS[AvatarFrameTier.IDLE];
    const elapsed = this._lastFrameTime ? now - this._lastFrameTime : interval;
    if (elapsed >= interval - 4) {
      const deltaSeconds = Math.min(Math.max(16, elapsed), 250) / 1000;
      this._lastFrameTime = now;
      try {
        this._onFrame(deltaSeconds);
      } catch (err) {
        this.log?.error?.("Avatar frame callback threw", { error: String(err?.message || err) });
      }
    }
    this._scheduleNext();
  }
}
