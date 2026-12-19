// avatarDoubleTap -- the avatar's double-click, counted from its own taps.
//
// The browser's dblclick needs WebKitGTK to see both presses as one gesture: within GTK's double-click
// time and distance, from one pointer device. Clicks that arrive over a remote session (browser ->
// network -> virtual pointer) or from a touch screen do not always qualify, and then the avatar could
// not open the Assistant's voice at all. Two taps (presses released without a drag) within
// DOUBLE_TAP_MS and DOUBLE_TAP_PX of each other count, whatever the input device.
export const DOUBLE_TAP_MS = 500;
export const DOUBLE_TAP_PX = 16;

export class DoubleTap {
  constructor({ ms = DOUBLE_TAP_MS, px = DOUBLE_TAP_PX } = {}) {
    this.ms = ms;
    this.px = px;
    this.last = null;
  }

  /** Records a tap; true when it completes a double tap (the next tap starts a new pair). */
  tap({ x = 0, y = 0, time = Date.now() } = {}) {
    const last = this.last;
    if (last && time - last.time <= this.ms && Math.hypot(x - last.x, y - last.y) <= this.px) {
      this.last = null;
      return true;
    }
    this.last = { x, y, time };
    return false;
  }

  reset() { this.last = null; }
}
