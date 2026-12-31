import { contractError } from "@appmage/app-sdk";

export const CAPTURE_MODES = ["selection", "screen", "window"];
export const MEDIA_TYPES = ["screenshot", "screencast"];

export class ScreenshotModel {
  constructor(initial = {}) {
    // Screen is the default mode; Area and Window are picked
    this.mode = CAPTURE_MODES.includes(initial.mode) ? initial.mode : "screen";
    this.mediaType = MEDIA_TYPES.includes(initial.mediaType) ? initial.mediaType : "screenshot";
    // Two choices: the pointer is in recordings unless switched off, and in screenshots only when switched on.
    this.showCursor = Boolean(initial.showCursor);
    this.recordCursor = initial.recordCursor !== false;

    const sel = initial.selection || {};
    this.selection = {
      x: Number.isFinite(sel.x) ? Math.max(0, Math.round(sel.x)) : 100,
      y: Number.isFinite(sel.y) ? Math.max(0, Math.round(sel.y)) : 100,
      width: Number.isFinite(sel.width ?? sel.w) ? Math.max(20, Math.round(sel.width ?? sel.w)) : 480,
      height: Number.isFinite(sel.height ?? sel.h) ? Math.max(20, Math.round(sel.height ?? sel.h)) : 360,
      active: this.mode === "selection"
    };

    this.active = Boolean(initial.active);
    this.isDrawing = false;
    this.lastCapture = null;
    this.selectedWindow = initial.selectedWindow || null;
    this.authoritativeWindows = Array.isArray(initial.authoritativeWindows) ? initial.authoritativeWindows : [];

    this.readTransientTarget = typeof initial.readTransientTarget === "function" ? initial.readTransientTarget : null;
    this.standaloneTarget = initial.standaloneTarget || null;

    this.delegate = null;
    this.subscribers = new Set();
  }

  subscribe(listener) {
    if (typeof listener !== "function") return () => {};
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  notify(reason = "state") {
    for (const listener of this.subscribers) {
      try {
        listener(reason);
      } catch {
        // Notification listener failure cannot corrupt domain
      }
    }
  }

  getTarget() {
    if (typeof this.readTransientTarget === "function") {
      return this.readTransientTarget();
    }
    if (this.standaloneTarget) return this.standaloneTarget;
    return this.active ? { requestId: "standalone", generation: 1 } : null;
  }

  validateTarget(target) {
    const current = this.getTarget();
    if (!current) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Screenshot overlay is not active");
    }
    if (!target || target.requestId !== current.requestId || target.generation !== current.generation) {
      throw contractError("STALE_TARGET", "The overlay incarnation changed");
    }
    return current;
  }

  setMode(mode, target) {
    this.validateTarget(target);
    if (!CAPTURE_MODES.includes(mode)) {
      throw contractError("INVALID_COMMAND_INPUT", `Invalid screenshot mode: ${mode}`);
    }
    this.mode = mode;
    this.selection.active = mode === "selection";
    this.delegate?.onModeChange?.(mode);
    this.notify("mode");
    return { mode: this.mode, target };
  }

  setMedia(mediaType, target) {
    this.validateTarget(target);
    if (!MEDIA_TYPES.includes(mediaType)) {
      throw contractError("INVALID_COMMAND_INPUT", `Invalid media type: ${mediaType}`);
    }
    this.mediaType = mediaType;
    this.delegate?.onMediaChange?.(mediaType);
    this.notify("media");
    return { mediaType: this.mediaType, target };
  }

  /** The pointer choice for the media in front, or the one named. */
  pointerIn(mediaType = this.mediaType) { return mediaType === "screencast" ? this.recordCursor : this.showCursor; }

  setCursor(showCursor, target) {
    this.validateTarget(target);
    if (typeof showCursor !== "boolean") {
      throw contractError("INVALID_COMMAND_INPUT", "showCursor must be a boolean");
    }
    this[this.mediaType === "screencast" ? "recordCursor" : "showCursor"] = showCursor;
    this.delegate?.onCursorChange?.();
    this.notify("cursor");
    return { showCursor: this.pointerIn(), mediaType: this.mediaType, target };
  }

  setRegion({ x, y, width, height, target }) {
    this.validateTarget(target);
    const rx = Math.round(Number(x));
    const ry = Math.round(Number(y));
    const rw = Math.round(Number(width));
    const rh = Math.round(Number(height));

    if (!Number.isFinite(rx) || rx < 0 || !Number.isFinite(ry) || ry < 0) {
      throw contractError("INVALID_COMMAND_INPUT", "Coordinates must be non-negative integers");
    }
    if (!Number.isFinite(rw) || rw < 20 || !Number.isFinite(rh) || rh < 20) {
      throw contractError("INVALID_COMMAND_INPUT", "Region dimensions must be at least 20x20 pixels");
    }

    const room = this.delegate?.screenSize?.();
    if (room && (rx + rw > room.width || ry + rh > room.height)) {
      throw contractError("INVALID_COMMAND_INPUT", `The area does not fit on the screen, which is ${room.width}x${room.height} here`);
    }

    this.selection.x = rx;
    this.selection.y = ry;
    this.selection.width = rw;
    this.selection.height = rh;
    this.delegate?.onRegionChange?.({ x: rx, y: ry, width: rw, height: rh });
    this.notify("region");
    return { x: rx, y: ry, width: rw, height: rh, target };
  }

  selectWindow(windowId, target) {
    this.validateTarget(target);
    const winId = Number(windowId);
    let win = (this.authoritativeWindows || []).find(w => w.id === winId);
    if (!win && typeof this.delegate?.selectWindow === "function") {
      win = this.delegate.selectWindow(winId);
    }
    if (!win) {
      throw contractError("INVALID_COMMAND_INPUT", `Window id ${winId} not found on active workspace`);
    }
    this.selectedWindow = {
      id: win.id,
      appId: win.appId || "unknown",
      title: win.title || "Window",
      x: win.x,
      y: win.y,
      width: win.width,
      height: win.height
    };
    this.delegate?.onWindowSelect?.(this.selectedWindow);
    this.notify("window");
    return { selectedWindow: this.selectedWindow, target };
  }

  getWindowRegion() {
    if (typeof this.delegate?.getWindowRegion === "function") {
      const reg = this.delegate.getWindowRegion();
      if (reg) return reg;
    }
    if (this.selectedWindow) {
      return {
        x: this.selectedWindow.x,
        y: this.selectedWindow.y,
        width: this.selectedWindow.width,
        height: this.selectedWindow.height,
        windowId: this.selectedWindow.id
      };
    }
    return null;
  }

  async capture(options = {}) {
    this.validateTarget(options.target);
    if (!this.delegate?.onCapture) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Capture delegate unavailable");
    }

    const windowId = options.windowId ?? options.region?.windowId;
    // What is named is what is taken: an area or a window never ends as a picture of the whole screen.
    const type = options.type || (windowId !== undefined ? "window" : options.region ? "selection" : this.mode);
    if (!CAPTURE_MODES.includes(type)) {
      throw contractError("INVALID_COMMAND_INPUT", `Invalid capture type: ${type}`);
    }
    if (type === "screen" && options.region) throw contractError("INVALID_COMMAND_INPUT", "The whole screen has no region; use type selection, or window with windowId");
    if (type !== "window" && windowId !== undefined) throw contractError("INVALID_COMMAND_INPUT", "windowId goes with type window");

    if (options.windowId !== undefined) {
      this.selectWindow(options.windowId, options.target);
    }

    let region = options.region;
    if (!region && type === "selection") {
      region = {
        x: this.selection.x,
        y: this.selection.y,
        width: this.selection.width,
        height: this.selection.height
      };
    } else if (!region && type === "window") {
      region = this.getWindowRegion();
      // The window list loads asynchronously when the tool opens; a capture pressed before it
      // arrives waits for it instead of failing.
      if (!region && typeof this.delegate?.ensureWindowTarget === "function") {
        await this.delegate.ensureWindowTarget();
        region = this.getWindowRegion();
      }
      if (!region) {
        throw contractError("NO_WINDOW_TARGET", "No active window found on current workspace for window capture");
      }
    } else if (region) {
      const rx = Math.round(Number(region.x));
      const ry = Math.round(Number(region.y));
      const rw = Math.round(Number(region.width));
      const rh = Math.round(Number(region.height));
      if (!Number.isFinite(rx) || !Number.isFinite(ry) || !(rw >= 20) || !(rh >= 20)) {
        throw contractError("INVALID_COMMAND_INPUT", "Invalid capture region bounds");
      }
      region = { x: rx, y: ry, width: rw, height: rh };
      if (options.region?.windowId !== undefined) {
        region.windowId = options.region.windowId;
      } else if (type === "window" && this.selectedWindow?.id !== undefined) {
        region.windowId = this.selectedWindow.id;
      }
    }

    const showCursor = options.showCursor !== undefined ? Boolean(options.showCursor) : this.pointerIn();
    const copyToClipboard = options.copyToClipboard !== undefined ? Boolean(options.copyToClipboard) : true;

    const result = await this.delegate.onCapture({
      type,
      region,
      showCursor,
      copyToClipboard,
      target: options.target,
      mediaType: this.mediaType,
      ...Object.fromEntries(["camera", "cameraName", "cameraCorner"].filter(key => options[key] !== undefined).map(key => [key, options[key]]))   // for this recording alone
    });

    if (!result || result.success !== true) {
      throw contractError("CAPTURE_FAILED", result?.error || "Screenshot capture failed");
    }

    this.lastCapture = {
      success: true,
      filepath: result.filepath || null,
      bytes: result.bytes || 0,
      clipboardCopied: Boolean(result.clipboardCopied),
      mediaType: this.mediaType,
      recording: this.mediaType === "screencast",
      recordingId: result.recordingId || null,
      pixel: result.pixel && Number.isFinite(result.pixel.width) && Number.isFinite(result.pixel.height) ? { width: result.pixel.width, height: result.pixel.height } : null,
      scale: Number.isFinite(result.scale) ? result.scale : null,
      scaleSource: typeof result.scaleSource === "string" ? result.scaleSource : null,
      timestamp: Date.now()
    };

    this.notify("capture");
    return this.lastCapture;
  }

  close(target) {
    this.validateTarget(target);
    if (!this.delegate?.onClose) {
      throw contractError("CONTROL_NOT_ACTIONABLE", "Close delegate unavailable");
    }
    this.delegate.onClose();
    this.active = false;
    this.notify("close");
    return { closed: true, target };
  }

  getState() {
    const target = this.getTarget();
    return {
      active: Boolean(target),
      target,
      mode: this.mode,
      mediaType: this.mediaType,
      showCursor: Boolean(this.showCursor),
      recordCursor: Boolean(this.recordCursor),
      selection: {
        x: this.selection.x,
        y: this.selection.y,
        width: this.selection.width,
        height: this.selection.height,
        active: Boolean(this.selection.active)
      },
      selectedWindow: this.selectedWindow ? { ...this.selectedWindow } : null,
      authoritativeWindows: this.authoritativeWindows ? [...this.authoritativeWindows] : [],
      isDrawing: Boolean(this.isDrawing),
      lastCapture: this.lastCapture ? { ...this.lastCapture } : null
    };
  }

  destroy() {
    this.subscribers.clear();
    this.delegate = null;
  }
}
