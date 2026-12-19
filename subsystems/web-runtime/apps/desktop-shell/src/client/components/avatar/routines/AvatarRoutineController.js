// shell/avatar/routines/AvatarRoutineController.js
//
// The avatar's autonomous "brain" for idle life: without any agent or user
// driving it, the avatar periodically wanders to a new spot on the desktop
// (aware of what's running and where, via AvatarNavigationContext), pauses
// to idle there for a while, then moves again -- instead of sitting frozen
// in one corner forever. This is intentionally simple, readable game-dev-
// style behavior (pick a destination, ease toward it over time, arrive,
// wait, repeat) rather than a pathing/physics system -- the desktop has no
// obstacles the avatar can't just walk over visually (nothing here is a
// real collision volume), so "don't visually overlap a window" is the only
// constraint that matters, and AvatarNavigationContext already gives that.
//
// A future agent-driven "go stand near <window>" or "follow the cursor"
// routine plugs in the same way: call requestMoveTo() directly and this
// controller's own wander loop backs off for a while (see requestMoveTo).
const MIN_IDLE_DWELL_MS = 10_000;
const MAX_IDLE_DWELL_MS = 22_000;
// Most cycles should be "stay here and do something" (a gesture, or just
// keep idling), not a walk across the desktop -- per the user's explicit
// preference (2026-08-27): in-place life reads as more natural/less
// distracting than an avatar that's constantly on the move, while an
// occasional disappearing/reappearing "teleport" (see TELEPORT_CHANCE)
// keeps it feeling alive rather than static.
const WALK_CHANCE = 0.35;
const TELEPORT_CHANCE = 0.75; // 75% portal spawn / teleport, 25% smooth hover glide
const GESTURES_FOR_IDLE_CYCLE = [
  "idle_natural",
  "idle_confident",
  "idle_cute",
  "wave",
  "nod",
  "thumbs_up",
  "salute",
  "cheer",
  "think",
  "dance"
];
const WALK_SPEED_PX_PER_SEC = 120;
const MIN_WALK_MS = 800;

function easeInOutQuad(t) {
  return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
}

export class AvatarRoutineController {
  /**
   * @param {{
   *   controller: import("../core/AgentAvatarController.js").AgentAvatarController,
   *   lifecycle: import("../core/AvatarLifecycleController.js").AvatarLifecycleController,
   *   navigation: import("./AvatarNavigationContext.js").AvatarNavigationContext,
   *   log?: object,
   * }} deps
   */
  constructor({ controller, lifecycle, navigation, log }) {
    this.controller = controller;
    this.lifecycle = lifecycle;
    this.navigation = navigation;
    this.log = log || null;

    this._running = false;
    this._idleTimer = null;
    this._walkRafHandle = null;
    this._externalMoveUntil = 0;
    this._idleIndex = 0;
    // Off by default: every wander tick (even a subtle idle gesture, not just
    // an actual walk) calls lifecycle.wake(), which resets the render-loop
    // freeze timers -- with wander on, the scheduler can never settle below
    // IDLE/STATIC even on a completely untouched desktop. Opt-in only.
    this.wanderEnabled = false;
  }

  setWanderEnabled(enabled) {
    this.wanderEnabled = enabled === true;
  }

  start() {
    if (this._running) return;
    this._running = true;
    this._scheduleNextWander();
  }

  stop() {
    this._running = false;
    clearTimeout(this._idleTimer);
    this._idleTimer = null;
    if (this._walkRafHandle !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this._walkRafHandle);
    }
    this._walkRafHandle = null;
    clearTimeout(this._awayTimer);
    this._awayTimer = null;
    this.controller.setMoving(false);
  }

  async requestMoveTo(point, quietMs = MAX_IDLE_DWELL_MS, { durationMs } = {}) {
    this._externalMoveUntil = Date.now() + quietMs;
    await this._hoverGlideTo(point, durationMs);
  }

  async goAway(cooldownMs = 60_000) {
    if (this._awayTimer) return;
    this._externalMoveUntil = Date.now() + cooldownMs + 2000;
    await this.controller.popOut();
    this._awayTimer = setTimeout(async () => {
      this._awayTimer = null;
      if (!this._running) return;
      const footprint = { width: 160, height: 250 };
      const point = (await this.navigation.pickWanderPoint(footprint)) || this.navigation.getParkingSpot(footprint);
      this.controller.moveTo(point, 0);
      await this.controller.popIn();
      this.controller.playAnimation?.("appear");
    }, cooldownMs);
  }

  _scheduleNextWander() {
    if (!this._running) return;
    const dwell = MIN_IDLE_DWELL_MS + Math.random() * (MAX_IDLE_DWELL_MS - MIN_IDLE_DWELL_MS);
    this._idleTimer = setTimeout(() => this._wanderTick(), dwell);
  }

  async _wanderTick() {
    if (!this._running) return;
    if (this.wanderEnabled === false || Date.now() < this._externalMoveUntil) {
      this._scheduleNextWander();
      return;
    }
    try {
      if (Math.random() < WALK_CHANCE) {
        await this._relocate();
      } else {
        const gesture = this._pickGesture();
        this.lifecycle.playGesture?.(gesture);
      }
    } catch (err) {
      this.log?.debug?.("Avatar wander cycle failed; will retry next cycle", { operation: "wanderTick", error: err?.message });
    }
    this._scheduleNextWander();
  }

  _pickGesture() {
    const gesture = GESTURES_FOR_IDLE_CYCLE[this._idleIndex % GESTURES_FOR_IDLE_CYCLE.length];
    this._idleIndex++;
    return gesture;
  }

  async _relocate() {
    const footprint = { width: 160, height: 250 };
    const shouldPark = Math.random() < 0.25;
    const point = shouldPark
      ? this.navigation.getParkingSpot(footprint)
      : (await this.navigation.pickWanderPoint(footprint)) || this.navigation.getParkingSpot(footprint);
    if (!point) return;

    // Smooth hover glide to destination so avatar remains continuously visible on desktop
    await this._hoverGlideTo(point);
  }

  _hoverGlideTo(point, durationMs = null) {
    return new Promise(resolve => {
      const from = this.controller.getState().position;
      const dx = point.x - from.x;
      const dy = point.y - from.y;
      const distance = Math.hypot(dx, dy);
      if (distance < 2) {
        resolve();
        return;
      }
      // A directed move (a video, a tour) may set its own timing; wandering keeps the natural walking speed.
      const duration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : Math.max(MIN_WALK_MS, (distance / WALK_SPEED_PX_PER_SEC) * 1000);
      const facing = Math.abs(dx) < 1 ? 0 : (dx < 0 ? -1 : 1) * (Math.PI * 25 / 180);
      const start = performance.now();

      this.lifecycle.wake?.("active");
      this.controller.setMoving(true);

      const tick = (now) => {
        if (!this._running) { resolve(); return; }
        const t = Math.min(1, (now - start) / duration);
        const eased = easeInOutQuad(t);
        this.controller.moveTo({ x: from.x + dx * eased, y: from.y + dy * eased }, facing);
        if (t < 1) {
          this._walkRafHandle = requestAnimationFrame(tick);
        } else {
          this.controller.setMoving(false);
          this._walkRafHandle = null;
          this.controller.moveTo({ x: point.x, y: point.y }, 0);
          this.lifecycle.wake?.("static");
          resolve();
        }
      };
      this._walkRafHandle = requestAnimationFrame(tick);
    });
  }
}
