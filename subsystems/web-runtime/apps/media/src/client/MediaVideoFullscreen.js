import { Logger } from "@appmage/app-sdk";

/**
 * Real fullscreen for the video player, through the HTML Fullscreen API.
 *
 * The player element (video plus Media's own overlay controls) is put in fullscreen, not the bare
 * <video>, so the overlay stays usable. WebKitGTK's default enter-fullscreen handler makes the
 * app's GTK window fullscreen. The document's `fullscreenchange` is the one source of truth: Escape,
 * the compositor leaving fullscreen or the player being removed all update
 * workspaceState.isVideoFullscreen, so `workspace.fullscreen.set` verifies the real state.
 */
export class MediaVideoFullscreen {
  get log() { return this._log || (this._log = (typeof window !== "undefined" && window.Logger) ? new window.Logger(this.constructor.name) : new Logger(this.constructor.name)); }

  /**
   * @param {object} options
   * @param {object} options.workspaceState MediaWorkspaceState (setVideoFullscreen, isVideoFullscreen)
   * @param {() => Element|null} options.getTarget the player element to show fullscreen
   * @param {Document} [options.doc]
   */
  constructor({ workspaceState, getTarget, doc = globalThis.document }) {
    this.workspaceState = workspaceState;
    this.getTarget = getTarget;
    this.doc = doc;
    this._onChange = () => this.sync();
    this.doc?.addEventListener?.("fullscreenchange", this._onChange);
    this.doc?.addEventListener?.("webkitfullscreenchange", this._onChange);
  }

  /** The element now fullscreen in this document, or null. */
  get element() {
    return this.doc?.fullscreenElement || this.doc?.webkitFullscreenElement || null;
  }

  isActive() {
    return Boolean(this.element);
  }

  /** Copies the document's real fullscreen state into the workspace state. */
  sync() {
    const active = this.isActive();
    if (this.workspaceState.isVideoFullscreen !== active) this.workspaceState.setVideoFullscreen(active);
    return active;
  }

  /** Enters or leaves fullscreen; resolves once the document reports the new state. */
  async set(value) {
    const want = Boolean(value);
    if (want === this.isActive()) return this.sync();
    if (want) {
      const target = this.getTarget?.();
      if (!target) throw Object.assign(new Error("No video is shown to make fullscreen"), { code: "CONTROL_NOT_ACTIONABLE" });
      const request = target.requestFullscreen || target.webkitRequestFullscreen;
      if (typeof request !== "function") throw Object.assign(new Error("Fullscreen is not supported here"), { code: "CONTROL_NOT_ACTIONABLE" });
      try {
        await request.call(target);
      } catch (error) {
        // WebKit grants element fullscreen only with transient user activation (a click or key
        // press); a request from an agent or script without one is refused.
        if (/activation|gesture|not allowed/iu.test(`${error?.name} ${error?.message}`)) {
          throw Object.assign(new Error("Fullscreen needs a click or key press in the player (WebKit refuses it without user activation)"), { code: "USER_ACTIVATION_REQUIRED", cause: error });
        }
        throw error;
      }
    } else {
      const exit = this.doc.exitFullscreen || this.doc.webkitExitFullscreen;
      if (typeof exit === "function") await exit.call(this.doc);
    }
    return this.sync();
  }

  toggle() {
    return this.set(!this.isActive());
  }

  destroy() {
    this.doc?.removeEventListener?.("fullscreenchange", this._onChange);
    this.doc?.removeEventListener?.("webkitfullscreenchange", this._onChange);
  }
}
