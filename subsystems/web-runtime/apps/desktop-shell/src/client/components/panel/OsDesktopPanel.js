import { formatsTag } from "@appmage/app-sdk/region-formats";
import { hasStatusArea, isStatusApplet } from "../../statusArea.js";
import { TourHighlighter, findTourTarget } from "./tourHighlight.js";
import { appletForSurface, currentWorkspaceFor, findOutput, hasOwnPanels, knownOutputs, panelsOn, surfacePlacement } from "@appmage/app-sdk/presets";
import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { OsWindowManager, overlayBus, savePageCopy } from "@appmage/app-sdk/hosting";
import { OS_PRESETS } from "@appmage/app-sdk/presets";
import { removeAppletFromPanelSettings } from "./panel-content-state.js";
import { PanelMenuBar } from "./PanelMenuBar.js";
import { logicalRectToCss } from "../../CoordinateSpace.js";
import { panelAnchor, panelCssPerLogical, panelLayout } from "../../PanelGeometry.js";
import { contractError } from "@appmage/app-sdk/component";
import { command, state } from "@appmage/app-sdk/component";
import { shellSurfaceId, shellSurfaceOutput } from "../../ShellSurface.js";

const APPLET_TYPE_MAP = {
  launcher: "LauncherApplet",
  workspaces: "WorkspacesApplet",
  taskrunner: "TaskRunnerApplet",
  cloudsync: "CloudSyncApplet",
  windowcontrols: "WindowControlsApplet",
  dock: "DockApplet",
  recordingindicator: "RecordingIndicatorApplet",
  callindicator: "CallIndicatorApplet",
  leaseindicator: "LeaseIndicatorApplet",
  remotesession: "RemoteSessionApplet",
  presentation: "PresentationApplet",
  keyboardindicator: "KeyboardIndicatorApplet",
  tray: "TrayApplet",
  clock: "ClockApplet",
  quicksettings: "QuickSettingsApplet",
  systemmonitor: "SystemMonitorApplet",
  media: "MediaApplet",
  agenttrigger: "AgentTriggerApplet"
};
const MARKETPLACE_APPLETS = new Set(["taskrunner", "windowcontrols"]);
// The menu each applet opens: the shared panel menu model (openShellOverlay) and the menu bar (PanelMenuBar).
export const PANEL_APPLET_MENUS = Object.freeze({
  launcher: "launcher",
  quicksettings: "quick",
  clock: "calendar",
  taskrunner: "tasks",
  cloudsync: "cloudsync",
  systemmonitor: "systemmonitor",
  agenttrigger: "agent",
  workspaces: "workspaces"
});
const appletForMenu = component => Object.keys(PANEL_APPLET_MENUS).find(id => PANEL_APPLET_MENUS[id] === component) || null;

/**
 * The recording indicator is part of the system, not an optional applet: while the screen is recorded the
 * person must see it (and stop it) whatever style they use. No style layout lists it, so the panel with the
 * status area (tray, Quick Settings or clock) gets it just before that area; it hides itself when idle.
 */
// The call indicator is the same kind of system applet (2026-12-09: it existed and was registered, but no layout
// listed it, so an active call never showed in the panel): the ongoing call and its time, one click back to Phone.
// The lease indicator too (cloud-try-compute-pool.md §14.4): a machine that ends at a set time always
// shows the time left; it hides itself on any other machine.
// The remote session sign: whoever sits at the computer sees that its desktop is shown elsewhere, and can end it.
// Presentation mode holds back notifications, the lock and sleep: nobody leaves it on without seeing it.
// The keyboard indicator too: with two or more keyboard layouts the active one is always in sight.
const SYSTEM_APPLETS = ["leaseindicator", "remotesession", "presentation", "callindicator", "recordingindicator", "keyboardindicator"];
export function withSystemApplets(layout) {
  let result = layout;
  for (const applet of SYSTEM_APPLETS) {
    const all = [...result.left, ...result.center, ...result.right];
    if (all.includes(applet)) continue;
    for (const section of ["right", "left", "center"]) {
      const at = result[section].findIndex(isStatusApplet);
      if (at >= 0) { result = { ...result, [section]: [...result[section].slice(0, at), applet, ...result[section].slice(at)] }; break; }
    }
  }
  return result;
}

export class OsDesktopPanel extends DesktopComponentBase {
  toggleOverlay = command({
    id: "desktop.panel.overlay.toggle", risk: "local-write",
    description: "Toggle an existing panel overlay through its shared model; verify the exact transient host's state.",
    inputSchema: { type: "object", additionalProperties: false, required: ["component"], properties: {
        component: { type: "string", enum: ["launcher", "quick", "calendar", "tasks", "cloudsync", "systemmonitor", "agent"] },
        requestId: { type: "string", maxLength: 128 }
      } },
    verify: async function (_input, result, { signal } = {}) {
        const deadline = Date.now() + 3000;
        do {
          if (signal?.aborted) throw contractError("CANCELLED", "Panel verification cancelled");
          const remaining = deadline - Date.now();
          if (remaining < 1000) break;
          const response = await this.rpc("UiControllerRpc.executeSemantic", { target: result.overlayTarget,
            operation: { kind: "command", id: "app.state.read", value: { id: "desktop.overlay.state" } }, timeout: remaining });
          const step = response?.results?.[0];
          if (!response?.ok || !step?.ok) throw contractError(step?.code || "VERIFICATION_FAILED", "Transient host state read failed");
          if (step.value?.after?.controllerInstanceId !== result.overlayTarget.controllerInstanceId || step.value?.after?.generation !== result.overlayTarget.generation) throw contractError("STALE_TARGET", "Transient host incarnation changed");
          const state = step.value.result?.value;
          const matched = result.operation === "close" ? state?.activeComponent === null :
            state?.activeComponent === result.component && state?.target?.requestId === result.requestId && state?.target?.generation === result.generation;
          if (matched && !state.transitioning) return { passed: true, scope: "exact-transient-host", operation: result.operation };
          await new Promise(resolve => setTimeout(resolve, 100));
        } while (Date.now() < deadline);
        return { passed: false, scope: "exact-transient-host", reason: "state-not-observed" };
      }
  }, async function ({ component, requestId }, { signal }) {
        if (requestId !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(requestId)) throw contractError("INVALID_COMMAND_INPUT", "Invalid owned request identity");
        if (signal.aborted) throw contractError("CANCELLED", "Panel action cancelled");
        const host = await this.rpc("UiControllerRpc.resolveTarget", { surface: "shell:system_overlay" });
        if (signal.aborted) throw contractError("CANCELLED", "Panel action cancelled");
        const opened = await this.openShellOverlay(component, { strict: true, ...(requestId ? { requestId } : {}) });
        return { ...opened, overlayTarget: { surface: host.surface, controllerInstanceId: host.controllerInstanceId, generation: host.generation } };
      });

  panelState = state({
    id: "desktop.panel.state", private: { none: "the panel's parts and window ids, no titles" }, returns: "others",
    description: "Exact panel identity, instantiated applets and bounded dock/window IDs; excludes private titles and tray payloads.",
    inputSchema: { type: "object", additionalProperties: false }
  }, function () { return {
        panelId: this.panelId,
        position: this.panelContext?.position || null,
        orientation: this.panelContext?.orientation || null,
        workspace: this.currentWorkspaceKey,
        activeWindowId: this.activeWindowId || null,
        applets: [...this.applets.entries()].slice(0, 32).map(([id, applet]) => ({
          id, mounted: Boolean(applet.element?.isConnected),
          ...(id.startsWith("ext:") ? { extensionShown: applet.element?.dataset?.loaded === "true" } : {}),
          ...(applet.agentWindowControlsInstanceId ? { windowControls: { instanceId: applet.agentWindowControlsInstanceId, componentInstanceId: applet._componentCapabilityInstanceId || null, target: applet.agentWindowTarget ? { ...applet.agentWindowTarget } : null, errorCode: applet.agentWindowError || null } } : {}),
          ...(applet.dockComponent ? { dock: {
            instanceId: applet.dockComponent.agentDockInstanceId || null,
            componentInstanceId: applet.dockComponent._componentCapabilityInstanceId || null,
            appIds: [...(applet.dockComponent.element?.querySelectorAll?.(".os-dock-icon") || [])].slice(0, 128).map(element => element.dataset.appId).filter(Boolean),
            pinnedAppIds: (applet.dockComponent.pinnedApps || []).slice(0, 64).map(app => app.id),
            windowIds: (this.lastWindowStates || []).slice(0, 128).map(win => win.id)
          } } : {})
        })).sort((a, b) => a.id.localeCompare(b.id))
      }; });

  constructor(config = {}) {
    super(config);

    /** The monitor this panel belongs to; "" on the main one, whose panels alone act for all (settings, the tour). */
    this.outputName = shellSurfaceOutput();
    this.panelId = config.panelId || new URLSearchParams(window.location.search).get("panelId") || "default-panel";

    this.activeWindowTitle = "AppMageOS";
    this.activeWindowId = null;
    this.systemTimezone = "";
    this.systemUse24h = true;
    this.systemControls = null;
    this.hardwareStatusInterval = null;
    this.lastWindowStates = [];
    this.lastTrayItems = [];
    this._screencastSeconds = 0;
    this._screencastTimer = null;

    this.applets = new Map();
    this.rawSettings = {};
    this.panelSettings = {};
    this.currentWorkspaceKey = "0,0";
    this.installedMarketplaceApplets = new Set(MARKETPLACE_APPLETS);

    try {
      const raw = JSON.parse(localStorage.getItem("appmage.panel.settings") || "{}");
      this.rawSettings = raw;
      this.resolveSpecificPanelSettings(raw);
    } catch (e) {
      this.log.warn("Failed to parse initial settings:", e);
    }
    this.setupLanguageListener();
  }

  async initialize() {
    await super.initialize();
    const RecordingSession = await this.appClient.layoutEngine.componentManager.loadComponent("RecordingSession", true);
    if (this._componentDisposed) throw contractError("CONTRACT_CLOSED", "Panel closed while loading its recording session");
    if (!RecordingSession) throw contractError("TARGET_NOT_READY", "Recording session contribution is unavailable");
    this.recordingSession = new RecordingSession({ appClient: this.appClient });
    await this.initializeChild(this.recordingSession);
  }

  onLanguageChanged() {
    if (this.element?.isConnected) {
      this.reconcileApplets().catch(() => {});
      const leftEdge = this.element.querySelector(".os-panel-extreme-left");
      if (leftEdge) leftEdge.title = this.t("Panel Edge (Left)");
      const rightEdge = this.element.querySelector(".os-panel-extreme-right");
      if (rightEdge) rightEdge.title = this.t("Panel Edge (Right)");
    }
  }

  resolveSpecificPanelSettings(raw) {
    const presetMode = raw.presetMode === "custom" ? "custom" : (raw.presetMode || document.documentElement.dataset.preset || "classic");
    const output = this.monitor();
    this.monitorPanels = panelsOn(raw, presetMode, output);
    const panel = this.monitorPanels.find(item => item.id === this.panelId) || this.monitorPanels[0] || {};
    const base = { ...panel, presetMode, panelId: panel.id || this.panelId };
    // A profile is for the main monitor's panels and their copies.
    const localize = this.workspaceLocalization !== false && !hasOwnPanels(raw, output);
    const profile = localize ? raw.workspaceProfiles?.[this.currentWorkspaceKey]?.panels?.[this.panelId] : null;
    this.panelSettings = profile ? {
      ...base,
      ...profile,
      layout: profile.layout ? { ...base.layout, ...profile.layout } : base.layout
    } : base;
    const position = this.panelSettings.position || "top";
    this.panelContext = {
      panelId: this.panelSettings.panelId,
      position,
      orientation: ["left", "right"].includes(position) ? "vertical" : "horizontal",
      thickness: Number(this.panelSettings.height) || 48
    };
  }

  monitor() {
    return this.outputName ? findOutput(knownOutputs(), this.outputName) || { name: this.outputName } : null;
  }

  /** This panel's rectangle on its monitor (logical pixels), beside the panels that reserve space before it. */
  outputRect() {
    const screen = globalThis.window?.screen || {};
    const own = { id: this.panelId, position: this.panelContext?.position, height: this.panelContext?.thickness, autoHide: this.panelSettings?.autoHide };
    const id = String(this.panelId);
    return panelLayout(this.monitorPanels, screen).panels.get(id) || panelLayout([own], screen).panels.get(id);
  }

  /** The anchor a popup request sends for a box or a point of this page: see PanelGeometry. */
  anchorFor(box) {
    return panelAnchor(box, this.outputRect());
  }

  /** What a popup of one of this panel's applets sends as its place: the applet's box, or none when it is not here. */
  popupAnchor(overlay, appletId = null) {
    const applet = appletId || appletForSurface(overlay);
    const el = findTourTarget(this.applets, applet === "dock" ? ["dock:apps", "applet:launcher"] : [`applet:${applet}`]);
    return el
      ? { source: { coordinateSpace: "output", surface: shellSurfaceId() }, anchor: this.anchorFor(el.getBoundingClientRect()) }
      : { source: { coordinateSpace: "screen", surface: shellSurfaceId() }, anchor: { x: 0, y: 0, width: 0, height: 0 } };
  }

  async render() {
    const start = Date.now();
    const bm = (n) => { try { window.bootMark?.("panel:" + n); } catch (_) {} };
    bm("render-start");
    this.log.info(`Starting render for panel "${this.panelId}"`);

    const panel = this.element || this.el("header", "os-panel");
    this.element = panel;

    // Render basic containers
    panel.innerHTML = `
      <div class="os-panel-left"></div>
      <div class="os-panel-center"></div>
      <div class="os-panel-status"></div>
      <div class="os-panel-extreme-left" title="${this.t("Panel Edge (Left)")}"></div>
      <div class="os-panel-extreme-right" title="${this.t("Panel Edge (Right)")}"></div>
    `;

    bm("await-workspaces-settings");
    // OSConfigurationRpc.getSettings is boot-critical but still queues
    // behind everything else on the server's single JS thread during the
    // first seconds of boot (initialize-all, other surfaces' own startup
    // RPCs) -- awaiting it here held up the panel's very first paint by up
    // to 10+s. Default optimistically (localizePanels defaults true) and
    // correct it in place once the real value arrives.
    this.workspaceLocalization = true;
    this.rpc("OSConfigurationRpc.getSettings", { name: "workspaces" })
      .then(workspaceSettings => {
        this.workspaceLocalization = workspaceSettings?.localizePanels !== false;
        this.applyPanelSettings();
      })
      .catch(() => {});
    // AppCenterService is deferred (non-boot-critical) -- don't block the
    // panel paint on it; installed-applet list fills in when it resolves.
    this.rpc("AppCenterRpc.getContentExtensions")
      .then(contentState => { if (contentState) { this.updateInstalledApplets(contentState.installed); this.reconcileApplets().catch(() => {}); } })
      .catch(() => {});
    this.rpc("OSConfigurationRpc.getSettings", { name: "user-extensions" })
      .then(settings => this.applyExtensionPlacements(settings))
      .catch(() => {});
    this.resolveSpecificPanelSettings(this.rawSettings);
    this.applyPanelSettings();
    bm("reconcileApplets-start");
    await this.reconcileApplets();
    bm("reconcileApplets-done");

    // Fetch updated settings asynchronously in the background
    this.rpc("OSConfigurationRpc.getSettings", { name: "panel" }).then(settings => {
      if (settings) {
        savePageCopy("appmage.panel.settings", settings);
        this.rawSettings = settings;
        this.resolveSpecificPanelSettings(settings);
        this.reconcileApplets();
        this.applyPanelSettings();
      }
    }).catch(err => this.log.warn("Failed to fetch panel settings:", err));

    this.rpc("OSConfigurationRpc.getSettings", { name: "locale" }).then(settings => {
      if (settings) {
        this.systemTimezone = settings.timezone || "";
        this.systemUse24h = settings.use24h !== false;
        this.systemFormats = formatsTag(settings.formats); // regional formats: "16 Dec" for en-IN
        this.applets.forEach(applet => applet.update("clock"));
      }
    }).catch(err => this.log.warn("Failed to fetch timezone:", err));

    this.refreshHardwareIndicators();
    this.hardwareStatusInterval = setInterval(() => this.refreshHardwareIndicators(), 15_000);

    this.wirePanelListeners();
    // Fire-and-forget -- the panel must paint now, not after this RPC.
    this.rpc("DesktopWindowRpc.getWorkspaceState")
      .then(state => this.applyWorkspaceState(state))
      .catch(() => {});
    bm("render-done");
    this.log.info(`Render completed in ${Date.now() - start}ms`);
    return panel;
  }

  applyPanelSettings() {
    const panel = this.element;
    if (!panel) return;

    const position = this.panelSettings.position || "top";
    const rawHeight = this.panelSettings.height !== undefined ? this.panelSettings.height : 48;

    // Only enforce 48px min height if this specific panel contains a nested dock
    const hasNestedDock = (this.panelSettings.layout?.left?.includes("dock") ||
                           this.panelSettings.layout?.center?.includes("dock") ||
                           this.panelSettings.layout?.right?.includes("dock"));
    const minHeight = hasNestedDock ? 48 : 32;
    const height = Math.max(rawHeight, minHeight);

    const docEl = document.documentElement;
    docEl.classList.remove("panel-top", "panel-bottom", "panel-left", "panel-right", "panel-autohide");
    docEl.classList.add(`panel-${position}`);
    if (this.panelSettings.autoHide) {
      docEl.classList.add("panel-autohide");
    }

    const isVertical = position === "left" || position === "right";
    panel.style.setProperty("--panel-height", `${height}px`);
    panel.dataset.panelId = this.panelId;
    panel.dataset.panelPosition = position;
    panel.dataset.orientation = isVertical ? "vertical" : "horizontal";
    panel.dataset.visualStyle = this.panelSettings.visualStyle || "bar";
    panel.dataset.workspace = this.currentWorkspaceKey;

    if (isVertical) {
      panel.style.setProperty("width", `${height}px`, "important");
      panel.style.setProperty("height", "100vh", "important");
    } else {
      panel.style.setProperty("height", `${height}px`, "important");
      // On a very wide monitor the panel can keep to the middle; its strip stays reserved over the whole edge.
      const maxWidth = Number(this.panelSettings.maxWidth) || 0;
      panel.style.setProperty("width", maxWidth ? `min(100%, ${maxWidth}px)` : "100%", "important");
      panel.style.setProperty("inset-inline", "0", "important");
      panel.style.setProperty("margin-inline", "auto", "important");
    }

    // Start/center/end are three symmetric tracks. This keeps the center region
    // geometrically centered without overlapping either edge region.
    panel.style.setProperty("display", "grid", "important");
    panel.style.setProperty("grid-template-columns", isVertical ? "1fr" : "minmax(0, 1fr) auto minmax(0, 1fr)", "important");
    panel.style.setProperty("grid-template-rows", isVertical ? "minmax(0, 1fr) auto minmax(0, 1fr)" : "1fr", "important");
    panel.style.setProperty("align-items", "center", "important");
    // overflow:visible ensures focus rings and hover effects are not clipped by panel boundary
    panel.style.setProperty("overflow", "visible", "important");
    // Do NOT override position — CSS keeps it absolute for correct screen anchoring
    // Horizontal padding scaled to panel height
    const pad = `${Math.round(height * 0.17)}px`;
    if (isVertical) {
      panel.style.padding = `${pad} 0`;
    } else {
      panel.style.padding = `0 ${pad}`;
    }
    const leftCol = panel.querySelector(".os-panel-left");
    const centerCol = panel.querySelector(".os-panel-center");
    const statusCol = panel.querySelector(".os-panel-status");

    if (leftCol) {
      leftCol.style.flex = "";
      leftCol.style.minWidth = "0";
      leftCol.style.minHeight = "0";
      leftCol.style.overflow = "hidden";
      leftCol.style.display = "flex";
      leftCol.style.flexDirection = isVertical ? "column" : "row";
      leftCol.style.alignItems = "center";
      leftCol.style.justifySelf = isVertical ? "center" : "start";
      leftCol.style.alignSelf = isVertical ? "start" : "center";
      leftCol.style.gap = isVertical ? "10px" : "6px";
    }

    if (centerCol) {
      centerCol.style.position = "relative";
      centerCol.style.width = isVertical ? "100%" : "auto";
      centerCol.style.height = isVertical ? "auto" : "100%";
      centerCol.style.left = "";
      centerCol.style.top = "";
      centerCol.style.transform = "";
      centerCol.style.pointerEvents = "auto";
      centerCol.style.display = "flex";
      centerCol.style.flexDirection = isVertical ? "column" : "row";
      centerCol.style.alignItems = "center";
      centerCol.style.justifySelf = "center";
      centerCol.style.alignSelf = "center";
      centerCol.style.zIndex = "1";
    }

    if (statusCol) {
      statusCol.style.flex = "";
      statusCol.style.minWidth = "0";
      statusCol.style.minHeight = "0";
      statusCol.style.display = "flex";
      statusCol.style.flexDirection = isVertical ? "column" : "row";
      statusCol.style.alignItems = "center";
      statusCol.style.justifyContent = isVertical ? "flex-end" : "flex-end";
      statusCol.style.justifySelf = isVertical ? "center" : "end";
      statusCol.style.alignSelf = isVertical ? "end" : "center";
      statusCol.style.gap = isVertical ? "10px" : `${Math.max(2, (height - 12) * 0.16)}px`;
    }
    this._notifyPanelContext();
  }

  /** Tells every applet the panel's current context (edge, orientation, thickness). Applets are reused across
   *  renders, so the context they were created with goes stale when a desktop style moves the panel; an edge
   *  change need not change any size, so applets that place things by the panel (the Assistant orb's pill)
   *  cannot rely on a ResizeObserver to notice it. */
  _notifyPanelContext() {
    for (const applet of this.applets?.values?.() || []) {
      try { applet.onPanelContextChanged?.(this.panelContext); } catch (err) { this.log.warn("Applet panel-context update failed:", err); }
    }
  }

  async reconcileApplets() {
    const panel = this.element;
    if (!panel) return;

    // Coalesce concurrent runs. Overlapping reconciles race on `this.applets`
    // (each builds a fresh map, last write wins) and can re-create an applet
    // that the other run already built -- the re-created one then re-runs its
    // mount RPCs, and if that lands during the deferred-service init window
    // it can stall for 10-15s. One at a time; queue at most one rerun.
    if (this._reconcileRunning) { this._reconcilePending = true; return; }
    this._reconcileRunning = true;
    try {
      await this._reconcileAppletsInner(panel);
    } finally {
      this._reconcileRunning = false;
      if (this._reconcilePending) { this._reconcilePending = false; this.reconcileApplets().catch(() => {}); }
    }
  }

  async _reconcileAppletsInner(panel) {

    // Use specific layout from settings, or fallback to default
    const layout = this.panelSettings.layout || {
      left: ["launcher", "workspaces", "taskrunner", "cloudsync", "windowcontrols"],
      center: ["dock"],
      right: ["recordingindicator", "tray", "clock", "quicksettings"]
    };

    const activeLayout = {
      left: [...layout.left].filter(id => !MARKETPLACE_APPLETS.has(id) || this.installedMarketplaceApplets.has(id)),
      center: [...layout.center].filter(id => !MARKETPLACE_APPLETS.has(id) || this.installedMarketplaceApplets.has(id)),
      right: [...layout.right].filter(id => !MARKETPLACE_APPLETS.has(id) || this.installedMarketplaceApplets.has(id))
    };

    // A style's own layout (OS_PRESETS) is shown exactly as written: it decides where the
    // launcher, workspaces and background tasks go, and leaves the launcher out when the dock
    // has its own (this added a second launcher to Ubuntu's top bar and kept Task
    // View after the Windows apps). Only a layout persisted by an older release, with no
    // style behind it, still gets the canonical order and the required applets.
    const fromStyle = Boolean(OS_PRESETS[this.panelSettings.presetMode]);
    if (this.panelSettings.presetMode !== "custom" && !fromStyle) {
      const isDockOnlyPanel = [...activeLayout.left, ...activeLayout.center, ...activeLayout.right]
        .every(id => id === "dock");
      if (!isDockOnlyPanel) {
        const required = ["launcher", "workspaces", "taskrunner", "cloudsync"];
        const existing = new Set([...activeLayout.left, ...activeLayout.center, ...activeLayout.right]);
        for (const id of required) if (!existing.has(id)) activeLayout.left.push(id);
        const order = ["launcher", "workspaces", "taskrunner", "cloudsync", "agenttrigger", "windowcontrols"];
        const ordered = order.filter(id => activeLayout.left.includes(id));
        activeLayout.left = [...ordered, ...activeLayout.left.filter(id => !order.includes(id))];
      }
    }

    // Applets a person wrote and placed go on the panel with the status area (tray,
    // Quick Settings or clock), after the style's own applets in the section they asked for.
    const statusPanel = hasStatusArea(activeLayout);
    if (statusPanel) {
      for (const [extensionId, placement] of Object.entries(this.extensionApplets || {})) {
        const section = ["left", "center", "right"].includes(placement?.section) ? placement.section : "right";
        const id = `ext:${extensionId}`;
        if (![...activeLayout.left, ...activeLayout.center, ...activeLayout.right].includes(id)) activeLayout[section].push(id);
      }
    }

    Object.assign(activeLayout, withSystemApplets(activeLayout));

    const overlayMap = PANEL_APPLET_MENUS;

    const newAppletsMap = new Map();

    const getOrSetupApplet = async (id) => {
      let applet = this.applets.get(id);
      if (!applet) {
        let type = APPLET_TYPE_MAP[id];
        // A panel applet a person wrote, sandboxed: UserExtensionRpc.place puts it here.
        if (!type && id.startsWith("ext:")) type = "ExtensionApplet";
        if (!type) return null;

        try {
          const _t = Date.now();
          try { window.bootMark?.("panel:applet-" + id + "-start"); } catch (_) {}
          applet = await this.createManagedComponent(type, null, {
            panel: this,
            appletId: id,
            panelContext: this.panelContext
          });
          try { window.bootMark?.("panel:applet-" + id + "-done+" + (Date.now() - _t) + "ms"); } catch (_) {}
        } catch (err) {
          this.log.error(`Failed to create applet component: ${id} (${type}):`, err);
          return null;
        }
      }

      if (applet) {
        newAppletsMap.set(id, applet);
        // Generic opt-in: an applet that declares the field `panelSlot = "full-height"` spans the panel's whole
        // thickness with no vertical margins (themes.css [data-panel-slot]); the others keep theirs. (A field, not a
        // static: applets are reached through the component manager's proxy.)
        if (applet.element?.dataset) {
          if (applet.panelSlot === "full-height") applet.element.dataset.panelSlot = "full-height";
          else delete applet.element.dataset.panelSlot;
        }
        const overlayName = overlayMap[id];
        // Menu bar ("click, then move"): only PanelMenuBar decides; it is armed by the server's record of a
        // menu this panel's applet opened, never by a local "something is open" flag.
        if (overlayName && applet.element && !applet.element._hoverMenuBound) {
          applet.element._hoverMenuBound = true;
          applet.element.addEventListener("pointerenter", () => this.menuBar?.enterApplet(id, overlayName));
          applet.element.addEventListener("pointerleave", () => this.menuBar?.leaveApplet(id));
        }
        return applet.element;
      }
      return null;
    };

    const updateContainer = async (containerClass, appletIds) => {
      const container = panel.querySelector(`.${containerClass}`);
      if (!container) return;

      // Applets are independent. Constructing them serially made the cold-cache
      // first login pay every dynamic import and initialize cost in sequence.
      const elements = (await Promise.all(appletIds.map(getOrSetupApplet))).filter(Boolean);

      // Remove child nodes that are no longer active
      Array.from(container.children).forEach(child => {
        if (!elements.includes(child)) {
          child.remove();
        }
      });

      // Align DOM elements in-place to match layout order
      elements.forEach((el, index) => {
        if (container.children[index] !== el) {
          container.insertBefore(el, container.children[index] || null);
        }
        // Belt-and-suspenders: also drive flex visual order explicitly from
        // this same dynamic index. DOM order alone is normally sufficient,
        // but at least one applet (agenttrigger) has been observed to paint
        // out of DOM order in this flex row regardless of its actual
        // position in the container -- explicit `order`, recomputed from
        // the live layout on every reconcile, is authoritative for visual
        // position and can never drift from whatever the configured layout
        // (preset or user-customized) actually says.
        el.style.order = String(index);
      });
    };

    await Promise.all([
      updateContainer("os-panel-left", activeLayout.left),
      updateContainer("os-panel-center", activeLayout.center),
      updateContainer("os-panel-status", activeLayout.right)
    ]);

    // Cleanup destroyed applets
    this.applets.forEach((applet, id) => {
      if (!newAppletsMap.has(id)) {
        applet.destroy();
      }
    });
    this.applets = newAppletsMap;
    this._notifyPanelContext();
  }

  isControllablePanelWindow(windowState) {
    if (!windowState || windowState.minimized) return false;
    const type = String(windowState.type || "").toLowerCase();
    const appId = String(windowState.appId || windowState.nativeAppId || "").toLowerCase();
    if (type === "component" || type === "desktop" || type === "shell") return false;
    if (appId === "com.appmage.shell" || appId === "com.appmage.shell.desktop" || appId === "org.appmage.desktop") return false;
    return true;
  }

  wirePanelListeners() {
    const panel = this.element;

    const compositorSocket = this.appClient.socket || this.appClient?.rpcClient?.socket;
    this._workspaceStateHandler ||= ({ state } = {}) => this.applyWorkspaceState(state);
    compositorSocket?.off?.("compositor-state-changed", this._workspaceStateHandler);
    compositorSocket?.on?.("compositor-state-changed", this._workspaceStateHandler);

    // Panel context menu — pass raw click coordinates; spawnNativeContextMenu
    // handles the panel-edge offset centrally so we don't double-compute.
    panel.addEventListener("contextmenu", (e) => {
      if (e.target.closest(".os-dock") || e.target.closest(".os-panel-button") || e.target.closest("#panel-win-controls") || e.target.closest("#system-tray-container")) return;
      e.preventDefault();
      e.stopPropagation();
      this.rpc("DesktopWindowRpc.requestContextMenu", {
        type: "panel",
        x: e.clientX,
        y: e.clientY,
        surface: shellSurfaceId(),
        anchor: this.anchorFor({ x: e.clientX, y: e.clientY }),
        sourcePanelId: this.panelId,
        sourceEdge: this.panelContext.position,
        sourceThickness: this.panelContext.thickness
      }).catch(() => {});
    });

    // Socket Setup
    const updateWinControls = (windowStates) => {
      this.lastWindowStates = windowStates;
      const activeWindow = windowStates.find(w => w.active && this.isControllablePanelWindow(w));
      if (activeWindow) {
        this.activeWindowId = activeWindow.compositorId || activeWindow.id;
        this.activeWindowTitle = activeWindow.title || "Window";
      } else {
        this.activeWindowId = null;
        this.activeWindowTitle = "AppMageOS";
      }
      this.applets.forEach(applet => applet.update("window-state", windowStates));
    };

    window.addEventListener("desktop-window-state-changed", (e) => {
      updateWinControls(e.detail);
    });

    this._onAppearanceChanged = () => {
      let raw = {};
      try {
        raw = JSON.parse(localStorage.getItem("appmage.panel.settings") || "{}");
      } catch {}
      this.rawSettings = raw;
      this.resolveSpecificPanelSettings(raw);
      this.reconcileApplets();
      this.applyPanelSettings();
    };
    window.addEventListener("appearanceChanged", this._onAppearanceChanged);

    const socket = this.appClient.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      this._onMicrophonePrivacyChanged = ({ active, inUse, count, sources = [], remoteStreamingActive } = {}) => {
        const isMicActive = active !== undefined ? Boolean(active) : Boolean(inUse);
        this.systemControls = {
          ...(this.systemControls || {}),
          microphoneInUse: isMicActive,
          microphoneCaptureCount: count !== undefined ? Number(count) : (sources?.length || 0),
          microphoneCaptureSources: Array.isArray(sources) ? sources : [],
          remoteStreamingActive: remoteStreamingActive !== undefined
            ? Boolean(remoteStreamingActive)
            : Boolean(this.systemControls?.remoteStreamingActive)
        };
        this.applets.forEach(applet => applet.update("microphone-privacy", this.systemControls));
      };
      socket.on("microphone-privacy-changed", this._onMicrophonePrivacyChanged);
      // The camera indicator, the same way as the microphone one.
      this._onCameraPrivacyChanged = ({ active, inUse, users = [] } = {}) => {
        this.systemControls = {
          ...(this.systemControls || {}),
          cameraInUse: active !== undefined ? Boolean(active) : Boolean(inUse),
          cameraUsers: Array.isArray(users) ? users : []
        };
        this.applets.forEach(applet => applet.update("camera-privacy", this.systemControls));
      };
      socket.on("camera-privacy-changed", this._onCameraPrivacyChanged);
      socket.on("desktop-window-state-changed", (windowStates) => {
        updateWinControls(windowStates);
      });

      this.setupMenuBar(socket);
      this._onTransientOpen = (data) => {
        this.menuBar?.noteOpen(data);
        // Passive surfaces (dock window previews) and ambient parts (the capture card) sit
        // beside panel menus; they are not one. Marking one as the open menu (overlayBus
        // openMenu) made the overlay skip the card's pointer region, so its buttons were dead.
        if (data?.lane === "passive" || data?.lane === "ambient") return;
        this._transientRequestId = data?.requestId || null;
        this.activeOverlayName = data?.component || null;
        this.isOverlayActive = Boolean(this.activeOverlayName);
        if (this.activeOverlayName) overlayBus().setOpenMenu(this.activeOverlayName);
        this.updateAppletHighlights();
      };
      this._onTransientClose = (data) => {
        this.menuBar?.noteEnded(data);
        if (data?.requestId && this._transientRequestId && data.requestId !== this._transientRequestId) return;
        this._transientRequestId = null;
        this.activeOverlayName = null;
        this.isOverlayActive = false;
        overlayBus().setOpenMenu("");
        this.updateAppletHighlights();
      };
      socket.on("transient-surface-open", this._onTransientOpen);
      socket.on("transient-surface-close", this._onTransientClose);
      // the overlay host alone gets "transient-surface-close"; every surface of the person's own gets "transient-surface-ended"
      socket.on("transient-surface-ended", this._onTransientClose);

      // A menu opened or closed by another page (the overlay itself, a shortcut).
      this._offOpenMenu = overlayBus().onOpenMenu((name, { own }) => {
        if (own) return;
        this.activeOverlayName = name || null;
        this.isOverlayActive = Boolean(name);
        this.updateAppletHighlights();
      });

      this._onDesktopClose = () => {
        this.activeOverlayName = null;
        this.isOverlayActive = false;
        overlayBus().setOpenMenu("");
        this.updateAppletHighlights();
      };
      window.addEventListener("desktop-close-overlays", this._onDesktopClose);

      this._onTrayItemsChanged = (data) => {
        this.lastTrayItems = Array.isArray(data?.items) ? data.items : [];
        this.applets.forEach(applet => applet.update("tray", this.lastTrayItems));
      };
      socket.on("tray-items-changed", this._onTrayItemsChanged);
      // Items registered before this panel loaded were pushed to nobody: read the current set once.
      this.rpc("DesktopWindowRpc.getTrayItems", {}).then((r) => { if (r?.success) this._onTrayItemsChanged(r); }).catch((error) => this.log.warn("Tray items not read", { error: error?.message }));
      // Web apps' and installed apps' tray icons (AppWindowOptionsRpc): next to the StatusNotifier ones.
      this._onAppTrayItemsChanged = (data) => {
        this.lastAppTrayItems = Array.isArray(data?.items) ? data.items : [];
        this.applets.forEach(applet => applet.update("app-tray", this.lastAppTrayItems));
      };
      socket.on("app-tray-items-changed", this._onAppTrayItemsChanged);
      this.rpc("AppWindowOptionsRpc.trayItems", {}).then((r) => this._onAppTrayItemsChanged(r)).catch((error) => this.log.warn("App tray icons not read", { error: error?.message }));

      this._onScreencastStarted = (data) => {
        this.log.info("Screencast started:", data);
        if (this._screencastTimer) clearInterval(this._screencastTimer);
        this._screencastSeconds = 0;
        this._screencastTimer = setInterval(() => {
          this._screencastSeconds++;
        }, 1000);
        this.recordingSession.onStarted(data);
        this.applets.forEach(applet => applet.update("screencast-start", data));
      };

      this._onScreencastStopped = (data) => {
        this.log.info("Screencast stopped");
        this.recordingSession.onStopped(data || {});
        if (this._screencastTimer) {
          clearInterval(this._screencastTimer);
          this._screencastTimer = null;
        }
        this._screencastSeconds = 0;
        this.applets.forEach(applet => applet.update("screencast-stop"));
      };

      socket.on("screencast-started", this._onScreencastStarted);
      // a recording that began before this panel existed must still be stoppable from the indicator
      this.recordingSession.refresh().then(status => {
        if (this._componentDisposed) return;
        if (status.state === "recording" && status.startedAt) {
          this._onScreencastStarted({ recordingId: status.recordingId, filepath: status.filepath, startedAt: status.startedAt });
        }
      }).catch(error => this.log.warn("Recording state read failed", { code: error?.code }));
      socket.on("screencast-stopped", this._onScreencastStopped);

      this._onForwardPanelClick = (data) => {
        if (data?.surface !== shellSurfaceId()) return;
        const panel = this.outputRect();
        const { x: localX, y: localY } = logicalRectToCss(data, { origin: panel, cssPerLogical: panelCssPerLogical(panel) });
        const el = document.elementFromPoint(localX, localY);
        if (el) {
          const clickTarget = el.closest("button, [data-action]") || el;
          const action = clickTarget.getAttribute("data-action");
          if (action && action === data.activeOverlay) {
            this.log.info(`Target "${action}" already active.`);
          } else {
            clickTarget.click();
          }
        }
      };
      socket.on("forward-panel-click", this._onForwardPanelClick);

      this._onSettingsChanged = (data) => {
        if (data.name === "locale" && data.settings) {
          this.systemTimezone = data.settings.timezone || "";
          this.systemUse24h = data.settings.use24h !== false;
          this.systemFormats = formatsTag(data.settings.formats);
          this.applets.forEach(applet => applet.update("clock"));
        } else if (data.name === "user-extensions") {
          this.applyExtensionPlacements(data.settings);
        } else if (data.name === "panel" && data.settings) {
          savePageCopy("appmage.panel.settings", data.settings);
          this.rawSettings = data.settings;
          this.resolveSpecificPanelSettings(data.settings);
          this.reconcileApplets();
          this.applyPanelSettings();
        }
      };
      socket.on("SETTINGS_CHANGED", this._onSettingsChanged);
      // "show me how" and the welcome tour outline the real control on this panel.
      this.tourHighlighter = new TourHighlighter({ getApplets: () => this.applets, getEdge: () => this.panelContext?.position, getPanelWindow: shellSurfaceId, getPanelRect: () => this.outputRect() });
      this._onShowHow = (payload) => { if (!this.outputName) this.tourHighlighter.show(payload); };
      this._onShowHowEnd = () => this.tourHighlighter.clear();
      socket.on("assistant:show-how", this._onShowHow);
      socket.on("assistant:show-how-end", this._onShowHowEnd);
      this._onContentChanged = ({ installed = [] } = {}) => {
        this.updateInstalledApplets(installed);
        this.reconcileApplets();
      };
      this._onContentApply = ({ contentType, runtimeId } = {}) => {
        if (contentType === "applet" && !this.outputName) this.applyMarketplaceApplet(runtimeId);
      };
      this._onContentRemoved = async ({ contentType, runtimeId } = {}) => {
        if (contentType !== "applet" || this.outputName || !MARKETPLACE_APPLETS.has(runtimeId)) return;
        this.rawSettings = removeAppletFromPanelSettings(this.rawSettings, runtimeId);
        this.resolveSpecificPanelSettings(this.rawSettings);
        await this.rpc("OSConfigurationRpc.saveSettings", { name: "panel", settings: this.rawSettings });
        await this.reconcileApplets();
      };
      socket.on("app-center-content-changed", this._onContentChanged);
      this._onUserExtensions = ({ action, id } = {}) => { if (action === "installed" && id) this.reloadExtensionApplet(id); };
      socket.on("user-extensions-changed", this._onUserExtensions);
      socket.on("app-center-content-apply", this._onContentApply);
      socket.on("app-center-content-removed", this._onContentRemoved);

      this._onHardwareControlsChanged = () => {
        this.refreshHardwareIndicators();
      };
      socket.on("system-controls-changed", this._onHardwareControlsChanged);
      socket.on("bluetooth-state-changed", this._onHardwareControlsChanged);
      // Online/offline for the network indicator: the one connectivity signal.
      this.onConnectivity(connectivity => {
        if (!this.systemControls) return;
        this.systemControls = { ...this.systemControls, connectivity };
        this.applets.forEach(applet => applet.update("hardware", this.systemControls));
      });
      socket.on("SETTINGS_CHANGED", (data) => {
        if (data?.name === "quicksettings") {
          this.refreshHardwareIndicators();
        }
      });
    }

    // Dismiss active overlays only on click on the empty panel background (not when clicking applets)
    this.panelPointerDownHandler = (e) => {
      if (e.button !== 2) {
        const isInteractiveTarget = e.target.closest("button, .os-panel-button, [data-action], .os-panel-workspaces, .cloud-sync-btn, .os-task-runner-btn, .system-monitor-applet, .os-panel-agent-trigger-applet, .tray-icon-btn, #panel-win-controls, [data-system-indicators]");
        if (!isInteractiveTarget) {
          this.rpc("DesktopWindowRpc.dismissTransientSurface", { lane: "interactive", reason: "panel-interaction" }).catch(err => {
            this.log.warn("Failed to request close overlay via RPC:", err);
          });
        }
      }
    };
    document.addEventListener("pointerdown", this.panelPointerDownHandler);

    this.setupPanelExtremes();
  }

  /** Placed applet extensions (settings group "user-extensions": { applets: { id: { section } } }). */
  applyExtensionPlacements(settings) {
    const applets = settings?.applets && typeof settings.applets === "object" && !Array.isArray(settings.applets) ? settings.applets : {};
    const before = JSON.stringify(this.extensionApplets || {});
    this.extensionApplets = Object.fromEntries(Object.entries(applets).filter(([id]) => /^[a-z0-9][a-z0-9-]{1,47}$/u.test(id)));
    if (before !== JSON.stringify(this.extensionApplets)) this.reconcileApplets().catch(() => {});
  }

  /** An updated applet extension shows its new markup. */
  reloadExtensionApplet(id) {
    this.applets.get(`ext:${id}`)?.show?.().catch?.(() => {});
  }

  updateInstalledApplets(installed = []) {
    this.installedMarketplaceApplets = new Set(installed.filter(id => id.startsWith("applet.")).map(id => id.slice(7)));
  }

  async applyMarketplaceApplet(appletId) {
    if (!MARKETPLACE_APPLETS.has(appletId) || !this.installedMarketplaceApplets.has(appletId)) return;
    const layout = {
      left: [...(this.panelSettings.layout?.left || [])],
      center: [...(this.panelSettings.layout?.center || [])],
      right: [...(this.panelSettings.layout?.right || [])]
    };
    if ([...layout.left, ...layout.center, ...layout.right].includes(appletId)) return;
    (appletId === "recordingindicator" ? layout.right : layout.left).push(appletId);
    this.rawSettings.workspaceProfiles ||= {};
    const profile = this.rawSettings.workspaceProfiles[this.currentWorkspaceKey] ||= { panels: {} };
    profile.panels ||= {};
    profile.panels[this.panelId] = { ...this.panelSettings, layout };
    await this.rpc("OSConfigurationRpc.saveSettings", { name: "panel", settings: this.rawSettings });
  }

  applyWorkspaceState(state) {
    const current = currentWorkspaceFor(state, this.outputName || state?.mainOutput);
    if (!current) return;
    const next = `${current.workspaceX},${current.workspaceY}`;
    if (next === this.currentWorkspaceKey) return;
    this.currentWorkspaceKey = next;
    this.resolveSpecificPanelSettings(this.rawSettings);
    this.applyPanelSettings();
    this.reconcileApplets();
  }

  async refreshHardwareIndicators() {
    try {
      this.systemControls = await this.rpc("SystemRpc.getSystemControls");
      this.applets.forEach(applet => applet.update("hardware", this.systemControls));
    } catch (error) {
      this.log.warn("Failed to refresh hardware indicators:", error);
    }
  }

  setupPanelExtremes() {
    const panel = this.element;
    const extremeLeft = panel.querySelector(".os-panel-extreme-left");
    const extremeRight = panel.querySelector(".os-panel-extreme-right");

    const leftConfig = this.panelSettings.leftExtreme || { hoverAction: "none", clickAction: "launcher" };
    const rightConfig = this.panelSettings.rightExtreme || { hoverAction: "peek-desktop", clickAction: "show-desktop" };

    const handleAction = (action, eventType) => {
      if (!action || action === "none") return;

      if (action === "peek-desktop") {
        this.rpc("DesktopWindowRpc.peekDesktop", { active: eventType === "start" }).catch(() => {});
      } else if (action === "show-desktop" && eventType === "click") {
        this.rpc("DesktopWindowRpc.toggleShowDesktop").catch(() => {});
      } else if (action === "launcher" && eventType === "click") {
        this.openShellOverlay("launcher");
      } else if (action === "quicksettings" && eventType === "click") {
        this.openShellOverlay("quick");
      } else if (action === "calendar" && eventType === "click") {
        this.openShellOverlay("calendar");
      } else if (action === "expo" && eventType === "click") {
        this.rpc("DesktopWindowRpc.toggleExpo").catch(() => {});
      }
    };

    if (extremeLeft) {
      extremeLeft.addEventListener("mouseenter", () => handleAction(leftConfig.hoverAction, "start"));
      extremeLeft.addEventListener("mouseleave", () => handleAction(leftConfig.hoverAction, "stop"));
      extremeLeft.addEventListener("click", () => handleAction(leftConfig.clickAction, "click"));
    }

    if (extremeRight) {
      extremeRight.addEventListener("mouseenter", () => handleAction(rightConfig.hoverAction, "start"));
      extremeRight.addEventListener("mouseleave", () => handleAction(rightConfig.hoverAction, "stop"));
      extremeRight.addEventListener("click", () => handleAction(rightConfig.clickAction, "click"));
    }
  }

  updateAppletHighlights() {
    const overlayMap = PANEL_APPLET_MENUS;
    const active = this.isOverlayActive ? this.activeOverlayName : null;
    for (const [id, applet] of this.applets.entries()) {
      if (applet?.element) {
        const isMatch = overlayMap[id] === active;
        applet.element.classList.toggle("is-active", Boolean(isMatch));
        applet.element.classList.toggle("is-open", Boolean(isMatch));
      }
    }
  }

  /**
   * The owner a menu opened from one of this panel's applets carries in the server's transient record: the one
   * thing that arms the menu bar (PanelMenuBar). Null for anything that is not an applet's menu.
   */
  appletMenuOwner(component, appletId = appletForMenu(component)) {
    if (!appletId || !this.panelId) return null;
    return { kind: "panel-applet", panelId: String(this.panelId), appletId };
  }

  /** The menu bar: hover-switch between applet menus, armed only by this panel's own applet menus. */
  setupMenuBar(socket) {
    this.menuBar?.disarm();
    // Idempotent: a second setup (re-render) replaces the first one's listeners.
    if (this._onPanelPointerMove) document.removeEventListener("pointermove", this._onPanelPointerMove);
    if (this._onPanelPointerLeave) document.documentElement?.removeEventListener?.("pointerleave", this._onPanelPointerLeave);
    if (this._menuBarSocket) {
      this._menuBarSocket.off?.("transient-surface-geometry", this._onMenuGeometry);
      this._menuBarSocket.off?.("disconnect", this._onMenuBarReset);
    }
    this._menuBarSocket = socket;
    this.menuBar = new PanelMenuBar({
      panelId: String(this.panelId),
      readEdge: () => this.panelContext?.position || "top",
      readViewport: () => ({ width: window.innerWidth, height: window.innerHeight }),
      readCssPerLogical: () => panelCssPerLogical(this.outputRect()),
      readOrigin: () => this.outputRect(),
      onSwitch: (component, appletId) => this.switchShellOverlay(component, appletId)
    });
    this._onMenuGeometry = (data) => this.menuBar?.noteGeometry(data);
    this._onMenuBarReset = () => this.menuBar?.disarm();
    this._onPanelPointerMove = (e) => this.menuBar?.notePointer(e.clientX, e.clientY);
    this._onPanelPointerLeave = () => this.menuBar?.leavePanel();
    socket.on("transient-surface-geometry", this._onMenuGeometry);
    // Events missed while the connection was down cannot be trusted: never stay armed across it.
    socket.on("disconnect", this._onMenuBarReset);
    document.addEventListener("pointermove", this._onPanelPointerMove, { passive: true });
    document.documentElement?.addEventListener?.("pointerleave", this._onPanelPointerLeave);
  }

  async switchShellOverlay(overlay, appletId = appletForMenu(overlay)) {
    // The menu bar only calls this while the server says one of this panel's applet menus is open.
    if (this.menuBar ? !this.menuBar.armed : !this.isOverlayActive) return;
    if ((this.menuBar?.open?.component ?? this.activeOverlayName) === overlay) return;
    this.activeOverlayName = overlay;
    this.updateAppletHighlights();
    overlayBus().setOpenMenu(overlay);
    const sourceRegion = surfacePlacement([{ ...this.panelSettings, id: this.panelId }], overlay)?.region || "left";
    const dismissOnFocusLoss = overlay !== "agent";
    const owner = this.appletMenuOwner(overlay, appletId);
    await this.rpc("DesktopWindowRpc.openTransientSurface", {
      component: overlay,
      ...(owner ? { owner } : {}),
      lane: "interactive",
      ...this.popupAnchor(overlay, appletId),
      placement: "center",
      behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss, toggle: false },
      props: { sourcePanelId: this.panelId, sourceEdge: this.panelContext.position, sourceRegion }
    }).catch(err => {
      this.log.error(`Failed to switch native overlay to ${overlay}:`, err);
    });
  }

  async openShellOverlay(overlay, { strict = false, requestId } = {}) {
    const actionGeneration = this._overlayActionGeneration = (this._overlayActionGeneration || 0) + 1;
    const previous = { active: this.isOverlayActive, name: this.activeOverlayName };
    let optimisticName;
    try {
      if (this.isOverlayActive && this.activeOverlayName === overlay) {
        // Toggle OFF! Disarming is always safe; only the server's record arms the menu bar again.
        this.menuBar?.disarm();
        this.isOverlayActive = false;
        this.activeOverlayName = null;
        optimisticName = null;
        overlayBus().setOpenMenu("");
        this.updateAppletHighlights();
        const dismissed = await this.rpc("DesktopWindowRpc.dismissTransientSurface", { component: overlay });
        if (actionGeneration !== this._overlayActionGeneration) throw Object.assign(new Error("A newer panel action replaced this toggle"), { code: "STALE_TARGET" });
        if (!dismissed?.success) throw Object.assign(new Error("Panel overlay changed before dismissal"), { code: "STALE_TARGET" });
        return { ...dismissed, operation: "close", component: overlay };
      }

      this.isOverlayActive = true;
      this.activeOverlayName = overlay;
      optimisticName = overlay;
      this.updateAppletHighlights();
      const sourceRegion = surfacePlacement([{ ...this.panelSettings, id: this.panelId }], overlay)?.region || "left";
      overlayBus().setOpenMenu(overlay);
      // "agent" contains a native <select> (Avatar Model): opening its
      // dropdown momentarily moves GTK focus off the WebView, which the
      // shell reports as "overlay-focus-lost" -- with dismissOnFocusLoss
      // true that closed the whole popover before the selection could even
      // register, making every control inside look like it dismissed the
      // overlay instead of changing anything. dismissOnOutsideClick alone
      // is still enough to close it on a genuine outside click.
      const dismissOnFocusLoss = overlay !== "agent";
      const owner = this.appletMenuOwner(overlay);
      const opened = await this.rpc("DesktopWindowRpc.openTransientSurface", {
        ...(requestId ? { requestId } : {}),
        ...(owner ? { owner } : {}),
        component: overlay,
        lane: "interactive",
        ...this.popupAnchor(overlay),
        placement: "center",
        behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss, toggle: true },
        props: { sourcePanelId: this.panelId, sourceEdge: this.panelContext.position, sourceRegion }
      });
      if (actionGeneration !== this._overlayActionGeneration) throw Object.assign(new Error("A newer panel action replaced this toggle"), { code: "STALE_TARGET" });
      if (!opened?.success) throw Object.assign(new Error("Panel overlay open was rejected"), { code: "OVERLAY_OPEN_FAILED" });
      return { ...opened, operation: "open", component: overlay };
    } catch (err) {
      if (actionGeneration === this._overlayActionGeneration && this.activeOverlayName === optimisticName) {
        this.isOverlayActive = previous.active;
        this.activeOverlayName = previous.name;
        overlayBus().setOpenMenu(previous.name || "");
        this.updateAppletHighlights();
      }
      this.log.error(`Failed to open native overlay ${overlay}:`, err);
      if (strict) throw err;
      return { success: false, code: err.code || "OVERLAY_OPEN_FAILED" };
    }
  }

  async toggleShellOverlay(overlay) {
    return this.openShellOverlay(overlay);
  }

  destroy() {
    this.menuBar?.disarm();
    this._offOpenMenu?.();
    if (this._onPanelPointerMove) document.removeEventListener("pointermove", this._onPanelPointerMove);
    if (this._onPanelPointerLeave) document.documentElement?.removeEventListener?.("pointerleave", this._onPanelPointerLeave);
    if (this.panelPointerDownHandler) {
      document.removeEventListener("pointerdown", this.panelPointerDownHandler);
    }
    if (this._onAppearanceChanged) {
      window.removeEventListener("appearanceChanged", this._onAppearanceChanged);
    }
    if (this.hardwareStatusInterval) {
      clearInterval(this.hardwareStatusInterval);
      this.hardwareStatusInterval = null;
    }
    if (this._screencastTimer) {
      clearInterval(this._screencastTimer);
      this._screencastTimer = null;
    }
    const socket = this.appClient.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      if (this._onMenuGeometry) socket.off("transient-surface-geometry", this._onMenuGeometry);
      if (this._onMenuBarReset) socket.off("disconnect", this._onMenuBarReset);
      if (this._onTrayItemsChanged) socket.off("tray-items-changed", this._onTrayItemsChanged);
      if (this._onAppTrayItemsChanged) socket.off("app-tray-items-changed", this._onAppTrayItemsChanged);
      if (this._onForwardPanelClick) socket.off("forward-panel-click", this._onForwardPanelClick);
      if (this._onSettingsChanged) socket.off("SETTINGS_CHANGED", this._onSettingsChanged);
      if (this._onShowHow) socket.off("assistant:show-how", this._onShowHow);
      if (this._onShowHowEnd) socket.off("assistant:show-how-end", this._onShowHowEnd);
      this.tourHighlighter?.dispose();
      if (this._onContentChanged) socket.off("app-center-content-changed", this._onContentChanged);
      if (this._onUserExtensions) socket.off("user-extensions-changed", this._onUserExtensions);
      if (this._onContentApply) socket.off("app-center-content-apply", this._onContentApply);
      if (this._onContentRemoved) socket.off("app-center-content-removed", this._onContentRemoved);
      if (this._onScreencastStarted) socket.off("screencast-started", this._onScreencastStarted);
      if (this._onScreencastStopped) socket.off("screencast-stopped", this._onScreencastStopped);
      if (this._onMicrophonePrivacyChanged) socket.off("microphone-privacy-changed", this._onMicrophonePrivacyChanged);
      if (this._onCameraPrivacyChanged) socket.off("camera-privacy-changed", this._onCameraPrivacyChanged);
    }

    this.applets.forEach(applet => applet.destroy());
    this.applets.clear();

    super.destroy();
  }
}
