import { escapeHtml } from "@appmage/app-sdk";
import { findOutput, knownOutputs, panelsOn, panelWindowId, surfacePlacement } from "@appmage/app-sdk/presets";
import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { OsWindowManager, overlayBus } from "@appmage/app-sdk/hosting";
import { ISLAND_REQUEST_KEY, onIsland } from "@appmage/app-sdk/voice";
import { getEffectivePanelSettings } from "@appmage/app-sdk/presets";
import { AgentAvatarLayer } from "../avatar/AgentAvatarLayer.js";
import { ScreenEdgeGlow, EDGE_GLOW_TONES, EDGE_GLOW_MOTIONS } from "./ScreenEdgeGlow.js";
import { AssistantActionOverlay } from "./AssistantActionOverlay.js";
import { LevelDisplay } from "./LevelDisplay.js";
import { LiveCaptionsOverlay } from "./LiveCaptionsOverlay.js";
import { reassertAvatarRegion, registerOverlayRegion, clearOverlayRegion, releaseOverlayRegion, setOverlayRegionScale } from "./OverlayInteractionRegionManager.js";
import { syncToastRegions } from "./ToastRegionSync.js";
import { ANSWER_AFTER_MS, OverlayStack } from "./OverlayStack.js";
import { OverlayPlacement } from "./OverlayPlacement.js";
import { oneOutputTargets } from "./WorkspaceOverviewLayout.js";
import { fullscreenCovers } from "../../FullscreenWindows.js";
import { cssPerLogicalOf, cssPointToLogical, cssRectToLogical, logicalRectToCss, measureCssPerLogical, windowAnchorInPage } from "../../CoordinateSpace.js";
import { edgeOf, isSideEdge, panelAt, panelLayout, popupPlacement, regionAnchor } from "../../PanelGeometry.js";
import { contractError, painted } from "@appmage/app-sdk/component";
import { command, state } from "@appmage/app-sdk/component";
import { installUiController, timeSurfaceOpen } from "@appmage/app-sdk/hosting";
import { isHostedAppComponent } from "@appmage/app-sdk/hosting";

// Overlays made ready while the desktop is idle (their component's prepare()).
export const PREPARED_OVERLAYS = Object.freeze(["launcher", "shortcuts"]);
// Parts that live beside menus and panels instead of replacing them: opening or closing a menu never
// hides them (the call card, dock previews, the capture card, the Assistant's voice orb and panel).
export const AMBIENT_CONTAINERS = Object.freeze(["calls", "window_preview", "capture_card", "assistant_voice"]);
import { besideSurface } from "./besideSurface.js";
// Popups of panel applets: each opens next to its applet (placePopup).
export const PANEL_POPUPS = Object.freeze(["launcher", "quick", "calendar", "tasks", "cloudsync", "systemmonitor", "agent"]);
// What a surface shows as its own card: a press inside is for it, a press anywhere else is outside and closes it.
export const OVERLAY_CARDS = ".oud-card, .unified-dialog-card, .orp-card, .os-launcher, .os-quick-settings, .os-notifications, .os-context-menu, .container-tasks, .container-cloudsync, .container-systemmonitor, .os-screenshot-overlay, .os-workspace-overview, .oss-card, .odm-card, .obtp, .os-cloudsync-overlay-host, .os-agent-overlay-host, .os-sys-overlay-host, .os-transient-status, .os-notification-toast, .os-window-preview, .os-capture-card, .oql-card";
// The Assistant's voice overlay requests from the server (AssistantVoiceSurface.js).
export const VOICE_OVERLAY_EVENT = "assistant:voice-overlay";
// How long a pop-up stays when it is longer than usual. A reminder of an event waits a minute: six seconds pass unseen.
const TOAST_MS = { "missed-call": 8000, "calendar-reminder": 60_000 };
const LONGEST_TOAST_MS = 120_000;

/**
 * How long a pop-up stays, in ms. Infinity: until the person closes it, acts on it, or its sender withdraws
 * it (a critical one, or a sender that asked for no end). A sender's own time (`popupMs`) counts up to two
 * minutes. One with buttons waits longer than one that is only read.
 */
export function toastTime(notif = {}) {
  if (notif.urgency === "critical" || notif.popupMs === 0) return Infinity;
  if (notif.popupMs > 0) return Math.min(notif.popupMs, LONGEST_TOAST_MS);
  const answers = notif.replyTarget || (Array.isArray(notif.actions) && notif.actions.some(action => action?.id && action.id !== "default"));
  return TOAST_MS[notif.category] || (answers ? 10_000 : 6000);
}

/** What a pop-up over other windows is drawn on: never see-through, whatever the theme's surfaces are (the blur reaches only this page, not the windows behind). */
const POPUP_BACKGROUND = "background:linear-gradient(var(--os-surface-1) 0 0),var(--os-surface-0);background:linear-gradient(var(--os-surface-1) 0 0),rgb(from var(--os-surface-0) r g b / 1)";

/** The output whose geometry the overlay uses: its own when the shell said, else the active one, else the first. */
export function overlayGeometryOutput(targets, overlayOutput, activeOutput) {
  const list = Array.isArray(targets) ? targets : [];
  if (overlayOutput && list.some(target => target?.output === overlayOutput)) return overlayOutput;
  return oneOutputTargets(list, activeOutput)[0]?.output;
}

export class OsSystemOverlay extends DesktopComponentBase {
  overlayState = state({
    id: "desktop.overlay.state", description: "Active transient identity and cached shell component readiness; no private payloads."
  }, function () {
    return {
      activeComponent: this.activeOverlay || null,
      target: this.activeTransient ? { requestId: this.activeTransient.requestId, generation: this.activeTransient.generation } : null,
      transitioning: Boolean(this._transitioning),
      ...(this.activeOverlay === "context_menu" ? { menu: {
        mounted: Boolean(this.instances?.context_menu?.active && this.instances.context_menu.root?.isConnected && this.instances.context_menu.root.querySelector?.(".os-context-menu")),
        type: this.activeTransient?.props?.type || null, appId: this.activeTransient?.props?.appId || null,
        items: (this.activeTransient?.props?.items || []).filter(item => item.action).slice(0, 128).map(item => ({ commandId: item.action, recordId: item.winId || null, enabled: !item.disabled, elevated: Boolean(item.elevated) })),
        truncated: (this.activeTransient?.props?.items || []).length > 128
      } } : {}),
      components: Object.keys(this.containers || {}).sort().slice(0, 32).map(id => ({ id, instantiated: Boolean(this.instances?.[id]), active: this.activeOverlay === id }))
    };
  });

  dismissOverlay = command({
    id: "desktop.overlay.dismiss", risk: "local-write", description: "Dismiss only the specified active transient incarnation.",
    inputSchema: { type: "object", additionalProperties: false, required: ["requestId", "generation"], properties: {
      requestId: { type: "string", maxLength: 256 }, generation: { type: "integer", minimum: 1 }
    } },
    verify() { return { passed: this.activeOverlay === null && this.activeTransient == null, scope: "ui" }; }
  }, async function (target, { signal }) {
    if (!this.activeTransient || this.activeTransient.requestId !== target.requestId || this.activeTransient.generation !== target.generation)
      throw contractError("STALE_TARGET", "The overlay incarnation changed");
    await this.closeActiveSurface({ ...target, signal });
    return { requestId: target.requestId, generation: target.generation, verificationScope: "ui" };
  });

  // The screen-edge highlight (ScreenEdgeGlow), for any feature: shown for a reason, in a theme tone,
  // hidden for that reason. Voice no longer lights it by default (its pill shows the voice state).
  edgeGlowState = state({
    id: "desktop.edge-glow.state", description: "The screen-edge highlight: whether it is lit, for which reason (the latest shown), its tone and motion, and every reason holding it."
  }, function () { return this.edgeGlow?.state() || { on: false, reason: null, tone: null, motion: null, reasons: [] }; });

  showEdgeGlow = command({
    id: "desktop.edge-glow.show", risk: "local-write",
    description: "Light the whole screen edge to get the person's attention, for a reason (an alert, an important notification, a recording), in a theme tone and motion, until hidden or for durationMs. Click-through; it never takes input.",
    intents: ["highlight the screen edge", "flash the screen border for an alert"],
    inputSchema: { type: "object", additionalProperties: false, required: ["reason"], properties: {
      reason: { type: "string", maxLength: 64 }, tone: { type: "string", enum: Object.keys(EDGE_GLOW_TONES) },
      toneB: { type: "string", enum: Object.keys(EDGE_GLOW_TONES) }, motion: { type: "string", enum: [...EDGE_GLOW_MOTIONS] },
      durationMs: { type: "integer", minimum: 0, maximum: 600000 } } },
    verify(input) { return { passed: Boolean(this.edgeGlow?.state().reasons.includes(input?.reason)), scope: "ui" }; }
  }, async function (input) {
    if (!this.edgeGlow) throw contractError("TARGET_NOT_READY", "The overlay is not mounted");
    return this.edgeGlow.show(input);
  });

  hideEdgeGlow = command({
    id: "desktop.edge-glow.hide", risk: "local-write",
    description: "Take back the screen-edge highlight shown for a reason (others still holding it stay).",
    inputSchema: { type: "object", additionalProperties: false, required: ["reason"], properties: { reason: { type: "string", maxLength: 64 } } },
    verify(input) { return { passed: !this.edgeGlow?.state().reasons.includes(input?.reason), scope: "ui" }; }
  }, async function ({ reason }) {
    if (!this.edgeGlow) throw contractError("TARGET_NOT_READY", "The overlay is not mounted");
    return this.edgeGlow.hide(reason);
  });

  constructor(config = {}) {
    super(config);
    this.uiController = installUiController(this.appClient);
    this.activeOverlay = null; // "launcher", "quick", "calendar", "context_menu"
    this.panelSettings = this.loadPanelSettings();
    this._lastToggleKey = null;   // deduplication: track last key seen
    this._lastToggleTime = 0;     // deduplication: timestamp of last seen
    this.containers = null;
    this.instances = null;
    this._overlayListenerCleanups = [];
    this._overlayTimers = new Set();
    this._overlayFrames = new Set();
  }

  destroy() {
    if (this._overlayDisposePromise) return this._overlayDisposePromise;
    super.destroy();
    clearInterval(this._transientHostHeartbeat);
    clearTimeout(this._toastRegionSettle);
    if (this._toastRegionFrame) cancelAnimationFrame(this._toastRegionFrame);
    this._toastRegionFrame = 0;
    this._toastRegionObserver?.disconnect();
    this._popupSize?.observer.disconnect();
    this._detachOverlaySocket();
    this._notificationToasts?.clear();
    for (const cleanup of this._overlayListenerCleanups.splice(0)) cleanup();
    for (const timer of this._overlayTimers) clearTimeout(timer);
    this._overlayTimers.clear();
    for (const frame of this._overlayFrames) cancelAnimationFrame(frame);
    this._overlayFrames.clear();
    for (const name of this._toastRegionState?.names || []) clearOverlayRegion(name);
    this._toastRegionState?.names.clear();
    const children = Object.values(this.instances || {});
    this.instances = {}; this.activeOverlay = null; this.activeTransient = null;
    const pending = children.map(child => Promise.resolve().then(() => child.destroy?.()));
    this._stack?.settle();
    try { this.avatarLayer?.dispose(); } catch (error) { pending.push(Promise.reject(error)); }
    this._offIslandRequest?.();
    this._offIslandRequest = null;
    try { this.edgeGlow?.dispose(); } catch (error) { pending.push(Promise.reject(error)); }
    try { this.assistantActions?.dispose(); } catch (error) { pending.push(Promise.reject(error)); }
    try { this.liveCaptions?.dispose(); } catch (error) { pending.push(Promise.reject(error)); }
    try { this.levelDisplay?.dispose(); } catch (error) { pending.push(Promise.reject(error)); }
    this.avatarLayer = null;
    this._root?.remove(); this._root = null;
    this.toastRegion = null; this.statusHost = null; this.notificationToastHost = null; this.containers = null;
    this._overlayDisposePromise = Promise.allSettled(pending).then(results => {
      const errors = results.filter(result => result.status === "rejected").map(result => result.reason);
      if (errors.length) throw new AggregateError(errors, "Overlay child disposal failed");
    });
    return this._overlayDisposePromise;
  }

  /**
   * The window lost the keyboard: what is open closes, unless the loss belongs to what was open before it. All surfaces share one
   * window, which gives the keyboard back and takes it again when one opens another (the launcher the Screenshot tool). That loss
   * is heard while the next one is still opening, or just after.
   */
  focusWasLost() {
    const age = Date.now() - (this._lastOpenTime || 0);
    if (this._transitioning || age < 500) return void this.log.info("Ignoring a focus loss of the surface before this one:", age);
    this.log.info("Focus lost from Gtk shell — resetting activeOverlay.");
    this.closeActiveSurface();
  }

  _listenOverlay(target, name, handler) {
    target.addEventListener(name, handler);
    this._overlayListenerCleanups.push(() => target.removeEventListener(name, handler));
  }

  _deferOverlay(callback, delay) {
    if (this._componentDisposed) return null;
    const timer = setTimeout(() => { this._overlayTimers.delete(timer); if (!this._componentDisposed) callback(); }, delay);
    this._overlayTimers.add(timer); return timer;
  }

  _animateOverlay(callback) {
    if (this._componentDisposed) return null;
    const frame = requestAnimationFrame(() => { this._overlayFrames.delete(frame); if (!this._componentDisposed) callback(); });
    this._overlayFrames.add(frame); return frame;
  }

  _detachOverlaySocket() {
    const socket = this._overlaySocket;
    if (!socket) return;
    for (const [event, field] of [["SETTINGS_CHANGED", "_onSettingsChanged"], ["desktop-context-menu-click", "_onContextMenuClick"],
      ["transient-surface-open", "_onTransientOpen"], ["transient-surface-update", "_onTransientUpdate"], ["transient-surface-close", "_onTransientClose"],
      ["box-launch-status", "_onBoxState"], ["task-progress", "_onTaskProgress"], ["notification-received", "_onNotification"],
      ["notification-dismissed", "_onNotificationDismissed"],
      ["app-center-open-changed", "_onAppCenterOpenChanged"], [VOICE_OVERLAY_EVENT, "_onVoiceOverlay"], ["compositor-state-changed", "_onCompositorState"], ["desktop-window-state-changed", "_onWindowStates"], ["connect", "_registerTransientHost"], ["transient-surface-host-discovery", "_registerTransientHost"]]) {
      if (this[field]) socket.off(event, this[field]);
    }
    socket.io?.off?.("reconnect", this._registerTransientHost);
    this._overlaySocket = null;
  }

  loadPanelSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem("appmage.panel.settings") || "{}");
      const presetMode = saved.presetMode === "custom" ? "custom" : (saved.presetMode || document.documentElement.dataset.preset || "classic");
      return getEffectivePanelSettings(saved, presetMode);
    } catch (e) {}
    return { position: "top", autoHide: false };
  }

  /** Edges reserved by visible panels (auto-hide panels reserve none); the single source for registration and geometry reads. */
  computeViewportInsets(settings = this.panelSettings) {
    const insets = { top: 0, bottom: 0, left: 0, right: 0 };
    for (const panel of (settings?.panels || [])) {
      if (panel.autoHide) continue;
      const edge = ["top", "bottom", "left", "right"].includes(panel.position) ? panel.position : "top";
      insets[edge] += Math.max(0, Number(panel.height ?? 48) || 0);
    }
    return insets;
  }

  /**
   * This surface's CSS pixel size, for the server's window-anchor conversion (TransientAnchorSpace).
   * WebKitGTK can give this surface a different CSS pixel than an app page on a fractionally scaled output
   * (2026-12-16 at 125%: 0.847 logical px here, 1 logical px in the Browser's own process), so the
   * server needs both the devicePixelRatio and the CSS pixels per logical pixel measured across this
   * surface's width (the output's logical width less the side insets). Null before it is laid out.
   */
  computeViewportScale() {
    const devicePixelRatio = Number(window.devicePixelRatio);
    if (!(devicePixelRatio > 0 && devicePixelRatio <= 16)) return null;
    const insets = this.readViewportGeometry()?.insets || {};
    const outputWidth = Number(this._compositorTarget?.logicalWidth) || Number(window.screen?.width) || 0;
    const logicalWidth = outputWidth - (Number(insets.left) || 0) - (Number(insets.right) || 0);
    if (!(window.innerWidth > 0 && logicalWidth > 0)) return { devicePixelRatio };
    const ratio = window.innerWidth / logicalWidth;
    return ratio <= 16 ? { devicePixelRatio, cssPerLogical: measureCssPerLogical(window.innerWidth, logicalWidth) } : { devicePixelRatio };
  }

  /**
   * Bounded geometry exposed to overlays that place compositor content (Screenshot, dock window previews, the
   * workspace overview) so they never infer panel reservations. The compositor's own work area wins:
   * this surface is laid out inside it, so its edges are the page's origin; saved panel settings are only the
   * fallback before the first compositor state arrives.
   */
  readViewportGeometry() {
    return { insets: this.compositorInsets() || this.computeViewportInsets() };
  }

  /** Edges the compositor reserves on the current output, from its work area; null when unknown. */
  compositorInsets() {
    const target = this._compositorTarget;
    const area = target?.workarea;
    const width = Number(target?.logicalWidth);
    const height = Number(target?.logicalHeight);
    if (!area || !(width > 0) || !(height > 0) || !(Number(area.width) > 0) || !(Number(area.height) > 0)) return null;
    const x = Number(area.x) || 0;
    const y = Number(area.y) || 0;
    return { top: Math.max(0, y), left: Math.max(0, x), right: Math.max(0, width - x - Number(area.width)), bottom: Math.max(0, height - y - Number(area.height)) };
  }

  noteCompositorState(state) {
    this._lastCompositorState = state;
    const targets = Array.isArray(state?.targets) ? state.targets : [];
    // On two outputs both have a current workspace. The overlay's geometry is that of the output it is on (the
    // shell tells it), else the active output's: the one the overview and the dock's previews draw on.
    const output = overlayGeometryOutput(targets, this._overlayOutput, state?.activeOutput);
    const target = targets.find(item => item.output === output && item.current) || null;
    if (target?.workarea) this._compositorTarget = target;
    this.followActiveOutput(state?.activeOutput);
    this.updateAvatarCover();
    this.placePopup();
    // The open overview follows windows opening, closing and moving.
    if (this.activeOverlay === "workspaces") this.instances?.workspaces?.noteState?.(state);
  }

  noteWindows(windows) {
    this._windows = Array.isArray(windows) ? windows : [];
    this.updateAvatarCover();
  }

  /** The avatar is drawn above every window, so it steps aside itself where a full-screen window covers the panel. */
  updateAvatarCover() {
    const state = this._lastCompositorState;
    const output = overlayGeometryOutput(state?.targets, this._overlayOutput, state?.activeOutput);
    this.avatarLayer?.setCovered?.(fullscreenCovers(this._windows, { output, state }));
  }

  /**
   * The overlay is one full-screen surface; on two outputs the shell pins it to the active output, so
   * the avatar, toasts and Spark are where the person is. Moved only while nothing is open on it (a move remaps the
   * surface) and not during a tour step, which pins it to the panel's output instead. What is opened does not rely
   * on this: a state can arrive late or not at all, so every open request names its own monitor (placeForRequest).
   */
  followActiveOutput(activeOutput) {
    if (!activeOutput || this._outputPin || this.activeOverlay || this.activeTransient || this.windowPreviewRequest) return;
    if (activeOutput === this._overlayOutput) return;
    // Asked for already. A monitor that went away meanwhile is never reported, so the wait ends.
    if (activeOutput === this._requestedOutput && Date.now() - this._requestedAt < 1000) return;
    this._requestedOutput = activeOutput;
    this._requestedAt = Date.now();
    OsWindowManager.configureWindow("system_overlay", { output: activeOutput });
  }

  /** Pin the overlay to the output another shell window is on ({outputOf: "panel_<id>"}), or release (null). */
  pinOverlayOutput(pin) {
    const key = pin?.outputOf ? `of:${pin.outputOf}` : null;
    if (key === this._outputPin) return;
    this._outputPin = key;
    this._requestedOutput = null;
    if (pin?.outputOf) OsWindowManager.configureWindow("system_overlay", { outputOf: pin.outputOf });
    else this.followActiveOutput(this._lastCompositorState?.activeOutput);
  }

  get placement() {
    return this._placement ||= new OverlayPlacement({
      configure: properties => OsWindowManager.configureWindow("system_overlay", properties),
      currentOutput: () => this._overlayOutput || null,
      moving: () => Boolean(this._requestedOutput)
    });
  }

  /**
   * Moves the overlay to the monitor the request was made on, and waits until it is there. Called with the transition
   * held and nothing drawn, so what opens never shows on the other monitor first. A stacked surface stays above the
   * one it covers.
   */
  async placeForRequest(request) {
    if (request?.place && request.lane !== "stacked" && !this._outputPin) {
      const { placed } = await this.placement.place(request.place);
      this._requestedOutput = null; // the overlay is where it was asked to be; nothing is under way
      if (!placed) this.log.warn("The overlay did not reach the monitor it was called from", { component: request.component });
    }
    this.placeAnchor(request);
  }

  /**
   * A window's popup in this page's pixels, from the geometry of the monitor the overlay is on now. The server's own
   * answer uses what this page registered last, and that can be from the monitor before.
   */
  placeAnchor(request) {
    if (request?.anchorSpace) {
      request.resolvedAnchor = windowAnchorInPage({ ...request.anchorSpace, insets: this.readViewportGeometry()?.insets, cssPerLogical: cssPerLogicalOf(this.computeViewportScale()), dpr: window.devicePixelRatio });
    }
  }

  /** The shell reports the output the overlay is on (on entering one, and when asked). */
  noteOverlayOutput(output) {
    if (typeof output !== "string" || !output) return;
    const changed = output !== this._overlayOutput;
    this._overlayOutput = output;
    if (changed) this._outputChanged();
    this._placement?.arrived(output);
  }

  _outputChanged() {
    this._requestedOutput = null;
    // The frame around a recorded area belongs to one monitor.
    if (this.captureCardRequest?.props?.kind === "frame") this.instances?.capture_card?.activate(this.captureCardRequest);
    else this.instances?.capture_card?.overlayMoved?.();   // its camera may be on behind a thumbnail, or with no card at all
    if (this._lastCompositorState) this.noteCompositorState(this._lastCompositorState);
    // The page's new size can come before this report, and was then measured against the monitor before.
    void this._registerTransientHost?.();
    // A moved surface starts click-through: give it back exactly the region this page wants.
    reassertAvatarRegion();
  }

  bindOverlayOutput() {
    if (this._overlayOutputBound) return;
    this._overlayOutputBound = true;
    window.addEventListener?.("appmage-overlay-output", event => this.noteOverlayOutput(event?.detail?.output));
    if (window.__appmageOverlayOutput) this.noteOverlayOutput(window.__appmageOverlayOutput);
    OsWindowManager.configureWindow("system_overlay", { reportOutput: true });
  }

  // The native "system_overlay" layer-shell surface starts fully unmapped
  // and, before this, was only ever mapped on-demand the first time a real
  // panel (launcher/quick settings/etc) opened -- so a call arriving before
  // the user ever touched a panel (fresh boot, or right after a dev sync
  // restart) rendered its state correctly but the card was invisible, since
  // nothing had mapped the surface yet. Mapping is exclusively owned here,
  // before avatar construction, unconditional of avatar state. A second
  // avatar mapping on first enable would reset an active popup's input/focus.
  //
  // desktop.rs's configure_window handler special-cases "system_overlay" so
  // a visible:false request does NOT unmap it, it only clears its input
  // region to empty (click-through) -- every menu-close already relies on
  // that. So mapping it once here with true-then-false shows it
  // (visible:true, keyboardMode:"none" so it never steals focus), then
  // immediately restores the click-through empty input region
  // (visible:false) -- net effect: mapped and rendering, but inert, from
  // boot, with no visible flash and no focus steal.
  _ensureOverlaySurfaceMapped() {
    if (this._overlayMapped) return;
    this._overlayMapped = true;
    OsWindowManager.configureWindow("system_overlay", { visible: true, keyboardMode: "none" });
    OsWindowManager.setVisibility("system_overlay", false);
  }

  async render() {
    if (this._componentDisposed) throw contractError("CONTRACT_CLOSED", "Overlay is closed");
    if (this._root) return this._root;
    this.applyStyles();
    // This page renders the managed dialogs itself (container-dialog), so a dialog asked
    // from here (Quick Settings' Restart / Power Off / Log Out) must not make this page inert:
    // the injected AppMageDialog (shell bridge.rs) skips its source blocker when this is set.
    window.__appmageHostsManagedDialogs = true;
    this._ensureOverlaySurfaceMapped();
    const root = this.el("section", "os-system-overlay-wrapper");
    root.id = "os-system-overlay-wrapper";

    // Prevent default context menu
    root.addEventListener("contextmenu", (e) => {
      e.preventDefault();
    });

    // Close when clicking outside of the active panel
    root.addEventListener("pointerdown", (e) => {
      this.log.info(`Pointerdown received! x: ${e.clientX}, y: ${e.clientY}, target: ${e.target.tagName}.${e.target.className}`);
      if (this.activeOverlay === "screenshot") {
        return;
      }
      // A press on the voice orb or panel with no menu open is theirs (drag, tap): never a click to
      // forward to an auto-hide panel underneath.
      if (!this.activeOverlay && e.target?.closest?.(".aiv-root")) return;
      const timeSinceOpen = Date.now() - (this._lastOpenTime || 0);
      if (timeSinceOpen < 250) {
        this.log.info("Ignoring pointerdown event during opening cooldown:", timeSinceOpen);
        return;
      }

      const x = e.clientX;
      const y = e.clientY;
      // Only an auto-hidden panel lies under this page: the others keep their space free of it.
      const point = this.onOutput({ x, y });
      const panel = panelAt(point, this.panelsHere());
      if (panel) {
        this.log.debug("[trace] pointerdown insidePanel branch. activeTransient.component=", this.activeTransient?.component, "dismissOnOutsideClick=", this.activeTransient?.behavior?.dismissOnOutsideClick);
        if (this.activeTransient?.behavior?.dismissOnOutsideClick === false) return;
        this.log.info("Pointerdown on panel - forwarding click and closing overlay.");
        const previousActiveOverlay = this.activeOverlay;
        this.closeActiveSurface();
        const socket = this.appClient.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
        if (socket) {
          socket.emit("forward-panel-click", {
            ...point,
            surface: panelWindowId(panel.id, this.monitor()),
            activeOverlay: previousActiveOverlay
          });
        }
        return;
      }

      // A click that already closed a stacked surface (Quick Look's backdrop) is not also outside the one under it.
      if (this.clickBelongsToClosedSurface(e.target)) return;
      if (!e.target.closest(OVERLAY_CARDS)) {
        this.log.debug("[trace] pointerdown outside-card branch. activeTransient.component=", this.activeTransient?.component, "dismissOnOutsideClick=", this.activeTransient?.behavior?.dismissOnOutsideClick, "target=", e.target.tagName, e.target.className);
        if (this.activeTransient?.behavior?.dismissOnOutsideClick === false) return;
        this.log.info("Pointerdown outside active component — closing overlay.");
        this.closeActiveSurface();
      }
    });

    this._listenOverlay(window, "resize", () => this.placePopup());

    // Listen to Escape key globally inside system overlay window
    this._listenOverlay(document, "keydown", (e) => {
      if (e.key === "Escape") {
        if (this.activeTransient?.behavior?.dismissOnEscape === false) return;
        e.preventDefault();
        this.closeActiveSurface();
      }
    });

    // Listen to focus loss notification dispatched by Rust shell
    this._listenOverlay(window, "overlay-focus-lost", () => {
      this.log.debug("[trace] overlay-focus-lost received. activeOverlay=", this.activeOverlay, "activeTransient.component=", this.activeTransient?.component, "dismissOnFocusLoss=", this.activeTransient?.behavior?.dismissOnFocusLoss, "timeSinceOpen=", Date.now() - (this._lastOpenTime || 0));
      if (this.activeTransient?.behavior?.dismissOnFocusLoss === false) {
        this.log.debug("[trace] overlay-focus-lost suppressed by dismissOnFocusLoss:false");
        return;
      }
      this.focusWasLost();
    });

    // Listen to close request from sub-components
    this._listenOverlay(window, "desktop-close-overlays", () => {
      this.closeActiveSurface();
    });

    // Listen to panel settings changes (storage & socket)
    this._listenOverlay(window, "storage", (e) => {
      if (e.key === "appmage.panel.settings") {
        this.panelSettings = this.loadPanelSettings();
        this.updateAlignment(root);
      }
    });

    this._listenOverlay(window, "appearanceChanged", () => {
      this.panelSettings = this.loadPanelSettings();
      this.updateAlignment(root);
    });

    // Delivery uses the application event socket. Registration uses the same
    // typed DesktopWindowRpc contract as every other transient operation.
    const socket = this.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    this._detachOverlaySocket();
    if (socket) {
      this._overlaySocket = socket;
      this._onSettingsChanged = (data) => {
        if (data.name === "panel") {
          const presetMode = data.settings.presetMode === "custom" ? "custom" : (data.settings.presetMode || document.documentElement.dataset.preset || "classic");
          this.panelSettings = getEffectivePanelSettings(data.settings, presetMode);
          this.updateAlignment(root);
          void this._registerTransientHost?.();
        } else if (data.name === "appearance") {
          this.panelSettings = this.loadPanelSettings();
          this.updateAlignment(root);
          void this._registerTransientHost?.();
        } else if (data.name === "notifications") {
          this.placeToasts(data.settings);
        }
      };

      this._onContextMenuClick = () => {
        this.closeActiveSurface();
      };

      this._onCompositorState = ({ state } = {}) => this.noteCompositorState(state);
      this.rpc("DesktopWindowRpc.getWorkspaceState").then(state => this.noteCompositorState(state)).catch(() => {});
      this._onWindowStates = windows => this.noteWindows(windows);
      // Only a change is broadcast: an overlay that starts while something is full screen asks once.
      this.rpc("DesktopWindowRpc.listWindows").then(windows => { if (!this._windows) this.noteWindows(windows); }).catch(() => {});

      this._onTransientOpen = request => this.showTransientSurface(request, root);
      this._onTransientUpdate = ({ requestId, generation, patch }) => {
        const preview = this.windowPreviewRequest;
        if (preview?.requestId === requestId && preview.generation === generation) {
          this.windowPreviewRequest = { ...preview, props: { ...(preview.props || {}), ...(patch?.props || {}) } };
          this.instances?.window_preview?.activate(this.windowPreviewRequest);
          return;
        }
        const card = this.captureCardRequest;
        if (card?.requestId === requestId && card.generation === generation) {
          this.captureCardRequest = { ...card, props: { ...(card.props || {}), ...(patch?.props || {}) } };
          this.instances?.capture_card?.activate(this.captureCardRequest);
          return;
        }
        if (this.activeTransient?.requestId !== requestId || this.activeTransient?.generation !== generation) return;
        this.activeTransient = { ...this.activeTransient, props: { ...(this.activeTransient.props || {}), ...(patch?.props || {}) } };
        if (this.instances?.[this.activeTransient.component]?.activate) {
          this.instances[this.activeTransient.component].activate(this.activeTransient);
        } else {
          this.renderActiveTransient();
        }
      };
      this._onTransientClose = ({ requestId, generation }) => {
        const preview = this.windowPreviewRequest;
        if (preview?.requestId === requestId && preview.generation === generation) {
          this.closeWindowPreview(null, { notify: false });
          return;
        }
        const card = this.captureCardRequest;
        if (card?.requestId === requestId && card.generation === generation) {
          this.closeCaptureCard(null, { notify: false });
          return;
        }
        this.endedByServer({ requestId, generation });
      };

      socket.on("SETTINGS_CHANGED", this._onSettingsChanged);
      socket.on("desktop-context-menu-click", this._onContextMenuClick);
      socket.on("compositor-state-changed", this._onCompositorState);
      socket.on("desktop-window-state-changed", this._onWindowStates);
      socket.on("transient-surface-open", this._onTransientOpen);
      socket.on("transient-surface-update", this._onTransientUpdate);
      socket.on("transient-surface-close", this._onTransientClose);

      this._onBoxState = data => this.showLifecycleStatus(data);
      this._onTaskProgress = task => this.showTaskStatus(task);
      socket.on("box-launch-status", this._onBoxState);
      socket.on("task-progress", this._onTaskProgress);

      // Was previously rendered inline in OsDesktopRoot's own document, which
      // sits at Layer::Background — below every real app window, so no CSS
      // z-index there could ever put it above a focused app. This window is
      // a proper Layer::Overlay surface.
      this._onNotification = notif => this.showNotificationToast(notif);
      socket.on("notification-received", this._onNotification);
      this._onNotificationDismissed = ({ id } = {}) => this.dismissNotificationToast(id);
      socket.on("notification-dismissed", this._onNotificationDismissed);

      // App Center already renders this same task's progress in its own
      // window (queue panel + card progress bars). Suppress the desktop-wide
      // toast while it's open so the same task isn't shown twice, once with
      // no way to dismiss it. App Center runs in its own WebKitGTK window (a
      // separate JS realm from this one), so this must come over the socket
      // — a same-window CustomEvent never reaches here.
      this.appCenterOpen = false;
      this._onAppCenterOpenChanged = data => {
        this.appCenterOpen = Boolean(data?.open);
        if (this.appCenterOpen) this.statusHost?.querySelectorAll(".os-task-status").forEach(card => card.remove());
      };
      socket.on("app-center-open-changed", this._onAppCenterOpenChanged);

      // The Assistant's voice (wake word, avatar, Super+Shift+A, a voice launch, the panel orb): the pill
      // the orb grows into, contributed by the Assistant app. Shown in this page that is already running.
      // The panel orb sends each press twice, over the local bus and through the server (the bus alone failed
      // when WebKit localStorage stopped persisting, 2026-12-10): a press id is acted on once, whichever comes first.
      this._seenVoiceRequests ||= [];
      this._onVoiceOverlay = request => {
        const id = request?.requestId;
        if (id) {
          if (this._seenVoiceRequests.includes(id)) return;
          this._seenVoiceRequests.push(id);
          if (this._seenVoiceRequests.length > 32) this._seenVoiceRequests.shift();
        }
        this.showAssistantVoice(request).catch(error => this.log.warn("Voice overlay request failed", { error: error?.message }));
      };
      socket.on(VOICE_OVERLAY_EVENT, this._onVoiceOverlay);
      // The panel orb's presses come over the localStorage bus (one frame, no server round trip). A press
      // is acted on once (its id), and only while fresh: a stale value replayed after a reload is ignored.
      this._offIslandRequest?.();
      this._offIslandRequest = onIsland(ISLAND_REQUEST_KEY, request => {
        if (!request?.id || !(Date.now() - (request.at || 0) < 5000)) return;
        if (!["open", "close", "cancel", "toggle"].includes(request.action)) return;
        this._onVoiceOverlay({ action: request.action, view: "panel", source: "panel", requestedAt: request.at, requestId: request.id, anchor: request.anchor || null, place: request.surface ? { surface: request.surface } : null });
      });

      this._registerTransientHost = async () => {
        if (this._componentDisposed) return;
        try {
          this.panelSettings = this.loadPanelSettings();
          const viewportInsets = this.readViewportGeometry().insets;
          const viewportScale = this.computeViewportScale();
          await this.rpc("DesktopWindowRpc.registerTransientSurfaceHost", { role: "system_overlay", viewportInsets, ...(viewportScale ? { viewportScale } : {}) });
        } catch (error) {
          this.log.error("Failed to register transient host:", error);
        }
      };
      void this._registerTransientHost();
      // The CSS pixel size is measured from the laid-out viewport: re-report it when that changes.
      if (!this._scaleResizeBound) {
        this._scaleResizeBound = true;
        let last = "";
        this._listenOverlay(window, "resize", () => {
          const key = JSON.stringify(this.computeViewportScale());
          if (key !== last) { last = key; void this._registerTransientHost?.(); }
        });
      }
      socket.on("connect", this._registerTransientHost);
      socket.on("transient-surface-host-discovery", this._registerTransientHost);
      // "reconnect" is a Manager-level event in socket.io client (fired on
      // socket.io, not the Socket itself) — socket.on("reconnect", ...) here
      // was listening for an event this object never emits, so re-registration
      // after a server-side reconnect silently depended on "connect" alone.
      // Re-register after the backend reconnects; requests fail loudly while
      // no typed transient host is available.
      if (socket.io?.on) socket.io.on("reconnect", this._registerTransientHost);

      // Defensive self-heal, independent of any of the event-driven paths
      // above: if this window's registration is ever missing when the
      // backend needs it, an unresponsive launcher with no obvious cause is
      // exactly the kind of bug that's expensive to diagnose live and easy
      // to silently prevent. Cheap and idempotent when already registered.
      clearInterval(this._transientHostHeartbeat);
      this._transientHostHeartbeat = setInterval(() => {
        if (socket.connected) void this._registerTransientHost();
      }, 10000);
    }

    // Create container elements for all overlays
    this.containers = {
      launcher: this.el("div", "overlay-container container-launcher"),
      quick: this.el("div", "overlay-container container-quick"),
      calendar: this.el("div", "overlay-container container-calendar"),
      context_menu: this.el("div", "overlay-container container-context-menu"),
      tasks: this.el("div", "overlay-container container-tasks"),
      cloudsync: this.el("div", "overlay-container container-cloudsync"),
      agent: this.el("div", "overlay-container container-cloudsync container-agent"),
      systemmonitor: this.el("div", "overlay-container container-systemmonitor"),
      screenshot: this.el("div", "overlay-container container-screenshot"),
      keyring_prompt: this.el("div", "overlay-container container-keyring-prompt"),
      workspaces: this.el("div", "overlay-container container-workspaces"),
      shortcuts: this.el("div", "overlay-container container-shortcuts"),
      displays: this.el("div", "overlay-container container-displays"),
      browser_panel: this.el("div", "overlay-container container-browser-panel"),
      calls: this.el("div", "overlay-container container-calls"),
      dialog: this.el("div", "overlay-container container-dialog"),
      resource_picker: this.el("div", "overlay-container container-resource-picker"),
      window_preview: this.el("div", "overlay-container container-window-preview"),
      capture_card: this.el("div", "overlay-container container-capture-card"),
      quick_look: this.el("div", "overlay-container container-quick-look"),
      assistant_voice: this.el("div", "overlay-container container-assistant-voice")
    };

    // Append all containers to root, but hide them initially
    Object.keys(this.containers).forEach(key => {
      const container = this.containers[key];
      container.style.display = "none";
      root.appendChild(container);
    });

    // Asynchronously instantiate all components during render startup
    this.initPromise = (async () => {
      this.instances = {};
      const components = this._componentSpecs = {
        launcher: { type: "OsAppLauncher", name: "overlay-launcher" },
        quick: { type: "OsQuickSettings", name: "overlay-quick" },
        calendar: { type: "OsNotificationCenter", name: "overlay-calendar" },
        context_menu: { type: "OsContextMenu", name: "overlay-context-menu" },
        tasks: { type: "TaskRunnerOverlay", name: "overlay-tasks", popoverOnly: true },
        cloudsync: { type: "CloudSyncOverlay", name: "overlay-cloudsync" },
        agent: { type: "AgentTriggerOverlay", name: "overlay-agent" },
        systemmonitor: { type: "SystemMonitorOverlay", name: "overlay-systemmonitor" },
      screenshot: { type: "ScreenshotTool", name: "overlay-screenshot" },
        keyring_prompt: { type: "OsKeyringPrompt", name: "overlay-keyring-prompt" },
        workspaces: { type: "OsWorkspaceOverview", name: "overlay-workspaces" },
        shortcuts: { type: "OsShortcutSheet", name: "overlay-shortcuts" },
        displays: { type: "OsDisplayModes", name: "overlay-displays" },
        browser_panel: { type: "OsBrowserTransientPanel", name: "overlay-browser-panel" },
        calls: { type: "CallSurfaceOverlay", name: "overlay-calls" },
        dialog: { type: "OsUnifiedDialog", name: "overlay-dialog" },
        resource_picker: { type: "OsResourcePicker", name: "overlay-resource-picker" },
        window_preview: { type: "OsWindowPreview", name: "overlay-window-preview" },
        // The Screenshot app's countdown, recording frame and after-capture thumbnail
        capture_card: { type: "CaptureCard", name: "overlay-capture-card" },
        // Space previews a file anywhere (owned by Files)
        quick_look: { type: "QuickLook", name: "overlay-quick-look" },
        // The Assistant's voice orb and panel (owned by the Assistant app), always above windows
        assistant_voice: { type: "AssistantVoiceOverlay", name: "overlay-assistant-voice" }
      };

      for (const [key, spec] of Object.entries(components)) {
        if (isHostedAppComponent(spec.type, "shell:system_overlay")) continue;
        try {
          await this.createOverlayComponent(key, spec);
        } catch (err) {
          this.log.error(`Failed to load component ${key} (${spec.type}):`, err);
        }
      }
      this.log.info("Mounted desktop overlays; app-owned contributions remain deferred until activation.");
      this._scheduleOverlayPrepare();
      this._scheduleHostedMount();
    })();

    // Lazily gated avatar layer (agent-avatar-shell-overlay-architecture.md
    // §123): construction is cheap (no Three.js import happens until
    // AgentAvatarLayer.init() confirms ai.avatar.enabled=true), so it is
    // always safe to create here — menus/popovers pay zero avatar startup
    // cost while the feature is off. Mounted before the toast region so
    // notification toasts (z-index 20000) always render above the avatar
    // (z-index 15000, spec §3 z-order).
    const overlaySocket = this.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    this.avatarLayer = new AgentAvatarLayer({
      mountRoot: root,
      rpc: this.rpc.bind(this),
      socket: overlaySocket,
      log: this.log,
    });
    this.updateAvatarCover();
    // The generic screen-edge highlight (click-through, never an input region). Voice no longer
    // lights it by default; VoiceEdgeGlow is the opt-in voice source for it.
    this.edgeGlow = new ScreenEdgeGlow({ mountRoot: root });
    // The Assistant's steps where they happen, with Undo, and its "show me how" captions.
    // Input regions are registered in this page's CSS pixels; the native region is logical pixels (reported
    // 2026-12-17: at 125% the welcome card's × was outside its own region). The region manager converts with this.
    setOverlayRegionScale(() => this.computeViewportScale()?.cssPerLogical || 1);
    this.bindOverlayOutput();
    // A closed card releases its rectangle (an invisible region would keep swallowing clicks).
    this.assistantActions = new AssistantActionOverlay({ mountRoot: root, socket: overlaySocket, rpc: this.rpc.bind(this), t: (key, params) => this.t(key, params),
      registerRegion: registerOverlayRegion, clearRegion: releaseOverlayRegion,
      // windows: the open windows on this workspace (compositor state, output-local logical px), so Spark parks
      // beside them, never over their content.
      pinOutput: pin => this.pinOverlayOutput(pin),
      readViewport: () => ({ insets: this.readViewportGeometry()?.insets || {}, cssPerLogical: this.computeViewportScale()?.cssPerLogical || 1,
        windows: (this._compositorTarget?.windows || []).filter(w => !w.minimized && w.width > 0 && w.height > 0) }),
      avatar: this.avatarLayer });
    // The new level after a volume, microphone or brightness key.
    this.levelDisplay = new LevelDisplay({ mountRoot: root, socket: overlaySocket, t: (key, params) => this.t(key, params), moveTo: output => this.followActiveOutput(output) });
    // Live captions (Settings > Accessibility), click-through, only while they are on.
    this.liveCaptions = new LiveCaptionsOverlay({ mountRoot: root, socket: overlaySocket, rpc: this.rpc.bind(this), t: (key, params) => this.t(key, params) });
    this._avatarInitPromise = this.avatarLayer.init().catch(err => {
      this.log.error("Avatar layer failed to initialize; overlay continues normally", { errorCode: "avatar_init_failed" });
    });

    this.updateAlignment(root);
    this.toastRegion = this.el("div", "os-toast-region");
    this.statusHost = this.el("div", "os-transient-status-host");
    this.toastRegion.appendChild(this.statusHost);
    this.notificationToastHost = this.el("div", "os-notification-toast-host");
    this.toastRegion.appendChild(this.notificationToastHost);
    this.closeAllToasts = this.el("button", "os-notification-close-all");
    this.closeAllToasts.type = "button";
    this.closeAllToasts.hidden = true;
    this.closeAllToasts.textContent = this.t("Close all");
    this.closeAllToasts.onclick = () => this.dismissAllNotificationToasts();
    this.toastRegion.appendChild(this.closeAllToasts);
    // The after-capture card stacks with the toasts (the column follows the panel's edge).
    this.toastRegion.appendChild(this.captureCardSlot());
    root.appendChild(this.toastRegion);
    void this.rpc("OSConfigurationRpc.getSettings", { name: "notifications" }).then((settings) => this.placeToasts(settings)).catch(() => {});
    this._startToastRegionSync();
    this._root = root;
    return root;
  }

  // Bug fixed 2026-10-03: system_overlay's native input region is
  // the union of rectangles that components explicitly register with
  // OverlayInteractionRegionManager (avatar, live chat, call surface). Task
  // status cards and notification toasts never registered one, so the
  // compositor sent every pointer event on them to whatever was underneath --
  // their dismiss buttons and actions worked from script (.click()) but never
  // from a real pointer. Each visible card now registers its own rectangle
  // and clears it as soon as it is removed, fading out, or hidden.
  _startToastRegionSync() {
    this._toastRegionState = { names: new Set(), seq: 0 };
    const schedule = () => {
      if (this._componentDisposed || this._toastRegionFrame) return;
      this._toastRegionFrame = requestAnimationFrame(() => { this._toastRegionFrame = 0; if (!this._componentDisposed) this._syncToastRegions(); });
    };
    this._scheduleToastRegionSync = schedule;
    this._toastRegionObserver = new MutationObserver(() => {
      if (this._componentDisposed) return;
      schedule();
      // Cards animate in (translate/opacity); re-measure once the motion settles.
      clearTimeout(this._toastRegionSettle);
      this._toastRegionSettle = setTimeout(schedule, 400);
    });
    this._toastRegionObserver.observe(this.toastRegion, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "hidden", "style"] });
    this._listenOverlay(this.toastRegion, "transitionend", schedule);
    this._listenOverlay(this.toastRegion, "animationend", schedule);
    this._listenOverlay(window, "resize", schedule);
  }

  /** On an ultrawide monitor the toasts can come up nearer to the middle, where the person looks (CSS below). */
  placeToasts(settings) {
    this.toastRegion?.classList.toggle("near-middle", settings?.wideScreens === "middle");
  }

  /** The toast column's place for the Screenshot app's after-capture card (created once, before the card). */
  captureCardSlot() {
    this._captureCardSlot ||= this.el("div", "os-capture-card-slot");
    return this._captureCardSlot;
  }

  /** More pop-ups than fit scroll in their list, with the newest in sight; two or more that stay can be closed together. */
  _fitToasts() {
    const host = this.notificationToastHost, newest = host.lastElementChild;
    host.classList.toggle("scrolls", host.scrollHeight > host.clientHeight + 1);
    if (newest !== this._newestToast && !host.matches(":hover")) host.scrollTop = host.scrollHeight;
    this._newestToast = newest;
    // Written only when it differs: the observer that starts this measurement also hears a write of the same value.
    const few = host.querySelectorAll(".os-notification-toast.stays:not(.dismissing)").length < 2;
    if (this.closeAllToasts.hidden !== few) this.closeAllToasts.hidden = few;
  }

  _syncToastRegions() {
    if (this.notificationToastHost) this._fitToasts();
    syncToastRegions(this.toastRegion, this._toastRegionState, { registerRegion: registerOverlayRegion, clearRegion: clearOverlayRegion });
  }

  dismissNotificationToast(id) {
    if (id != null) this._notificationToasts?.get(String(id))?.();
  }

  dismissAllNotificationToasts() {
    for (const dismiss of [...(this._notificationToasts?.values() || [])]) dismiss();
  }

  showNotificationToast(notif) {
    if (!this.notificationToastHost) return;
    // A replacement can be silent, so withdraw the previous toast before
    // deciding whether this delivery should produce one.
    this.dismissNotificationToast(notif.id);
    // Live calls have a dedicated persistent, state-driven system surface.
    // Keep the notification record as a fallback/history entry without
    // rendering a competing toast with independently dismissible state.
    if (notif.category === "incoming-call") return;
    // Server marks toast:false when the notification's own app window is
    // focused (generic active-window suppression) -- keep it in the center
    // (handled by OsNotificationCenter) but don't pop a competing toast.
    if (notif.toast === false) return;
    // The server's focus decision (allowed apps and people, app priority) already set
    // toast:false for a held one; only an older record without it falls back to the DND flag.
    if (!notif.focus && localStorage.getItem("appmage.dnd_enabled") === "true" && notif.urgency !== "critical") return;
    if (notif.data?.taskId) this.statusHost?.querySelector(`[data-task-id="${CSS.escape(String(notif.data.taskId))}"]`)?.remove(); // it says the same
    const toast = this.el("div", "os-notification-toast");
    const time = toastTime(notif), stays = time === Infinity;
    if (stays) toast.classList.add("stays");
    const iconClass = notif.icon?.startsWith("bi-") ? notif.icon : "bi-bell-fill";
    // The "default" action is what clicking the notification does (freedesktop spec); it is not a button.
    // The others are the person's own (data-human-only): one may answer the Assistant's approval.
    const buttons = (Array.isArray(notif.actions) ? notif.actions : []).filter(action => action?.id && action.id !== "default");
    toast.innerHTML = `
      <div class="os-notification-toast-head">
        <i class="bi ${escapeHtml(iconClass)}"></i>
        <strong data-i18n-skip></strong>
        <span class="os-notification-toast-app"></span>
        ${time > 10_000 ? `<button type="button" class="os-task-status-dismiss" data-notification-close aria-label="${escapeHtml(this.t("Close"))}" title="${escapeHtml(this.t("Close"))}">&times;</button>` : ""}
      </div>
      <p data-i18n-skip></p>
      ${buttons.length || notif.replyTarget ? `<div class="os-notification-toast-actions">${notif.replyTarget ? `<button type="button" data-notification-reply></button>` : ""}${buttons.map(() => `<button type="button" data-human-only data-notification-action></button>`).join("")}</div>` : ""}
    `;
    toast.querySelector("strong").textContent = notif.title || "Notification"; if (notif.title) toast.querySelector("strong").dataset.i18nSkip = "";
    toast.querySelector(".os-notification-toast-app").textContent = notif.appName || "System";
    toast.querySelector("p").textContent = notif.text || notif.body || ""; toast.querySelector("p").dataset.i18nSkip = "";
    toast.querySelectorAll("[data-notification-action]").forEach((button, index) => {
      const action = buttons[index];
      button.textContent = action.label || action.id;
      button.dataset.notificationAction = action.id;
      button.addEventListener("click", event => {
        event.stopPropagation();
        this.rpc("NotificationRpc.invokeAction", { id: notif.id, actionId: action.id })
          .catch(error => this.log.warn("Notification action failed", { code: error?.code }));
        dismiss();
      });
    });
    // Closing takes the pop-up away only: the notification stays in the centre.
    toast.querySelector("[data-notification-close]")?.addEventListener("click", event => { event.stopPropagation(); dismiss(); });
    // Reply opens the notification centre, where the card has its reply box (the toast
    // surface never takes the keyboard, so typing happens there).
    const replyButton = toast.querySelector("[data-notification-reply]");
    if (replyButton) {
      replyButton.textContent = this.t ? this.t("Reply") : "Reply";
      replyButton.addEventListener("click", event => {
        event.stopPropagation();
        this.rpc("DesktopWindowRpc.openTransientSurface", {
          component: "calendar", lane: "interactive", source: { coordinateSpace: "screen" }, anchor: { x: 0, y: 0, width: 0, height: 0 },
          placement: "center", behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: true },
          props: { sourceEdge: "top", sourceRegion: "right", focusReply: String(notif.id) }
        }).catch(error => this.log.warn("Opening the reply box failed", { error: error?.message }));
        dismiss();
      });
    }
    // Clicking the body: its default action, else the app that sent it, at the right place; the
    // server then clears it unless it is resident (OSNotificationService.activate).
    toast.addEventListener("click", () => {
      this.rpc("NotificationRpc.open", { id: notif.id })
        .catch(error => this.log.warn("Opening the notification failed", { code: error?.code }));
      dismiss();
    });
    const key = notif.id == null ? null : String(notif.id);
    let timer;
    const dismiss = () => {
      if (toast.classList.contains("dismissing")) return;
      if (key !== null && this._notificationToasts?.get(key) === dismiss) this._notificationToasts.delete(key);
      if (timer) {
        clearTimeout(timer);
        this._overlayTimers.delete(timer);
      }
      toast.inert = true;
      toast.classList.add("dismissing");
      this._deferOverlay(() => toast.remove(), 250);
    };
    if (key !== null) (this._notificationToasts ??= new Map()).set(key, dismiss);
    this.notificationToastHost.appendChild(toast);
    this._animateOverlay(() => toast.classList.add("visible"));
    if (stays) return;
    // The time stands still while the pointer is on it, so a long one can be read to the end.
    let left = time, since;
    const run = () => { since = Date.now(); timer = this._deferOverlay(dismiss, left); };
    toast.addEventListener("pointerenter", () => {
      if (!timer) return;
      clearTimeout(timer);
      this._overlayTimers.delete(timer);
      timer = null;
      left = Math.max(2000, left - (Date.now() - since));
    });
    toast.addEventListener("pointerleave", () => { if (!timer && !toast.classList.contains("dismissing")) run(); });
    run();
  }

  showLifecycleStatus({ id, name, state, error } = {}) {
    if (!this.statusHost || !id || !["starting", "ready", "failed"].includes(state)) return;
    this.statusHost.querySelector(`[data-launch-id="${CSS.escape(id)}"]`)?.remove();
    if (state === "ready") return;
    const failed = state === "failed";
    const card = this.el("div", "os-transient-status" + (failed ? " failed" : ""));
    card.dataset.launchId = id;
    card.innerHTML = '<div class="spinner"></div><div><strong></strong><span></span></div>';
    card.querySelector("strong").textContent = this.t(failed ? "Failed" : "Starting...");
    card.querySelector("span").textContent = failed ? [name, error && this.t(error)].filter(Boolean).join(" · ") : name; card.querySelector("span").dataset.i18nSkip = "";
    if (failed) card.querySelector(".spinner")?.remove();
    this.statusHost.appendChild(card);
    this._deferOverlay(() => card.remove(), failed ? 5000 : 360000);
  }

  showTaskStatus(task = {}) {
    if (!this.statusHost || !["pending", "running", "completed", "failed", "cancelled"].includes(task.status)) return;
    // Typed presentation channels own their own finite-job UI. Sync is shown
    // by CloudSyncApplet/CloudSyncOverlay; rendering it here as well creates a
    // second unsolicited popup for every periodic reconciliation.
    // Launches already own the delayed starting card. Keep the durable
    // operation visible in Tasks without displaying a second notification.
    if (task.metadata?.launchTargetId || (task.channel && task.channel !== "tasks")) {
      this.statusHost.querySelector(`[data-task-id="${CSS.escape(String(task.id))}"]`)?.remove();
      return;
    }
    // App Center renders this exact task itself (queue panel + card progress)
    // while it's open — showing it here too would duplicate it with no way
    // to dismiss it, so it's suppressed for the duration App Center is open.
    if (this.appCenterOpen) {
      this.statusHost.querySelector(`[data-task-id="${CSS.escape(String(task.id))}"]`)?.remove();
      return;
    }
    // A dismissed task keeps sending progress updates (e.g. every ~2s while
    // an Android download runs) — without remembering the dismissal, the
    // very next update would recreate the card right after the user closed
    // it. Forgotten once the task reaches a terminal state so the id doesn't
    // leak forever and a *different* future task with the same id (unlikely
    // but not guaranteed impossible) isn't pre-suppressed.
    this.dismissedTaskIds ||= new Set();
    this.terminalTaskIds ||= new Set();
    const taskId = String(task.id);
    const terminal = ["completed", "failed", "cancelled"].includes(task.status);
    // A backend may replay the final durable job record more than once. Do
    // not recreate a successful toast after its dismissal timer has fired.
    if (terminal && this.terminalTaskIds.has(taskId)) return;
    if (!terminal) this.terminalTaskIds.delete(taskId);
    if (this.dismissedTaskIds.has(taskId)) return;
    let card = this.statusHost.querySelector(`[data-task-id="${CSS.escape(String(task.id))}"]`);
    if (!card && task.status === "cancelled") return; // the person did it: only the card that is there has to end
    if (!card) {
      card = this.el("div", "os-transient-status os-task-status");
      card.dataset.taskId = String(task.id);
      card.style.cursor = "pointer";
      card.innerHTML = `
        <div class="os-task-status-icon"><i class="bi bi-arrow-repeat spin text-primary"></i></div>
        <div class="os-task-status-body">
          <div class="os-task-status-top">
            <strong class="os-task-status-title"></strong>
            <span class="os-task-status-pct"></span>
          </div>
          <span class="os-task-status-desc"></span>
          <div class="os-task-status-bar">
            <div class="os-task-status-fill"></div>
          </div>
        </div>
        <button class="os-task-status-dismiss" aria-label="${this.t("Dismiss")}" title="${this.t("Dismiss")}">&times;</button>
      `;
      const dismissBtn = card.querySelector(".os-task-status-dismiss");
      dismissBtn.onpointerdown = (e) => e.stopPropagation();
      dismissBtn.onclick = (e) => {
        e.stopPropagation();
        this.dismissedTaskIds.add(taskId);
        if (terminal) this.terminalTaskIds.add(taskId);
        card.remove();
      };
      card.onclick = () => {
        this.activateCachedComponent("tasks", this._root);
      };
      this.statusHost.appendChild(card);
    }
    const indeterminate = !terminal && task.metadata?.indeterminate === true;
    const pct = task.progress !== undefined && task.progress !== null ? Math.round(task.progress) : 0;
    card.querySelector(".os-task-status-title").textContent = task.description || task.title || "Background task"; if (task.description || task.title) card.querySelector(".os-task-status-title").dataset.i18nSkip = "";
    card.querySelector(".os-task-status-desc").textContent = task.error || task.message || "Working…";
    card.querySelector(".os-task-status-pct").textContent = indeterminate ? "" : `${pct}%`;
    const fill = card.querySelector(".os-task-status-fill");
    if (fill) {
      fill.classList.toggle("os-task-busy", indeterminate);
      fill.style.width = indeterminate ? "35%" : `${task.status === "completed" ? 100 : pct}%`;
      if (task.status === "completed") fill.style.background = "#22c55e";
      else if (task.status === "failed") fill.style.background = "#ef4444";
      else fill.style.background = "var(--os-accent, var(--bs-primary, #a855f7))";
    }
    const icon = card.querySelector(".os-task-status-icon i");
    if (icon) {
      if (task.status === "completed") icon.className = "bi bi-check-circle-fill text-success";
      else if (task.status === "failed") icon.className = "bi bi-exclamation-triangle-fill text-danger";
      else if (task.status === "cancelled") icon.className = "bi bi-x-circle";
      else icon.className = "bi bi-arrow-repeat spin text-primary";
    }
    if (terminal) {
      this.terminalTaskIds.add(taskId);
      card.classList.toggle("failed", task.status === "failed");
      // Successful and cancelled work is a transient notification. Failures remain until
      // explicitly dismissed so the user cannot miss an actionable problem.
      if (task.status !== "failed") this._deferOverlay(() => card.remove(), 4000);
    }
  }

  onLanguageChanged(language, dir) {
    if (this.instances) {
      for (const [key, instance] of Object.entries(this.instances)) {
        try {
          if (typeof instance?.onLanguageChanged === "function") {
            instance.onLanguageChanged(language, dir);
          } else if (typeof instance?.renderContent === "function") {
            instance.renderContent();
          } else if (instance?.element) {
            // No language hook of its own: its text is translated where it is. Calling render()
            // again built a second element that was never attached, and the part then drew into
            // it (the voice panel "opened" off screen after a language change).
            const tx = this.appClient?.tx || globalThis.window?.translationManager;
            tx?.applyTranslations?.(instance.element);
          }
        } catch (err) {
          this.log.warn(`Failed to update language on overlay instance ${key}:`, err);
        }
      }
    }
  }

  updateAlignment(root) {
    const pos = this.activeSourceEdge || this.resolveOverlayEdge(this.activeOverlay) || "top";
    if (root) root.className = `os-system-overlay-wrapper panel-${pos}`;
    this.placePopup();
  }

  /** The monitor this page is on; null when not known. */
  monitor() {
    return findOutput(knownOutputs(), this._overlayOutput);
  }

  /** The settings of the panels on that monitor. */
  monitorPanels() {
    return panelsOn(this.panelSettings, "custom", this.monitor());
  }

  /** The panels as they lie on the monitor this page is on, and its size, in logical pixels. */
  panelsHere() {
    const insets = this.readViewportGeometry()?.insets || {};
    const num = value => Number(value) || 0;
    const end = this.onOutput({ x: window.innerWidth, y: window.innerHeight });
    const size = { width: end.x + num(insets.right), height: end.y + num(insets.bottom) };
    // A monitor without a panel reserves nothing at its edge: no room is left for one there.
    const panels = this.monitorPanels().filter(panel => panel.autoHide || num(insets[edgeOf(panel)]) > 0);
    return panelLayout(panels, size);
  }

  /** A place on this monitor (logical pixels) in this page, which begins after the space the panels reserve. */
  inPage(rect) {
    const insets = this.readViewportGeometry()?.insets || {};
    return logicalRectToCss(rect, { origin: { x: insets.left, y: insets.top }, cssPerLogical: cssPerLogicalOf(this.computeViewportScale()) });
  }

  /** A point of this page on its monitor, in logical pixels: the inverse of inPage. */
  onOutput(point) {
    const insets = this.readViewportGeometry()?.insets || {};
    return cssPointToLogical(point, { origin: { x: insets.left, y: insets.top }, cssPerLogical: cssPerLogicalOf(this.computeViewportScale()) });
  }

  /** The clicked applet in this page, or for a popup opened without a click the area of the panel that holds its applet. */
  popupAnchor(key, edge) {
    const request = this.activeTransient;
    if (request?.source?.coordinateSpace === "output" && request.component === key) return this.inPage(request.resolvedAnchor || {});
    const { panels, area } = this.panelsHere();
    const id = String(this.activeSourcePanelId || surfacePlacement(this.monitorPanels(), key)?.panelId);
    const across = isSideEdge(edge) ? { width: 0, x: edge === "right" ? area.x + area.width : area.x } : { height: 0, y: edge === "bottom" ? area.y + area.height : area.y };
    const panel = panels.get(id) || { ...area, ...across, edge };
    return this.inPage(regionAnchor(this.resolveOverlayRegion(key), panel, { rtl: globalThis.document?.documentElement?.dir === "rtl" }));
  }

  /** Puts the open panel popup next to its applet, again whenever its size, the page's or the panels change. */
  placePopup(key = this.activeOverlay) {
    const container = this.containers?.[key];
    if (!PANEL_POPUPS.includes(key) || !container?.style) return;
    const { launcher, launcherAlign } = globalThis.document?.documentElement?.dataset || {};
    const sides = ["top", "bottom", "left", "right", "max-width", "max-height"];
    if (key === "launcher" && ["fullscreen-grid", "paged-grid"].includes(launcher)) {
      for (const side of sides) container.style.removeProperty(side);
      return;
    }
    const edge = this.activeSourceEdge || this.resolveOverlayEdge(key) || "top";
    // offsetWidth: the opening animation scales the container.
    const place = popupPlacement({
      anchor: this.popupAnchor(key, edge), edge, view: { width: window.innerWidth, height: window.innerHeight },
      size: { width: container.offsetWidth, height: container.offsetHeight },
      align: key === "launcher" && launcher === "menu" && launcherAlign === "center" ? "screen" : "anchor"
    });
    // Physical coordinates in every language.
    for (const side of sides.slice(0, 4)) container.style.setProperty(side, place[side] === undefined ? "auto" : `${place[side]}px`);
    container.style.setProperty("max-width", `${place.maxWidth}px`);
    container.style.setProperty("max-height", `${place.maxHeight}px`);
    this.makeRoomForSurface();
    if (globalThis.ResizeObserver && this._popupSize?.target !== container) {
      this._popupSize?.observer.disconnect();
      const observer = new ResizeObserver(() => { if (this.activeOverlay === key) this.placePopup(key); });
      observer.observe(container);
      this._popupSize = { observer, target: container };
    }
  }

  /**
   * What is open can be read whole: the Assistant's figure stands behind it (not in the welcome tour, where it
   * points at things), and notifications show beside a popup that is in their place.
   */
  makeRoomForSurface() {
    this.avatarLayer?.setBehind(Boolean(this.activeOverlay) && !this.assistantActions?.touring);
    const column = this.toastRegion;
    if (!column?.style) return;
    for (const side of ["left", "right"]) column.style.removeProperty(side);
    const surface = PANEL_POPUPS.includes(this.activeOverlay) ? this.containers?.[this.activeOverlay] : null;
    if (!surface?.offsetWidth) return;
    const box = element => ({ left: element.offsetLeft, top: element.offsetTop, width: element.offsetWidth, height: element.offsetHeight });
    const place = besideSurface({ surface: box(surface), view: { width: window.innerWidth, height: window.innerHeight },
      toasts: { ...box(column), fromBottom: this._root?.classList?.contains("panel-bottom") } });
    if (!place) return;
    for (const side of ["left", "right"]) column.style.setProperty(side, place[side] === undefined ? "auto" : `${place[side]}px`);
  }

  resolveOverlayRegion(key) {
    if (this.activeSourceRegion) return this.activeSourceRegion;
    return surfacePlacement(this.monitorPanels(), key)?.region || (key === "quick" || key === "calendar" ? "right" : "left");
  }

  resolveOverlayEdge(key) {
    const panels = this.monitorPanels();
    return surfacePlacement(panels, key)?.edge || panels[0]?.position || this.panelSettings?.position || "top";
  }

  async createOverlayComponent(key, spec = this._componentSpecs?.[key]) {
    if (!spec || this._componentDisposed) throw contractError("TARGET_NOT_READY", "Overlay component cannot be created");
    if (this.instances[key]) return this.instances[key];
    const { type, name, ...props } = spec;
    const component = await this.createManagedComponent(type, this.containers[key], {
      name, type, ...props,
      ...(["screenshot", "window_preview", "capture_card", "workspaces"].includes(key) ? { readViewportGeometry: () => this.readViewportGeometry() } : {}),
      // The overlays that place compositor mirrors convert their boxes with this page's CSS pixel size (PreviewMirrorRect).
      ...(["window_preview", "workspaces", "screenshot", "capture_card"].includes(key) ? { readViewportScale: () => this.computeViewportScale() } : {}),
      ...(["window_preview", "screenshot", "capture_card", "workspaces"].includes(key) ? { readOverlayOutput: () => this._overlayOutput || null } : {}),
      ...(["quick", "launcher", "screenshot", "calendar", "systemmonitor", "agent", "cloudsync", "tasks"].includes(key) ? { readTransientTarget: () => this.activeOverlay === key && this.activeTransient
        ? { requestId: this.activeTransient.requestId, generation: this.activeTransient.generation } : null,
        readTransientProps: () => (this.activeOverlay === key ? { ...(this.activeTransient?.props || {}) } : {}) } : {}),
      requestClose: expectedTarget => this.closeActiveSurface(expectedTarget),
      ...(key === "window_preview" ? {
        setRegion: rect => rect ? registerOverlayRegion("window-preview", rect) : releaseOverlayRegion("window-preview"),
        requestClose: target => this.closeWindowPreview(target)
      } : {}),
      ...(key === "capture_card" ? {
        setRegion: rect => rect ? registerOverlayRegion("capture-card", rect) : releaseOverlayRegion("capture-card"),
        requestClose: target => this.closeCaptureCard(target),
        // The after-capture card sits in the toast column, with the notification toasts.
        toastSlot: this.captureCardSlot(),
        setKeyboard: mode => this.setAmbientKeyboard(mode, "capture")
      } : {}),
      ...(key === "assistant_voice" ? {
        setRegion: rect => rect ? registerOverlayRegion("assistant-voice", rect) : releaseOverlayRegion("assistant-voice"),
        setKeyboard: mode => this.setAmbientKeyboard(mode)
      } : {})
    });
    if (this._componentDisposed) { await component?.destroy?.(); throw contractError("CONTRACT_CLOSED", "Overlay closed during component creation"); }
    if (!component) throw contractError("TARGET_NOT_READY", "Overlay component did not mount");
    this.instances[key] = component;
    // An ambient part is laid out from the start (it is click-through until it registers a region).
    if (key === "assistant_voice") this.containers[key].style.removeProperty("display");
    return component;
  }

  /**
   * Get the overlays people open first ready while the desktop is idle, so their first
   * open is as fast as a later one: each component that has prepare() fetches and builds its
   * content, then its hidden container is laid out once, invisibly, and its images decoded.
   * Generic: any overlay component can opt in by having prepare().
   */
  _scheduleOverlayPrepare(keys = PREPARED_OVERLAYS, delayMs = 1500) {
    clearTimeout(this._prepareTimer);
    this._prepareTimer = setTimeout(() => {
      const run = () => this.prepareOverlays(keys).catch((error) => this.log.warn("Overlay prepare failed", { error: error?.message }));
      if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(run, { timeout: 3000 });
      else run();
    }, delayMs);
  }

  /**
   * App-owned parts hosted here (Files' Quick Look, the capture card, the browser panel)
   * are left out of startup, but their commands must be reachable before anyone opens them by hand:
   * an agent's "quick look notes.txt" failed with SURFACE_NOT_READY on a fresh desktop. They are
   * mounted, hidden, once the desktop is idle; a part's own open command then shows it as usual.
   */
  _scheduleHostedMount(delayMs = 4000) {
    clearTimeout(this._hostedMountTimer);
    this._hostedMountTimer = setTimeout(() => {
      const run = () => this.mountHostedComponents().catch((error) => this.log.warn("Hosted overlay mount failed", { error: error?.message }));
      if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(run, { timeout: 5000 });
      else run();
    }, delayMs);
  }

  /** Mount every deferred app-owned part not mounted yet. Resolves with the keys mounted. */
  async mountHostedComponents() {
    const mounted = [];
    for (const [key, spec] of Object.entries(this._componentSpecs || {})) {
      if (this._componentDisposed) break;
      if (this.instances?.[key] || !isHostedAppComponent(spec.type, "shell:system_overlay")) continue;
      try {
        await this.createOverlayComponent(key, spec);
        mounted.push(key);
      } catch (error) {
        this.log.warn(`Hosted overlay ${key} not mounted`, { error: error?.message });
      }
    }
    return mounted;
  }

  /** Prepare the given overlays (see _scheduleOverlayPrepare). Resolves with the keys prepared. */
  async prepareOverlays(keys = PREPARED_OVERLAYS) {
    const prepared = [];
    for (const key of keys) {
      if (this._componentDisposed) break;
      const instance = this.instances?.[key];
      const container = this.containers?.[key];
      if (!instance || !container || typeof instance.prepare !== "function") continue;
      if (this.activeOverlay === key || this._transitioning) continue; // in use: it is already warm
      try {
        await instance.prepare();
      } catch (error) {
        this.log.warn(`Overlay ${key} prepare failed`, { error: error?.message });
        continue;
      }
      if (this.activeOverlay === key || container.style.display !== "none") { prepared.push(key); continue; }
      // One invisible layout pass: styles resolved, images fetched and decoded.
      container.style.visibility = "hidden";
      container.style.removeProperty("display");
      void container.offsetHeight;
      const images = [...container.querySelectorAll("img")].slice(0, 120);
      await Promise.race([
        Promise.all(images.map((img) => img.decode?.().catch(() => {}))),
        new Promise((resolve) => setTimeout(resolve, 800)),
      ]);
      // Opened meanwhile: activation already showed it (and cleared visibility); leave it shown.
      if (this.activeOverlay !== key) container.style.display = "none";
      container.style.removeProperty("visibility");
      prepared.push(key);
    }
    return prepared;
  }

  async activateCachedComponent(key, root, request = null) {
    // Two activation calls for different keys (e.g. launcher then
    // quick settings) could interleave across the `await this.initPromise`
    // suspension point, since neither call blocks the other from starting.
    // Both do "hide every container, then show mine" -- interleaved, the
    // second call's hide-all can run before the first call's show-target,
    // leaving both panels visible at once. Confirmed live 2026-08-19: this
    // became visible under compositor CPU starvation (a separate, unrelated
    // Xwayland bug backing up socket events into rapid bursts once it
    // caught up), but the race itself is real regardless of what causes
    // events to arrive close together -- rapid input, IPC lag, anything.
    // Each call now waits for any in-flight open/close to finish first, so
    // "hide all, show mine" always completes atomically as a whole unit.
    while (this._transitioning) await this._transitioning;
    let resolveTransition;
    this._transitioning = new Promise(resolve => { resolveTransition = resolve; });

    try {
      if (this.initPromise) await this.initPromise;
      if (this._componentDisposed) throw contractError("CONTRACT_CLOSED", "Overlay closed during initialization");

      if (!this.instances[key] && this._componentSpecs?.[key]) await this.createOverlayComponent(key);

      this.log.info(`Transitioning to overlay: ${key}`);

    // Deactivate previous active instance (not one kept under a stacked surface)
    if (this.activeOverlay && this.instances[this.activeOverlay] && !this._stack?.keeps(this.activeOverlay)) {
      if (typeof this.instances[this.activeOverlay].deactivate === "function") {
        this.instances[this.activeOverlay].deactivate();
      }
    }

    // Hide all containers
    Object.keys(this.containers).forEach(k => {
      if (AMBIENT_CONTAINERS.includes(k) || this._stack?.keeps(k)) return;
      this.containers[k].style.display = "none";
    });

    this.activeOverlay = key;
    overlayBus().setOpenMenu(key);
    this.makeRoomForSurface();
    this.activeTransient = request || {
      component: key,
      behavior: {
        keyboard: "exclusive",
        dismissOnEscape: true,
        dismissOnOutsideClick: true,
        dismissOnFocusLoss: true
      }
    };

    await this.placeForRequest(request);
    if (this._componentDisposed) throw contractError("CONTRACT_CLOSED", "Overlay closed while it moved");

    this.updateAlignment(root || this._root);

    this._lastOpenTime = Date.now();

    // Show target container
    if (this.containers[key]) {
      this.containers[key].style.removeProperty("display");
      this.containers[key].style.removeProperty("visibility"); // Never stay invisible from an idle prepare
      this.placePopup(key); // measured now, so its first frame is already in place
      this.containers[key].offsetHeight; // trigger reflow
      this.containers[key].classList.add("active");
    }

    // Activate the new instance
    if (this.instances[key] && typeof this.instances[key].activate === "function") {
      this.instances[key].activate(request || undefined);
    }

      // Use a single configureWindow call to avoid focus races
      OsWindowManager.configureWindow("system_overlay", {
        visible: true,
        keyboardMode: request?.behavior?.keyboard || "exclusive",
        anchors: "top,bottom,left,right",
        margins: { top: 0, bottom: 0, left: 0, right: 0 }
      });
    } finally {
      this._transitioning = null;
      resolveTransition();
    }
  }

  async activateMenuComponent(request, root) {
    // Uses the same shared-state transition guard as cached components.
    while (this._transitioning) await this._transitioning;
    let resolveTransition;
    this._transitioning = new Promise(resolve => { resolveTransition = resolve; });

    try {
      if (this.initPromise) await this.initPromise;

      this.log.info("Displaying Context Menu overlay");

      // Deactivate previous active instance
      if (this.activeOverlay && this.instances[this.activeOverlay] && !this._stack?.keeps(this.activeOverlay)) {
        if (typeof this.instances[this.activeOverlay].deactivate === "function") {
          this.instances[this.activeOverlay].deactivate();
        }
      }

      // Hide all containers
      Object.keys(this.containers).forEach(k => {
        if (AMBIENT_CONTAINERS.includes(k) || this._stack?.keeps(k)) return;
        this.containers[k].style.display = "none";
      });

      this.activeOverlay = "context_menu";
      overlayBus().setOpenMenu("context_menu");
      this.makeRoomForSurface();

      await this.placeForRequest(request);
      if (this._componentDisposed) throw contractError("CONTRACT_CLOSED", "Overlay closed while it moved");
      const onOutput = request.source?.coordinateSpace === "output";
      const anchor = onOutput ? this.inPage(request.resolvedAnchor || {}) : request.resolvedAnchor || {};
      const data = {
        ...request.props,
        requestId: request.requestId,
        generation: request.generation,
        keyboardMode: request.behavior?.keyboard,
        x: anchor.x || 0,
        y: (anchor.y || 0) + (request.placement?.startsWith("bottom") ? (anchor.height || 0) : 0),
        // From a panel: beside it, whatever the menu's size.
        ...(onOutput && request.props?.sourceEdge ? { anchor, edge: request.props.sourceEdge } : {})
      };

      // Show target container
      if (this.containers.context_menu) {
        this.containers.context_menu.style.removeProperty("display");
        this.containers.context_menu.offsetHeight; // trigger reflow
        this.containers.context_menu.classList.add("active");
      }

      // Activate the context menu component with data
      if (this.instances.context_menu && typeof this.instances.context_menu.activate === "function") {
        this.instances.context_menu.activate(data);
      }

      this._lastOpenTime = Date.now();

      OsWindowManager.configureWindow("system_overlay", {
        visible: true,
        keyboardMode: data.keyboardMode || "exclusive",
        anchors: "top,bottom,left,right",
        margins: { top: 0, bottom: 0, left: 0, right: 0 }
      });
    } finally {
      this._transitioning = null;
      resolveTransition();
    }
  }

  async showTransientSurface(request, root) {
    if (!request?.requestId || !Number.isInteger(request.generation)) return;
    // The server sends an open to this host and also broadcasts it (the panel marks its open
    // control): the same request arrives twice. Shown once; the second activation re-rendered the
    // whole surface and pushed its first frame back by 40-90 ms.
    const delivery = `${request.requestId}:${request.generation}`;
    if (this._lastTransientDelivery === delivery) return;
    this._lastTransientDelivery = delivery;
    // From the server's open request to the first frame drawn with the surface shown.
    const timing = timeSurfaceOpen(request.component, { requestedAt: request.openedAt, requestId: request.requestId });
    await this._showTransientSurface(request, root);
    if (this.activeTransient?.requestId === request.requestId || ["window_preview", "capture_card"].includes(request.component)) {
      const key = ["context_menu", "app_shell_menu"].includes(request.component) ? "context_menu" : request.component;
      const container = this.containers?.[key];
      // The visible panel inside the full-screen container: its own first element.
      await timing.painted({ element: container?.querySelector?.(":scope > *:not(style)") || container });
    }
    if (request.mustShow) await this.reportShown(request);
    if (request.owner?.kind === "panel-applet") this.reportMenuGeometry(request);
  }

  /** A question must be seen: the server takes one that is not reported on the screen as "could not ask". */
  async reportShown(request) {
    if (!(await this.placement.onScreen()) || this.activeTransient?.requestId !== request.requestId) return;
    await this.rpc("DesktopWindowRpc.reportTransientShown", { requestId: request.requestId, generation: request.generation })
      .catch(error => this.log.warn("A question on the screen was not reported", { error: error?.message }));
  }

  /**
   * Tells the server where a panel applet's menu card is on screen, for the panel's menu bar (PanelMenuBar's
   * safe triangle). Screen coordinates: this surface's viewport plus the edges the compositor reserves (§9.B).
   * Measured once laid out and once more after the open animation settles.
   */
  reportMenuGeometry(request) {
    const measure = () => {
      if (this._componentDisposed || this.activeTransient?.requestId !== request.requestId || this.activeTransient?.generation !== request.generation) return;
      const container = this.containers?.[request.component];
      // Some containers are the card (Tasks, System Monitor, Cloud Sync); others fill the viewport and hold it.
      const own = container?.getBoundingClientRect?.();
      const fills = own && own.width >= window.innerWidth * 0.9 && own.height >= window.innerHeight * 0.9;
      const card = fills ? (container.querySelector?.(":scope > *:not(style)") || container) : container;
      const box = card?.getBoundingClientRect?.();
      if (!box || !(box.width > 0) || !(box.height > 0)) return;
      const { rect, screen } = this.menuGeometryOnScreen(box);
      const key = JSON.stringify([rect, screen]);
      if (this._lastMenuGeometry === `${request.requestId}:${key}`) return;
      this._lastMenuGeometry = `${request.requestId}:${key}`;
      this.rpc("DesktopWindowRpc.reportTransientGeometry", { requestId: request.requestId, generation: request.generation, rect, screen })
        .catch(error => this.log.debug?.("Menu geometry not reported", { error: error?.message }));
    };
    requestAnimationFrame(() => requestAnimationFrame(measure));
    setTimeout(measure, 320);
  }

  /**
   * A card's box (this surface's CSS pixels) as screen geometry in logical pixels: the insets are logical, and
   * this surface's CSS pixel is not always a logical pixel on a fractionally scaled output (computeViewportScale).
   */
  menuGeometryOnScreen(box) {
    const insets = this.readViewportGeometry()?.insets || {};
    const left = Number(insets.left) || 0, top = Number(insets.top) || 0;
    const perLogical = cssPerLogicalOf(this.computeViewportScale());
    return {
      rect: cssRectToLogical(box, { origin: { x: Math.round(left), y: Math.round(top) }, cssPerLogical: perLogical, round: "nearest" }),
      screen: { width: Math.round(window.innerWidth / perLogical + left + (Number(insets.right) || 0)), height: Math.round(window.innerHeight / perLogical + top + (Number(insets.bottom) || 0)) }
    };
  }

  async _showTransientSurface(request, root) {
    if (request.component === "window_preview") return this.showWindowPreview(request);
    if (request.component === "capture_card") return this.showCaptureCard(request);
    // A menu or panel replaces a hover card.
    if (this.windowPreviewRequest) this.closeWindowPreview();
    // Lane "stacked" opens above the surface showing now; anything else replaces both, but a question or
    // a file window only steps aside and comes back.
    this._stack ||= new OverlayStack();
    if (request.lane === "stacked") { if (OverlayStack.stacks(request, this)) this._stack.push(this); }
    else {
      if (this._stack.active) this._closeStackedTop({ native: false });
      if (OverlayStack.covers(request, this)) this._stack.push(this, { hide: true });
    }
    this._stack.settle();
    this._questionBackAt = 0;
    this.activeTransient = request;
    this.activeSourcePanelId = request.props?.sourcePanelId || null;
    this.activeSourceEdge = request.props?.sourceEdge || null;
    this.activeSourceRegion = request.props?.sourceRegion || null;
    if (["context_menu", "app_shell_menu"].includes(request.component)) {
      return this.activateMenuComponent(request, root);
    }
    const key = request.component;
    if (!this.containers?.[key]) return;
    await this.activateCachedComponent(key, root, request);
    // The power button's Ask opens Quick Settings on its power view.
    if (key === "quick" && request.props?.view) this.instances?.quick?.selectQuickView?.(request.props.view).catch((error) => this.log.warn("Quick Settings view not opened", { view: request.props.view, error: error?.message }));
  }

  /**
   * Dock window previews are passive: no keyboard grab, no full-screen input. They are shown beside
   * whatever else the overlay is doing and take the pointer only inside their own card (see OsWindowPreview).
   */
  async showWindowPreview(request) {
    if (this.initPromise) await this.initPromise;
    if (this._componentDisposed) return;
    const instance = this.instances.window_preview || await this.createOverlayComponent("window_preview");
    this.windowPreviewRequest = request;
    while (this._transitioning) await this._transitioning;
    // Never over a menu: the card would cover its lines.
    if (["context_menu", "app_shell_menu"].includes(this.activeTransient?.component)) return this.closeWindowPreview(request);
    // Beside an open menu it cannot move the overlay: on another monitor there is no preview until the menu closes.
    if (this.activeOverlay && this.placement.isElsewhere(request.place)) return this.closeWindowPreview(request);
    if (!this.activeOverlay) await this.placeForRequest(request);
    // The pointer left, or a menu opened, while the overlay moved.
    if (this._componentDisposed || this.windowPreviewRequest !== request) return;
    this.containers.window_preview.style.removeProperty("display");
    instance.activate(request);
  }

  /** The Assistant's voice overlay: mounted on its first request if the idle mount has not run yet. */
  async showAssistantVoice(request = {}) {
    if (this.initPromise) await this.initPromise;
    if (this._componentDisposed) return null;
    const instance = this.instances.assistant_voice || await this.createOverlayComponent("assistant_voice");
    const opens = ["open", "toggle"].includes(request.action || "open") && request.view !== "orb";
    if (opens && !this.activeOverlay) await this.placeForRequest(request);
    return instance.handleRequest(request);
  }

  /**
   * The keyboard an ambient part asks for (the voice panel's type box: "exclusive" only while
   * typing, else "none"). A menu that is open owns the keyboard; its close gives this back.
   */
  setAmbientKeyboard(mode = "none", owner = "voice") {
    // Each ambient part asks for its own: the voice panel exclusive or none, the capture card on-demand
    // (keyboard focus only once it is clicked, so Escape closes it) or none. The strongest ask wins.
    const allowed = owner === "capture" ? ["on-demand", "none"] : ["exclusive", "none"];
    this._ambientKeyboards ||= {};
    this._ambientKeyboards[owner] = allowed.includes(mode) ? mode : "none";
    const asks = Object.values(this._ambientKeyboards);
    this._ambientKeyboard = asks.includes("exclusive") ? "exclusive" : asks.includes("on-demand") ? "on-demand" : "none";
    if (this.activeOverlay) return;
    OsWindowManager.configureWindow("system_overlay", { keyboardMode: this._ambientKeyboard });
  }

  /**
   * The capture card: countdown, recording frame and after-capture thumbnail. Like the window preview it
   * is passive (no keyboard grab, pointer only inside its own card), but it lives in its own "ambient" lane, so a
   * dock hover or a menu does not close it.
   */
  async showCaptureCard(request) {
    if (this.initPromise) await this.initPromise;
    if (this._componentDisposed) return;
    const instance = this.instances.capture_card || await this.createOverlayComponent("capture_card");
    this.captureCardRequest = request;
    this.containers.capture_card.style.removeProperty("display");
    instance.activate(request);
  }

  closeCaptureCard(target = null, { notify = true } = {}) {
    const request = this.captureCardRequest;
    if (!request) {
      if (!this.instances?.capture_card?.showsCamera?.() && this.containers?.capture_card) this.containers.capture_card.style.display = "none";
      return;
    }
    if (target && (target.requestId !== request.requestId || target.generation !== request.generation)) return;
    this.captureCardRequest = null;
    this.instances?.capture_card?.deactivate();
    // The camera's picture in a recording outlives the countdown and a thumbnail; it asks to close when it ends.
    if (this.containers?.capture_card && !this.instances?.capture_card?.showsCamera?.()) this.containers.capture_card.style.display = "none";
    releaseOverlayRegion("capture-card");
    if (notify) {
      this.rpc("DesktopWindowRpc.closeTransientSurface", { requestId: request.requestId, generation: request.generation, reason: "dismissed" }).catch(() => {});
    }
  }

  closeWindowPreview(target = null, { notify = true } = {}) {
    const request = this.windowPreviewRequest;
    if (!request) return;
    if (target && (target.requestId !== request.requestId || target.generation !== request.generation)) return;
    this.windowPreviewRequest = null;
    this.instances?.window_preview?.deactivate();
    if (this.containers?.window_preview) this.containers.window_preview.style.display = "none";
    releaseOverlayRegion("window-preview");
    if (notify) {
      this.rpc("DesktopWindowRpc.closeTransientSurface", { requestId: request.requestId, generation: request.generation, reason: "dismissed" }).catch(() => {});
    }
  }

  renderActiveTransient() {
    const request = this.activeTransient;
    if (!request) return;
    if (["context_menu", "app_shell_menu"].includes(request.component)) {
      const anchor = request.resolvedAnchor || {};
      this.instances?.context_menu?.activate({
        ...request.props,
        requestId: request.requestId,
        generation: request.generation,
        x: anchor.x || 0,
        y: (anchor.y || 0) + (anchor.height || 0)
      });
    } else {
      this.instances?.[request.component]?.activate?.(request);
    }
  }

  /** The click landed in a surface's container that is no longer the active one (it closed on this click). */
  clickBelongsToClosedSurface(target) {
    const owner = target?.closest?.(".overlay-container");
    return Boolean(owner) && Boolean(this.activeOverlay) && owner !== this.containers?.[this.activeOverlay] && owner.style?.display === "none";
  }

  /** End the stacked surface on top; the one under it is active again, focus back where it was. */
  _closeStackedTop({ native = true } = {}) {
    const key = this.activeOverlay, transient = this.activeTransient;
    this.instances?.[key]?.deactivate?.();
    const container = this.containers?.[key];
    if (container) { container.classList.remove("active"); container.style.display = "none"; }
    if (transient?.requestId) {
      this.rpc("DesktopWindowRpc.closeTransientSurface", { requestId: transient.requestId, generation: transient.generation, reason: "dismissed" }).catch(() => {});
    }
    if (this._stack.pop(this)?.hidden) this._questionBackAt = Date.now();
    overlayBus().setOpenMenu(this.activeOverlay || "");
    this.makeRoomForSurface();
    if (native) OsWindowManager.configureWindow("system_overlay", { visible: true, keyboardMode: this.activeTransient?.behavior?.keyboard || "exclusive" });
  }

  /**
   * The server ended a surface: the one on top or the one under it. Each close names its surface, so a
   * question that has just come back is closed too, and nothing else is.
   */
  async endedByServer({ requestId, generation }) {
    const is = (transient) => transient?.requestId === requestId && transient?.generation === generation;
    const close = async (transient) => { if (transient) await this.closeActiveSurface({ requestId: transient.requestId, generation: transient.generation }).catch(() => {}); };
    if (this._stack?.isUnder(requestId, generation)) await close(this.activeTransient);
    if (is(this.activeTransient)) await close(this.activeTransient);
  }

  async closeActiveSurface(expectedTarget = null) {
    if (this._componentDisposed) throw contractError("CONTRACT_CLOSED", "Overlay is closed");
    this.log.debug("[trace] closeActiveSurface() called. activeOverlay=", this.activeOverlay, "activeTransient.component=", this.activeTransient?.component, new Error("stack"));
    if (!this.activeOverlay || this._closing) return;
    // The click that closed the menu above a question must not answer the question too.
    if (!expectedTarget && Date.now() - (this._questionBackAt || 0) < ANSWER_AFTER_MS) return;
    // A close asked for a stacked surface ends only that one, once: an outside click and the
    // surface's own close arrive together, and the second must not close what was under it.
    const asked = this.activeTransient, above = Boolean(this._stack?.active);
    // Closing and activation share one transition lock
    // against re-entering itself (_closing), but did nothing to stop an
    // to prevent an activation from starting concurrently and interleaving its
    // own "hide all, show mine" with this function's "hide all" +
    // ~50ms-plus trailing delay before telling the Rust shell to actually
    // hide the window. Now waits for (and holds) the same _transitioning
    // lock with cached/menu activation, so only one of these
    // three can be touching container visibility at a time.
    while (this._transitioning) await this._transitioning;
    if (this._componentDisposed) throw contractError("CONTRACT_CLOSED", "Overlay closed during transition");
    if (expectedTarget?.signal?.aborted) throw contractError("CANCELLED", "Overlay dismissal cancelled before transition");
    if (expectedTarget && (!this.activeTransient || this.activeTransient.requestId !== expectedTarget.requestId || this.activeTransient.generation !== expectedTarget.generation))
      throw contractError("STALE_TARGET", "The overlay incarnation changed during transition");
    if ((above || asked?.lane === "stacked") && this.activeTransient !== asked) return;
    let resolveTransition;
    this._transitioning = new Promise(resolve => { resolveTransition = resolve; });
    this._closing = true;

    try {
      if (this._stack?.active) return void this._closeStackedTop();
      this._stack?.settle();
      this.log.info("Closing active overlay:", this.activeOverlay);
      const key = this.activeOverlay;
      const transient = this.activeTransient;
      this.activeTransient = null;

      // Deactivate active instance
      if (this.instances && this.instances[key]) {
        if (typeof this.instances[key].deactivate === "function") {
          this.instances[key].deactivate();
        }
      }

      // Hide all containers
      if (this.containers) {
        Object.keys(this.containers).forEach(k => {
          if (AMBIENT_CONTAINERS.includes(k)) return;
          this.containers[k].classList.remove("active");
          this.containers[k].style.display = "none";
        });
      }

      this.activeOverlay = null;
      overlayBus().setOpenMenu("");
      this.makeRoomForSurface();

      if (transient) {
        this.rpc("DesktopWindowRpc.closeTransientSurface", {
          requestId: transient.requestId,
          generation: transient.generation,
          reason: "dismissed"
        }).catch(() => {});
      }

      // Let the browser paint the blank state before hiding the window
      await painted();
      await new Promise(resolve => setTimeout(resolve, 50));
      if (this._componentDisposed) throw contractError("CONTRACT_CLOSED", "Overlay closed before native dismissal");

      // Signal the Rust shell to hide and release keyboard grab
      OsWindowManager.configureWindow("system_overlay", {
        visible: false,
        keyboardMode: "none"
      });
      if (window.webkit?.messageHandlers?.overlay) {
        window.webkit.messageHandlers.overlay.postMessage(JSON.stringify({ action: "close" }));
      } else {
        // Fallback for mock/browser mode: use the desktop bridge directly
        OsWindowManager.setVisibility("system_overlay", false);
        OsWindowManager.setKeyboardMode("system_overlay", "none");
      }
    } finally {
      this._closing = false;
      this._transitioning = null;
      resolveTransition();
      if (!this._componentDisposed) {
        // The menu's close cleared the native input region and keyboard: every registered part
        // (the avatar, the voice orb or panel, cards) gets its rectangle back, and the voice panel's
        // type box its keyboard.
        reassertAvatarRegion();
        if (this._ambientKeyboard === "exclusive" && !this.activeOverlay) OsWindowManager.configureWindow("system_overlay", { keyboardMode: "exclusive" });
        else if (this._ambientKeyboard === "on-demand" && !this.activeOverlay) OsWindowManager.configureWindow("system_overlay", { keyboardMode: "on-demand" });
        // The person may have moved to the other output while the menu was open.
        this.followActiveOutput(this._lastCompositorState?.activeOutput);
      }
    }
  }
}

OsSystemOverlay.styles = `
  .os-system-overlay-wrapper {
    position: relative;
    isolation: isolate; /* the figure can stand behind an open surface (z-index -1) and still be on this page */
    width: 100vw;
    height: 100vh;
    overflow: hidden;
    background: transparent !important;
    box-sizing: border-box;
    outline: none !important;
  }

  .overlay-container {
    position: absolute;
    box-sizing: border-box;
  }

  /* Sizes only: placePopup() puts each next to its applet, and limits it to the room on that monitor. */
  .container-launcher { width: 540px; height: 600px; }
  .container-quick { width: 360px; height: fit-content; }
  .container-calendar { width: min(720px, calc(100vw - 16px)); height: min(520px, calc(100vh - 16px)); }
  .container-tasks, .container-cloudsync { width: min(420px, calc(100vw - 24px)); height: min(480px, calc(100vh - 80px)); }
  .container-systemmonitor { width: min(480px, calc(100vw - 16px)); height: min(600px, calc(100vh - 60px)); }

  .container-tasks,
  .container-cloudsync,
  .container-systemmonitor,
  .container-agent {
    background: var(--os-surface-overlay, rgba(20, 22, 32, 0.96)) !important;
    backdrop-filter: blur(28px) saturate(140%);
    -webkit-backdrop-filter: blur(28px) saturate(140%);
    border: var(--os-border-width, 1px) var(--os-border-style, solid) var(--os-border-color, rgba(255, 255, 255, 0.12)) !important;
    box-shadow: 0 24px 64px color-mix(in srgb, var(--os-shadow-color) 45%, transparent);
    border-radius: var(--os-radius-lg, 24px);
    padding: 16px;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    color: var(--os-text-primary, #ffffff);
    font-family: var(--os-font-ui, inherit); /* UI kit: controls use the UI font */
    animation: osOverlayIn var(--os-motion-duration-open) cubic-bezier(0.16, 1, 0.3, 1);
  }

  [data-bs-theme="light"] :is(.container-tasks, .container-cloudsync, .container-systemmonitor, .container-agent) {
    background: var(--os-surface-overlay) !important;
    border-color: color-mix(in srgb, var(--os-scrim-color) 12%, transparent) !important;
    color: var(--os-text-primary);
    box-shadow: 0 24px 64px color-mix(in srgb, var(--os-shadow-color) 18%, transparent);
  }

  /* Sized comfortably for rich animation tabs, expressions, and controls */
  .container-agent {
    width: min(380px, calc(100vw - 24px)) !important;
    max-height: min(580px, calc(100vh - 80px)) !important;
    height: auto !important;
    padding: 8px 10px !important;
  }
  .container-screenshot {
    top: 0;
    left: 0;
    width: 100vw;
    height: 100vh;
    background: transparent;
  }

  /* Its panels are fixed at physical coordinates, and this container's transform makes it their
     origin. Without a place of its own it sits at the right edge in Arabic, so every Browser
     panel opened off-screen (2026-12-17). */
  .container-browser-panel {
    top: 0;
    left: 0;
  }

  .container-context-menu {
    top: 0;
    left: 0;
    width: 100vw;
    height: 100vh;
    background: transparent;
  }

  .container-resource-picker {
    inset: 0;
    width: 100vw;
    height: 100vh;
    background: transparent;
  }

  .container-workspaces { inset:0; width:100vw; height:100vh; }
  .container-shortcuts { inset:0; width:100vw; height:100vh; }
  .container-displays { inset:0; width:100vw; height:100vh; }
  .container-quick-look { inset:0; width:100vw; height:100vh; }
`;

OsSystemOverlay.styles += `
  .os-toast-region {
    position: absolute;
    inline-size: min(380px, calc(100vw - 16px));
    display: flex;
    flex-direction: column;
    gap: 12px;
    pointer-events: none;
    z-index: 20000;
  }
  .panel-top .os-toast-region{top:4px;right:8px}
  .panel-bottom .os-toast-region{bottom:4px;right:8px}
  .panel-left .os-toast-region{top:8px;left:4px}
  .panel-right .os-toast-region{top:8px;right:4px}
  @media (min-aspect-ratio: 2/1) { .os-toast-region.near-middle{inset-inline-start:auto!important;inset-inline-end:33vw!important} }
  .os-transient-status-host {
    display: flex;
    flex-direction: column;
    gap: 12px;
    pointer-events: none;
    align-items: stretch;
  }
  .os-transient-status {
    width: min(380px, calc(100vw - 32px));
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 14px;
    border: 1px solid var(--os-border-color, rgba(255, 255, 255, 0.12));
    border-radius: var(--os-radius-md);
    ${POPUP_BACKGROUND};
    box-shadow: 0 16px 40px color-mix(in srgb, var(--os-shadow-color) 45%, transparent);
    color: var(--os-text-primary, var(--bs-body-color));
    pointer-events: auto;
    transition: all var(--os-motion-duration-base) cubic-bezier(0.4, 0, 0.2, 1);
  }
  .os-transient-status:hover {
    background: color-mix(in srgb, var(--bs-body-bg, #0f172a) 98%, transparent);
    border-color: var(--os-accent, var(--bs-primary, #a855f7));
    transform: translateY(-2px);
    box-shadow: 0 20px 48px color-mix(in srgb, var(--os-shadow-color) 55%, transparent);
  }
  .os-transient-status.dismissing {
    opacity: 0;
    transform: translateY(16px) scale(0.95);
  }
  .os-task-status-icon {
    font-size: calc(var(--os-text-base) * 1.571);
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .os-task-status-body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .os-task-status-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
  }
  .os-task-status-title {
    font-size: var(--os-text-sm);
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .os-task-status-pct {
    font-size: var(--os-text-2xs);
    font-weight: 700;
    color: var(--os-accent, var(--bs-primary, #a855f7));
  }
  .os-task-status-desc {
    font-size: var(--os-text-2xs);
    color: var(--os-text-secondary, var(--bs-secondary-color));
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    margin-bottom: 2px;
  }
  .os-task-status-bar {
    width: 100%;
    height: 5px;
    border-radius: 3px;
    background: color-mix(in srgb, var(--os-text-primary) 10%, transparent);
    overflow: hidden;
  }
  .os-task-status-fill {
    height: 100%;
    border-radius: 3px;
    background: var(--os-accent, var(--bs-primary, #a855f7));
    transition: width var(--os-motion-duration-slow) var(--os-motion-easing-standard);
  }
  @media (prefers-reduced-motion: no-preference) {
    .os-task-status-fill.os-task-busy { animation: os-task-busy 1.4s ease-in-out infinite alternate; }
  }
  @keyframes os-task-busy { from { transform: translateX(0); } to { transform: translateX(185%); } }
  .os-task-status-actions {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }
  .os-task-status-cancel-btn {
    background: transparent;
    border: none;
    color: var(--os-danger);
    font-size: var(--os-text-md);
    cursor: pointer;
    padding: 0;
    width: 24px;
    height: 24px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }
  .os-task-status-cancel-btn:hover {
    background: color-mix(in srgb, var(--os-danger) 15%, transparent);
    transform: scale(1.1);
  }
  .os-task-status-dismiss {
    background: transparent;
    border: none;
    color: var(--os-text-secondary, var(--bs-secondary-color));
    font-size: var(--os-text-lg);
    cursor: pointer;
    padding: 0;
    width: 24px;
    height: 24px;
    display: flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }
  .os-task-status-dismiss:hover {
    background: color-mix(in srgb, var(--os-text-primary) 12%, transparent);
    color: var(--os-text-primary);
  }
  .os-transient-status.failed {
    border-color: color-mix(in srgb, var(--os-danger) 40%, transparent);
  }
  .os-notification-toast-host{inline-size:100%;display:flex;flex-direction:column;gap:10px;pointer-events:none;max-block-size:60vh}
  .os-notification-toast-host.scrolls{overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:var(--os-text-secondary) transparent;pointer-events:auto}.os-notification-toast-host.scrolls .os-notification-toast{box-shadow:none}
  .os-notification-close-all{align-self:flex-end;pointer-events:auto;cursor:pointer;padding:6px 14px;border-radius:var(--os-radius-md);${POPUP_BACKGROUND};border:1px solid var(--os-border-color, var(--bs-border-color-translucent));color:var(--os-text-primary, var(--bs-body-color));font-size:var(--os-text-xs);transition:filter var(--os-motion-duration-fast)}
  .os-notification-close-all[hidden]{display:none}.os-notification-close-all:hover{filter:brightness(1.12)}.os-notification-close-all:active{transform:scale(.97)}
  .os-capture-card-slot{display:flex;flex-direction:column;align-items:flex-end;pointer-events:none}
  .os-capture-card-slot:empty{display:none}
  .os-notification-toast{box-sizing:border-box;flex:none;pointer-events:auto;cursor:pointer;padding:16px;border-radius:var(--os-radius-md);${POPUP_BACKGROUND};border:1px solid;border-color:var(--os-border-color, var(--bs-border-color-translucent));box-shadow:0 8px 32px color-mix(in srgb, var(--os-shadow-color) 45%, transparent);color:var(--os-text-primary, var(--bs-body-color));opacity:0;transform:translateY(-20px);transition:opacity var(--os-motion-duration-base) var(--os-motion-easing-standard),transform var(--os-motion-duration-base) var(--os-motion-easing-standard)}
  .os-notification-toast.visible{opacity:1;transform:translateY(0)}
  .os-notification-toast.dismissing{opacity:0;transform:translateY(-20px)}
  .os-notification-toast-head{display:flex;align-items:center;gap:8px;margin-bottom:6px}
  .os-notification-toast-head i{font-size:var(--os-text-lg);color:var(--os-accent, var(--bs-primary))}
  .os-notification-toast-head strong{font-size:var(--os-text-base);flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .os-notification-toast-app{font-size:calc(var(--os-text-base) * 0.714);color:var(--os-text-secondary)}
  .os-notification-toast p{margin:0;font-size:var(--os-text-xs);line-height:1.4;word-break:break-word}
  .os-notification-toast-actions{display:flex;gap:8px;margin-top:12px}.os-notification-toast-actions button{flex:1;border:0;border-radius:var(--os-radius-sm);padding:8px;background:var(--os-accent,var(--bs-primary));color:var(--os-on-accent);font-weight:650;cursor:pointer}.os-notification-toast-actions button:hover{filter:brightness(1.12)}.os-notification-toast-actions button:active{transform:scale(.97)}
  .container-calls{display:none;position:fixed!important;inset:auto 18px 18px auto!important;width:min(390px,calc(100vw - 36px))!important;height:auto!important;pointer-events:auto;z-index:21000;transform:none!important}.os-call-surface{display:block;color:var(--os-text-primary,#fff)}.os-call-card{padding:16px;border:1px solid color-mix(in srgb,var(--os-accent,#678cff) 38%,var(--os-border-color,#333));border-radius:var(--os-card-radius);background:color-mix(in srgb,var(--os-surface-1,#171a20) 90%,transparent);backdrop-filter:blur(22px);box-shadow:0 18px 50px color-mix(in srgb, var(--os-shadow-color) 42%, transparent)}.os-call-card.incoming{animation:os-call-arrive var(--os-motion-duration-base) var(--os-motion-easing-standard)}.os-call-card header,.os-call-person,.os-call-actions,.os-call-waiting>div{display:flex;align-items:center}.os-call-card header{justify-content:space-between;cursor:grab;touch-action:none}.os-call-card header:active{cursor:grabbing}.os-call-card button{border:0;color:inherit;cursor:pointer;transition:transform var(--os-motion-duration-fast),filter var(--os-motion-duration-fast),background var(--os-motion-duration-fast)}.os-call-card button:hover{filter:brightness(1.15);transform:translateY(-1px)}.os-call-card header button{background:transparent;padding:6px}.os-call-kicker{font-size:var(--os-text-2xs);text-transform:uppercase;letter-spacing:.08em;color:var(--os-accent,#89a7ff);font-weight:750}.os-call-person{gap:12px;margin:13px 0}.os-call-person strong,.os-call-person span{display:block}.os-call-person strong{font-size:var(--os-text-lg)}.os-call-person span{font-size:var(--os-text-xs);opacity:.7;margin-top:2px}.os-call-avatar{width:46px;height:46px;border-radius:50%;display:grid;place-items:center;font-size:calc(var(--os-text-base) * 1.714);background:color-mix(in srgb,var(--os-accent,#678cff) 25%,transparent)}.os-call-actions{gap:8px;justify-content:center}.os-call-actions button{flex:1;min-width:54px;padding:10px 5px;border-radius:var(--os-radius-md);background:var(--os-surface-3,#303640)}.os-call-actions button i,.os-call-actions button span{display:block}.os-call-actions button i{font-size:var(--os-text-lg)}.os-call-actions button span{font-size:calc(var(--os-text-base) * 0.714);margin-top:4px}.os-call-actions .answer{background:#209b55}.os-call-actions .danger{background:#c94343}.os-call-actions .selected,.os-call-card footer .selected{background:var(--os-accent,#587ff0)}.os-call-switch{margin-block-start:8px;font-size:var(--os-text-xs);color:var(--os-text-secondary)}.os-call-waiting{padding:10px;margin:10px 0;border-radius:var(--os-radius-sm);background:color-mix(in srgb, var(--os-text-primary) 6%, transparent);font-size:var(--os-text-xs)}.os-call-waiting>div{gap:5px;margin-top:8px}.os-call-waiting button,.os-call-card footer button{padding:7px;border-radius:var(--os-radius-sm);background:var(--os-surface-3,#303640)}.os-call-card footer{display:flex;gap:6px;overflow:auto;margin-top:10px}.os-call-card footer button{white-space:nowrap;font-size:var(--os-text-2xs)}@keyframes os-call-arrive{from{opacity:0;transform:translateY(18px) scale(.97)}}
  .container-calls{inset:76px 18px auto auto!important;width:min(360px,calc(100vw - 36px))!important;max-height:calc(100vh - 94px)!important;overflow:visible!important}
  @keyframes os-status-spin{to{transform:rotate(360deg)}}
  :root:is([data-launcher="fullscreen-grid"],[data-launcher="paged-grid"]) .container-launcher{inset:0!important;width:100vw!important;height:100vh!important;transform:none!important}
  :root[data-launcher="menu"] .container-launcher{width:min(640px,calc(100vw - 16px))!important;height:min(720px,calc(100vh - 16px))!important}

  /* RTL mirroring for notification toasts */
  [dir="rtl"] .panel-top .os-toast-region,
  [dir="rtl"] .panel-bottom .os-toast-region {
    right: auto !important;
    left: 8px !important;
  }

  .container-dialog,
  .container-keyring-prompt,
  .container-resource-picker {
    position: fixed !important;
    inset: 0 !important;
    display: none;
    align-items: center !important;
    justify-content: center !important;
    width: 100vw !important;
    height: 100vh !important;
    background: color-mix(in srgb, var(--os-scrim-color) 45%, transparent) !important;
    backdrop-filter: blur(12px) !important;
    -webkit-backdrop-filter: blur(12px) !important;
    z-index: 25000 !important;
    transform: none !important;
    pointer-events: auto !important;
  }
  .container-dialog.active,
  .container-keyring-prompt.active,
  .container-resource-picker.active {
    display: flex !important;
  }
  .container-dialog > :not(.oud),
  .container-keyring-prompt > :not(.oud),
  .container-resource-picker > :not(.orp) {
    max-width: min(90vw, 1400px);
    max-height: 90vh;
  }
  /* The picker fills the screen and sizes its own card; the container already dims what is behind. */
  .container-resource-picker > .orp {
    background: none;
    backdrop-filter: none;
  }
`;
