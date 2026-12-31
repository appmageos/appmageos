import { controlOwnsKey, textFieldOf } from "@appmage/app-sdk/component";

export class MediaShortcutManager {
  /**
   * @param {object} commandRegistry the app's command contract
   * @param {Function} [onError]
   * @param {{ isVideoFullscreen?: () => boolean, canFullscreen?: () => boolean, toggleSubtitles?: () => void, closeWindow?: () => void }} [video] F toggles, C turns subtitles on or off, Escape leaves video fullscreen; Ctrl+Q closes the window
   */
  constructor(commandRegistry, onError, video = {}) {
    this.commands = commandRegistry;
    this.onError = onError;
    this.video = video;
    this._onKeyDown = this._onKeyDown.bind(this);
  }

  attach(target = window) {
    target.addEventListener("keydown", this._onKeyDown);
  }

  detach(target = window) {
    target.removeEventListener("keydown", this._onKeyDown);
  }

  _onKeyDown(e) {
    if (e.code === "Escape" && !e.defaultPrevented && this.video.isVideoFullscreen?.()) {
      e.preventDefault();
      this.dispatch("workspace.fullscreen.set", false);
      return;
    }
    // In a dialog or a menu the keys are for its buttons.
    if (e.target?.closest?.('[role="dialog"], [role="menu"]')) return;
    const tag = e.target?.tagName?.toLowerCase();
    if (e.defaultPrevented || e.isComposing || tag === "input" || textFieldOf(e)) {
      return;
    }

    if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.code === "KeyQ" && this.video.closeWindow) {
      e.preventDefault();
      if (!e.repeat) this.video.closeWindow();
      return;
    }

    if (e.ctrlKey || e.metaKey) {
      if (!e.altKey && !e.shiftKey && (e.code === "KeyO" || e.code === "KeyU")) {
        e.preventDefault();
        this.dispatch(e.code === "KeyO" ? "workspace.file.open" : "workspace.url.open");
      }
      return;
    }
    if (e.altKey || controlOwnsKey(e)) return; // a button reached with Tab, a slider

    if (e.code === "Space") {
      e.preventDefault();
      this.dispatch("playback.toggle");
    } else if (e.code === "ArrowLeft") {
      e.preventDefault();
      const delta = e.shiftKey ? -10 : -5;
      this.dispatch("playback.seek.relative", delta);
    } else if (e.code === "ArrowRight") {
      e.preventDefault();
      const delta = e.shiftKey ? 10 : 5;
      this.dispatch("playback.seek.relative", delta);
    } else if (e.code === "ArrowUp") {
      e.preventDefault();
      this.dispatch("playback.volume.adjust", 0.05);
    } else if (e.code === "ArrowDown") {
      e.preventDefault();
      this.dispatch("playback.volume.adjust", -0.05);
    } else if (e.code === "KeyM" && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      this.dispatch("playback.muted.toggle");
    } else if (e.code === "KeyN" && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      this.dispatch("playback.next");
    } else if (e.code === "KeyP" && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      this.dispatch("playback.previous");
    } else if (e.code === "KeyC" && !e.shiftKey && this.video.toggleSubtitles) {
      e.preventDefault();
      this.video.toggleSubtitles();
    } else if (e.code === "KeyF" && !e.shiftKey) {
      const active = Boolean(this.video.isVideoFullscreen?.());
      if (!active && this.video.canFullscreen && !this.video.canFullscreen()) return;
      e.preventDefault();
      this.dispatch("workspace.fullscreen.set", !active);
    }
  }

  dispatch(id, input = {}) {
    this.commands.execute(id, input).catch(error => this.onError?.(error));
  }
}
