// The empty parts of an app's bar move the window and double-click maximizes or restores it, the
// way GtkWindowHandle does it: a press starts the compositor's move only once the pointer has
// travelled a few pixels with the button held, and two presses close together in time and place
// toggle maximize. Starting the move on the press itself (what OsAppShellBase did until
// TITLEBAR-fix) hands that button to the compositor's interactive move grab
// (xdg_toplevel.move), so the page does not get the release, hence no click and no dblclick,
// and double-click to maximize never fired.

/** What is not part of the handle: controls, and the shell's own interactive regions. */
export const WINDOW_HANDLE_INTERACTIVE = "button, input, select, textarea, [role='tab'], .oas-menu-wrap, .oas-actions-host, .oas-window-controls, a, .oas-tb-segmented, .oas-tb-search, .oas-tb-popover";

/**
 * GTK's defaults: gtk-double-click-time 400 ms, gtk-double-click-distance 5 px and
 * gtk-dnd-drag-threshold 8 px (GtkWindowHandle starts the move past that threshold). A smaller
 * drag threshold turned the few pixels a hand or the remote viewer moves during a click into a
 * window move, whose grab ate the click, so double-click to maximize failed (TITLEBAR-fix).
 */
export const WINDOW_HANDLE_DEFAULTS = Object.freeze({ doubleClickMs: 400, doubleClickPx: 5, dragPx: 8 });

export class WindowHandle {
  get log() { return this._log || (this._log = new window.Logger(this.constructor.name)); }

  /**
   * @param {HTMLElement} bar the element whose empty area is the handle (the app's chrome row)
   * @param {{ control?: (action: string) => unknown, interactive?: string,
   *           doubleClickMs?: number, doubleClickPx?: number, dragPx?: number }} [options]
   */
  constructor(bar, options = {}) {
    this.bar = bar;
    this.options = { ...WINDOW_HANDLE_DEFAULTS, ...options };
    this.interactive = options.interactive || WINDOW_HANDLE_INTERACTIVE;
    this.control = options.control || ((action) => window.AppMageWindow?.control?.(action));
    this.last = null;
    this.pending = null;
    this._down = (event) => this.onDown(event);
    this._move = (event) => this.onMove(event);
    this._up = () => this.release();
    bar.addEventListener("pointerdown", this._down);
  }

  /** True when the event landed on the handle itself, not on a control inside the bar. */
  isHandle(event) {
    return event.button === 0 && this.bar.contains(event.target) && !event.target.closest?.(this.interactive);
  }

  onDown(event) {
    if (!this.isHandle(event)) { this.last = null; return; }
    const now = event.timeStamp || performance.now();
    const { doubleClickMs, doubleClickPx } = this.options;
    const last = this.last;
    this.release();
    if (last && now - last.time <= doubleClickMs && Math.hypot(event.clientX - last.x, event.clientY - last.y) <= doubleClickPx) {
      this.last = null;
      this.run("toggle-maximize");
      return;
    }
    this.last = { time: now, x: event.clientX, y: event.clientY };
    this.pending = { x: event.clientX, y: event.clientY };
    window.addEventListener("pointermove", this._move, true);
    window.addEventListener("pointerup", this._up, true);
    window.addEventListener("pointercancel", this._up, true);
  }

  onMove(event) {
    if (!this.pending) return;
    if (!(event.buttons & 1)) { this.release(); return; }
    if (Math.hypot(event.clientX - this.pending.x, event.clientY - this.pending.y) < this.options.dragPx) return;
    this.release();
    this.last = null; // a drag is not the first half of a double-click
    this.run("begin-move");
  }

  release() {
    this.pending = null;
    window.removeEventListener("pointermove", this._move, true);
    window.removeEventListener("pointerup", this._up, true);
    window.removeEventListener("pointercancel", this._up, true);
  }

  run(action) {
    try { return this.control(action); } catch (error) { this.log.warn(`Window ${action} failed`, error); return null; }
  }

  destroy() {
    this.release();
    this.bar.removeEventListener("pointerdown", this._down);
  }
}
