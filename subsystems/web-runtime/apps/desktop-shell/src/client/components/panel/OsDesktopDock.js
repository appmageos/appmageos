import { appName } from "@appmage/app-sdk/app-name";
import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { command } from "@appmage/app-sdk/component";
import { contractError } from "@appmage/app-sdk/component";
import { savePageCopy } from "@appmage/app-sdk/hosting";
import { currentWorkspaceFor, findOutput, getEffectivePanelSettings, getEffectiveDockSettings, knownOutputs, monitorChoice, OUTPUTS_KEY } from "@appmage/app-sdk/presets";
import { cssRectToLogical, edgeSurfaceCssPerLogical, edgeSurfaceOrigin } from "../../CoordinateSpace.js";
import { isOnCurrentWorkspace } from "../../FullscreenWindows.js";
import { shellSurfaceId, shellSurfaceOutput } from "../../ShellSurface.js";
import { tellOpenFailed } from "../../OpenFailure.js";

const DEFAULT_PINNED_IDS = [
  "org.appmage.Browser",
  "org.appmage.Terminal",
  "org.appmage.Files",
  "org.appmage.TextEditor",
  "org.appmage.Office"
];

const DEFAULT_PINNED = DEFAULT_PINNED_IDS.map(id => {
  const name = id.replace("org.appmage.", "");
  return {
    id,
    label: name,
    icon: `appmage-${name.toLowerCase()}`
  };
});
const exact = value => ({ surface: value.surface, controllerInstanceId: value.controllerInstanceId, generation: value.generation });
const PIN_STORAGE_KEY = "appmage.dock.pinnedAppIds";

export { isOnCurrentWorkspace };

/** The number of the workspace shown on a dock's monitor (1-based, row by row), the key of its own pinned list; null when unknown. */
export function currentWorkspaceNumber(state, output = "") {
  const target = currentWorkspaceFor(state, output || state?.mainOutput);
  const x = Number(target?.workspaceX), y = Number(target?.workspaceY), width = Number(target?.gridWidth);
  return [x, y, width].every(Number.isInteger) && width > 0 ? y * width + x + 1 : null;
}

export class OsDesktopDock extends DesktopComponentBase {
  openContextMenu = command({
    id: "desktop.dock.context.open", risk: "local-write",
    description: "Open the existing dock menu for one mounted app without executing an item; verify exact menu host and request.",
    timeoutMs: 6000,
    inputSchema: { type: "object", additionalProperties: false, required: ["appletId", "dockInstanceId", "appId", "requestId"], properties: {
        appletId: { type: "string", maxLength: 128 }, dockInstanceId: { type: "string", maxLength: 128 },
        appId: { type: "string", maxLength: 256 }, requestId: { type: "string", maxLength: 128 }
      } },
    verify: async function (args, result, { signal } = {}) {
        const deadline = Date.now() + 4000;
        do {
          if (signal?.aborted) throw contractError("CANCELLED", "Dock menu verification cancelled");
          this.assertDockTarget(args);
          const state = await this.readMenuOverlay(result.overlayTarget);
          if (state?.target?.requestId === result.requestId && state.activeComponent === "context_menu" && !state.transitioning && state.menu?.mounted && state.menu.appId === result.appId) {
            return { passed: true, scope: "exact-mounted-dock-menu", target: state.target };
          }
          await new Promise(resolve => setTimeout(resolve, 50));
        } while (Date.now() < deadline);
        return { passed: false, scope: "exact-mounted-dock-menu", reason: "menu-not-observed" };
      }
  }, async function (args, { signal }) {
        const expiresAt = Date.now() + 4000;
        if (![args.appletId, args.dockInstanceId, args.appId].every(value => value.length > 0)) throw contractError("INVALID_COMMAND_INPUT", "Nonempty dock/app identities required");
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(args.requestId)) throw contractError("INVALID_COMMAND_INPUT", "Invalid owned menu identity");
        this.assertDockTarget(args);
        const desktopTarget = exact(await this.rpc("UiControllerRpc.resolveTarget", { surface: "desktop" }));
        const overlayTarget = exact(await this.rpc("UiControllerRpc.resolveTarget", { surface: "shell:system_overlay" }));
        if ((await this.readMenuOverlay(overlayTarget))?.activeComponent) throw contractError("CONTROL_NOT_ACTIONABLE", "A user popup is already active");
        if (signal.aborted) throw contractError("CANCELLED", "Dock menu cancelled");
        if (Date.now() >= expiresAt) throw contractError("COMMAND_TIMEOUT", "Dock menu preparation deadline elapsed");
        const { dock, app, icon } = this.assertDockTarget(args);
        const rect = icon.getBoundingClientRect();
        const dispatched = await dock.showDockContextMenu(rect.x + rect.width / 2, rect.y + rect.height / 2, app,
          { strict: true, requestId: args.requestId, desktopTarget, overlayTarget, expiresAt });
        if (dispatched?.success !== true) throw contractError("MENU_OPEN_FAILED", "Dock menu request rejected");
        return { requestId: args.requestId, appId: args.appId, overlayTarget, phase: "dispatched" };
      });

  assertDockTarget(args) {
    if (!this.element?.isConnected || this.config.appletId !== args.appletId) throw contractError("TARGET_NOT_FOUND", "Mounted dock not found");
    if (this.agentDockInstanceId !== args.dockInstanceId) throw contractError("STALE_TARGET", "Dock was remounted");
    const icons = [...this.element.querySelectorAll(".os-dock-icon")].filter(element => element.dataset.appId === args.appId);
    const apps = (this.allApps || []).filter(app => app.id === args.appId);
    if (!icons.length || !apps.length) throw contractError("TARGET_NOT_FOUND", "App is not rendered in this dock");
    if (icons.length !== 1 || apps.length !== 1) throw contractError("AMBIGUOUS_TARGET", "Duplicate dock app identity");
    return { dock: this, app: apps[0], icon: icons[0] };
  }

  async readMenuOverlay(target) {
    const response = await this.rpc("UiControllerRpc.executeSemantic", { target,
      operation: { kind: "command", id: "app.state.read", value: { id: "desktop.overlay.state" } }, timeout: 1000 });
    const step = response?.results?.[0];
    if (!response?.ok || !step?.ok) throw contractError(step?.code || "VERIFICATION_FAILED", "Menu host read failed");
    if (step.value?.after?.controllerInstanceId !== target.controllerInstanceId || step.value?.after?.generation !== target.generation) throw contractError("STALE_TARGET", "Menu host incarnation changed");
    return step.value.result?.value;
  }

  constructor(config = {}) {
    super(config);
    this.panelContext = config.panelContext || null;
    this.panel = config.panel || null;
    this.nested = Boolean(config.nested || this.panelContext);
    this.runningStates = {};
    this.compositorPollInterval = null;
    this.launchingAppIds = new Set();
    // The icon a click just launched or raised: no window preview for it until the pointer leaves it (previewHeld).
    this.previewHoldAppId = null;
    this.agentDockInstanceId = crypto.randomUUID();
    // Show only this workspace's windows (desktop-behavior.isolateWorkspaces, on by default).
    this.isolateWorkspaces = true;
    this.workspaceState = null;
    this.workspaceSequence = -1;
    this.compositorWindows = null;
  }

  async render() {
    const dock = this.el("nav", "os-dock");
    this.element = dock;
    this.pinnedApps = DEFAULT_PINNED;
    this.allApps = [];

    this.reconcileDockItems(dock);
    this.loadApps(dock);

    Promise.all([
      this.rpc("OSConfigurationRpc.getSettings", { name: "panel" }).catch(() => ({})),
      this.rpc("OSConfigurationRpc.getSettings", { name: "dock" }).catch(() => ({}))
    ]).then(([panelSettings, dockSettings]) => {
      const presetMode = panelSettings.presetMode === "custom" ? "custom" : (panelSettings.presetMode || document.documentElement.dataset.preset || "classic");
      const effectiveDock = getEffectiveDockSettings(dockSettings || {}, presetMode);
      const effectivePanel = getEffectivePanelSettings(panelSettings || {}, presetMode);
      this.panelSettings = panelSettings;
      this.applyMonitorChoice(dock, panelSettings);

      const position = effectiveDock.style === "floating"
        ? (effectiveDock.position || "bottom")
        : (this.panelContext?.position || effectivePanel.position || "top");

      dock.className = "os-dock";
      dock.classList.add(`dock-pos-${position}`);
      dock.dataset.orientation = ["left", "right"].includes(position) ? "vertical" : "horizontal";

      if (effectiveDock.style === "floating") {
        dock.classList.add("floating");
        dock.classList.add(`floating-${position}`);
      }
    }).catch(err => this.log.warn("Failed to get dock/panel settings in dock render", err));

    // Listen to changes in window states to render running indicator dots in-place
    this._onWindowStateChanged = (e) => {
      const windowStates = e.detail;
      this.log.info("Received local window states update:", windowStates);
      const runningAppsChanged = this.localWindowStatesChanged(windowStates);
      if (runningAppsChanged) {
        this.reconcileDockItems(dock);
      } else {
        this.updateIndicatorDots(dock);
      }
    };
    window.addEventListener("desktop-window-state-changed", this._onWindowStateChanged);

    this._onAppLaunching = (e) => {
      const { id } = e.detail;
      if (!id) return;
      this.log.info("App is launching:", id);
      this.launchingAppIds.add(id);

      const btn = dock.querySelector(`.os-dock-icon[data-app-id='${id}']`);
      if (btn) {
        btn.classList.add("is-launching");
      }

      // Safety timeout to clear launching indicator after 20 seconds
      setTimeout(() => this.stopLaunching(id), 20000);
    };
    window.addEventListener("desktop-app-launching", this._onAppLaunching);

    this._onLaunchApp = (e) => {
      const { id } = e.detail;
      if (id) {
        this.launchingAppIds.delete(id);
        const btn = dock.querySelector(`.os-dock-icon[data-app-id='${id}']`);
        if (btn) {
          btn.classList.remove("is-launching");
        }
      }
    };
    window.addEventListener("desktop-launch-app", this._onLaunchApp);

    this._onNativeAppLaunched = (e) => {
      const { app } = e.detail;
      if (!app?.id) return;
      this.log.info("Received native app launch notification:", app.id);
      const current = this.runningStates[app.id] || { running: true, active: true, instances: 0, native: true };
      Object.entries(this.runningStates).forEach(([id, state]) => {
        if (id !== app.id) state.active = false;
      });
      current.running = true;
      current.active = true;
      current.native = true;
      current.instances = Math.max(1, current.instances + 1);
      this.runningStates[app.id] = current;
      this.reconcileDockItems(dock);
    };
    window.addEventListener("desktop-native-app-launched", this._onNativeAppLaunched);

    const socket = this.appClient.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      this._onCompositorWindowStateChanged = (windows) => {
        this.reconcileCompositorWindowsFromData(dock, windows);
      };
      this._onDockSettingsUpdated = async (ids) => {
        this.pinnedApps = await this.resolvePinnedApps(this.allApps, ids);
        this.reconcileDockItems(dock);
      };
      this._onDesktopAppsChanged = async () => {
        await this.loadApps(dock);
      };
      this._onSocketSuperKey = (data) => {
        if (data.pressed) {
          dock.classList.add("show-numbers");
        } else {
          dock.classList.remove("show-numbers");
        }
      };

      this._onCompositorStateChanged = ({ state } = {}) => this.applyWorkspaceState(dock, state);
      this._onBehaviorChanged = (data) => {
        if (data?.name === "desktop-behavior" && data.settings) this.setIsolateWorkspaces(dock, data.settings.isolateWorkspaces !== false);
        if (data?.name === "panel" && data.settings) this.applyMonitorChoice(dock, this.panelSettings = data.settings);
      };
      socket.on("compositor-state-changed", this._onCompositorStateChanged);
      socket.on("SETTINGS_CHANGED", this._onBehaviorChanged);
      socket.on("desktop-window-state-changed", this._onCompositorWindowStateChanged);
      socket.on("desktop-dock-settings-updated", this._onDockSettingsUpdated);
      socket.on("desktopAppsChanged", this._onDesktopAppsChanged);
      socket.on("super-key-state-changed", this._onSocketSuperKey);
    }

    this._onStorage = async (e) => {
      if (e.key === OUTPUTS_KEY) this.applyMonitorChoice(dock, this.panelSettings);
      if (e.key === PIN_STORAGE_KEY) {
        let parsed = null;
        try {
          parsed = JSON.parse(e.newValue);
        } catch {}
        this.pinnedApps = await this.resolvePinnedApps(this.allApps, Array.isArray(parsed) ? parsed : null);
        this.reconcileDockItems(dock);
      }
    };
    window.addEventListener("storage", this._onStorage);

    setTimeout(() => {
      this.reconcileCompositorWindows(dock).catch(err => this.log.warn("Failed to reconcile compositor window state:", err));
    }, 100);
    this.loadWorkspaceBehavior(dock);

    this._onSuperKeyState = (e) => {
      if (e.detail.pressed) {
        dock.classList.add("show-numbers");
      } else {
        dock.classList.remove("show-numbers");
      }
    };
    window.addEventListener("desktop-super-key-state", this._onSuperKeyState);

    this._onLaunchDockIndex = (e) => {
      const index = e.detail.index;
      const apps = this.getDockApps();
      if (apps[index]) {
        this.handleLaunch(apps[index]);
      }
    };
    window.addEventListener("desktop-launch-dock-index", this._onLaunchDockIndex);

    return dock;
  }


  /**
   * Folds this process's own windows into the running states and reports whether the set of
   * running apps changed. Native (compositor) states are copied with their own window count:
   * adding to the shared object inflated it on every event, one more dot each time.
   */
  localWindowStatesChanged(windowStates = []) {
    const oldRunningIds = new Set(Object.keys(this.runningStates).filter(id => this.runningStates[id].running));
    const nativeStates = Object.fromEntries(Object.entries(this.runningStates)
      .filter(([, state]) => state.native)
      .map(([id, state]) => [id, { ...state, instances: state.windows?.length ?? state.instances }]));

    if (windowStates.some(w => w.active)) {
      Object.values(nativeStates).forEach(state => {
        state.active = false;
      });
    }
    this.runningStates = nativeStates;

    windowStates.forEach(w => {
      if (!this.runningStates[w.appId]) {
        this.runningStates[w.appId] = { running: true, active: false, instances: 0 };
      }
      this.runningStates[w.appId].instances += 1;
      if (w.active) {
        this.runningStates[w.appId].active = true;
      }
    });

    const newRunningIds = new Set(Object.keys(this.runningStates).filter(id => this.runningStates[id].running));
    return oldRunningIds.size !== newRunningIds.size || Array.from(oldRunningIds).some(id => !newRunningIds.has(id));
  }

  async loadApps(dock) {
    try {
      const apps = await this.rpc("DesktopAppRegistryRpc.listApps");
      if (!apps?.length) return;
      this.allApps = apps;
      this.pinnedApps = await this.resolvePinnedApps(apps);
      this.reconcileDockItems(dock);
    } catch (error) {
      this.allApps = DEFAULT_PINNED;
      this.log.warn("Application registry unavailable; retaining stable dock defaults.", error);
    }
  }

  // ComponentBase calls this automatically on every socket (re)connect --
  // see its own comment for the full rationale (this component, and later
  // Quick Settings, were the first two found to fetch state once at mount
  // with no way to recover after a user-session-server restart).
  async onReconnect() {
    if (this.element) {
      await this.loadWorkspaceBehavior(this.element);
      await this.reconcileCompositorWindows(this.element);
    }
  }

  /** The isolate setting and the compositor's current workspace, read at mount and after a reconnect. */
  async loadWorkspaceBehavior(dock) {
    const [behavior, state] = await Promise.all([
      this.rpc("OSConfigurationRpc.getSettings", { name: "desktop-behavior" }).catch(() => null),
      this.rpc("DesktopWindowRpc.getWorkspaceState").catch(() => null)
    ]);
    if (behavior && typeof behavior === "object") this.setIsolateWorkspaces(dock, behavior.isolateWorkspaces !== false);
    this.applyWorkspaceState(dock, state);
  }

  /** Only the windows of this dock's monitor, or all of them (panel settings, `monitors`). */
  applyMonitorChoice(dock, panelSettings) {
    const outputs = knownOutputs();
    const output = findOutput(outputs, shellSurfaceOutput());
    const only = output && outputs.length > 1 && monitorChoice(panelSettings, output).dockWindows === "monitor" ? output.name : null;
    if (only === (this.onlyOutput || null)) return;
    this.onlyOutput = only;
    this.refreshDockForWorkspace(dock);
  }

  setIsolateWorkspaces(dock, on) {
    if (this.isolateWorkspaces === Boolean(on)) return;
    this.isolateWorkspaces = Boolean(on);
    this.refreshDockForWorkspace(dock, { pins: true });
  }

  /**
   * The compositor's own state, from any switch (overview, shortcut, panel, a window raised on another
   * workspace, os-cfg or the Assistant). A state older than one already applied is ignored.
   */
  applyWorkspaceState(dock, state) {
    if (!Array.isArray(state?.targets)) return false;
    const sequence = Number(state.sequence);
    if (Number.isFinite(sequence)) {
      if (sequence < this.workspaceSequence) return false;
      this.workspaceSequence = sequence;
    }
    const before = currentWorkspaceNumber(this.workspaceState, shellSurfaceOutput());
    this.workspaceState = state;
    const switched = currentWorkspaceNumber(state, shellSurfaceOutput()) !== before;
    if (this.isolateWorkspaces) this.refreshDockForWorkspace(dock, { pins: switched, refetch: true });
    return true;
  }

  /**
   * Re-applies the windows already known for the workspace now shown (immediately), then reads the window list
   * again for windows moved between workspaces, and, when asked, this workspace's pinned apps.
   */
  refreshDockForWorkspace(dock, { pins = false, refetch = false } = {}) {
    if (!dock) return;
    if (this.compositorWindows) this.reconcileCompositorWindowsFromData(dock, this.compositorWindows);
    if (pins) {
      this.resolvePinnedApps(this.allApps || []).then(apps => {
        this.pinnedApps = apps;
        this.reconcileDockItems(dock);
      }).catch(err => this.log.warn("Failed to read this workspace's pinned apps:", err));
    }
    if (refetch) this.reconcileCompositorWindows(dock).catch(err => this.log.warn("Failed to refresh windows after a workspace switch:", err));
  }

  async reconcileCompositorWindows(dock) {
    try {
      const windows = await this.rpc("DesktopWindowRpc.listWindows");
      this.reconcileCompositorWindowsFromData(dock, windows);
    } catch (err) {
      this.log.warn("Failed to fetch windows in reconcileCompositorWindows:", err);
    }
  }

  reconcileCompositorWindowsFromData(dock, windows) {
    if (Array.isArray(windows)) this.compositorWindows = windows;
    const allNativeWindows = (windows || []).filter(win => win.launchMode === "native" && win.appId && !win.appId.startsWith("appmage-embed:"));
    // Only this workspace's windows count (dots, count, previews, click); the dock menu still lists all.
    // The same for a monitor whose dock shows its own windows only.
    const nativeWindows = allNativeWindows.filter(win => (!this.isolateWorkspaces || isOnCurrentWorkspace(win, this.workspaceState))
      && (!this.onlyOutput || !win.output || win.output === this.onlyOutput));
    this.appsWithWindowsElsewhere = new Set(allNativeWindows.filter(win => !nativeWindows.includes(win)).map(win => win.appId));
    const nativeAppIds = new Set(nativeWindows.map(win => win.appId));

    // Clear stale native states
    Object.entries(this.runningStates).forEach(([appId, state]) => {
      if (state.native && !nativeAppIds.has(appId)) {
        delete this.runningStates[appId];
      }
    });

    nativeWindows.forEach((win) => {
      this.launchingAppIds.delete(win.appId);
      const state = this.runningStates[win.appId] || { running: true, active: false, instances: 0, native: true, windows: [] };
      state.running = true;
      state.native = true;
      state.active = nativeWindows.some(item => item.appId === win.appId && item.active);
      state.instances = nativeWindows.filter(item => item.appId === win.appId).length;
      state.minimized = nativeWindows.filter(item => item.appId === win.appId).every(item => item.minimized);
      state.windows = nativeWindows
        .filter(item => item.appId === win.appId)
        .map(item => ({
          id: item.compositorId || item.id,
          appId: item.appId,
          nativeIncarnation: item.nativeIncarnation,
          nativeAppId: item.nativeAppId,
          sequence: item.sequence ?? null,
          active: item.active,
          minimized: item.minimized,
          maximized: item.maximized,
          title: item.title
        }));
      this.runningStates[win.appId] = state;

      if (!this.allApps.some(app => app.id === win.appId)) {
        this.allApps.push({
          id: win.appId,
          name: win.title || win.nativeAppId || "Application",
          label: win.title || win.nativeAppId || "Application",
          icon: win.icon || win.nativeAppId || "window",
          launchMode: "native"
        });
      }
    });

    this.reconcileDockItems(dock);
  }

  async resolvePinnedApps(apps, forcedIds = null) {
    // Per-workspace pins are read from the server: the local cache holds only one list.
    let stored = forcedIds || (this.isolateWorkspaces ? null : this.readPinnedIds());
    if (!stored) {
      try {
        stored = await this.rpc("DesktopWindowRpc.getPinnedAppIds");
      } catch (err) {
        this.log.warn("Failed to fetch pinned app IDs from server RPC:", err);
      }
    }
    const pinnedIds = (stored && stored.length > 0) ? stored : [
      ...DEFAULT_PINNED.map(d => d.id),
      ...apps.filter(a => a.pinned && !DEFAULT_PINNED.some(d => d.id === a.id)).map(a => a.id)
    ];
    return pinnedIds
      .map(id => {
        if (id === "foot") return null;
        const found = apps.find(app => app.id === id) || DEFAULT_PINNED.find(app => app.id === id);
        if (found) return found;
        return {
          id,
          name: id.split(".").pop() || "Application",
          label: id.split(".").pop() || "Application",
          icon: "window",
          launchMode: "native"
        };
      })
      .filter(Boolean);
  }

  readPinnedIds() {
    try {
      const raw = localStorage.getItem(PIN_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter(id => typeof id === "string") : null;
    } catch {
      return null;
    }
  }

  async savePinnedIds() {
    const ids = this.pinnedApps.map(app => app.id);
    if (!this.isolateWorkspaces) savePageCopy(PIN_STORAGE_KEY, ids);
    try {
      await this.rpc("DesktopWindowRpc.setPinnedAppIds", ids);
    } catch (err) {
      this.log.warn("Failed to save pinned app IDs to server via RPC:", err);
    }
  }

  getDockApps() {
    const appsToRender = [...this.pinnedApps];
    Object.keys(this.runningStates).forEach(appId => {
      if (this.runningStates[appId].running && !appsToRender.some(a => a.id === appId)) {
        const appInfo = this.allApps.find(a => a.id === appId);
        if (appInfo) {
          appsToRender.push(appInfo);
        }
      }
    });
    return appsToRender;
  }

  reconcileDockItems(dock) {
    const appsToRender = this.getDockApps();
    const elements = [];

    appsToRender.forEach((app, index) => {
      let btn = dock.querySelector(`.os-dock-icon[data-app-id='${app.id}']`);
      const isLaunching = this.launchingAppIds.has(app.id);

      if (btn) {
        // Update index badge and attributes in-place
        const badge = btn.querySelector(".dock-number-badge");
        if (badge) badge.textContent = index + 1;

        const rawLabel = app.name || app.label || app.title || app.id || "Application";
        const label = this.t(rawLabel);
        btn.title = label;
        btn.setAttribute("aria-label", label);
        btn.dataset.tooltip = label;
        btn.setAttribute("data-tooltip", label);
        btn.setAttribute("data-i18n-title", rawLabel);

        const iconIdentity = String(app.icon || app.id || "");
        if (btn.dataset.iconIdentity !== iconIdentity) {
          const oldIcon = btn.querySelector(".dock-icon-image");
          const newIcon = this.renderAppIcon(app, 26);
          if (oldIcon) oldIcon.outerHTML = newIcon;
          else btn.insertAdjacentHTML("afterbegin", newIcon);
          btn.dataset.iconIdentity = iconIdentity;
        }

        if (isLaunching) btn.classList.add("is-launching");
        else btn.classList.remove("is-launching");
      } else {
        // Create new button
        btn = this.button("os-dock-icon" + (isLaunching ? " is-launching" : ""), this.renderAppIcon(app, 26), () => {
          this.holdPreviewAfterClick(app.id);
          this.handleLaunch(app);
        });

        const badge = document.createElement("span");
        badge.className = "dock-number-badge";
        badge.textContent = index + 1;
        btn.appendChild(badge);

        const rawLabel = app.name || app.label || app.title || app.id || "Application";
        const label = this.t(rawLabel);
        btn.title = label;
        btn.setAttribute("aria-label", label);
        btn.dataset.tooltip = label;
        btn.setAttribute("data-tooltip", label);
        btn.setAttribute("data-i18n-title", rawLabel);
        btn.dataset.appId = app.id;
        btn.dataset.iconIdentity = String(app.icon || app.id || "");

        // Drag and Drop
        btn.setAttribute("draggable", "true");
        btn.addEventListener("dragstart", (e) => {
          e.dataTransfer.setData("text/plain", app.id);
          e.dataTransfer.setData("application/x-appmage-app", JSON.stringify({ id: app.id, name: app.name || app.label, icon: app.icon }));
          btn.classList.add("dragging");
        });
        btn.addEventListener("dragend", () => {
          btn.classList.remove("dragging");
          dock.querySelectorAll(".os-dock-icon").forEach(i => i.classList.remove("dragover"));
        });
        btn.addEventListener("dragover", (e) => {
          e.preventDefault();
          btn.classList.add("dragover");
        });
        btn.addEventListener("dragleave", () => {
          btn.classList.remove("dragover");
        });
        btn.addEventListener("drop", (e) => {
          e.preventDefault();
          btn.classList.remove("dragover");
          const draggedId = e.dataTransfer.getData("text/plain");
          if (draggedId !== app.id) {
            this.handleReorder(draggedId, app.id, dock);
          }
        });

        // Previews
        let hoverTimeout = null;
        btn.addEventListener("mouseenter", async () => {
          const state = this.runningStates[app.id];
          if (!state?.windows?.length || this.previewHeld(app.id)) return;
          if (await this.resumeHoverPreviews(btn, state.windows, app)) return;
          hoverTimeout = setTimeout(() => {
            // A click during the hover delay launched or raised the app: no card over its window.
            if (this.previewHeld(app.id)) return;
            this.showHoverPreviews(btn, state.windows, app);
          }, this._preview ? 60 : 350);
        });
        btn.addEventListener("mouseleave", () => {
          if (hoverTimeout) clearTimeout(hoverTimeout);
          this.releasePreviewHold(app.id);
          this.scheduleHidePreviews();
        });

        // Context Menu
        btn.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          e.stopPropagation();
          // The window preview would lie over the menu.
          clearTimeout(hoverTimeout);
          this.hideHoverPreviews();
          this.holdPreviewAfterClick(app.id);
          this.showDockContextMenu(e.clientX, e.clientY, app);
        });
      }

      elements.push(btn);
    });

    // Remove buttons no longer in layout
    Array.from(dock.children).forEach(child => {
      if (child.classList.contains("os-dock-icon") && !elements.includes(child)) {
        child.remove();
      }
    });

    // Arrange elements in-place to match correct order
    elements.forEach((el, index) => {
      if (dock.children[index] !== el) {
        dock.insertBefore(el, dock.children[index] || null);
      }
    });

    this.updateIndicatorDots(dock);
  }

  onLanguageChanged(language, dir) {
    if (this.element) {
      this.reconcileDockItems(this.element);
    }
  }

  handleReorder(draggedId, targetId, dock) {
    const appsToRender = this.getDockApps();
    const fromIndex = appsToRender.findIndex(a => a.id === draggedId);
    const toIndex = appsToRender.findIndex(a => a.id === targetId);

    if (fromIndex !== -1 && toIndex !== -1) {
      const [movedApp] = appsToRender.splice(fromIndex, 1);
      appsToRender.splice(toIndex, 0, movedApp);

      this.pinnedApps = appsToRender.map(a => {
        return this.allApps.find(item => item.id === a.id) || a;
      });
      this.savePinnedIds();
      this.reconcileDockItems(dock);
    }
  }

  /**
   * Window previews for a dock icon, like Windows and Ubuntu: a card in the shared system overlay with a
   * live compositor mirror of each window (OsWindowPreview). The card owns its picture, titles and actions; the dock
   * only opens it and reports whether the pointer is still on its icon, so the card stays while the pointer travels
   * from the icon onto it and follows when the pointer moves to another icon.
   */
  async showHoverPreviews(btn, windows, app) {
    const token = (this._previewToken = (this._previewToken || 0) + 1);
    const rect = btn.getBoundingClientRect();
    const edge = this.dockEdge();
    try {
      const opened = await this.rpc("DesktopWindowRpc.openTransientSurface", {
        component: "window_preview",
        lane: "passive",
        source: { appId: app.id, coordinateSpace: "output", surface: shellSurfaceId() },
        // Output-local logical pixels, the same space the mirrors use.
        anchor: this.previewAnchor(rect),
        placement: edge === "bottom" ? "top-start" : "bottom-start",
        behavior: { keyboard: "none", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: false },
        props: {
          appId: app.id, appName: app.name || app.id, icon: app.icon || app.id, edge, anchorHover: true,
          windows: windows.map(win => ({
            id: String(win.id), nativeIncarnation: win.nativeIncarnation, title: win.title || "",
            active: Boolean(win.active), minimized: Boolean(win.minimized), appId: win.appId || null,
            nativeAppId: win.nativeAppId || null,
            sequence: Number.isSafeInteger(win.sequence) ? win.sequence : null
          }))
        }
      });
      const preview = { appId: app.id, requestId: opened?.requestId, generation: opened?.generation, hover: true };
      if (!preview.requestId) return;
      if (token !== this._previewToken) {
        // The pointer left before the card opened.
        this.rpc("DesktopWindowRpc.closeTransientSurface", { requestId: preview.requestId, generation: preview.generation, reason: "pointer-left" }).catch(() => {});
        return;
      }
      this._preview = preview;
    } catch (error) {
      this.log.debug("Window preview unavailable", { error: error.message });
    }
  }

  /**
   * A click on an icon starts, raises or minimizes its app: its window preview stays shut until the pointer leaves the
   * icon once the launch is over, as in Windows and Ubuntu. Without this, the first launch of an app with compositor
   * windows (the Browser in its own process) opened a card over the window it had just opened: the
   * pointer still on the icon re-entered it as the window appeared, and the card's live mirror spilled below the panel.
   */
  holdPreviewAfterClick(appId) {
    this.previewHoldAppId = appId;
  }

  /** No preview for an app that is starting, or whose icon was clicked and not left since. */
  previewHeld(appId) {
    return this.previewHoldAppId === appId || this.launchingAppIds.has(appId);
  }

  /** The pointer left the icon: a leave while the app is still starting (the icon bounces) keeps the hold. */
  releasePreviewHold(appId) {
    if (this.previewHoldAppId === appId && !this.launchingAppIds.has(appId)) this.previewHoldAppId = null;
  }

  /** Pointer back on the icon of the app whose card is open: keep that card instead of opening a new one. */
  async resumeHoverPreviews(btn, windows, app) {
    if (this._preview?.appId !== app.id) return false;
    this._previewToken = (this._previewToken || 0) + 1;
    const result = await this.setPreviewAnchorHover(true);
    if (result?.stale) {
      this._preview = null;
      await this.showHoverPreviews(btn, windows, app);
    }
    return true;
  }

  dockEdge() {
    const edge = this.panelContext?.position || ["bottom", "top", "left", "right"].find(pos => document.querySelector(`.dock-pos-${pos}`));
    return ["bottom", "top", "left", "right"].includes(edge) ? edge : "bottom";
  }

  /**
   * This page's CSS pixels per logical pixel. On a fractionally scaled output WebKitGTK does not give every surface
   * the same CSS pixel (2026-12-16 at 125%: the panel is 1814 CSS px across a 1536 logical px output). A dock in a
   * panel spans the panel's edge, so this is its length over the output's (as PanelMenuBar's readCssPerLogical);
   * a standalone dock does not span its edge and keeps 1.
   */
  cssPerLogical() {
    if (!this.panelContext) return 1;
    return edgeSurfaceCssPerLogical({ edge: this.panelContext.position });
  }

  /** An icon's box on the output: from the dock's panel, or measured for a dock of its own. */
  previewAnchor(rect) {
    return this.panel?.anchorFor ? this.panel.anchorFor(rect)
      : cssRectToLogical(rect, { origin: this.surfaceOriginOnOutput(), cssPerLogical: this.cssPerLogical(), round: "nearest" });
  }

  /**
   * Where this layer surface's top-left sits on its output, in logical pixels. A layer surface fills the output
   * along the axes it spans and hugs the edge it is docked to otherwise.
   */
  surfaceOriginOnOutput() {
    return edgeSurfaceOrigin({ edge: this.dockEdge(), cssPerLogical: this.cssPerLogical() });
  }

  async setPreviewAnchorHover(hover) {
    const preview = this._preview;
    if (!preview || preview.hover === hover) return null;
    preview.hover = hover;
    return this.rpc("DesktopWindowRpc.updateTransientSurface", {
      requestId: preview.requestId, generation: preview.generation, patch: { props: { anchorHover: hover } }
    }).catch(() => null);
  }

  /** Pointer left the icon: cancel a card still opening; an open card closes unless the pointer reaches it. */
  scheduleHidePreviews() {
    this._previewToken = (this._previewToken || 0) + 1;
    this.setPreviewAnchorHover(false);
  }

  hideHoverPreviews() {
    this._previewToken = (this._previewToken || 0) + 1;
    const preview = this._preview;
    this._preview = null;
    if (preview) {
      this.rpc("DesktopWindowRpc.closeTransientSurface", { requestId: preview.requestId, generation: preview.generation, reason: "dock" }).catch(() => {});
    }
  }

  renderAppIcon(app, size = 24) {
    const icon = app.icon || "app";
    const src = `/assets/icons?name=${encodeURIComponent(icon)}`;
    return `<img class="dock-icon-image" src="${src}" alt="" style="width:${size}px;height:${size}px;object-fit:contain" data-img-fallback="icon">`;
  }

  showDockContextMenu(x, y, app, { strict = false, requestId = crypto.randomUUID(), desktopTarget, overlayTarget, expiresAt } = {}) {
    const isPinned = this.pinnedApps.some(a => a.id === app.id);
    // Pass raw clientX/Y — spawnNativeContextMenu in OsDesktopRoot handles
    // positioning the menu at the correct panel edge (top/bottom/left/right).
    return this.rpc("DesktopWindowRpc.requestContextMenu", {
      type: "dock", x, y, app, isPinned, requestId, surface: shellSurfaceId(),
      ...(this.panel?.anchorFor ? { anchor: this.panel.anchorFor({ x, y }) } : {}),
      ...(desktopTarget ? { desktopTarget, overlayTarget, expiresAt } : {}),
      sourcePanelId: this.panelContext?.panelId,
      sourceEdge: this.panelContext?.position,
      sourceThickness: this.panelContext?.thickness
    }).catch(error => {
      this.log.warn("Dock context menu request failed", error);
      if (strict) throw error;
      return { success: false, code: error.code || "MENU_OPEN_FAILED" };
    });
  }

  getDesktopRoot() {
    const layers = this.appClient.layoutEngine?.activeLayout?.layers;
    if (!layers) return null;

    for (const layer of Object.values(layers)) {
      const components = layer?.components;
      if (!components) continue;
      const collection = components instanceof Map ? Array.from(components.values()) : components;
      const match = collection.find(c => c.type === "OsDesktopRoot" || c.config?.type === "OsDesktopRoot");
      if (match?.instance) return match.instance;
    }
    return null;
  }

  updateIndicatorDots(dock) {
    const icons = dock.querySelectorAll(".os-dock-icon[data-app-id]");
    icons.forEach(icon => {
      const appId = icon.dataset.appId;
      const state = this.runningStates[appId];

      icon.querySelectorAll(".dock-dot, .dock-dots-container").forEach(d => d.remove());

      if (state && state.running) {
        icon.dataset.running = "true";
        if (state.active) {
          icon.classList.add("active-win");
        } else {
          icon.classList.remove("active-win");
        }

        if (state.minimized) {
          icon.classList.add("minimized-win");
        } else {
          icon.classList.remove("minimized-win");
        }

        const dotsContainer = document.createElement("div");
        dotsContainer.className = "dock-dots-container";
        for (let i = 0; i < Math.min(state.instances, 3); i++) {
          const dot = document.createElement("div");
          dot.className = "dock-dot";
          dotsContainer.appendChild(dot);
        }
        icon.appendChild(dotsContainer);
      } else {
        icon.dataset.running = "false";
        icon.classList.remove("active-win");
      }
    });
  }

  /** The start is over, or failed: the icon stops pulsing. */
  stopLaunching(appId) {
    if (!this.launchingAppIds.delete(appId)) return;
    [...(this.element?.querySelectorAll?.(".os-dock-icon") || [])].find((icon) => icon.dataset.appId === appId)?.classList.remove("is-launching");
  }

  async handleLaunch(app, forceNew = false) {
    this.hideHoverPreviews();
    try {
      const state = this.runningStates[app.id];
      if (state && state.running && !forceNew) {
        if (state.instances > 1 && state.windows && state.windows.length > 1) {
          const activeIndex = state.windows.findIndex(w => w.active);
          const nextIndex = (activeIndex + 1) % state.windows.length;
          const nextWin = state.windows[nextIndex];
          if (nextWin) {
            await this.performCompositorAction(nextWin, "activate");
          }
          return;
        }

        const rootComponent = this.getDesktopRoot();
        if (rootComponent) {
          const win = rootComponent.windows.find(w => w.appId === app.id);
          if (win) {
            if (win.minimized || !state.active) {
              rootComponent.focusWindow(win);
            } else {
              rootComponent.minimizeWindow(win);
            }
            return;
          }
        }
        if (state.native) {
          const compositorWindow = this.getPrimaryCompositorWindow(app.id);
          if (compositorWindow) {
            await this.performCompositorAction(compositorWindow, compositorWindow.minimized || !state.active ? "activate" : "minimize");
          }
          return;
        }
      }

      // GNOME: an app whose windows are all on other workspaces opens a new window here.
      const newHere = (this.isolateWorkspaces || this.onlyOutput) && !state?.running && Boolean(this.appsWithWindowsElsewhere?.has(app.id));
      if (newHere) forceNew = true;
      window.dispatchEvent(new CustomEvent("desktop-app-launching", { detail: { id: app.id } }));
      const result = await this.rpc("DesktopAppRegistryRpc.launchApp", { id: app.id, ...(newHere ? { startupIntent: "new" } : {}) });
      if (!result?.success) throw Object.assign(new Error("The start was refused"), { code: result?.code || "LAUNCH_FAILED" });
      if (result.mode === "component") {
        window.dispatchEvent(new CustomEvent("desktop-launch-app", {
          detail: {
            id: app.id,
            component: result.component,
            name: result.name,
            icon: result.icon,
            forceNew,
            windowInstanceId: result.windowInstanceId,
            url: result.url
          }
        }));
      } else if (result.success && result.mode === "native") {
        const current = this.runningStates[app.id] || { running: true, active: true, instances: 0, native: true };
        current.running = true;
        current.active = true;
        current.native = true;
        current.instances = Math.max(1, current.instances + 1);
        Object.entries(this.runningStates).forEach(([id, state]) => {
          if (id !== app.id) state.active = false;
        });
        this.runningStates[app.id] = current;
        this.reconcileDockItems(this.element);
      }
    } catch (err) {
      this.stopLaunching(app.id);
      await tellOpenFailed(this, appName(app, (text) => this.t(text)), err);
    }
  }

  destroy() {
    this.hideHoverPreviews();

    if (this._onWindowStateChanged) window.removeEventListener("desktop-window-state-changed", this._onWindowStateChanged);
    if (this._onAppLaunching) window.removeEventListener("desktop-app-launching", this._onAppLaunching);
    if (this._onLaunchApp) window.removeEventListener("desktop-launch-app", this._onLaunchApp);
    if (this._onNativeAppLaunched) window.removeEventListener("desktop-native-app-launched", this._onNativeAppLaunched);
    if (this._onStorage) window.removeEventListener("storage", this._onStorage);
    if (this._onSuperKeyState) window.removeEventListener("desktop-super-key-state", this._onSuperKeyState);
    if (this._onLaunchDockIndex) window.removeEventListener("desktop-launch-dock-index", this._onLaunchDockIndex);

    const socket = this.appClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      if (this._onCompositorWindowStateChanged) socket.off("desktop-window-state-changed", this._onCompositorWindowStateChanged);
      if (this._onDockSettingsUpdated) socket.off("desktop-dock-settings-updated", this._onDockSettingsUpdated);
      if (this._onDesktopAppsChanged) socket.off("desktopAppsChanged", this._onDesktopAppsChanged);
      if (this._onSocketSuperKey) socket.off("super-key-state-changed", this._onSocketSuperKey);
      if (this._onCompositorStateChanged) socket.off("compositor-state-changed", this._onCompositorStateChanged);
      if (this._onBehaviorChanged) socket.off("SETTINGS_CHANGED", this._onBehaviorChanged);
    }

    super.destroy();
  }


  getPrimaryCompositorWindow(appId) {
    const windows = this.runningStates[appId]?.windows || [];
    return windows.find(win => win.active) || windows[0] || null;
  }

  async performCompositorAction(target, action) {
    const id = target?.compositorId || target?.id;
    const nativeIncarnation = target?.nativeIncarnation;
    if (typeof id !== "string" || !id || typeof nativeIncarnation !== "string" || !nativeIncarnation || !["activate", "minimize"].includes(action)) {
      throw contractError("INVALID_COMMAND_INPUT", "Observed native window identity and supported action required");
    }
    const dockInstance = this.agentDockInstanceId;
    const assertDock = () => {
      if (!this.element?.isConnected) throw contractError("TARGET_NOT_READY", "Dock is no longer mounted");
      if (!dockInstance || this.agentDockInstanceId !== dockInstance) throw contractError("STALE_TARGET", "Dock was remounted");
    };
    const readWindow = async () => {
      assertDock();
      const windows = await this.rpc("DesktopWindowRpc.listWindows");
      assertDock();
      if (!Array.isArray(windows)) throw contractError("STATE_UNAVAILABLE", "Native window inventory unavailable");
      const matches = windows.filter(win => (win.compositorId || win.id) === id);
      if (matches.length > 1) throw contractError("AMBIGUOUS_TARGET", "Native window identity is ambiguous");
      if (!matches.length) throw contractError("TARGET_NOT_FOUND", "Observed native window is closed");
      if (matches[0].nativeIncarnation !== nativeIncarnation) throw contractError("STALE_TARGET", "Observed native window was replaced");
      return matches[0];
    };
    await readWindow();
    const result = await this.rpc("DesktopWindowRpc.performAction", { id, expectedIncarnation: nativeIncarnation, action });
    assertDock();
    if (result?.phase !== "dispatched") throw contractError("DISPATCH_NOT_CONFIRMED", "Native action dispatch was not confirmed");
    const deadline = Date.now() + 3000;
    do {
      const actual = await readWindow();
      if (action === "activate" ? actual.active === true && actual.minimized === false : actual.minimized === true) {
        return { verified: true, scope: "exact-native-window-post-state", id, nativeIncarnation, action };
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    } while (Date.now() < deadline);
    throw contractError("VERIFICATION_FAILED", "Native window action effect was not observed");
  }
}
