/**
 * Auto-hiding video controls (the usual video-player behaviour).
 *
 * The overlay shows on pointer movement, touch, a key press or keyboard focus, and whenever the
 * video is not playing. While it plays, the overlay and the pointer hide after `delayMs` without
 * activity. They stay while the pointer is over the controls or a control has keyboard focus.
 * Hidden state: the overlay loses `visible`, the player gets `media-controls-hidden` (cursor: none).
 */
export class MediaVideoControlsAutoHide {
  static DELAY_MS = 2500;

  /**
   * @param {object} options
   * @param {Element} options.player the player element (pointer area)
   * @param {Element} options.overlay the overlay holding the controls
   * @param {() => boolean} options.isPlaying
   * @param {number} [options.delayMs]
   * @param {{ setTimeout: Function, clearTimeout: Function }} [options.timers]
   */
  constructor({ player, overlay, isPlaying, delayMs = MediaVideoControlsAutoHide.DELAY_MS, timers = globalThis }) {
    this.player = player;
    this.overlay = overlay;
    this.isPlaying = isPlaying;
    this.delayMs = delayMs;
    this.timers = timers;
    this.timer = null;
    this.pointerOverControls = false;
    this.focusInControls = false;
    this.visible = true;

    this._onActivity = () => this.activity();
    this._onControlsEnter = (event) => { if (event.pointerType !== "touch") { this.pointerOverControls = true; this.activity(); } };
    this._onControlsLeave = () => { this.pointerOverControls = false; this.activity(); };
    this._onFocusIn = () => { this.focusInControls = true; this.activity(); };
    this._onFocusOut = (event) => {
      this.focusInControls = Boolean(event.relatedTarget && this.overlay?.contains?.(event.relatedTarget));
      this.activity();
    };
    this._onPointerLeave = () => { this.pointerOverControls = false; this._schedule(); };

    this._listeners = [];
    const listen = (target, type, handler) => {
      target?.addEventListener?.(type, handler);
      this._listeners.push([target, type, handler]);
    };
    for (const type of ["pointermove", "pointerdown", "touchstart", "keydown", "wheel"]) listen(player, type, this._onActivity);
    listen(player, "pointerleave", this._onPointerLeave);
    for (const part of this._controlParts()) {
      listen(part, "pointerenter", this._onControlsEnter);
      listen(part, "pointerleave", this._onControlsLeave);
    }
    listen(overlay, "focusin", this._onFocusIn);
    listen(overlay, "focusout", this._onFocusOut);
    this._show();
    this.update();
  }

  /** The top bar and the bottom bar: the parts of the overlay that hold controls. */
  _controlParts() {
    const parts = this.overlay?.querySelectorAll?.(".media-video-overlay-top, .media-video-overlay-bottom");
    return parts && parts.length ? [...parts] : [];
  }

  /** Something happened: show the controls and restart the hide countdown. */
  activity() {
    this._show();
    this._schedule();
  }

  /** Playback state changed: paused keeps the controls, playing starts the countdown. */
  update() {
    if (!this.isPlaying()) {
      this._clear();
      this._show();
      return;
    }
    if (this.visible) this._schedule();
  }

  _canHide() {
    return this.isPlaying() && !this.pointerOverControls && !this.focusInControls;
  }

  _schedule() {
    this._clear();
    if (!this._canHide()) return;
    this.timer = this.timers.setTimeout(() => {
      this.timer = null;
      if (this._canHide()) this._hide();
    }, this.delayMs);
  }

  _clear() {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  _show() {
    this.visible = true;
    this.overlay?.classList?.add("visible");
    this.player?.classList?.remove("media-controls-hidden");
  }

  _hide() {
    this.visible = false;
    this.overlay?.classList?.remove("visible");
    this.player?.classList?.add("media-controls-hidden");
  }

  destroy() {
    this._clear();
    for (const [target, type, handler] of this._listeners) target?.removeEventListener?.(type, handler);
    this._listeners = [];
  }
}
