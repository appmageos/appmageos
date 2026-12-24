/** Longest wait for the overlay to arrive on another monitor; then the surface opens where the overlay is. */
const ARRIVE_MS = 600;
/** Longest wait for the page's size on the monitor it moved to. */
const LAYOUT_MS = 250;

/**
 * Puts the system overlay on the monitor a request names, before anything is drawn on it.
 *
 * A place is `{ surface }` (the shell window that asked: its monitor) or `{ output }` (a monitor by name). The shell
 * answers every request with the monitor the overlay is on: at once when it is there already, else when the moved
 * surface has entered it. One move at a time, in the order asked.
 */
export class OverlayPlacement {
  constructor({ configure, currentOutput, moving = () => false, view = () => globalThis.window, arriveMs = ARRIVE_MS, layoutMs = LAYOUT_MS }) {
    Object.assign(this, { configure, currentOutput, moving, view, arriveMs, layoutMs });
    this.surfaceOutputs = new Map();
    this._queue = Promise.resolve();
  }

  /**
   * @returns {Promise<{placed: boolean, moved: boolean}>} placed is false when the overlay did not get there in time;
   *   it was then put on the main monitor, so that what was asked for is seen.
   */
  place(place) {
    const next = this._queue.then(() => this._place(place));
    this._queue = next.catch(() => {});
    return next;
  }

  /** Is the overlay on a monitor? The shell answers only for a surface that has entered one; else the main one is tried. */
  onScreen() {
    const next = this._queue.then(async () => await this._ask({}) || this._onMain());
    this._queue = next.catch(() => {});
    return next.then(Boolean);
  }

  /** Every monitor report from the shell, also one that names the monitor the overlay was on already. */
  arrived(output) {
    this._waiting?.(output);
  }

  /** Is `place` known to be another monitor than the one the overlay is on? Unknown is no. */
  isElsewhere(place) {
    const output = place?.output || this.surfaceOutputs.get(place?.surface);
    const current = this.currentOutput();
    return Boolean(output && current && output !== current);
  }

  async _place(place) {
    if (!place?.surface && !place?.output) return { placed: true, moved: false };
    const before = this.currentOutput();
    const view = this.view();
    const size = [view?.innerWidth, view?.innerHeight].join("x");
    // Following the active monitor may be under way: its report can be the first to come. The answer to a second
    // question cannot be older than this move.
    const late = this.moving();
    let output = await this._ask(place);
    if (output && late && place.surface) output = await this._ask(place);
    if (!output) {
      const main = await this._onMain();
      if (main && main !== before) await this._laidOut(size);
      return { placed: false, moved: Boolean(main && main !== before) };
    }
    if (place.surface) this.surfaceOutputs.set(place.surface, output);
    const moved = output !== before;
    if (moved) await this._laidOut(size);
    return { placed: true, moved };
  }

  /** The desktop's own window is always on the main monitor. */
  _onMain() {
    return this._ask({ surface: "desktop" }, { visible: true });
  }

  async _ask(place, also = {}) {
    let timer;
    const answer = new Promise(resolve => {
      this._waiting = output => { if (!place.output || output === place.output) resolve(output); };
      timer = setTimeout(() => resolve(null), this.arriveMs);
    });
    this.configure({ ...(place.surface ? { outputOf: place.surface } : place.output ? { output: place.output } : {}), ...also, reportOutput: true });
    const output = await answer;
    clearTimeout(timer);
    this._waiting = null;
    return output;
  }

  /** The page has its new size; monitors of the same size send no resize, so the wait is short. */
  _laidOut(before) {
    const view = this.view();
    if ([view?.innerWidth, view?.innerHeight].join("x") !== before) return Promise.resolve();
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); view?.removeEventListener?.("resize", done); resolve(); };
      const timer = setTimeout(done, this.layoutMs);
      view?.addEventListener?.("resize", done);
    });
  }
}
