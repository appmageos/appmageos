// Experience frame scheduler -- modeled directly on the proven
// AvatarFrameScheduler concept already in production in this codebase
// (system-ui-server/src/client/components/shell/avatar/renderer/
// AvatarFrameScheduler.js): the default must NOT be a permanent
// engine.runRenderLoop(). Rendering happens only when something actually
// requires a new frame, not on every rAF tick regardless of change.
//
// Five modes:
//   HIDDEN      - zero rendering, ever, until mode changes.
//   STATIC      - no active loop. Renders exactly one frame per invalidate()
//                 call, then goes back to sleep (zero rAF between frames).
//   INTERACTIVE - like STATIC but stays in a real render loop for a short
//                 "settle" window after the most recent invalidate() (covers
//                 a burst of camera-drag frames, chained state mutations,
//                 etc.), then automatically drops back to STATIC-like idle.
//   ANIMATED    - continuous render loop for as long as this mode is active
//                 (something in the scene genuinely needs per-frame
//                 updates -- an orbiting planet, a drifting overlay object).
//   GAME        - continuous render loop, same mechanism as ANIMATED; kept
//                 as a distinct name because a game's *reason* for wanting
//                 continuous frames (target FPS, input polling) is different
//                 from a decorative ANIMATED scene, even though the
//                 scheduling primitive is identical today.
//
// This is deliberately the ONLY place that calls engine.runRenderLoop() /
// engine.stopRenderLoop() / requestAnimationFrame() for scene rendering --
// environment/SDK code must never call those directly, only
// scheduler.invalidate() or scheduler.setMode(). That's what makes "the
// framework must make this behavior automatic so environment code does not
// need to manage it manually" true in practice, not just in a doc comment.
const FrameSchedulerMode = Object.freeze({
  HIDDEN: "hidden",
  STATIC: "static",
  INTERACTIVE: "interactive",
  ANIMATED: "animated",
  GAME: "game",
});

const CONTINUOUS_MODES = new Set([FrameSchedulerMode.ANIMATED, FrameSchedulerMode.GAME]);

class ExperienceFrameScheduler {
  constructor(engine, scene, { mode = FrameSchedulerMode.STATIC, settleMs = 400 } = {}) {
    this.engine = engine;
    this.scene = scene;
    this.mode = mode;
    this.settleMs = settleMs;
    this._looping = false;
    this._pendingFrame = false;
    this._settleTimer = null;
    this._frameCount = 0;
    this._renderFn = () => {
      this.scene.render();
      this._frameCount++;
    };

    if (CONTINUOUS_MODES.has(this.mode)) {
      this._startLoop();
    }
  }

  get frameCount() {
    return this._frameCount;
  }

  get isLooping() {
    return this._looping;
  }

  setMode(mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    clearTimeout(this._settleTimer);
    if (mode === FrameSchedulerMode.HIDDEN) {
      this._stopLoop();
      return;
    }
    if (CONTINUOUS_MODES.has(mode)) {
      this._startLoop();
      return;
    }
    // STATIC/INTERACTIVE: no standing loop -- next invalidate() decides.
    this._stopLoop();
  }

  /**
   * The framework's single "something changed, a frame may be needed" entry
   * point. Called automatically by camera movement, scene patches, asset
   * hot-swaps, resize, etc. -- environment code should essentially never
   * need to call this directly either, but it's the public escape hatch for
   * cases the framework doesn't already wire up.
   */
  invalidate() {
    if (this.mode === FrameSchedulerMode.HIDDEN) return;
    if (CONTINUOUS_MODES.has(this.mode)) return; // already rendering every frame
    if (this.mode === FrameSchedulerMode.INTERACTIVE) {
      this._startLoop();
      this._armSettle();
      return;
    }
    // STATIC: render exactly one frame, no standing loop.
    this._renderOnce();
  }

  dispose() {
    clearTimeout(this._settleTimer);
    this._stopLoop();
  }

  _renderOnce() {
    if (this._pendingFrame) return;
    this._pendingFrame = true;
    requestAnimationFrame(() => {
      this._pendingFrame = false;
      this._renderFn();
    });
  }

  _startLoop() {
    if (this._looping) return;
    this._looping = true;
    this.engine.runRenderLoop(this._renderFn);
  }

  _stopLoop() {
    if (!this._looping) return;
    this._looping = false;
    this.engine.stopRenderLoop();
  }

  _armSettle() {
    clearTimeout(this._settleTimer);
    this._settleTimer = setTimeout(() => {
      if (this.mode === FrameSchedulerMode.INTERACTIVE) {
        this._stopLoop();
      }
    }, this.settleMs);
  }
}

// Plain-script global (not an ES module) -- deliberately, since ES module
// `import`/`export` of relative local files over a `file://` origin is
// unreliable across WebKit builds/CORS policy variants, and this whole
// bootstrap page is loaded via `file://`. Matches how babylon.bundle.js
// itself is also shipped as a plain IIFE global, not a module, for the same
// reason.
window.AppMageFrameScheduler = { ExperienceFrameScheduler, FrameSchedulerMode };
