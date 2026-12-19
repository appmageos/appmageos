import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { wallpaperBackground } from "../../DesktopWallpaperBackground.js";
import { WallpaperCrossfade, screenSizedUrl } from "../../WallpaperCrossfade.js";
import { OsWindowManager, overlayBus, savePageCopy } from "@appmage/app-sdk/hosting";
import { installUiController } from "@appmage/app-sdk/hosting";
import { getEffectivePanelSettings, getEffectiveDockSettings } from "@appmage/app-sdk/presets";
import { placeEdgeMenu } from "@appmage/app-sdk/hosting";
import { assertMenuBuilderTarget } from "../../DesktopMenuTarget.js";
import { contractError } from "@appmage/app-sdk/component";
import { WindowResponsivenessBridge } from "./WindowResponsivenessBridge.js";
import { SessionEndPrompt } from "./SessionEndPrompt.js";
import { SitePermissionBridge } from "./SitePermissionBridge.js";
import { AppDownloadBridge } from "./AppDownloadBridge.js";
import { AppWindowOptionsBridge } from "./AppWindowOptionsBridge.js";

const DEFAULT_SHORTCUTS = {
  toggleLauncher: ["Meta", "Meta+A", "Meta+Space"],
  toggleQuickSettings: ["Meta+S"],
  closeOverlay: ["Escape"],
  lock: ["Meta+L"],
  closeWindow: ["Alt+F4"],
  minimizeWindow: ["Meta+M"],
  maximizeWindow: ["Meta+ArrowUp"],
  snapLeft: ["Meta+ArrowLeft"],
  snapRight: ["Meta+ArrowRight"],
  workspaceLeft: ["Ctrl+Alt+ArrowLeft"],
  workspaceRight: ["Ctrl+Alt+ArrowRight"],
  switchNext: ["Alt+Tab", "Meta+Tab"],
  switchPrevious: ["Alt+Shift+Tab", "Meta+Shift+Tab"]
};
const SHORTCUT_STORAGE_KEY = "appmage.desktop.shortcuts";
const PANEL_STORAGE_KEY = "appmage.panel.settings";
const DOCK_STORAGE_KEY = "appmage.dock.settings";
const DEFAULT_PANEL_SETTINGS = {
  position: "top",
  autoHide: false
};
const DEFAULT_DOCK_SETTINGS = {
  position: "top"
};

// Resident apps start hidden this long after the desktop is ready.
const PREWARM_DELAY_MS = 4000;

export class OsDesktopRoot extends DesktopComponentBase {
  constructor(appClient, config = {}) {
    super(appClient, config);
    window.__desktop_start_time = window.__desktop_start_time || Date.now();
    this.log.info(`Constructor called at ${Date.now()}, elapsed from page load: ${Date.now() - (window.performance?.timing?.navigationStart || Date.now())}ms`);
    installUiController(this.appClient);
    this.windows = [];
    this.activeWindow = null;
    this.nextWindowId = 1;
    this.lastPosition = { x: 100, y: 100 };
    this.shortcuts = this.loadShortcuts();
    this.panelSettings = this.loadPanelSettings();
    this.dockSettings = this.loadDockSettings();
    this.allApps = [];
    this.activePanelIds = new Set();
  }

  // ComponentBase calls this automatically on every socket (re)connect --
  // fires after a user-session-server restart. Previously wired as an ad-hoc
  // socket.on("connect", ...) here, but only covered session/wallpaper/
  // keyboard-shortcuts -- confirmed live 2026-08-19 that built-in web apps
  // failed to launch after a restart, traced to this.allApps (fetched once
  // at mount via DesktopAppRegistryRpc.listApps) never being refreshed, so
  // it stayed stale/empty. Panel and dock settings had the identical gap.
  // Added all three here alongside the pre-existing refreshes.
  async onReconnect() {
    this.log.info("Socket connected/reconnected — refreshing session and desktop state.");
    const existingToken = window.AIOS_OS_TOKEN || localStorage.getItem("appmage.osSessionToken");
    if (existingToken) {
      try {
        await this._refreshSessionToken();
      } catch (e) {
        this.log.warn("Could not refresh session on reconnect:", e);
      }
    }
    try {
      const wallpapers = await this.rpc("WallpaperRpc.getWallpapers");
      this.wallpapers = wallpapers;
      if (wallpapers?.desktop) this.setWallpaper?.(wallpapers.desktop);
    } catch (e) {
      this.log.warn("Failed to re-fetch wallpaper on reconnect:", e);
    }
    try {
      const kbSettings = await this.rpc("OSConfigurationRpc.getSettings", { name: "keyboard" });
      if (kbSettings?.desktopShortcuts) {
        this.shortcuts = kbSettings.desktopShortcuts;
        savePageCopy(SHORTCUT_STORAGE_KEY, this.shortcuts);
      }
    } catch (e) {
      this.log.warn("Failed to re-fetch keyboard settings on reconnect:", e);
    }
    try {
      const apps = await this.rpc("DesktopAppRegistryRpc.listApps");
      if (apps) this.allApps = apps;
    } catch (e) {
      this.log.warn("Failed to re-fetch apps list on reconnect:", e);
    }
    try {
      const panelSettings = await this.rpc("OSConfigurationRpc.getSettings", { name: "panel" });
      if (panelSettings) {
        savePageCopy(PANEL_STORAGE_KEY, panelSettings);
        this.panelSettings = this.loadPanelSettings();
        const root = document.querySelector(".os-desktop");
        if (root) this.syncPanelClasses(root);
      }
    } catch (e) {
      this.log.warn("Failed to re-fetch panel settings on reconnect:", e);
    }
    try {
      const dockSettings = await this.rpc("OSConfigurationRpc.getSettings", { name: "dock" });
      if (dockSettings) {
        savePageCopy(DOCK_STORAGE_KEY, dockSettings);
        this.dockSettings = this.loadDockSettings();
      }
    } catch (e) {
      this.log.warn("Failed to re-fetch dock settings on reconnect:", e);
    }
  }

  onLanguageChanged() {
    for (const win of this.windows) {
      if (win.element) {
        const titleEl = win.element.querySelector(".os-window-title");
        if (titleEl) {
          titleEl.innerHTML = `<i class="bi bi-${win.icon || 'app-indicator'}"></i> ${this.escapeHtml(this.t(win.title))}`;
        }
        const minBtn = win.element.querySelector(".win-minimize");
        if (minBtn) minBtn.title = this.t("Minimize");
        const maxBtn = win.element.querySelector(".win-maximize");
        if (maxBtn) maxBtn.title = this.t("Maximize");
        const closeBtn = win.element.querySelector(".win-close");
        if (closeBtn) closeBtn.title = this.t("Close");
      }
    }
  }

  applyNightLight(enabled) {
    // Night light is handled at the hardware display compositor level via wlsunset
  }

  async render() {
    const start = Date.now();
    this.log.info(`Starting render() at ${start}, elapsed from page load: ${start - (window.performance?.timing?.navigationStart || start)}ms`);
    this.applyStyles();
    this.log.info(`Styles applied in ${Date.now() - start}ms`);

    // Disable browser default right-click menu and selection globally
    document.addEventListener("contextmenu", (e) => e.preventDefault());

    // Load initial settings synchronously from cache to render instantly
    const tSettings = Date.now();
    this.panelSettings = this.loadPanelSettings();
    this.dockSettings = this.loadDockSettings();
    this.log.info(`Loaded cached settings in ${Date.now() - tSettings}ms`);

    // Fetch updated settings/apps asynchronously in the background
    const tRpc = Date.now();
    this.rpc("DesktopAppRegistryRpc.listApps").then(apps => {
      this.log.info(`Async apps list fetched in ${Date.now() - tRpc}ms`);
      if (apps) this.allApps = apps;
    }).catch(err => this.log.warn("Failed to load apps list in DesktopRoot:", err));

    this.rpc("OSConfigurationRpc.getSettings", { name: "panel" }).then(panelSettings => {
      this.log.info(`Async panel settings fetched in ${Date.now() - tRpc}ms`);
      if (panelSettings) {
        savePageCopy(PANEL_STORAGE_KEY, panelSettings);
        this.panelSettings = this.loadPanelSettings();
        const root = document.querySelector(".os-desktop");
        if (root) this.syncPanelClasses(root);
      }
    }).catch(err => this.log.warn("Failed to load initial panel settings in DesktopRoot:", err));

    this.rpc("OSConfigurationRpc.getSettings", { name: "dock" }).then(dockSettings => {
      this.log.info(`Async dock settings fetched in ${Date.now() - tRpc}ms`);
      if (dockSettings) {
        savePageCopy(DOCK_STORAGE_KEY, dockSettings);
        this.dockSettings = this.loadDockSettings();
      }
    }).catch(err => this.log.warn("Failed to load initial dock settings in DesktopRoot:", err));

    this.rpc("SystemRpc.getSystemControls").then(quickSettings => {
      this.log.info(`Async quicksettings fetched in ${Date.now() - tRpc}ms`);
      if (quickSettings) this.applyNightLight(quickSettings.nightLight);
    }).catch(err => this.log.warn("Failed to load initial quicksettings in DesktopRoot:", err));

    // Inject styles for floating task progress popups
    if (!document.getElementById("os-task-popup-styles")) {
      const style = document.createElement("style");
      style.id = "os-task-popup-styles";
      style.textContent = `
        .os-task-popup-container {
          position: absolute;
          left: 50%;
          top: 50%;
          transform: translate(-50%, -50%);
          width: 380px;
          background: rgba(15, 23, 42, 0.85);
          backdrop-filter: blur(20px);
          -webkit-backdrop-filter: blur(20px);
          border: 1px solid color-mix(in srgb, var(--os-text-primary) 10%, transparent);
          border-radius: var(--os-radius-md);
          padding: 20px;
          box-shadow: 0 20px 25px -5px color-mix(in srgb, var(--os-shadow-color) 50%, transparent), 0 10px 10px -5px color-mix(in srgb, var(--os-shadow-color) 40%, transparent);
          color: #f8fafc;
          z-index: 10005;
          display: flex;
          flex-direction: column;
          gap: 12px;
          transition: opacity var(--os-motion-duration-slow) var(--os-motion-easing-standard), transform var(--os-motion-duration-slow) var(--os-motion-easing-standard);
        }
        .os-task-popup-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
        }
        .os-task-popup-title {
          font-size: var(--os-text-base);
          font-weight: 600;
          color: #f1f5f9;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          max-width: 280px;
        }
        .os-task-popup-close-btn {
          background: transparent;
          border: 0;
          color: var(--os-text-muted);
          cursor: pointer;
          font-size: var(--os-button-size);
          display: flex;
          align-items: center;
          justify-content: center;
          padding: 4px;
          border-radius: var(--os-button-radius);
          transition: background var(--os-motion-duration-base), color var(--os-motion-duration-base);
        }
        .os-task-popup-close-btn:hover {
          background: color-mix(in srgb, var(--os-text-primary) 10%, transparent);
          color: #f1f5f9;
        }
        .os-task-popup-message {
          font-size: var(--os-text-xs);
          color: var(--os-text-muted);
          line-height: 1.4;
          word-break: break-word;
        }
        .os-task-popup-progress-container {
          display: flex;
          align-items: center;
          gap: 12px;
        }
        .os-task-popup-progress-bar {
          flex: 1;
          height: 8px;
          background: color-mix(in srgb, var(--os-text-primary) 10%, transparent);
          border-radius: var(--os-radius-xs);
          overflow: hidden;
        }
        .os-task-popup-progress-fill {
          height: 100%;
          background: linear-gradient(90deg, var(--os-accent), var(--os-accent));
          border-radius: var(--os-radius-xs);
          width: 0%;
          transition: width var(--os-motion-duration-slow) var(--os-motion-easing-standard);
        }
        .os-task-popup-progress-percent {
          font-size: var(--os-text-sm);
          font-weight: 600;
          color: var(--os-accent);
          min-width: 35px;
          text-align: end;
        }
        .os-task-popup-footer {
          display: flex;
          justify-content: space-between;
          align-items: center;
          margin-top: 4px;
          border-top: 1px solid color-mix(in srgb, var(--os-text-primary) 8%, transparent);
          padding-top: 8px;
          font-size: var(--os-text-2xs);
          color: var(--os-text-secondary);
        }
        .os-task-popup-pref {
          display: flex;
          align-items: center;
          gap: 6px;
          cursor: pointer;
          user-select: none;
        }
        .os-task-popup-pref input {
          cursor: pointer;
        }
      `;
      document.head.appendChild(style);
    }

    const root = this.el("section", "os-desktop");
    const overlayOnly = new URLSearchParams(window.location.search).get("overlay");
    if (overlayOnly) {
      this.log.info(`Overlay-only mode detected: ${overlayOnly}`);
      document.documentElement.style.backgroundColor = "transparent";
      document.body.style.backgroundColor = "transparent";
      document.body.classList.add("overlay-only");
      document.documentElement.classList.add("overlay-only");
      root.classList.add("overlay-only");
      root.innerHTML = `<div id="os-overlays"></div>`;
      this.syncPanelClasses(root);

      // Register storage and socket listeners for overlay WebViews
      window.addEventListener("storage", (e) => {
        if (e.key === PANEL_STORAGE_KEY) {
          this.panelSettings = this.loadPanelSettings();
          this.syncPanelClasses(root);
        }
      });
      const socket = this.appClient.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
      if (socket) {
        socket.on("SETTINGS_CHANGED", (data) => {
          if (data.name === "panel") {
            savePageCopy(PANEL_STORAGE_KEY, data.settings);
            this.panelSettings = this.loadPanelSettings();
            this.syncPanelClasses(root);
          }
        });
      }

      const tOverlay = Date.now();
      await this.showOverlayOnly(root, overlayOnly);
      this.log.info(`showOverlayOnly completed in ${Date.now() - tOverlay}ms`);
      this.log.info(`Render (Overlay Mode) completed in ${Date.now() - start}ms`);
      return root;
    }

    root.innerHTML = `
      <div class="os-wallpaper-container">
        <div class="os-wallpaper-image"></div>
        <div class="os-wallpaper-overlay"></div>
      </div>
      <div id="os-desktop-canvas-host"></div>
      <div id="os-window-area" class="os-window-area"></div>
      <div id="os-overlays" class="os-overlays-container"></div>
    `;

    this.syncPanelClasses(root);

    const canvasHost = root.querySelector("#os-desktop-canvas-host");
    this.desktopCanvas = await this.createManagedComponent("OsDesktopCanvas", canvasHost, {
      name: "desktop-canvas",
      type: "OsDesktopCanvas",
      module: new URL("./OsDesktopCanvas.js", import.meta.url).href
    }, false);

    // Defer native window creation slightly to let WebKit inject script message handlers completely
    setTimeout(() => {
      this.initializeNativeShellSurfaces();
    }, 100);

    // Global click listener to close menus and active window clicks
    root.addEventListener("click", (e) => {
      // Close active shell overlays when clicking outside panel, dock, or overlays
      if (!e.target.closest(".os-panel") && !e.target.closest(".os-dock") && !e.target.closest("#os-overlays")) {
        this.closeOverlay();
      }
    });

    // Right-Click Context Menu Handler on Desktop Background
    root.addEventListener("contextmenu", (e) => {
      if (e.target.closest(".os-window")) {
        return; // Only trigger on background
      }
      e.preventDefault();
      this.showDesktopContextMenu(e.clientX, e.clientY);
    });

     // Track modifier state for shell visuals only. Global shortcut execution
     // belongs exclusively to Wayfire -> DesktopShortcutService; executing the
     // same binding here causes focus-dependent duplicate toggles.
     document.addEventListener("keydown", (e) => {
       if (e.key === "Meta" || e.key === "OS") {
         this.rpc("DesktopWindowRpc.setSuperKeyState", { pressed: true }).catch(() => {});
         window.dispatchEvent(new CustomEvent("desktop-super-key-state", { detail: { pressed: true } }));
       }
     });
     document.addEventListener("keyup", (e) => {
       if (e.key === "Meta" || e.key === "OS") {
         this.rpc("DesktopWindowRpc.setSuperKeyState", { pressed: false }).catch(() => {});
         window.dispatchEvent(new CustomEvent("desktop-super-key-state", { detail: { pressed: false } }));
       }
     });
     window.addEventListener("blur", () => {
       this.rpc("DesktopWindowRpc.setSuperKeyState", { pressed: false }).catch(() => {});
       window.dispatchEvent(new CustomEvent("desktop-super-key-state", { detail: { pressed: false } }));
     });

    window.addEventListener("storage", (e) => {
      if (e.key === PANEL_STORAGE_KEY) {
        this.panelSettings = this.loadPanelSettings();
        this.syncPanelClasses(document.querySelector(".os-desktop"));
        this.recreatePanel();
        this.windows.forEach(win => this.keepWindowInWorkArea(win));
      }
      if (e.key === DOCK_STORAGE_KEY) {
        this.dockSettings = this.loadDockSettings();
        this.applyDockSettings();
      }
    });
    overlayBus().onMenuAction((data) => {
      this.handleContextMenuAction(data).catch(error => this.log.warn("Context menu action failed", { code: error.code || "CONTROL_FAILED" }));
    });

    window.addEventListener("desktop-toggle-overlay", async (e) => {
      e.preventDefault();
      await this.toggleOverlay(e.detail?.type);
    });
    window.addEventListener("desktop-close-overlays", () => this.closeOverlay());
    window.addEventListener("desktop-request-dock-context-menu", event => {
      const { x, y, app, isPinned } = event.detail || {};
      if (app?.id) this.showDockContextMenu(x, y, app, isPinned);
    });
    window.addEventListener("desktop-shortcuts-updated", () => {
      this.shortcuts = this.loadShortcuts();
    });
    window.addEventListener("desktop-panel-settings-updated", () => {
      this.panelSettings = this.loadPanelSettings();
      this.syncPanelClasses(document.querySelector(".os-desktop"));
      this.applyPanelSettings();
      this.windows.forEach(win => this.keepWindowInWorkArea(win));
    });
    window.addEventListener("desktop-dock-settings-updated", () => {
      this.dockSettings = this.loadDockSettings();
      this.applyDockSettings();
    });

    // Listen to local application launches
    window.addEventListener("desktop-launch-app", async (e) => {
      const { id, component, name, icon, forceNew, windowInstanceId, url, width, height, visible, webApp, externalApp, trust, iconPath, scope, appOptions, scene } = e.detail;
      // An installed app opens on its own origin with an app session of its own.
      if (externalApp) {
        this.openExternalApp(id, windowInstanceId, width, height, iconPath, scope, appOptions, visible, scene);
        return;
      }
      // A resident app's warm start creates its window hidden (visible: false).
      this.openApp(id, name, component, icon, forceNew, windowInstanceId, url, width, height, visible, Boolean(webApp), trust, iconPath, scope, appOptions);
    });

    // An app window's page left the app's scope (its website, docs, another site): the shell
    // asks the desktop to open it with the person's default browser (shell/src/web_app.rs).
    window.addEventListener("appmage-open-url", (e) => {
      const url = String(e.detail?.url || "");
      if (!url) return;
      this.rpc("DesktopAppRegistryRpc.openUrl", { url }).catch((error) => this.log.warn(`Could not open ${url}:`, error));
    });
    // Camera, location, notifications, ... for the pages in app windows (shell/src/site_permissions.rs).
    this._sitePermissions?.stop();
    this._sitePermissions = new SitePermissionBridge({ rpc: (method, params) => this.rpc(method, params) }).start();
    // Downloads from app windows (shell/src/web_app.rs).
    this._appDownloads?.stop();
    this._appDownloads = new AppDownloadBridge({ rpc: (method, params) => this.rpc(method, params), t: (key, vars) => this.t(key, vars) }).start();
    this._offDownloadConnectivity?.();
    this._offDownloadConnectivity = this.onConnectivity(connectivity => this._appDownloads.setOffline(this.isOffline(connectivity)));

    const socket = this.appClient.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    this.log.info("Socket status:", socket ? "Connected" : "Disconnected");
    if (socket) {
      this._appDownloads.attach(socket);
      // Busy work at logout/restart/shutdown is asked about here (one surface claims it).
      this.sessionEndPrompt ||= new SessionEndPrompt({ rpc: this.rpc.bind(this), t: this.t.bind(this), showDialog: this.showDialog.bind(this), log: this.log });
      this.sessionEndPrompt.attach(socket);
      socket.on("desktop-launch-app", (data) => {
        this.log.info("Received desktop-launch-app via socket:", data);
        window.dispatchEvent(new CustomEvent("desktop-launch-app", { detail: data }));
      });
      // A hidden resident window let go (over budget, turned off, memory pressure).
      socket.on("app:resident-evict", async ({ windowInstanceId } = {}) => {
        if (!windowInstanceId) return;
        const { OsWindowManager } = await import("@appmage/app-sdk/hosting");
        OsWindowManager.destroyWindow(windowInstanceId);
      });
      // Once the desktop is up, the apps kept ready start hidden, so the first open is
      // instant. Delayed so it never competes with the login itself.
      clearTimeout(this._prewarmTimer);
      this._prewarmTimer = setTimeout(() => {
        this.rpc("DesktopAppRegistryRpc.prewarmResidentApps", {})
          .then((r) => this.log.info("Resident apps prewarmed", r))
          .catch((error) => this.log.warn("Prewarming resident apps failed", { error: error?.message }));
      }, PREWARM_DELAY_MS);
      // Frozen windows. Settings go to the native shell, its reports to the server,
      // the Assistant's Wait / Reload back to the shell.
      // Web apps' tray icon, close/minimize to the tray, start at login (AppWindowOptionsBridge).
      this._appWindowOptions?.stop();
      this._appWindowOptions = new AppWindowOptionsBridge({ rpc: (method, params) => this.rpc(method, params), socket }).start();
      this._responsiveness?.stop();
      this._responsiveness = new WindowResponsivenessBridge({ rpc: (method, params) => this.rpc(method, params), socket });
      this._responsiveness.start().catch((error) => this.log.warn("Window responsiveness bridge did not start", { error: error?.message }));
      socket.on("desktop-peek-state", (data) => {
        const container = document.getElementById("os-window-area");
        if (container) {
          if (data?.active) {
            container.classList.add("desktop-peeking");
          } else {
            container.classList.remove("desktop-peeking");
          }
        }
      });
      socket.on("desktop-context-menu-request", data => {
        if (!data?.type) return;
        try { assertMenuBuilderTarget(data, window.__appmageUiController); }
        catch (error) { this.log.warn("Rejected stale context-menu builder", { code: error.code }); return; }
        if (data.type === "dock" && data.app) this.showDockContextMenu(data.x, data.y, data.app, data.isPinned, data);
        else if (data.type === "panel") this.showPanelContextMenu(data.x, data.y, data);
        else if (data.type === "workspaces_switcher") this.showWorkspacesSwitcherContextMenu(data.x, data.y, data);
        else if (data.type === "window") this.showRequestedWindowContextMenu(data);
        else if (Array.isArray(data.items)) this.spawnNativeContextMenu(data.x, data.y, data.type, data.items, data.appId || "", data);
      });
      socket.on("desktop-context-menu-click", (data) => {
        this.log.info("Received context menu click event over socket:", data);
        this.handleContextMenuAction(data).catch(error => this.log.warn("Context menu action failed", { code: error.code || "CONTROL_FAILED" }));
      });
      socket.on("trigger-desktop-shortcut", (data) => {
        this.log.info("Received trigger-desktop-shortcut event over socket:", data);
        if (data.action === "workspace_left") {
          this.rpc("DesktopWindowRpc.switchWorkspace", { index: 1 })
            .then(() => window.dispatchEvent(new CustomEvent("workspace-changed", { detail: 1 })))
            .catch(err => this.log.warn("Workspace left switch failed:", err));
        } else if (data.action === "workspace_right") {
          this.rpc("DesktopWindowRpc.switchWorkspace", { index: 2 })
            .then(() => window.dispatchEvent(new CustomEvent("workspace-changed", { detail: 2 })))
            .catch(err => this.log.warn("Workspace right switch failed:", err));
        } else if (data.action === "window_menu") {
          this.showActiveWindowContextMenu();
        } else if (data.action.startsWith("dock_")) {
          const index = parseInt(data.action.split("_")[1]) - 1;
          window.dispatchEvent(new CustomEvent("desktop-launch-dock-index", { detail: { index } }));
        } else if (data.action === "media_play_pause") {
          const bus = new BroadcastChannel("appmage_media_bus");
          bus.postMessage({ type: "cmd:toggle" });
          bus.close();
        } else if (data.action === "media_next") {
          const bus = new BroadcastChannel("appmage_media_bus");
          bus.postMessage({ type: "cmd:next" });
          bus.close();
        } else if (data.action === "media_prev") {
          const bus = new BroadcastChannel("appmage_media_bus");
          bus.postMessage({ type: "cmd:prev" });
          bus.close();
        } else if (data.action === "media_seek_forward") {
          const bus = new BroadcastChannel("appmage_media_bus");
          bus.postMessage({ type: "cmd:seek_by", delta: 10 });
          bus.close();
        } else if (data.action === "media_seek_backward") {
          const bus = new BroadcastChannel("appmage_media_bus");
          bus.postMessage({ type: "cmd:seek_by", delta: -10 });
          bus.close();
        } else if (data.action === "volume_up" || data.action === "volume_down" || data.action === "volume_mute") {
          window.dispatchEvent(new CustomEvent("appmage:volume-shortcut-triggered", { detail: { action: data.action } }));
        } else {
          this.executeDesktopAction(data.action);
        }
      });
      socket.on("SETTINGS_CHANGED", (data) => {
        if (data.name === "keyboard" && data.settings?.desktopShortcuts) {
          this.log.info("Keyboard settings updated via socket:", data.settings);
          this.shortcuts = data.settings.desktopShortcuts;
          savePageCopy(SHORTCUT_STORAGE_KEY, this.shortcuts);
        } else if (data.name === "panel") {
           this.log.info("Panel settings updated via socket:", data.settings);
           savePageCopy(PANEL_STORAGE_KEY, data.settings);
           this.panelSettings = this.loadPanelSettings();
           this.syncPanelClasses(document.querySelector(".os-desktop"));
           this.recreatePanel();
           this.windows.forEach(win => this.keepWindowInWorkArea(win));
           window.dispatchEvent(new CustomEvent("desktop-panel-settings-updated"));
        } else if (data.name === "dock") {
          this.log.info("Dock settings updated via socket:", data.settings);
          savePageCopy(DOCK_STORAGE_KEY, data.settings);
          this.dockSettings = this.loadDockSettings();
          this.recreateDock();
          window.dispatchEvent(new CustomEvent("desktop-dock-settings-updated"));
        } else if (data.name === "appearance") {
          this.log.info("Appearance settings updated via socket, reloading panel/dock to check preset changes.");
          // Since AppearanceManager applies the theme immediately, the dataset is already updated.
          // We just need to reload and recreate the panel.
          this.panelSettings = this.loadPanelSettings();
          this.dockSettings = this.loadDockSettings();
          this.syncPanelClasses(document.querySelector(".os-desktop"));
          this.recreatePanel();
          this.recreateDock();
          window.dispatchEvent(new CustomEvent("desktop-panel-settings-updated"));
          window.dispatchEvent(new CustomEvent("desktop-dock-settings-updated"));
        } else if (data.name === "quicksettings" && data.settings) {
          this.log.info("Quicksettings updated via socket:", data.settings);
          this.applyNightLight(data.settings.nightLight);
        }
      });

      socket.on("system-controls-changed", (data) => {
        if (data && data.type === "nightLight") {
          this.applyNightLight(data.value);
        }
      });
    }

    // Was a local closure over `root`/`wallpaperImage` here, callable only
    // from within this render() scope. Promoted to a bound instance method
    // (this.setWallpaper) so onReconnect() can call it too -- it re-queries
    // the wallpaper element fresh each call rather than relying on a
    // captured reference, which is fine since this is a singleton element.
    this.setWallpaper = (bg) => {
      // render() awaits the initial wallpaper RPC and applies it here
      // BEFORE returning `root` to whatever mounts it -- `root` is still
      // a detached subtree at that point, so document.querySelector()
      // (which only searches the live document) silently finds nothing
      // and this whole call no-ops. Confirmed live 2026-08-20: the
      // initial apply always ran with correct data (a debug flag set
      // right before this call proved it), yet the desktop rendered
      // pure black -- setWallpaper's own element lookup was the thing
      // failing, not the data or the CSS. Falling back to root.querySelector
      // covers that pre-mount case; the live-document lookup still runs
      // first since it's correct (and slightly cheaper) for every later
      // call this same closure handles (socket events, reconnect, manual
      // background changes), which all happen after mount.
      const findLayer = () => document.querySelector(".os-wallpaper-image") || root.querySelector(".os-wallpaper-image");
      if (!bg || !findLayer()) return;
      this.log.info("Applying wallpaper background:", bg);
      // Themes spec §4.1: a theme picture at the screen's size, decoded before it shows, faded in.
      const screen = { width: window.innerWidth || 1920, height: window.innerHeight || 1080, dpr: window.devicePixelRatio || 1 };
      const sized = typeof bg === "string" ? screenSizedUrl(bg, screen) : bg;
      const backgroundStyle = wallpaperBackground(sized, this.wallpapers?.desktopConfig?.layout || "cover");
      if (backgroundStyle && backgroundStyle === this._wallpaperShown) return;
      this._wallpaperShown = backgroundStyle;
      // The icon labels' treatment follows the picture's measured tone (CSS below, data-wallpaper-tone).
      this.wallpaperFade ||= new WallpaperCrossfade({
        base: findLayer,
        onTone: (tone) => {
          const desktop = document.querySelector(".os-desktop") || root;
          if (desktop?.dataset) desktop.dataset.wallpaperTone = tone;
        },
      });
      this.wallpaperFade.show(backgroundStyle).catch((error) => this.log.warn("Showing the wallpaper failed:", error));
      // Follow theme's next picture, fetched ahead so the next change reads from the cache.
      const next = this.wallpapers?.desktopFollow?.next;
      if (next) this.wallpaperFade.prefetch(screenSizedUrl(next, screen));
    };

    if (socket) {
      socket.on("reload-desktop", () => {
        this.log.info("Reload desktop event received");
        window.location.reload();
      });
      socket.on("reload-page", () => {
        this.log.info("Reload all pages event received");
        window.location.reload();
      });
      socket.on("desktop-wallpaper-changed", (data) => {
        this.log.info("Wallpaper changed event received:", data.url);
        if (data.wallpapers) {
          this.wallpapers = data.wallpapers;
        }
        this.setWallpaper(data.url);
      });
      // Transient-surface events are handled exclusively by OsSystemOverlay.
      // "notification-received" toasts are handled exclusively by OsSystemOverlay too —
      // this window (desktop.rs) sits at Layer::Background, below every real app window,
      // so a toast rendered here can never appear above a focused app regardless of its
      // own CSS z-index. OsSystemOverlay's window is a proper Layer::Overlay surface.
    }

    // Capture framework-compliant ThemeSelector events and sync them system-wide over RPC
    window.addEventListener("themeChanged", async (e) => {
      const theme = e.detail?.theme;
      if (theme === "dark" || theme === "light") {
        try {
          await this.rpc("ThemeRpc.setThemeMode", { themeValue: theme });
        } catch (err) {
          this.log.error("Failed to sync system-wide theme over RPC:", err);
        }
      }
    });

    window.addEventListener("appearanceChanged", (e) => {
      const panelSettings = this.loadPanelSettings();
      if (!panelSettings.presetMode || panelSettings.presetMode === "") {
        this.panelSettings = panelSettings;
        this.dockSettings = this.loadDockSettings();
        this.recreatePanel();
        OsWindowManager.destroyWindow("dock");
      }
    });

    try {
      this.log.info("Fetching initial wallpapers via RPC...");
      const wallpapers = await this.rpc("WallpaperRpc.getWallpapers");
      this.log.info("Initial wallpapers received:", wallpapers);
      this.wallpapers = wallpapers;
      if (wallpapers && wallpapers.desktop) {
        this.setWallpaper(wallpapers.desktop);
      }
    } catch (e) {
      this.log.warn("Failed to fetch initial desktop wallpaper:", e);
    }

    try {
      this.log.info("Fetching initial keyboard shortcuts via RPC...");
      const keyboardSettings = await this.rpc("OSConfigurationRpc.getSettings", { name: "keyboard" });
      if (keyboardSettings && keyboardSettings.desktopShortcuts) {
        this.shortcuts = keyboardSettings.desktopShortcuts;
        savePageCopy(SHORTCUT_STORAGE_KEY, this.shortcuts);
      }
    } catch (err) {
      this.log.warn("Failed to load initial keyboard settings via RPC:", err);
    }

    return root;
  }

  initializeNativeShellSurfaces() {
    this.activePanelIds = new Set();
    // 1. Create Standalone Panel Windows
    this.panelSettings.panels.forEach(panel => {
      const panelPosition = panel.position || "top";
      const height = panel.height !== undefined ? panel.height : 48;
      const panelZone = panel.autoHide ? 0 : height;
      const windowId = `panel_${panel.id}`;
      OsWindowManager.createWindow({
        id: windowId,
        title: `AppMageOS Panel (${panel.id})`,
        layer: "top",
        anchors: panelPosition === "left" || panelPosition === "right"
          ? `${panelPosition},top,bottom`
          : `${panelPosition},left,right`,
        width: panelPosition === "left" || panelPosition === "right" ? height : undefined,
        height: panelPosition === "top" || panelPosition === "bottom" ? height : undefined,
        exclusiveZone: panelZone,
        margins: { top: 0, bottom: 0, left: 0, right: 0 },
        backgroundColor: "rgba(0, 0, 0, 0)",
        visible: true,
        url: `http://localhost:7070/desktop?overlay=panel&panelId=${panel.id}`
      });
      this.activePanelIds.add(panel.id);
    });
    this._panelGeometrySignature = this.panelGeometrySignature();

    // 2. Pre-create the consolidated System Overlay window
    OsWindowManager.createWindow({
      id: "system_overlay",
      title: "AppMageOS System Overlay",
      layer: "overlay",
      anchors: "top,bottom,left,right",
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
      opacity: 1.0,
      backgroundColor: "rgba(0, 0, 0, 0)", // fully transparent background
      visible: false,
      url: "http://localhost:7070/desktop?overlay=system_overlay"
    });

    this.applyPanelSettings();
    OsWindowManager.destroyWindow("dock");
  }

  loadShortcuts() {
    try {
      const saved = JSON.parse(localStorage.getItem(SHORTCUT_STORAGE_KEY) || "{}");
      return { ...DEFAULT_SHORTCUTS, ...saved };
    } catch {
      return { ...DEFAULT_SHORTCUTS };
    }
  }

  saveShortcuts(nextShortcuts) {
    this.shortcuts = { ...DEFAULT_SHORTCUTS, ...nextShortcuts };
    savePageCopy(SHORTCUT_STORAGE_KEY, this.shortcuts);
  }

  loadPanelSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(PANEL_STORAGE_KEY) || "{}");
      const presetMode = saved.presetMode === "custom" ? "custom" : (saved.presetMode || document.documentElement.dataset.preset || "classic");
      return getEffectivePanelSettings({ ...DEFAULT_PANEL_SETTINGS, ...saved }, presetMode);
    } catch {
      return getEffectivePanelSettings({ ...DEFAULT_PANEL_SETTINGS }, document.documentElement.dataset.preset || "classic");
    }
  }

  loadDockSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(DOCK_STORAGE_KEY) || "{}");
      const presetMode = saved.presetMode === "custom" ? "custom" : (saved.presetMode || document.documentElement.dataset.preset || "classic");
      return getEffectiveDockSettings({ ...DEFAULT_DOCK_SETTINGS, ...saved }, presetMode);
    } catch {
      return getEffectiveDockSettings({ ...DEFAULT_DOCK_SETTINGS }, document.documentElement.dataset.preset || "classic");
    }
  }

  applyPanelSettings() {
    this.panelSettings.panels.forEach(panel => {
      const position = ["top", "bottom", "left", "right"].includes(panel.position)
        ? panel.position
        : "top";
      const height = panel.height !== undefined ? panel.height : 48;
      const zone = panel.autoHide ? 0 : height;
      const isVertical = position === "left" || position === "right";

      OsWindowManager.configureWindow(`panel_${panel.id}`, {
        anchors: isVertical
          ? `${position},top,bottom`
          : `${position},left,right`,
        width: isVertical ? height : -1,
        height: isVertical ? -1 : height,
        margins: { top: 0, bottom: 0, left: 0, right: 0 },
        exclusiveZone: zone
      });

    });
  }

  panelGeometrySignature() {
    return JSON.stringify((this.panelSettings.panels || []).map(panel => ({
      id: panel.id,
      position: panel.position || "top",
      height: panel.height ?? 48,
      autoHide: Boolean(panel.autoHide),
      visualStyle: panel.visualStyle || "bar"
    })));
  }

  applyDockSettings(cycleVisibility = true) {
    OsWindowManager.destroyWindow("dock");
  }

  recreateDock() {
    if (this._recreateDockTimeout) {
      clearTimeout(this._recreateDockTimeout);
    }
    this._recreateDockTimeout = setTimeout(() => OsWindowManager.destroyWindow("dock"), 50);
  }

  recreatePanel() {
    const nextSignature = this.panelGeometrySignature();
    if (nextSignature === this._panelGeometrySignature) return;
    if (this._recreatePanelTimeout) {
      clearTimeout(this._recreatePanelTimeout);
    }
    this._recreatePanelTimeout = setTimeout(() => {
      // Always destroy all current panel windows first to prevent orphan/ghost panel windows
      // when panel anchors, heights, or positions change.
      this.activePanelIds.forEach(id => {
        OsWindowManager.destroyWindow(`panel_${id}`);
      });
      this.activePanelIds.clear();

      // Create all panels fresh
      this.panelSettings.panels.forEach(panel => {
        const windowId = `panel_${panel.id}`;
        const panelPosition = panel.position || "top";
        const height = panel.height !== undefined ? panel.height : 48;
        const panelZone = panel.autoHide ? 0 : height;

        OsWindowManager.createWindow({
          id: windowId,
          title: `AppMageOS Panel (${panel.id})`,
          layer: "top",
          anchors: panelPosition === "left" || panelPosition === "right"
            ? `${panelPosition},top,bottom`
            : `${panelPosition},left,right`,
          width: panelPosition === "left" || panelPosition === "right" ? height : undefined,
          height: panelPosition === "top" || panelPosition === "bottom" ? height : undefined,
          exclusiveZone: panelZone,
          margins: { top: 0, bottom: 0, left: 0, right: 0 },
          backgroundColor: "rgba(0, 0, 0, 0)",
          visible: true,
          url: `http://localhost:7070/desktop?overlay=panel&panelId=${panel.id}`
        });
        this.activePanelIds.add(panel.id);
      });
      this._panelGeometrySignature = nextSignature;
      this.applyPanelSettings();
    }, 50);
  }

  syncPanelClasses(root = null) {
    const docEl = document.documentElement;
    const bodyEl = document.body;

    [docEl, bodyEl, root].forEach(el => {
      if (!el) return;
      el.classList.remove(
        "panel-top", "panel-bottom", "panel-left", "panel-right", "panel-autohide",
        "has-panel-top", "has-panel-bottom", "has-panel-left", "has-panel-right"
      );

      this.panelSettings.panels.forEach(panel => {
        const position = panel.position || "top";
        el.classList.add(`has-panel-${position}`);
      });
    });
  }

  // Dock settings are applied in applyDockSettings / recreateDock

  getWorkAreaInsets() {
    const insets = { top: 0, right: 0, bottom: 0, left: 0 };
    this.panelSettings.panels.forEach(panel => {
      if (panel.autoHide) return;
      const position = panel.position || "top";
      const height = panel.height !== undefined ? panel.height : 48;
      insets[position] = Math.max(insets[position], height);
    });
    return insets;
  }

  getWorkArea() {
    const insets = this.getWorkAreaInsets();
    return {
      x: insets.left,
      y: insets.top,
      width: Math.max(320, window.innerWidth - insets.left - insets.right),
      height: Math.max(240, window.innerHeight - insets.top - insets.bottom),
      insets
    };
  }

  keepWindowInWorkArea(win) {
    if (!win?.el || win.maximized || win.snapped) return;
    const area = this.getWorkArea();
    win.x = Math.min(Math.max(win.x, area.x), Math.max(area.x, area.x + area.width - win.width));
    win.y = Math.min(Math.max(win.y, area.y), Math.max(area.y, area.y + area.height - win.height));
    win.width = Math.min(win.width, area.width);
    win.height = Math.min(win.height, area.height);
    win.el.style.left = `${win.x}px`;
    win.el.style.top = `${win.y}px`;
    win.el.style.width = `${win.width}px`;
    win.el.style.height = `${win.height}px`;
  }

  shortcutMatches(action, event) {
    const combos = this.shortcuts[action] || [];
    const pressed = this.eventToShortcut(event);
    if (Array.isArray(combos)) {
      return combos.includes(pressed);
    }
    return combos === pressed;
  }

  eventToShortcut(event) {
    const parts = [];
    if (event.ctrlKey) parts.push("Ctrl");
    if (event.altKey) parts.push("Alt");
    if (event.shiftKey) parts.push("Shift");
    if (event.metaKey && event.key !== "Meta") parts.push("Meta");
    parts.push(this.normalizeKey(event.key));
    return parts.join("+");
  }

  normalizeKey(key) {
    const aliases = {
      " ": "Space",
      Esc: "Escape",
      Up: "ArrowUp",
      Down: "ArrowDown",
      Left: "ArrowLeft",
      Right: "ArrowRight"
    };
    if (aliases[key]) return aliases[key];
    if (key.length === 1) return key.toUpperCase();
    return key;
  }

  isTextEditingEvent(event) {
    const target = event.target;
    if (!target) return false;
    return target.matches?.("input, textarea, select, [contenteditable='true']");
  }

  async toggleOverlay(type) {
    if (!type) return;
    const map = {
      "OsAppLauncher": "launcher",
      "OsQuickSettings": "quick",
      "OsNotificationCenter": "calendar",
      "ScreenshotTool": "screenshot",
      "launcher": "launcher",
      "quick": "quick",
      "calendar": "calendar",
      "screenshot": "screenshot"
    };
    const key = map[type];
    const sourceRegion = (key === "quick" || key === "calendar") ? "right" : "left";
    this.rpc("DesktopWindowRpc.openTransientSurface", {
      component: key, lane: key === "screenshot" ? "modal" : "interactive",
      source: { coordinateSpace: "screen" }, anchor: { x: 0, y: 0, width: 0, height: 0 },
      placement: "center",
      behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: true, toggle: true },
      props: { sourceEdge: "top", sourceRegion }
    }).catch(err => {
      this.log.error("Failed to toggle overlay via RPC:", err);
    });
  }

  async showOverlayOnly(root, overlayName) {
    const typeMap = {
      launcher: "OsAppLauncher",
      quick: "OsQuickSettings",
      settings: "OsSettingsShell",
      notifications: "OsNotificationCenter",
      calendar: "OsNotificationCenter",
      panel: "OsDesktopPanel",
      dock: "OsDesktopDock",
      ScreenshotTool: "ScreenshotTool",
      context_menu: "OsContextMenu",
      system_overlay: "OsSystemOverlay",
      dialog_overlay: "OsDialogOverlay",
      OsBrowserNewTab: "OsBrowserNewTab"
    };
    const type = typeMap[overlayName] || overlayName;
    const host = root.querySelector("#os-overlays");
    await this.createManagedComponent(type, host, { name: `overlay-${type}`, type });
    host.firstElementChild?.focus?.();
  }

  closeOverlay() {
    this.rpc("DesktopWindowRpc.dismissTransientSurface", { lane: "interactive", reason: "desktop-request" }).catch(err => {
      this.log.warn("Failed to request close overlay via RPC:", err);
    });
    return true;
  }

  async showDockContextMenu(x, y, app, isPinned, source = {}) {
    this.log.info("showDockContextMenu parsed from storage event for:", app.id);

    // Get all running instances of this app (both native and component)
    let instances = [];
    const componentWins = this.windows.filter(w => w.appId === app.id);
    componentWins.forEach(win => {
      instances.push({
        id: win.id,
        title: win.title,
        active: win.active,
        type: "component"
      });
    });

    try {
      const windows = await this.rpc("DesktopWindowRpc.listWindows");
      const nativeWindows = (windows || []).filter(win => win.appId === app.id);
      nativeWindows.forEach(win => {
        instances.push({
          id: win.compositorId || win.id,
          title: win.title,
          active: win.active,
          nativeIncarnation: win.nativeIncarnation,
          type: "native"
        });
      });
    } catch (err) {
      this.log.warn("Failed to query compositor windows for menu:", err);
    }

    const items = [];
    // 1. Header with App Name
    items.push({ type: "header", label: app.name || app.id });

    // 2. Open window instances list
    if (instances.length > 0) {
      instances.forEach((win, index) => {
        items.push({
          type: "instance",
          label: win.title || `Instance ${index + 1}`,
          winId: win.id,
          active: win.active,
          action: "focus_instance",
          winType: win.type,
          ...(win.type === "native" ? { nativeIncarnation: win.nativeIncarnation } : {})
        });
      });
      items.push({ type: "divider" });
    }

    // 3. XDG Custom Desktop Actions parsed dynamically (if available)
    if (app.actions && app.actions.length > 0) {
      app.actions.forEach(act => {
        items.push({
          type: "action",
          label: act.name,
          action: "custom_action",
          command: act.command
        });
      });
      items.push({ type: "divider" });
    }

    // 4. Default controls
    // "Singleton" only sets what a normal relaunch does (focus the existing
    // window, to save memory) -- it never meant a second window is
    // physically disallowed. Every app can maintain an explicit duplicate
    // if the user actually wants one (server's launchApp honors
    // startupIntent:"new" for every launchPolicy).
    items.push({ type: "action", label: "New Window", action: "new" });
    if (app.allowElevatedLaunch) {
      items.push({ type: "action", label: "Run as Administrator", action: "run_as_admin", elevated: true, icon: "shield-lock" });
    }
    items.push({ type: "action", label: isPinned ? "Unpin from Dock" : "Pin to Dock", action: isPinned ? "unpin" : "pin" });

    const isOnDesktop = Boolean(this.desktopCanvas?.hasAppShortcut?.(app.id));
    items.push({ type: "action", label: isOnDesktop ? "Remove from Desktop" : "Add to Desktop", action: isOnDesktop ? "desktop_app_shortcut_remove" : "desktop_app_shortcut_add" });

    let isAutostart = false;
    try {
      isAutostart = await this.rpc("SystemRpc.isAppAutostart", { appId: app.id });
    } catch (err) {
      this.log.warn("Failed to check autostart state:", err);
    }
    items.push({ type: "action", label: isAutostart ? "Remove from Startup Apps" : "Add to Startup Apps", action: isAutostart ? "startup_app_remove" : "startup_app_add" });

    if (instances.length > 0) {
      items.push({ type: "action", label: `Close ${instances.length} Windows`, action: "close_all",
        targets: instances.map(win => ({ id: win.id, type: win.type,
          ...(win.type === "native" ? { nativeIncarnation: win.nativeIncarnation } : {}) })) });
    }

    // Spawns the native context menu cleanly via RPC delegation
    return this.spawnNativeContextMenu(x, y, "dock", items, app.id, source);
  }

  async handleContextMenuAction(data) {
    if (data.clickId) {
      if (!this._processedClicks) {
        this._processedClicks = new Set();
      }
      if (this._processedClicks.has(data.clickId)) {
        this.log.info("Context menu action already processed for clickId:", data.clickId);
        return;
      }
      this._processedClicks.add(data.clickId);
      if (this._processedClicks.size > 100) {
        const first = this._processedClicks.values().next().value;
        this._processedClicks.delete(first);
      }
    }

    this.log.info("Executing context menu action:", data.action, "for", data.appId);
    switch (data.action) {
      case "focus_instance":
        return this.dispatchDockWindowTargets(data.appId, [{ id: data.winId, type: data.winType,
          nativeIncarnation: data.nativeIncarnation }], "activate");
      case "new": {
        const app = this.allApps.find(a => a.id === data.appId);
        if (app) {
          this.rpc("DesktopAppRegistryRpc.launchApp", { id: app.id, startupIntent: "new" })
            .then(result => {
              if (result.success && result.mode === "component") {
                this.openApp(app.id, app.name, result.component || app.component, app.icon, true, result.windowInstanceId, result.url, result.width, result.height);
              }
            })
            .catch(err => {
              this.log.warn("Failed to launch app via RPC:", err);
            });
        }
        break;
      }
      case "run_as_admin": {
        const app = this.allApps.find(a => a.id === data.appId);
        if (app) {
          this.launchAppAsAdministrator(app).catch(err => {
            this.log.warn("Failed to launch app as administrator:", err);
          });
        }
        break;
      }
      case "close_all":
        return this.closeAllInstances(data.appId, data.targets);
      case "pin":
      case "unpin": {
        const PIN_STORAGE_KEY = "appmage.dock.pinnedAppIds";
        try {
          const result = await this.rpc("DesktopWindowRpc.setAppPinned", { appId: data.appId, pinned: data.action === "pin" });
          if (result?.success !== true || !Array.isArray(result.pinnedAppIds)) throw new Error("Dock pin persistence was not verified");
          // A workspace's own list is not the one cached list every workspace shares.
          if (result.workspace === undefined) savePageCopy(PIN_STORAGE_KEY, result.pinnedAppIds);
          return result;
        } catch (error) {
          this.log.warn("Failed to persist dock pin", { code: error.code, message: error.message });
          return { success: false, code: error.code || "CONTROL_FAILED" };
        }
      }
      case "custom_action":
        if (data.customCommand) {
          this.rpc("SystemRpc.executeCommand", { command: data.customCommand }).catch(() => {});
        }
        break;
      case "desktop_lock":
        this.rpc("DesktopSessionRpc.requestAction", { action: "lock" }).catch(() => {});
        break;
      case "desktop_display_settings": {
        localStorage.setItem("settings.activeTab", "display");
        this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "display" }).catch(err => {
          this.log.error("Failed to launch Settings app from display settings:", err);
        });
        break;
      }
      case "desktop_panel_settings": {
        localStorage.setItem("settings.activeTab", "dock");
        this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "dock" }).catch(err => {
          this.log.error("Failed to launch Settings app from panel settings:", err);
        });
        break;
      }
      case "desktop_manage_widgets":
        this.desktopCanvas?.addWidget?.();
        break;
      case "desktop_align_icons":
        return this.desktopCanvas?.alignIcons?.();
      case "desktop_icon_open":
        return this.desktopCanvas?.openDesktopItem?.(data);
      case "desktop_system_icon_hide":
        this.desktopCanvas?.hideSystemIcon?.(data.systemIconId);
        break;
      case "desktop_app_shortcut_remove":
      case "desktop_app_shortcut_add":
        if (!this.desktopCanvas?.applicationContract) throw contractError("TARGET_NOT_READY", "Desktop canvas contract unavailable");
        return this.desktopCanvas.applicationContract.execute("desktop.shortcut.app.present.set", {
          appId: data.desktopAppId || data.appId, workspace: this.desktopCanvas.currentWorkspaceKey, value: data.action === "desktop_app_shortcut_add"
        });
      case "startup_app_add":
      case "startup_app_remove":
        return this.setDockAppAutostart(data.appId, data.action === "startup_app_add");
      case "desktop_file_trash":
        this.desktopCanvas?.trashDesktopFile?.(data.path);
        break;
      case "desktop_widget_configure":
        this.desktopCanvas?.configureWidgetById?.(data.widgetId);
        break;
      case "desktop_widget_remove":
        this.desktopCanvas?.removeWidgetById?.(data.widgetId);
        break;
      case "desktop_group_rename":
        this.desktopCanvas?.renameGroupById?.(data.groupId);
        break;
      case "desktop_group_remove":
        return this.desktopCanvas?.removeGroupById?.(data.groupId);
      case "desktop_task_manager": {
        this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.TaskManager" }).catch(err => {
          this.log.error("Failed to launch Task Manager app:", err);
        });
        break;
      }
      case "desktop_workspace_settings": {
        localStorage.setItem("settings.activeTab", "workspaces");
        this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "workspaces" }).catch(err => {
          this.log.error("Failed to launch Settings app from workspace settings:", err);
        });
        break;
      }
      case "desktop_next_wallpaper": {
        this.rpc("WallpaperRpc.changeDesktopWallpaper").catch(err => {
          this.log.error("Failed to change desktop wallpaper:", err);
        });
        break;
      }
      case "desktop_wallpaper": {
        localStorage.setItem("settings.activeTab", "background");
        this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Settings", tab: "background" }).catch(err => {
          this.log.error("Failed to launch Settings app from background personalization settings:", err);
        });
        break;
      }
      case "desktop_reload":
        window.location.reload();
        break;
      case "win_minimize": {
        const target = data.winId ? this.windows.find(w => w.id === data.winId) : this.activeWindow;
        if (target) {
          this.minimizeWindow(target);
        } else {
          const id = data.winId || "active";
          this.rpc("DesktopWindowRpc.listWindows").then(windows => {
            const active = id === "active" ? (windows || []).find(w => w.active) : (windows || []).find(w => (w.compositorId || w.id) === id);
            if (active) this.rpc("DesktopWindowRpc.performAction", { id: active.compositorId || active.id, action: "minimize" });
          }).catch(() => {});
        }
        break;
      }
      case "win_maximize": {
        const target = data.winId ? this.windows.find(w => w.id === data.winId) : this.activeWindow;
        if (target) {
          this.maximizeWindow(target);
        } else {
          const id = data.winId || "active";
          this.rpc("DesktopWindowRpc.listWindows").then(windows => {
            const active = id === "active" ? (windows || []).find(w => w.active) : (windows || []).find(w => (w.compositorId || w.id) === id);
            if (active) this.rpc("DesktopWindowRpc.performAction", { id: active.compositorId || active.id, action: "toggle-maximize" });
          }).catch(() => {});
        }
        break;
      }
      case "win_close": {
        const target = data.winId ? this.windows.find(w => w.id === data.winId) : this.activeWindow;
        if (target) {
          this.closeWindow(target);
        } else {
          const id = data.winId || "active";
          this.rpc("DesktopWindowRpc.listWindows").then(windows => {
            const active = id === "active" ? (windows || []).find(w => w.active) : (windows || []).find(w => (w.compositorId || w.id) === id);
            if (active) this.rpc("DesktopWindowRpc.performAction", { id: active.compositorId || active.id, action: "close" });
          }).catch(() => {});
        }
        break;
      }
      // A web app's tray icon (AppWindowOptionsBridge): open its window, or quit it.
      case "app_tray_open":
        if (data.targetAppId) this.rpc("DesktopAppRegistryRpc.launchApp", { id: data.targetAppId }).catch((error) => this.log.warn(`Could not open ${data.targetAppId}:`, error));
        break;
      case "app_tray_quit":
        if (data.targetAppId) this.rpc("AppWindowOptionsRpc.quit", { appId: data.targetAppId }).catch((error) => this.log.warn(`Could not quit ${data.targetAppId}:`, error));
        break;
      // tray_menu_click is sent by the menu itself (OsContextMenu), once; never re-sent from here.
      default:
        break;
    }
  }

  showDesktopContextMenu(x, y) {
    this.log.info("showDesktopContextMenu triggered at:", x, y);
    const isDynamic = this.wallpapers?.desktopConfig?.type === "dynamic";
    const items = [
      { type: "header", label: "Desktop Actions" },
      { type: "action", label: "Refresh Desktop", icon: "arrow-clockwise", action: "desktop_reload" },
      { type: "action", label: "Align Icons", icon: "grid-3x3-gap", action: "desktop_align_icons" },
      { type: "divider" },
      { type: "action", label: "Manage Widgets", icon: "grid-1x2", action: "desktop_manage_widgets" },
      isDynamic
        ? { type: "action", label: "Next Background", icon: "image", action: "desktop_next_wallpaper" }
        : { type: "action", label: "Change Background", icon: "image", action: "desktop_wallpaper" },
      { type: "action", label: "Display Settings", icon: "display", action: "desktop_display_settings" },
      { type: "divider" },
      { type: "action", label: "Lock Screen", icon: "lock", action: "desktop_lock" }
    ];
    this.spawnNativeContextMenu(x, y, "desktop", items);
  }

  showPanelContextMenu(x, y, source = {}) {
    this.log.info("showPanelContextMenu triggered at:", x, y);

    // Load configurable menu items from panel settings
    let menuItems = null;
    try {
      const settings = JSON.parse(localStorage.getItem(PANEL_STORAGE_KEY) || "{}");
      menuItems = settings.menuItems;
    } catch {}

    const defaultItems = [
      { type: "header", label: "Panel Options" },
      { type: "action", label: "Resources", action: "desktop_task_manager" },
      { type: "action", label: "Configure Panel", action: "desktop_panel_settings" },
      { type: "divider" },
      { type: "action", label: "Lock Screen", action: "desktop_lock" },
      { type: "action", label: "Restart Shell Daemon", action: "desktop_reload" }
    ];

    const items = [];
    if (menuItems && Array.isArray(menuItems)) {
      items.push({ type: "header", label: "Panel Options" });
      menuItems.forEach(item => {
        if (item.type === "separator" || item.type === "divider") {
          items.push({ type: "divider" });
        } else {
          items.push({ type: "action", label: item.label, action: item.action, customCommand: item.customCommand });
        }
      });
    } else {
      items.push(...defaultItems);
    }

    this.spawnNativeContextMenu(x, y, "panel", items, "", source);
  }

  showWorkspacesSwitcherContextMenu(x, y, source = {}) {
    this.log.info("showWorkspacesSwitcherContextMenu triggered at:", x, y);
    const items = [
      { type: "header", label: "Workspace Options" },
      { type: "action", label: "Workspace Settings", action: "desktop_workspace_settings" }
    ];
    this.spawnNativeContextMenu(x, y, "workspaces_switcher", items, "", source);
  }

  showActiveWindowContextMenu() {
    this.log.info("Alt+Space pressed. Displaying window context menu.");
    const items = [
      { type: "header", label: this.activeWindow ? this.activeWindow.title : "Window Options" },
      { type: "action", label: "Minimize", action: "win_minimize" },
      { type: "action", label: "Maximize", action: "win_maximize" },
      { type: "divider" },
      { type: "action", label: "Close Window", action: "win_close" }
    ];
    let x = window.innerWidth / 2 - 110;
    let y = window.innerHeight / 2 - 100;

    if (this.activeWindow) {
      const win = this.activeWindow;
      x = win.x + (win.width / 2) - 110;
      y = win.y + 10; // slightly below the title bar
    } else {
      // Fallback for native window or no active window (just below the top panel)
      x = window.innerWidth / 2 - 110;
      y = 70;
    }
    this.spawnNativeContextMenu(x, y, "window", items);
  }

  showWindowContextMenu(x, y, winObj) {
    this.log.info("Window header right-clicked. Displaying window context menu for:", winObj.title);
    const items = [
      { type: "header", label: winObj.title || "Window Options" },
      { type: "action", label: "Minimize", action: "win_minimize", winId: winObj.id },
      { type: "action", label: "Maximize", action: "win_maximize", winId: winObj.id },
      { type: "divider" },
      { type: "action", label: "Close Window", action: "win_close", winId: winObj.id }
    ];
    this.spawnNativeContextMenu(x, y, "window", items);
  }

  showRequestedWindowContextMenu(data) {
    const title = data.title || "Window Options";
    const items = [
      { type: "header", label: title },
      { type: "action", label: "Minimize", action: "win_minimize", winId: data.winId },
      { type: "action", label: "Maximize", action: "win_maximize", winId: data.winId },
      { type: "divider" },
      { type: "action", label: "Close Window", action: "win_close", winId: data.winId }
    ];
    this.spawnNativeContextMenu(data.x, data.y, "window", items, data.appId || "");
  }

  spawnNativeContextMenu(x, y, type, items, appId = "", source = {}) {
    try { assertMenuBuilderTarget(source, window.__appmageUiController); }
    catch (error) { this.log.warn("Rejected stale context-menu publication", { code: error.code }); return Promise.resolve({ success: false, code: error.code }); }
    this.log.info(`spawnNativeContextMenu via RPC: ${type} at (${x}, ${y})`);

    let finalX = x;
    let finalY = y;

    // Calculate dimensions & fit within screen boundary
    const width = 220;
    let calculatedHeight = 12;
    items.forEach(item => {
      if (item.type === "divider" || item.type === "separator") {
        calculatedHeight += 9;
      } else if (item.type === "header") {
        calculatedHeight += 24;
      } else {
        calculatedHeight += 34;
      }
    });

    const isPanelMenu = ["panel", "dock", "tray", "workspaces_switcher"].includes(type);
    if (isPanelMenu) {
      const sourcePanel = this.panelSettings?.panels?.find(panel => panel.id === source.sourcePanelId);
      const position = source.sourceEdge
        || sourcePanel?.position
        || this.panelSettings?.panels?.[0]?.position
        || "top";
      const panelH = Number(source.sourceThickness || sourcePanel?.height
        || this.panelSettings?.panels?.[0]?.height) || 48;
      const margin = 10;
      this.log.info(`spawnNativeContextMenu: isPanelMenu=true, position=${position}, panelH=${panelH}, y=${y}, x=${x}`);

      const placed = placeEdgeMenu({
        x: finalX, y: finalY, width, height: calculatedHeight,
        viewportWidth: window.innerWidth, viewportHeight: window.innerHeight,
        edge: position, gap: margin
      });
      finalX = placed.x;
      finalY = placed.y;
      this.log.info(`spawnNativeContextMenu adjusted to finalX=${finalX}, finalY=${finalY}`);
    }

    if (finalX + width > window.innerWidth) {
      finalX = window.innerWidth - width - 10;
    }
    if (finalY + calculatedHeight > window.innerHeight) {
      finalY = window.innerHeight - calculatedHeight - 10;
    }
    if (finalX < 0) finalX = 10;
    if (finalY < 0) finalY = 10;

    // The overlay covers the logical output so it can capture outside clicks.
    OsWindowManager.configureWindow("system_overlay", {
      anchors: "top,bottom,left,right",
      margins: { top: 0, bottom: 0, left: 0, right: 0 }
    });

    return this.rpc("DesktopWindowRpc.openTransientSurface", {
      ...(source.requestId ? { requestId: source.requestId } : {}),
      ...(source.desktopTarget ? { requireIdle: true, expectedController: source.overlayTarget, notAfter: source.expiresAt, deadlineMs: 10000 } : {}),
      component: "context_menu", lane: "interactive",
      source: { appId, coordinateSpace: "screen" },
      anchor: { x: finalX, y: finalY, width: 0, height: 0 }, placement: "bottom-start",
      behavior: { keyboard: "navigation", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: true, toggle: false },
      props: { type, items, appId, sourcePanelId: source.sourcePanelId, sourceEdge: source.sourceEdge }
    }).catch(err => { this.log.warn("Failed to send context menu config over RPC:", err); return { success: false, code: err.code || "MENU_OPEN_FAILED" }; });
  }

  async dispatchDockWindowTargets(appId, targets, action) {
    if (typeof appId !== "string" || !appId || !Array.isArray(targets) || !targets.length || targets.length > 128 || !["activate", "close"].includes(action)) {
      throw contractError("INVALID_COMMAND_INPUT", "Bounded observed dock window targets required");
    }
    const seen = new Set();
    for (const target of targets) {
      if (!target || typeof target.id !== "string" || !target.id || !["native", "component"].includes(target.type) ||
          (target.type === "native" && (typeof target.nativeIncarnation !== "string" || !target.nativeIncarnation))) {
        throw contractError("INVALID_COMMAND_INPUT", "Observed window identity required");
      }
      const key = `${target.type}:${target.id}`;
      if (seen.has(key)) throw contractError("AMBIGUOUS_TARGET", "Duplicate observed dock window");
      seen.add(key);
    }
    const controller = typeof window === "undefined" ? null : window.__appmageUiController;
    const generation = controller?.generation;
    const assertLive = () => {
      if (this.destroyed || (controller && (window.__appmageUiController !== controller || controller.generation !== generation))) {
        throw contractError("STALE_TARGET", "Desktop incarnation changed");
      }
    };
    assertLive();
    const windows = await this.rpc("DesktopWindowRpc.listWindows");
    assertLive();
    if (!Array.isArray(windows)) throw contractError("STATE_UNAVAILABLE", "Native window inventory unavailable");
    // Preflight the entire finite snapshot before any effect. The owning RPC
    // checks the native incarnation again at dispatch, closing the lookup race.
    const observed = targets.map(target => {
      const matches = (target.type === "native" ? windows : this.windows).filter(win => (win.compositorId || win.id) === target.id);
      if (matches.length > 1) throw contractError("AMBIGUOUS_TARGET", "Duplicate native/component window identity");
      if (!matches.length) throw contractError("TARGET_NOT_FOUND", "Observed dock window disappeared");
      const win = matches[0];
      if (win.appId !== appId || (target.type === "native" && win.nativeIncarnation !== target.nativeIncarnation)) {
        throw contractError("STALE_TARGET", "Observed dock window was replaced");
      }
      return { target, win };
    });
    let dispatchedCount = 0;
    try {
      for (const { target, win } of observed) {
        assertLive();
        if (target.type === "component") {
          if (!this.windows.includes(win)) throw contractError("STALE_TARGET", "Observed component window changed");
          if (action === "close") this.closeWindow(win); else this.focusWindow(win);
        } else {
          const result = await this.rpc("DesktopWindowRpc.performAction", { id: target.id, expectedIncarnation: target.nativeIncarnation, action });
          if (result?.phase !== "dispatched") throw contractError("DISPATCH_NOT_CONFIRMED", "Native window action was not admitted");
        }
        dispatchedCount++;
        assertLive();
      }
    } catch (error) {
      error.dispatchedCount = dispatchedCount;
      throw error;
    }
    return { phase: "dispatched", dispatchedCount, verificationScope: "dispatch-only" };
  }

  async closeAllInstances(appId, targets) {
    return this.dispatchDockWindowTargets(appId, targets, "close");
  }

  async setDockAppAutostart(appId, enable) {
    const result = await this.rpc("SystemRpc.toggleAppAutostart", { appId, enable });
    if (result?.success !== true) throw contractError("CONTROL_FAILED", "Startup app mutation was not confirmed");
    if (await this.rpc("SystemRpc.isAppAutostart", { appId }) !== enable) throw contractError("READBACK_FAILED", "Startup app readback did not match");
    return { success: true, enabled: enable, verificationScope: "startup-entry-existence" };
  }

  handleTaskProgress(task) {
    if (!this.taskPopups) this.taskPopups = new Map();

    const showPopupPref = localStorage.getItem("appmage.tasks.show_popup") !== "false";
    const installKey = task.id;

    if (task.status === "running" || task.status === "pending") {
      if (!this.taskPopups.has(installKey)) {
        if (!showPopupPref) return;

        const popup = document.createElement("div");
        popup.className = "os-task-popup-container";
        popup.id = `task-popup-${task.id}`;

        popup.innerHTML = `
          <div class="os-task-popup-header">
            <div class="os-task-popup-title">${task.description || task.title || "Background Task"}</div>
            <button class="os-task-popup-close-btn" title="${this.t("Background task")}"><i class="bi bi-dash-lg"></i></button>
          </div>
          <div class="os-task-popup-message">${task.message || "Starting..."}</div>
          <div class="os-task-popup-progress-container">
            <div class="os-task-popup-progress-bar">
              <div class="os-task-popup-progress-fill" style="width: ${task.progress || 0}%"></div>
            </div>
            <div class="os-task-popup-progress-percent">${task.progress || 0}%</div>
          </div>
          <div class="os-task-popup-footer">
            <label class="os-task-popup-pref">
              <input type="checkbox" ${showPopupPref ? "checked" : ""} />
              <span>${this.t("Show popups for new tasks")}</span>
            </label>
            <span class="os-task-popup-status">${this.t("Running")}</span>
          </div>
        `;

        popup.querySelector(".os-task-popup-close-btn").addEventListener("click", () => {
          this.minimizeTaskPopup(installKey);
        });

        popup.querySelector(".os-task-popup-pref input").addEventListener("change", (e) => {
          localStorage.setItem("appmage.tasks.show_popup", String(e.target.checked));
          if (!e.target.checked) {
            for (const key of this.taskPopups.keys()) {
              this.minimizeTaskPopup(key);
            }
          }
        });

        document.body.appendChild(popup);
        this.taskPopups.set(installKey, popup);
      } else {
        const popup = this.taskPopups.get(installKey);
        popup.querySelector(".os-task-popup-message").textContent = task.message || "Running...";
        popup.querySelector(".os-task-popup-progress-fill").style.width = `${task.progress || 0}%`;
        popup.querySelector(".os-task-popup-progress-percent").textContent = `${task.progress || 0}%`;
      }
    } else if (task.status === "completed" || task.status === "failed") {
      if (this.taskPopups.has(installKey)) {
        const popup = this.taskPopups.get(installKey);
        const isSuccess = task.status === "completed";

        popup.querySelector(".os-task-popup-message").textContent = isSuccess
          ? (task.message || "Completed successfully.")
          : (task.error || task.message || "Failed.");

        popup.querySelector(".os-task-popup-progress-fill").style.width = "100%";
        popup.querySelector(".os-task-popup-progress-fill").style.background = isSuccess
          ? "linear-gradient(90deg, #10b981, #34d399)"
          : "linear-gradient(90deg, #ef4444, #f87171)";

        popup.querySelector(".os-task-popup-progress-percent").textContent = isSuccess ? "100%" : "Error";
        popup.querySelector(".os-task-popup-progress-percent").style.color = isSuccess ? "#10b981" : "#ef4444";

        const statusSpan = popup.querySelector(".os-task-popup-status");
        statusSpan.textContent = isSuccess ? "Done" : "Failed";
        statusSpan.style.color = isSuccess ? "#10b981" : "#ef4444";

        const closeBtn = popup.querySelector(".os-task-popup-close-btn");
        closeBtn.innerHTML = isSuccess ? '<i class="bi bi-check-lg" style="color: var(--os-success)"></i>' : '<i class="bi bi-x-lg" style="color: var(--os-danger)"></i>';

        setTimeout(() => {
          this.minimizeTaskPopup(installKey);
        }, 3000);
      }
    }
  }

  minimizeTaskPopup(key) {
    if (this.taskPopups && this.taskPopups.has(key)) {
      const popup = this.taskPopups.get(key);
      popup.style.opacity = "0";
      popup.style.transform = "translate(-50%, -50%) scale(0.9)";
      setTimeout(() => {
        popup.remove();
        this.taskPopups.delete(key);
      }, 300);
    }
  }

  /**
   * An installed (external) app (app-spec §11.2 security 1): the gateway mints a short-lived token
   * for this app only, and the shell sets it as an HttpOnly cookie on the app's own origin before
   * the page loads. The app's page never gets the desktop's session or bridges.
   */
  async openExternalApp(id, windowInstanceId = null, width = null, height = null, iconPath = null, scope = null, appOptions = null, visible = undefined, scene = null) {
    const token = window.AIOS_OS_TOKEN || localStorage.getItem("appmage.osSessionToken");
    let app;
    try {
      const response = await fetch("/api/session/app-token", {
        method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ appId: id }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      app = await response.json();
    } catch (error) {
      this.log.warn(`Could not open installed app ${id}:`, error);
      return;
    }
    const { OsWindowManager } = await import("@appmage/app-sdk/hosting");
    OsWindowManager.createWindow({
      id: windowInstanceId || `app-${app.appId}`,
      appId: app.appId,
      title: app.name,
      layer: "toplevel",
      width: width || 960,
      height: height || 680,
      anchors: "center",
      // A listing picture's scene (app.json screenshots): the app shell shows it (?scene=<id>).
      url: scene && /^[a-z0-9][a-z0-9-]{0,39}$/u.test(scene) ? `${app.url}${app.url.includes("?") ? "&" : "?"}scene=${scene}` : app.url,
      decorated: true,
      external: { token: app.token, trust: app.trust, name: app.name, grants: app.grants || [] },
      // Which pages stay in the window (the app's manifest, normalised by AppScope.js).
      ...(scope ? { scope } : {}),
      // The trusted frame shows the app's icon file (resolved by the server, never by the app).
      ...(iconPath ? { frameIcon: iconPath } : {}),
      // Tray icon, close/minimize to the tray (shell/src/app_window_options.rs) and its menu.
      ...this.appOptionsFields(appOptions),
      // Started at login minimized: hidden in the tray.
      ...(visible === false ? { visible: false } : {}),
    });
  }

  /** create_window fields for a web app's or installed app's options and their menu labels. */
  appOptionsFields(appOptions) {
    if (!appOptions || typeof appOptions !== "object") return {};
    return { appOptions, appOptionLabels: AppWindowOptionsBridge.labels((key, params) => this.t(key, params)) };
  }

  async openApp(id, name, component, icon, forceNew = false, windowInstanceId = null, url = null, defaultWidth = null, defaultHeight = null, visible = undefined, webApp = false, trust = null, iconPath = null, scope = null, appOptions = null) {
    if (component) {
      const winInstanceId = windowInstanceId || `window-${crypto.randomUUID()}`;
      // Native creation is already idempotent by this key. A timed frontend
      // gate cannot distinguish reuse from a window just closed/recreated.

      const port = window.location.port || "7070";
      const routeUrl = url || `http://localhost:${port}/desktop?overlay=${component}&windowInstanceId=${winInstanceId}`;

      const { OsWindowManager } = await import("@appmage/app-sdk/hosting");
      this.log.info(`Launching component app ${id} as native window inside main shell. Instance: ${winInstanceId}, URL: ${routeUrl}`);

      OsWindowManager.createWindow({
        id: winInstanceId,
        appId: id,
        title: name,
        layer: "toplevel",
        width: defaultWidth || 1080,
        height: defaultHeight || 720,
        anchors: "center",
        url: routeUrl,
        // A web app's page draws no OS titlebar: it gets the native frame. Every
        // other app draws its own (client-side decorations).
        decorated: webApp,
        // A side-loaded web app lives in the side-loaded pool (shell/src/external_app.rs).
        ...(webApp && trust ? { trust } : {}),
        // Its trusted frame shows the site's icon (a file the server resolved and cached).
        ...(webApp && iconPath ? { frameIcon: iconPath } : {}),
        // Which pages stay in a web app's window (its manifest, normalised by AppScope.js).
        ...(webApp && scope ? { scope } : {}),
        // Tray icon, close/minimize to the tray (shell/src/app_window_options.rs) and its menu.
        ...(webApp ? this.appOptionsFields(appOptions) : {}),
        ...(visible === false ? { visible: false } : {})
      });
      return;
    }

    if (!forceNew) {
      const existing = this.windows.find(w => w.appId === id);
      if (existing) {
        this.focusWindow(existing);
        return;
      }
    }
    this.createWindow(id, name, component, icon);
  }

  async launchAppAsAdministrator(app) {
    const elevationToken = await this.requestElevationForApp(app, app.elevatedScopes || ["app.launch.elevated"]);
    const result = await this.rpc("DesktopAppRegistryRpc.launchApp", {
      id: app.id,
      elevated: true,
      elevationToken
    });

    if (result.success && result.mode === "component") {
      const { OsWindowManager } = await import("@appmage/app-sdk/hosting");
      const url = `http://localhost:7070/desktop?overlay=${result.component}`;
      OsWindowManager.createWindow({
        id: `${app.id}.admin`,
        title: `${app.name} (Administrator)`,
        layer: "toplevel",
        width: 1080,
        height: 720,
        anchors: "center",
        url
      });
    }
  }

  createWindow(appId, title, componentName, icon) {
    const windowId = `win-${this.nextWindowId++}`;
    const area = this.getWorkArea();
    const x = Math.max(area.x + 24, Math.min(this.lastPosition.x, area.x + area.width - 720));
    const y = Math.max(area.y + 24, Math.min(this.lastPosition.y, area.y + area.height - 480));

    // Shift next window position to cascade
    this.lastPosition.x = area.x + 24 + ((this.lastPosition.x + 30 - area.x) % Math.max(120, area.width - 600));
    this.lastPosition.y = area.y + 24 + ((this.lastPosition.y + 30 - area.y) % Math.max(120, area.height - 400));

    const winObj = {
      id: windowId,
      appId,
      title,
      componentName,
      icon,
      x,
      y,
      width: Math.min(720, area.width),
      height: Math.min(480, area.height),
      minimized: false,
      maximized: false,
      el: null
    };

    const winEl = this.el("div", "os-window glass");
    winEl.style.left = `${x}px`;
    winEl.style.top = `${y}px`;
    winEl.style.width = `${winObj.width}px`;
    winEl.style.height = `${winObj.height}px`;

    // Render Window decorations
    winEl.innerHTML = `
      <div class="os-window-header">
        <span class="os-window-title">
          <i class="bi bi-${icon || 'app-indicator'}"></i> ${this.escapeHtml(this.t(title))}
        </span>
        <div class="os-window-controls">
          <button class="win-btn win-minimize" title="${this.t("Minimize")}"><i class="bi bi-dash"></i></button>
          <button class="win-btn win-maximize" title="${this.t("Maximize")}"><i class="bi bi-square"></i></button>
          <button class="win-btn win-close" title="${this.t("Close")}"><i class="bi bi-x"></i></button>
        </div>
      </div>
      <div class="os-window-body"></div>
      <div class="os-window-resizer"></div>
    `;

    // Load component inside window body
    const bodyContainer = winEl.querySelector(".os-window-body");
    this.createManagedComponent(componentName, bodyContainer, { name: `${windowId}-body`, type: componentName });

    // Focus state change
    winEl.addEventListener("mousedown", () => {
      this.focusWindow(winObj);
    });

    // Control Handlers
    winEl.querySelector(".win-minimize").addEventListener("click", (e) => {
      e.stopPropagation();
      this.minimizeWindow(winObj);
    });

    winEl.querySelector(".win-maximize").addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggleMaximizeWindow(winObj);
    });

    winEl.querySelector(".win-close").addEventListener("click", (e) => {
      e.stopPropagation();
      this.closeWindow(winObj);
    });

    // Drag-Drop Dragging Handler
    const header = winEl.querySelector(".os-window-header");
    header.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.showWindowContextMenu(e.clientX, e.clientY, winObj);
    });

    header.addEventListener("mousedown", (e) => {
      if (e.button === 2) return; // Ignore right-clicks so contextmenu event is allowed to fire
      if (e.target.closest(".win-btn")) return;
      e.preventDefault();

      // If dragging while maximized/snapped, restore to a floating window
      if (winObj.maximized || winObj.snapped) {
        winObj.maximized = false;
        winObj.snapped = false;
        winEl.classList.remove("maximized", "snapped-left", "snapped-right");

        // Restore dimensions but center on mouse
        winObj.x = Math.max(0, e.clientX - (winObj.width / 2));
        winObj.y = Math.max(30, e.clientY - 20); // 30 is panel height
      }

      const startX = e.clientX;
      const startY = e.clientY;
      const initialX = winObj.x;
      const initialY = winObj.y;

      const ghost = document.createElement("div");
      ghost.className = "os-window-snap-ghost hidden";
      document.body.appendChild(ghost);

      const onMouseMove = (moveEvent) => {
        const dx = moveEvent.clientX - startX;
        const dy = moveEvent.clientY - startY;

        const area = this.getWorkArea();
        winObj.x = Math.min(Math.max(initialX + dx, area.x), Math.max(area.x, area.x + area.width - winObj.width));
        winObj.y = Math.min(Math.max(initialY + dy, area.y), Math.max(area.y, area.y + area.height - winObj.height));
        winEl.style.left = `${winObj.x}px`;
        winEl.style.top = `${winObj.y}px`;

        // Snap preview logic
        if (moveEvent.clientY <= area.y + 8) {
          ghost.className = "os-window-snap-ghost snap-preview-top";
        } else if (moveEvent.clientX <= area.x + 8) {
          ghost.className = "os-window-snap-ghost snap-preview-left";
        } else if (moveEvent.clientX >= area.x + area.width - 8) {
          ghost.className = "os-window-snap-ghost snap-preview-right";
        } else {
          ghost.className = "os-window-snap-ghost hidden";
        }
      };

      const onMouseUp = (upEvent) => {
        document.removeEventListener("mousemove", onMouseMove);
        document.removeEventListener("mouseup", onMouseUp);
        ghost.remove();

        // Apply snap
        const area = this.getWorkArea();
        if (upEvent.clientY <= area.y + 8) {
          this.toggleMaximizeWindow(winObj);
        } else if (upEvent.clientX <= area.x + 8) {
          this.snapWindow(winObj, "left");
        } else if (upEvent.clientX >= area.x + area.width - 8) {
          this.snapWindow(winObj, "right");
        }
      };

      document.addEventListener("mousemove", onMouseMove);
      document.addEventListener("mouseup", onMouseUp);
    });

    // Resize Handler
    const resizer = winEl.querySelector(".os-window-resizer");
    resizer.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();

      const startWidth = winObj.width;
      const startHeight = winObj.height;
      const startX = e.clientX;
      const startY = e.clientY;

      const onMouseMove = (moveEvent) => {
        const area = this.getWorkArea();
        const newWidth = Math.min(area.x + area.width - winObj.x, Math.max(300, startWidth + (moveEvent.clientX - startX)));
        const newHeight = Math.min(area.y + area.height - winObj.y, Math.max(200, startHeight + (moveEvent.clientY - startY)));
        winObj.width = newWidth;
        winObj.height = newHeight;
        winEl.style.width = `${newWidth}px`;
        winEl.style.height = `${newHeight}px`;
      };

      const onMouseUp = () => {
        document.removeEventListener("mousemove", onMouseMove);
        document.removeEventListener("mouseup", onMouseUp);
      };

      document.addEventListener("mousemove", onMouseMove);
      document.addEventListener("mouseup", onMouseUp);
    });

    winObj.el = winEl;
    this.windows.push(winObj);
    document.getElementById("os-window-area").appendChild(winEl);
    this.focusWindow(winObj);
    this.notifyDockState();
  }

  focusWindow(win) {
    if (this.activeWindow === win) return;

    this.activeWindow = win;
    win.minimized = false;
    win.el.classList.remove("minimized");

    // Recalculate z-indices
    this.windows.forEach(w => {
      if (w === win) {
        w.el.style.zIndex = 100;
        w.el.classList.add("active");
      } else {
        w.el.style.zIndex = Math.max(10, parseInt(w.el.style.zIndex || 10) - 1);
        w.el.classList.remove("active");
      }
    });

    this.notifyDockState();
  }

  minimizeWindow(win) {
    win.minimized = true;
    win.el.classList.add("minimized");
    win.el.classList.remove("active");
    if (this.activeWindow === win) {
      this.activeWindow = null;
      // Focus another window
      const remaining = this.windows.filter(w => !w.minimized);
      if (remaining.length > 0) {
        this.focusWindow(remaining[remaining.length - 1]);
      }
    }
    this.notifyDockState();
  }

  toggleMaximizeWindow(win) {
    if (win.snapped) {
      win.snapped = false;
      win.el.classList.remove("snapped-left", "snapped-right");
    }
    win.maximized = !win.maximized;
    if (win.maximized) {
      const area = this.getWorkArea();
      win.el.classList.add("maximized");
      win.el.style.left = `${area.x}px`;
      win.el.style.top = `${area.y}px`;
      win.el.style.width = `${area.width}px`;
      win.el.style.height = `${area.height}px`;
    } else {
      win.el.classList.remove("maximized");
      win.el.style.left = `${win.x}px`;
      win.el.style.top = `${win.y}px`;
      win.el.style.width = `${win.width}px`;
      win.el.style.height = `${win.height}px`;
    }
  }

  snapWindow(win, direction) {
    const area = this.getWorkArea();
    win.maximized = false;
    win.snapped = true;
    win.el.classList.remove("maximized", "snapped-left", "snapped-right");
    win.el.classList.add(`snapped-${direction}`);

    win.el.style.top = `${area.y}px`;
    win.el.style.height = `${area.height}px`;
    win.el.style.width = `${area.width / 2}px`;

    if (direction === "left") {
      win.el.style.left = `${area.x}px`;
    } else {
      win.el.style.left = `${area.x + area.width / 2}px`;
    }
  }

  closeWindow(win) {
    win.el.remove();
    this.windows = this.windows.filter(w => w !== win);
    if (this.activeWindow === win) {
      this.activeWindow = null;
      const remaining = this.windows.filter(w => !w.minimized);
      if (remaining.length > 0) {
        this.focusWindow(remaining[remaining.length - 1]);
      }
    }
    this.notifyDockState();
  }

  notifyDockState() {
    // Dispatch event to allow Dock dots/indicator updates
    const dockState = this.windows.map(w => ({
      appId: w.appId,
      active: this.activeWindow === w && !w.minimized,
      minimized: w.minimized
    }));
    window.dispatchEvent(new CustomEvent("desktop-window-state-changed", { detail: dockState }));
  }

  async handleShortcuts(e) {
    if (e.metaKey && e.key >= "1" && e.key <= "9") {
      e.preventDefault();
      e.stopPropagation();
      const index = parseInt(e.key) - 1;
      window.dispatchEvent(new CustomEvent("desktop-launch-dock-index", { detail: { index } }));
      return;
    }

    if (e.altKey && e.code === "Space") {
      e.preventDefault();
      this.showActiveWindowContextMenu();
      return;
    }

    if (this.isTextEditingEvent(e) && !this.shortcutMatches("closeOverlay", e)) {
      return;
    }

    if (this.shortcutMatches("closeOverlay", e)) {
      e.preventDefault();
      this.closeOverlay();
      return;
    }

    if (this.shortcutMatches("toggleLauncher", e)) {
      e.preventDefault();
      await this.toggleOverlay("OsAppLauncher");
      return;
    }

    if (this.shortcutMatches("toggleQuickSettings", e)) {
      e.preventDefault();
      await this.toggleOverlay("OsQuickSettings");
      return;
    }

    if (this.shortcutMatches("lock", e)) {
      e.preventDefault();
      this.rpc("DesktopSessionRpc.requestAction", { action: "lock" }).catch(err => {
        this.log.error("Failed to lock session via keybind:", err);
      });
      return;
    }

    if (this.shortcutMatches("closeWindow", e)) {
      e.preventDefault();
      if (this.activeWindow) this.closeWindow(this.activeWindow);
      return;
    }

    if (this.shortcutMatches("minimizeWindow", e)) {
      e.preventDefault();
      if (this.activeWindow) this.minimizeWindow(this.activeWindow);
      return;
    }

    if (this.shortcutMatches("maximizeWindow", e)) {
      e.preventDefault();
      if (this.activeWindow) this.toggleMaximizeWindow(this.activeWindow);
      return;
    }

    if (this.shortcutMatches("snapLeft", e)) {
      e.preventDefault();
      if (this.activeWindow) this.snapWindow(this.activeWindow, "left");
      return;
    }

    if (this.shortcutMatches("snapRight", e)) {
      e.preventDefault();
      if (this.activeWindow) this.snapWindow(this.activeWindow, "right");
      return;
    }

    if (this.shortcutMatches("workspaceLeft", e)) {
      e.preventDefault();
      this.rpc("DesktopWindowRpc.switchWorkspace", { index: 1 })
        .then(() => window.dispatchEvent(new CustomEvent("workspace-changed", { detail: 1 })))
        .catch(err => this.log.warn("Workspace left switch failed:", err));
      return;
    }

    if (this.shortcutMatches("workspaceRight", e)) {
      e.preventDefault();
      this.rpc("DesktopWindowRpc.switchWorkspace", { index: 2 })
        .then(() => window.dispatchEvent(new CustomEvent("workspace-changed", { detail: 2 })))
        .catch(err => this.log.warn("Workspace right switch failed:", err));
      return;
    }

    if (this.shortcutMatches("switchNext", e)) {
      e.preventDefault();
      this.cycleWindowFocus(1);
      return;
    }

    if (this.shortcutMatches("switchPrevious", e)) {
      e.preventDefault();
      this.cycleWindowFocus(-1);
      return;
    }
  }

  cycleWindowFocus(direction = 1) {
    const visible = this.windows.filter(w => !w.minimized);
    if (visible.length <= 1) return;
    const currentIndex = visible.indexOf(this.activeWindow);
    const nextIndex = (currentIndex + direction + visible.length) % visible.length;
    this.focusWindow(visible[nextIndex]);
  }

  async executeDesktopAction(action) {
    this.log.info("Executing desktop action:", action);
    if (action === "terminal") {
      this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.Terminal", startupIntent: "default" }).catch(err => {
        this.log.error("Failed to launch AppMageOS Terminal:", err);
      });
    } else if (action === "launcher") {
      await this.toggleOverlay("OsAppLauncher");
    } else if (action === "screenshot") {
      await this.toggleOverlay("ScreenshotTool");
    } else if (action === "show_desktop") {
      this.rpc("DesktopWindowRpc.toggleShowDesktop").catch(err => {
        this.log.error("Failed to toggle show desktop:", err);
      });
    } else if (action === "lock") {
      this.rpc("DesktopSessionRpc.requestAction", { action: "lock" }).catch(err => {
        this.log.error("Failed to lock session:", err);
      });
    } else if (action === "logout") {
      // Through the session-end check like every other logout.
      this.rpc("DesktopSessionRpc.requestAction", { action: "logout" }).catch(err => {
        this.log.error("Failed to logout:", err);
      });
    } else if (action === "reboot") {
      this.rpc("DesktopSessionRpc.requestAction", { action: "reboot" }).catch(err => {
        this.log.error("Failed to request reboot:", err);
      });
    } else if (action === "shutdown") {
      this.rpc("DesktopSessionRpc.requestAction", { action: "poweroff" }).catch(err => {
        this.log.error("Failed to request poweroff:", err);
      });
    }
  }

  handleKeyUp(e) {
  }

  }

OsDesktopRoot.styles = `
  /* Disable selection globally */
  * {
    user-select: none !important;
    -webkit-user-select: none !important;
  }
  input, textarea {
    user-select: text !important;
    -webkit-user-select: text !important;
  }

  html, body, #app-container, .appmage-shell-root, .shell-route {
    width: 100%;
    height: 100%;
    margin: 0;
    overflow: hidden;
  }

  body.overlay-only, html.overlay-only, .overlay-only {
    background: transparent !important;
    background-color: transparent !important;
    background-image: none !important;
  }

  .os-desktop {
    position: relative;
    width: 100vw;
    height: 100vh;
    --panel-size: 60px;
    --work-top: var(--panel-size);
    --work-right: 0px;
    --work-bottom: 0px;
    --work-left: 0px;
    color: var(--text-primary);
    font-family: var(--font-sans);
    overflow: hidden;
    background: var(--os-scrim-color);
  }

  .os-desktop.overlay-only {
    background: transparent;
  }

  .os-desktop.panel-bottom {
    --work-top: 0px;
    --work-bottom: var(--panel-size);
  }

  .os-desktop.panel-left {
    --work-top: 0px;
    --work-left: var(--panel-size);
  }

  .os-desktop.panel-right {
    --work-top: 0px;
    --work-right: var(--panel-size);
  }

  .os-wallpaper-container {
    position: absolute;
    inset: 0;
    z-index: 0;
    pointer-events: none;
    overflow: hidden;
  }

  .os-wallpaper-image {
    position: absolute;
    inset: 0;
    z-index: 1;
    background-color: #0a0a0f;
    background-size: cover;
    background-position: center;
    background-repeat: no-repeat;
    /* No background transition: WallpaperCrossfade fades the decoded picture in on its own layer. */
  }

  /* Desktop icon labels stay readable on any wallpaper (themes spec §4.1): a soft pill behind the
     label and a matching text halo, dark on a dark picture and light on a light one, from the
     picture's measured tone (WallpaperCrossfade). */
  .os-desktop {
    --os-desktop-label-color: var(--os-on-color, #fff);
    --os-desktop-label-backdrop: color-mix(in srgb, var(--os-scrim-color, #000) 32%, transparent);
    --os-desktop-label-halo: 0 1px 2px color-mix(in srgb, var(--os-shadow-color, #000) 85%, transparent);
  }
  .os-desktop[data-wallpaper-tone="light"] {
    --os-desktop-label-color: #15161c;
    --os-desktop-label-backdrop: color-mix(in srgb, #fff 62%, transparent);
    --os-desktop-label-halo: 0 0 2px color-mix(in srgb, #fff 90%, transparent);
  }
  .os-desktop .os-desktop-canvas .desktop-icon > span {
    color: var(--os-desktop-label-color);
    text-shadow: var(--os-desktop-label-halo);
    background: var(--os-desktop-label-backdrop);
    padding: 1px 7px;
    border-radius: var(--os-radius-pill, 999px);
    line-height: 1.35;
    transition: color var(--os-motion-duration-base, 0.2s), background-color var(--os-motion-duration-base, 0.2s);
  }
  :root[data-reduced-motion="true"] .os-desktop .os-desktop-canvas .desktop-icon > span { transition: none; }

  .os-wallpaper-overlay {
    position: absolute;
    inset: 0;
    z-index: 2;
    background-image: radial-gradient(circle at center, rgba(10, 10, 15, 0.3) 0%, color-mix(in srgb, var(--os-scrim-color) 75%, transparent) 100%);
    pointer-events: none;
  }

  .os-window-area {
    position: absolute;
    inset: 0;
    z-index: 10;
    pointer-events: none;
  }

  #os-overlays {
    position: absolute;
    inset: 0;
    z-index: 1000;
    pointer-events: none;
  }

  .overlay-only #os-overlays {
    pointer-events: auto !important;
  }

  #os-overlays > * {
    pointer-events: auto;
  }

  .os-window-snap-ghost {
    position: absolute;
    background: color-mix(in srgb, var(--os-text-primary) 15%, transparent);
    border: 2px solid color-mix(in srgb, var(--os-text-primary) 40%, transparent);
    border-radius: var(--os-radius-sm);
    z-index: 9999;
    pointer-events: none;
    transition: all var(--os-motion-duration-fast) var(--os-motion-easing-standard);
  }
  .os-window-snap-ghost.hidden {
    display: none;
  }
  .os-window-snap-ghost.snap-preview-top {
    top: var(--work-top); left: var(--work-left); right: var(--work-right); bottom: var(--work-bottom);
  }
  .os-window-snap-ghost.snap-preview-left {
    top: var(--work-top); left: var(--work-left); width: calc((100% - var(--work-left) - var(--work-right)) / 2); bottom: var(--work-bottom);
  }
  .os-window-snap-ghost.snap-preview-right {
    top: var(--work-top); right: var(--work-right); width: calc((100% - var(--work-left) - var(--work-right)) / 2); bottom: var(--work-bottom);
  }

  .glass {
    background: var(--bs-secondary-bg);
    backdrop-filter: blur(24px) saturate(140%);
    -webkit-backdrop-filter: blur(24px) saturate(140%);
    border: 1px solid var(--bs-border-color-translucent);
    box-shadow: 0 24px 64px color-mix(in srgb, var(--os-shadow-color) 30%, transparent);
  }

  .os-context-menu {
    position: absolute;
    width: 220px;
    border-radius: var(--os-radius-md);
    padding: 6px;
    z-index: 9999;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .menu-item {
    background: transparent;
    border: none;
    color: var(--bs-body-color);
    padding: 10px 14px;
    text-align: start;
    font-size: var(--os-text-sm);
    border-radius: var(--os-radius-sm);
    cursor: pointer;
    font-weight: 500;
    display: flex;
    align-items: center;
    gap: 10px;
    transition: background var(--os-motion-duration-base);
  }

  .menu-item:hover {
    background: var(--os-hover-bg);
  }

  .menu-separator {
    height: 1px;
    background: var(--bs-border-color-translucent);
    margin: 4px 6px;
  }

  /* Floating Windows */
  .os-window {
    position: absolute;
    min-width: 320px;
    min-height: 200px;
    border-radius: var(--os-radius-md);
    border: 1px solid var(--bs-border-color-translucent);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    pointer-events: auto;
    background: var(--bs-body-bg);
    color: var(--bs-body-color);
    transition: box-shadow var(--os-motion-duration-base), border-color var(--os-motion-duration-base);
  }

  .os-window.active {
    border-color: var(--bs-primary);
    box-shadow: 0 32px 80px color-mix(in srgb, var(--os-shadow-color) 45%, transparent);
  }

  .os-window.minimized {
    display: none !important;
  }

  .os-window.maximized {
    border-radius: 0 !important;
    border: none !important;
  }

  .os-window-header {
    height: 38px;
    background: var(--bs-tertiary-bg);
    color: var(--bs-heading-color);
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 14px;
    cursor: move;
    border-bottom: 1px solid var(--bs-border-color-translucent);
  }

  .os-window-title {
    font-size: var(--os-text-sm);
    font-weight: 600;
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--bs-heading-color);
  }

  .os-window-controls {
    display: flex;
    gap: 8px;
  }

  .win-btn {
    width: 24px;
    height: 24px;
    border: none;
    border-radius: 50%;
    background: var(--bs-secondary-bg);
    color: var(--bs-secondary-color);
    display: grid;
    place-items: center;
    cursor: pointer;
    font-size: var(--os-text-2xs);
    transition: background var(--os-motion-duration-fast), color var(--os-motion-duration-fast);
  }

  .win-btn:hover {
    background: var(--os-hover-bg);
    color: var(--bs-heading-color);
  }

  .win-btn.win-close:hover {
    background: var(--bs-danger) !important;
    color: var(--os-on-color) !important;
  }

  .os-window-body {
    flex: 1;
    overflow: auto;
    position: relative;
  }

  .os-window-resizer {
    position: absolute;
    right: 0;
    bottom: 0;
    width: 14px;
    height: 14px;
    cursor: nwse-resize;
    z-index: 1000;
  }

  /* Alt+Tab Switcher */
  .hidden {
    display: none !important;
  }

  /* Desktop Peeking Transparency */
  .os-window-area.desktop-peeking .os-window {
    opacity: 0.15 !important;
    pointer-events: none;
    transition: opacity var(--os-motion-duration-base) var(--os-motion-easing-standard);
  }

`;
