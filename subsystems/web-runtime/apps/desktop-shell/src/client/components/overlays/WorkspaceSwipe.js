/**
 * Horizontal swipes between workspaces in the overview: a two-finger touchpad scroll (wheel events with
 * deltaX) or a one-finger touch drag over the workspace area moves the stage with the fingers, then it snaps to the
 * neighbouring workspace or back. Three-finger touchpad swipes on the desktop are the compositor's (Wayfire vswipe);
 * they never reach a page.
 *
 * The overview owns what moves; this class only turns input into an offset and a decision. Host callbacks:
 *   step()        distance between the current card and its neighbour, in page pixels
 *   canGo(dir)    whether there is a workspace at dir (-1 previous, +1 next)
 *   begin()       the stage starts following (hide live pictures: they do not follow CSS)
 *   move(offset)  place the stage at offset (page pixels, negative = towards the next workspace)
 *   end(dir)      fingers lifted: go to dir (-1, +1) or back (0)
 */

/** How far (a fraction of a step) or how fast (px/ms) a swipe must go to change workspace. */
export const SWIPE_COMMIT = 0.25;
export const SWIPE_FLICK = 0.5;
/** A wheel gesture ends when no wheel event arrives for this long (touchpads send no "end"). */
export const WHEEL_IDLE_MS = 140;
/** Momentum wheel events after a snap are not a new swipe. */
export const SWIPE_COOLDOWN_MS = 400;

/** Where the stage is drawn for a raw finger offset: towards a missing neighbour it resists; never past a step. */
export function swipeOffset(raw, step, { canPrev, canNext }) {
  const s = Math.max(1, step);
  let offset = raw;
  if ((offset < 0 && !canNext) || (offset > 0 && !canPrev)) offset *= 0.25;
  return Math.max(-s, Math.min(s, offset));
}

/** The workspace a swipe ends on: +1 next, -1 previous, 0 stay. velocity is px/ms, negative towards next. */
export function swipeTarget(offset, step, { canPrev, canNext, velocity = 0 }) {
  const progress = -offset / Math.max(1, step);
  if (canNext && (progress >= SWIPE_COMMIT || (velocity <= -SWIPE_FLICK && progress > 0))) return 1;
  if (canPrev && (progress <= -SWIPE_COMMIT || (velocity >= SWIPE_FLICK && progress < 0))) return -1;
  return 0;
}

export class WorkspaceSwipe {
  constructor(host, { now = () => performance.now() } = {}) {
    this.host = host;
    this.now = now;
    this.active = null;
    this.cooldownUntil = 0;
  }

  /** A wheel event: returns true when it was taken as a horizontal swipe. */
  wheel(event) {
    const dx = Number(event.deltaX) || 0, dy = Number(event.deltaY) || 0;
    if (!this.active && (Math.abs(dx) <= Math.abs(dy) || Math.abs(dx) < 1)) return false;
    if (!this.active && this.now() < this.cooldownUntil) return true;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.host.step() : 1;
    if (!this.active) this.start("wheel");
    // deltaX > 0: the fingers move left, the content follows them left, towards the next workspace.
    this.follow(this.active.raw - dx * unit);
    clearTimeout(this.active.idle);
    this.active.idle = setTimeout(() => this.finish(), WHEEL_IDLE_MS);
    return true;
  }

  /** A touch drag: call with the pointer's x as it goes down, moves and comes up. */
  touchStart(x) {
    if (this.active) return;
    this.touch = { startX: x, taken: false };
  }

  touchMove(x, y = 0, startY = y) {
    if (!this.touch) return false;
    const dx = x - this.touch.startX;
    if (!this.touch.taken) {
      if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(y - startY)) return false;
      this.touch.taken = true;
      this.start("touch");
    }
    this.follow(dx);
    return true;
  }

  touchEnd() {
    const taken = this.touch?.taken;
    this.touch = null;
    if (taken) this.finish();
    return Boolean(taken);
  }

  start(kind) {
    this.active = { kind, raw: 0, offset: 0, samples: [] };
    this.host.begin();
  }

  follow(raw) {
    const a = this.active;
    a.raw = raw;
    a.offset = swipeOffset(raw, this.host.step(), { canPrev: this.host.canGo(-1), canNext: this.host.canGo(1) });
    a.samples.push({ t: this.now(), x: raw });
    if (a.samples.length > 6) a.samples.shift();
    this.host.move(a.offset);
  }

  velocity() {
    const s = this.active?.samples || [];
    if (s.length < 2) return 0;
    const first = s[0], last = s[s.length - 1];
    return (last.x - first.x) / Math.max(1, last.t - first.t);
  }

  finish() {
    const a = this.active;
    if (!a) return;
    clearTimeout(a.idle);
    // A wheel gesture's last events are spread over the idle wait: only touch keeps a meaningful speed.
    const velocity = a.kind === "touch" ? this.velocity() : 0;
    const dir = swipeTarget(a.offset, this.host.step(), { canPrev: this.host.canGo(-1), canNext: this.host.canGo(1), velocity });
    this.active = null;
    this.cooldownUntil = this.now() + SWIPE_COOLDOWN_MS;
    this.host.end(dir);
  }

  cancel() {
    if (this.active) clearTimeout(this.active.idle);
    this.active = null;
    this.touch = null;
  }
}
