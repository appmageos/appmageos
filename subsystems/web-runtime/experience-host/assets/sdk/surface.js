// AppMage Experience SDK -- ExperienceSurface (native surface/input control,
// Phase 5's SDK-abstraction pass).
//
// PURPOSE: gives a project one clean object for everything that touches the
// native window/compositor -- mode (bounded/fullscreen/...), input mode
// (passthrough/regions/exclusive), and which specific rendered objects are
// interactive on an otherwise click-through overlay. A project never
// constructs a native payload or calls notifyNative itself.
//
// COORDINATE SEMANTICS (the one documented conversion path, per the
// surface-model spec): a region's {x,y,width,height} are in real native
// window/CSS pixels -- i.e. what the compositor's own input-region rect
// means, NOT Babylon's internal render-buffer pixels. `engine.
// getHardwareScalingLevel()` is the ratio between them (quality profiles
// downscale the render buffer via setHardwareScalingLevel, so a LOW-quality
// session's render buffer is smaller than the window it's displayed in).
// bindInteractiveRegion()/registerInteractive() do this conversion
// internally every frame -- a project supplying its own region rectangle
// directly via setInteractiveRegions() must already be in window pixels.
class ExperienceSurface {
  constructor(ctx, { initialMode } = {}) {
    this._ctx = ctx;
    // "overlay" is a structurally different native surface (layer-shell)
    // from every other mode (a real toplevel window) -- see setMode()'s
    // header comment for why overlay<->toplevel can't be toggled live.
    this._mode = initialMode || (ctx.isOverlay ? "overlay" : "bounded");
    this._inputMode = ctx.isOverlay ? "passthrough" : "exclusive";
    this._entries = new Map(); // entityId -> { paddingPx }
    this._lastSentKey = null; // dedupe -- avoid spamming native on unchanged geometry
  }

  getMode() {
    return this._mode;
  }

  // Live mode transitions within ONE running session/WebProcess (spec
  // amendment's "dynamic transitions" requirement). Only bounded<->
  // fullscreen is actually supported this way today: both are real
  // xdg_toplevel windows, so a plain GTK window.fullscreen()/unfullscreen()
  // (surface.enterFullscreen/exitFullscreen, already implemented natively
  // in experience_bridge.rs) toggles between them with the WebView, Babylon
  // engine, and World/entity state all untouched -- confirmed live
  // (2026-09-15): entity count/positions and runtime.getStatus identical
  // before and after.
  //
  // "overlay" is a gtk4-layer-shell surface, a fundamentally different
  // native window type from a toplevel -- GTK/gtk4-layer-shell has no API
  // to convert one into the other on a live surface. Switching to/from
  // "overlay" therefore requires a new session (destroySession + a fresh
  // createSession with the new surfaceMode), which DOES restart the
  // WebProcess. That is a real, current architectural limitation, not an
  // oversight -- documented here rather than silently failing.
  setMode(mode) {
    if (mode === this._mode) return true;
    const isToplevelPair = (a, b) => (a === "bounded" || a === "window" || a === "presentation" || a === "fullscreen")
      && (b === "bounded" || b === "window" || b === "presentation" || b === "fullscreen");
    if (!isToplevelPair(this._mode, mode)) {
      // Not a live transition: recorded through the session's one structured aggregate (runtime.getErrors()) with a fixed, bounded
      // diagnostic. No native operation is posted and the mode is unchanged. The requested mode is caller input, so it is bounded.
      this._ctx.recordError?.({
        code: "SURFACE_MODE_TRANSITION_UNSUPPORTED",
        message: "surface.setMode is not a live transition for this mode change; overlay and toplevel modes need a new session (destroySession then createSession)",
        stage: "surface",
        operation: "surface.setMode",
        recoverable: true,
        retryable: false,
        details: { from: String(this._mode).slice(0, 32), to: String(mode).slice(0, 32) }
      });
      return false;
    }
    if (mode === "fullscreen") {
      this._ctx._postNativeOp("surface.enterFullscreen", {});
    } else if (this._mode === "fullscreen") {
      this._ctx._postNativeOp("surface.exitFullscreen", {});
    }
    this._mode = mode;
    // A real geometry change races the next buffer commit the same way
    // boot/resize do -- see experience-runtime.html's settleAfterGeometryChange.
    this._ctx._settleAfterGeometryChange?.();
    return true;
  }

  getInputMode() {
    return this._inputMode;
  }

  setInputMode(mode) {
    this._inputMode = mode;
    this._ctx._postNativeOp("surface.setInputMode", { mode });
    if (mode !== "regions") {
      this._lastSentKey = null; // force a resend if regions mode is re-entered later
    }
  }

  /** Escape hatch for a project that already has its own window-pixel rectangles (see class header for coordinate semantics). */
  setInteractiveRegions(regions) {
    this._ctx._postNativeOp("surface.setInputRegions", { regions });
  }

  /** Declares that `entityId` should be interactive (clickable) while the rest of an overlay surface stays passthrough. Meaningless off "regions" input mode. */
  registerInteractive(entityId, { paddingPx = 24 } = {}) {
    this._entries.set(entityId, { paddingPx });
  }

  /** Convenience over registerInteractive() for callers holding the Entity itself rather than just its id. */
  bindInteractiveRegion(entity, { id, padding = 24 } = {}) {
    this.registerInteractive(id || entity.id, { paddingPx: padding });
  }

  unregisterInteractive(entityId) {
    this._entries.delete(entityId);
  }

  listInteractive() {
    return [...this._entries.keys()];
  }

  /** Called once per rendered frame by the runtime host. No-op unless input mode is "regions" and something is registered -- cheap to leave ticking. */
  update() {
    if (this._inputMode !== "regions" || this._entries.size === 0) return;
    const { scene, engine } = this._ctx;
    const camera = scene.activeCamera;
    if (!camera) return;
    const { Vector3, Matrix } = this._ctx.babylon;
    const scale = engine.getHardwareScalingLevel ? engine.getHardwareScalingLevel() : 1;
    const viewport = camera.viewport.toGlobal(engine.getRenderWidth(), engine.getRenderHeight());
    const transform = scene.getTransformMatrix();

    const regions = [];
    for (const [entityId, opts] of this._entries) {
      const entity = this._ctx.world?.getEntity(entityId);
      if (!entity || entity.destroyed || !entity.mesh || entity.mesh.isDisposed?.()) continue; // object gone -- drop its region this frame
      const projected = Vector3.Project(entity.mesh.position, Matrix.Identity(), transform, viewport);
      if (projected.z < 0 || projected.z > 1) continue; // behind the camera or beyond far clip -- not actually visible
      const x = Math.round(projected.x * scale - opts.paddingPx);
      const y = Math.round(projected.y * scale - opts.paddingPx);
      const size = opts.paddingPx * 2;
      regions.push({ id: entityId, x, y, width: size, height: size });
    }

    const key = JSON.stringify(regions);
    if (key === this._lastSentKey) return; // geometry hasn't meaningfully changed -- skip the native round trip
    this._lastSentKey = key;
    this.setInteractiveRegions(regions);
  }

  dispose() {
    this._entries.clear();
  }
}

window.AppMageExperienceSDK = window.AppMageExperienceSDK || {};
window.AppMageExperienceSDK.ExperienceSurface = ExperienceSurface;
