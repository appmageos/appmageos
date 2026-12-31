import { launchBoxWindow } from "./BoxLaunch.js";
import fs from "node:fs";
import { access, readFile, writeFile, mkdir } from "node:fs/promises";

async function fileExistsSafe(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function readJsonSafe(targetPath) {
  try {
    const raw = await readFile(targetPath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
import os from "os";
import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { CompositorKeys } from "../desktop/CompositorKeys.js";
import { LockedHint } from "../desktop/LockedHint.js";
import { LockSignal } from "../desktop/LockSignal.js";
import { SessionLock, lockedKeys, sessionLockedError } from "../desktop/SessionLock.js";
import { askWindowBridge, openWindowStream } from "../desktop/WindowBridge.js";
import { WindowModes } from "../desktop/WindowModes.js";
import { windowAction } from "../desktop/WindowActions.js";
import WindowPlaces from "../desktop/WindowPlaces.js";
import WindowMemory, { memoryOptions } from "../desktop/WindowMemory.js";
import { ResidentWindows } from "../desktop/ResidentWindows.js";
import { CompositorSession } from "../helpers/compositor-session.js";
import { readJsonSafe as readJsonFile, writeJsonAtomic } from "../../../../user-session-server/src/runtime-kit/AtomicPersistence.js";
import { stat } from "node:fs/promises";
import { appByName } from "../desktop/AppNames.js";
import { findAppWindow } from "../desktop/WindowActions.js";
import { viewFor } from "../desktop/WindowPlacement.js";
import { nextSnap } from "../desktop/WindowSlots.js";
import { monitorsOf, moveToMonitor, pickMonitor } from "../desktop/WindowMonitor.js";
import { pairWindowWorkspaces } from "../desktop/WindowWorkspaces.js";
import { workspaceOutput } from "../../client/core/MonitorWorkspaces.js";
import { pinScope, pinnedFor, withPinned, workspaceNumber } from "../desktop/DockPins.js";
import { WindowLayout } from "../desktop/WindowLayout.js";
import { isAnchor, DEFAULT_MINI_ANCHOR, MARGIN } from "../desktop/anchors.js";
import { windowAnchorInHost } from "../desktop/TransientAnchorSpace.js";
import { TransientAskers } from "../desktop/TransientAskers.js";
import { transientPlace } from "../desktop/TransientPlace.js";
import { chosenFiles } from "../helpers/chosen-files.js";
import path from "path";

const MAX_STREAM_FRAME = 4 * 1024 * 1024;

/** Longest wait for a surface that must be seen to be reported on the screen. */
const SHOWN_WITHIN_MS = 5000;
// Caller ids many OS clients share (not one app): transient results go to the exact connection.
const SHARED_CALLER_IDS = new Set(["user-session-server", "os-core", "com.appmage.core", "desktop"]);

const SHELL_HOSTS = new Set(["com.appmage.shell.desktop", "com.appmage.shell.apphost"]);

/**
 * The app of a window that the shell hosts, or null: the end of its title now, "… | <instance> - AppMageOS - <app>", which
 * the shell writes last (desktop.rs, app_window_title). Never remembered and never guessed from a name, unlike `appId`.
 */
function shellAppId(win) {
  if (!SHELL_HOSTS.has(win.app_id)) return null;
  return /^[\s\S]* \| [^\s|]+ - AppMageOS - ([\w.-]+)$/u.exec(String(win.title || ""))?.[1] || null;
}

export default class DesktopWindowService extends BaseService {
  constructor(appServer, config = {}) {
    super(appServer, config);
    this.windows = [];
    this.lastWindowsJson = "";
    this.appHostWindowMap = new Map(); // winId -> { appId, incarnation }: the compositor uses the id of a closed window again
    this.startWindowWatcher();
    this.minimizedByShowDesktop = [];
    this.transientHostSocketId = null;
    this.dialogHostSocketId = null;
    this.trackedTransientSockets = new WeakSet();
    this.transientGeneration = 0;
    this.activeTransientByLane = new Map();
    this.transientModalQueue = [];

    // Persist pinned applications across VM reboots using standard fs module.
    // os.homedir() reads from the OS user database for the current
    // effective uid, so it's correct regardless of whether HOME happens to
    // be set in this process's environment -- never hardcode a specific
    // account here.
    const homeDir = process.env.HOME || os.homedir();
    this.configPath = path.join(homeDir, ".config/appmage.dock.json");
    this.pinnedAppIds = ["org.appmage.Browser", "org.appmage.Terminal", "org.appmage.Files", "org.appmage.TextEditor", "org.appmage.Office"];
    try {
      if (fs.existsSync(this.configPath)) {
        this.pinnedAppIds = JSON.parse(fs.readFileSync(this.configPath, "utf8")); // sync-once: service construction
      }
    } catch (err) {
      // ignore silently
    }

    // Panel click forwarding is an application event-stream concern. Transient
    // host registration itself deliberately goes through the typed RPC API.
    if (appServer) {
      setTimeout(() => this._setupPanelClickForwarding(), 100);
      // Last places, grid snapping and the open apps, from the compositor's events.
      // Not in unit tests: they have no session bus and would be kept alive by it.
      if (process.env.APPMAGE_TEST_ENV !== "1" && process.env.NODE_ENV !== "test") {
        this.lockedHint = new LockedHint({ log: this.log });
        this.sessionLock = new SessionLock({
          log: this.log, onChange: (locked) => this._onSessionLock(locked), onLockUnit: (unit) => this.lockedHint.unitChanged(unit), onRead: () => this._tellSessionLock(),
        });
        void this.sessionLock.start();
        this.lockSignal = new LockSignal({ log: this.log, lock: async () => (await this.appServer.getService("DesktopSessionService")).requestAction("lock") });
        void this.lockSignal.start();
      }
      setTimeout(() => this.windowMemory().start().catch((error) => this.log.warn(`Window memory did not start: ${error.message}`)), 1500).unref?.();
    }
  }

  async isSessionLocked() { return Boolean(await this.sessionLock?.isLocked()); }

  /** Whether "not locked" was really read (SessionLock.js, sessionLocked). */
  sessionLockKnown() { return this.sessionLock?.known === true; }

  /**
   * Tells `listener` at every change of the lock, and now: true locked, false unlocked, null not read (not yet, or not any more).
   * Returns the way to stop it.
   */
  onSessionLock(listener) {
    (this.lockListeners ||= new Set()).add(listener);
    listener(this._lockState());
    return () => this.lockListeners.delete(listener);
  }

  _lockState() { return this.sessionLock?.locked ? true : this.sessionLockKnown() ? false : null; }

  _tellSessionLock() {
    for (const listener of this.lockListeners || []) {
      try { listener(this._lockState()); } catch (error) { this.log.error("A listener of the screen lock failed", { error: error?.message }); }
    }
  }

  /** Volume, media, the power button and the screen reader keep working on the lock screen. */
  async _holdLockedKeys(locked) {
    if (!this.appServer?.getService) return;
    this.lockedKeys ||= new CompositorKeys({
      log: this.log,
      socketPath: async () => (await this.appServer.getService("AppMageCompositorService"))?.ensureSocketPath?.() || null,
    });
    if (!locked) { await this.lockedKeys.hold([]); return; }
    try {
      // The person's own file: this service's XDG_CONFIG_HOME is a private folder that has none.
      const ini = await fs.promises.readFile(path.join(process.env.HOME || os.homedir(), ".config", "wayfire.ini"), "utf8");
      // Unlocked while the file was read: the later call lets go.
      if (this.sessionLock && !this.sessionLock.locked) return;
      const shortcuts = await this.appServer.getService("DesktopShortcutService");
      await this.lockedKeys.hold(lockedKeys(ini).map(({ action, ...key }) => ({
        ...key,
        press: () => Promise.resolve(shortcuts?.execute(action)).catch((error) => this.log.warn("A key on the lock screen failed", { action, error: error?.message })),
      })));
    } catch (error) {
      this.log.warn("No keys on the lock screen", { error: error?.message });
    }
  }

  /**
   * Locking closes an open panel (nobody can use it). An open dialog stays under the lock screen, so an
   * unfinished answer isn't lost; dialogs that waited in the queue open after unlocking.
   */
  _onSessionLock(locked) {
    this._tellSessionLock(); // first: the Assistant's microphone closes at once
    void this._holdLockedKeys(locked);
    if (!locked) { void this.activateNextModal(); return; }
    // Escape belongs to the lock screen, not to the Assistant's pill behind it.
    void import("../desktop/AssistantVoiceSurface.js").then(({ holdAssistantEscape }) => holdAssistantEscape(this.appServer, false)).catch(() => {});
    for (const lane of [...this.activeTransientByLane.keys()]) {
      if (lane !== "modal") void this.dismissTransientSurface({ lane, reason: "session-lock" });
    }
  }

  _setupPanelClickForwarding() {
    if (this._panelClickForwardingSetup) return;
    if (!this.appServer?.io) {
      this.log.warn("DesktopWindowService: socket server unavailable for panel forwarding, retrying in 1s...");
      setTimeout(() => this._setupPanelClickForwarding(), 1000);
      return;
    }
    this._panelClickForwardingSetup = true;
    const trackSocket = (socket) => {
      socket.on("forward-panel-click", (data) => {
        this.log.info("DesktopWindowService: Forwarding panel click event to other clients:", data);
        socket.broadcast.emit("forward-panel-click", data);
      });
    };
    this.appServer.io.on("connection", trackSocket);
    for (const socket of this.appServer.io.sockets?.sockets?.values?.() || []) {
      trackSocket(socket);
    }
  }

  registerTransientSurfaceHost(socket, { role, viewportInsets, viewportScale } = {}) {
    if (!["system_overlay", "dialog_overlay"].includes(role)) throw new Error("TRANSIENT_HOST_ROLE_INVALID");
    if (!socket?.id || !this.appServer?.io?.sockets?.sockets?.get?.(socket.id)) {
      throw new Error("TRANSIENT_HOST_SOCKET_INVALID");
    }
    const hostKey = role === "dialog_overlay" ? "dialogHostSocketId" : "transientHostSocketId";
    const changed = this[hostKey] !== socket.id;
    this[hostKey] = socket.id;
    this.transientViewportInsets = {
      top: Number(viewportInsets?.top) || 0,
      bottom: Number(viewportInsets?.bottom) || 0,
      left: Number(viewportInsets?.left) || 0,
      right: Number(viewportInsets?.right) || 0
    };
    // The host's own CSS pixel size (TransientAnchorSpace): window-relative anchors are converted into it.
    if (role === "system_overlay") this.transientViewportScale = {
      devicePixelRatio: Number(viewportScale?.devicePixelRatio) || 0,
      cssPerLogical: Number(viewportScale?.cssPerLogical) || 0
    };
    if (!this.trackedTransientSockets.has(socket)) {
      this.trackedTransientSockets.add(socket);
      socket.on("disconnect", () => {
        if (this[hostKey] === socket.id) {
          this.log.info("DesktopWindowService: transient host disconnected, clearing registration.");
          this[hostKey] = null;
        }
      });
    }
    if (changed) this.log.info(`DesktopWindowService: registered transient host: ${socket.id}`);
    return { success: true, role, socketId: socket.id };
  }


  // Replaces a fixed-interval poll (each tick was a real fetch() round trip
  // to the Rust toplevel bridge -- confirmed live 2026-08-23 via strace that
  // even slowed to 1s this was still the dominant driver of this process's
  // idle CPU, ~1500 futex/sec on the main thread from fetch()'s internal
  // connection/thread-pool overhead at 250ms, still meaningful at 1s). The
  // bridge (toplevel.rs) already knows the instant something really changes
  // (it reacts to real Wayland zwlr_foreign_toplevel_handle_v1 events), so
  // this opens ONE persistent connection to its push endpoint
  // (GET /toplevels/stream) instead of asking on a timer -- idle CPU here is
  // now whatever a truly blocked socket read costs, not a periodic fetch().
  startWindowWatcher() {
    this._streamReconnectTimer = null;
    this._streamDestroyed = false;
    this._connectWindowStream();
  }

  _connectWindowStream() {
    if (this._streamDestroyed) return;
    const socket = openWindowStream();
    this._streamSocket = socket;
    let buffer = Buffer.alloc(0);
    socket.on("data", async chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const length = buffer.readUInt32LE(0);
        if (length > MAX_STREAM_FRAME) return socket.destroy(new Error("Toplevel stream frame is too large"));
        if (buffer.length < length + 4) return;
        const payload = buffer.subarray(4, length + 4);
        buffer = buffer.subarray(length + 4);
        let rawWindows;
        try { rawWindows = JSON.parse(payload.toString("utf8")); }
        catch (error) { this.log?.warn?.(`Invalid toplevel stream frame: ${error.message}`); continue; }
        try {
          // Same enrichment listCompositorWindows() applies to the on-demand
          // GET path -- app-registry matching, dropping our own shell
          // windows -- required here too, not just raw Rust toplevel data.
          const windows = await this.normalizeToplevelSnapshot(rawWindows);
          this.observeLaunchWindows(windows);
          await this.reconcileTransientSources(windows);
          // Installed apps' image mounts the gateway serves from: released once their windows are gone.
          Promise.resolve().then(() => this.appServer?.getService?.("CreationService"))
            .then((creation) => creation?._appRoots?.reconcile(windows), () => {});
          const windowsJson = JSON.stringify(windows);
          if (windowsJson !== this.lastWindowsJson) {
            this.lastWindowsJson = windowsJson;
            if (this.appServer?.io) {
              this.appServer.io.emit("desktop-window-state-changed", windows);
            }
          }
        } catch (error) {
          this.log?.warn?.(`Toplevel stream handling failed: ${error.message}`);
        }
      }
    });
    socket.on("error", () => {
      // Quietly ignore -- reconnect handles a bridge that isn't up yet.
    });
    socket.on("close", () => {
      if (this._streamSocket === socket) this._streamSocket = null;
      if (this._streamDestroyed || this._streamReconnectTimer) return;
      this._streamReconnectTimer = setTimeout(() => {
        this._streamReconnectTimer = null;
        this._connectWindowStream();
      }, 1000);
    });
  }

  stopWindowWatcher() {
    this._streamDestroyed = true;
    clearTimeout(this._streamReconnectTimer);
    this._streamSocket?.destroy();
    this._streamSocket = null;
  }

  observeLaunchWindows(windows) {
    this.launchObservers?.forEach(observe => observe(windows));
  }

  async openBoxDesktop(entry, open) {
    return launchBoxWindow(this.appServer, "machines", entry.id, entry.name, async () => {
      // Always reacquire the provider lease and verify the session. A matching
      // native window by itself cannot authorize starting or waking a guest.
      await open();
      const existing = (await this.listCompositorWindows()).find(win =>
        entry.nativeAppIds.includes(win.nativeAppId) && win.appId === entry.id);
      if (existing && (existing.minimized || !existing.active)) {
        const compositor = await this.appServer.getService("AppMageCompositorService");
        await compositor.call("appmage/focus-view", { appId: existing.nativeAppId });
      }
      return entry.nativeAppIds;
    });
  }

  // Register before taking one snapshot so a window mapped during the
  // request cannot be missed. The persistent bridge supplies later changes.
  waitForApplicationWindow(nativeIds, timeoutMs = 20000) {
    const ids = new Set(nativeIds.filter(Boolean).map(id => id.toLowerCase()));
    if (!ids.size) throw new Error("Missing application window identity");
    const observers = this.launchObservers ||= new Set();
    return new Promise((resolve, reject) => {
      const finish = error => {
        observers.delete(observe);
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      const observe = windows => {
        // A fuzzy title match is useful in the dock but cannot confirm launch.
        if (windows.some(win => ids.has(win.nativeAppId?.toLowerCase()))) finish();
      };
      const timer = setTimeout(() => finish(new Error("Timed out waiting for the application window")), timeoutMs);
      observers.add(observe);
      this.listCompositorWindows().then(observe).catch(finish);
    });
  }

  async listWindows() {
    const nativeWindows = await this.listCompositorWindows();
    if (nativeWindows.length > 0) {
      return nativeWindows;
    }
    return this.windows;
  }

  // Generic: is `appId`'s window the currently-focused, non-minimized toplevel?
  // Used by OSNotificationService to suppress a toast when its app is active.
  async isAppFocused(appId) {
    if (!appId) return false;
    try {
      const windows = await this.listWindows();
      const focused = windows.find(w => w.active && !w.minimized);
      return Boolean(focused && (focused.appId === appId || focused.nativeAppId === appId));
    } catch {
      return false;
    }
  }

  registerWindow(windowState) {
    const id = windowState.id || `window-${Date.now()}`;
    const record = { id, state: "normal", ...windowState };
    this.windows.push(record);
    return record;
  }

  /** The open windows, or an error when the compositor doesn't say: "none" is then never the answer. */
  async listOpenWindows() {
    const response = await askWindowBridge("/toplevels");
    if (!response.ok || !Array.isArray(response.value)) throw new Error("The open windows can't be read");
    return this.normalizeToplevelSnapshot(response.value);
  }

  async listCompositorWindows() {
    try {
      const response = await askWindowBridge("/toplevels");
      if (!response.ok) return [];
      return this.normalizeToplevelSnapshot(response.value);
    } catch (err) {
      this.log.debug?.("Compositor toplevel bridge unavailable.", err);
      return [];
    }
  }

  // Shared by the on-demand GET /toplevels path (listCompositorWindows) and
  // the persistent GET /toplevels/stream push handler (startWindowWatcher)
  // -- both need identical enrichment (app-registry matching, dropping our
  // own shell windows) applied to the raw toplevel list from the Rust
  // bridge, not just the on-demand path. Missed by the initial poll->push
  // rewrite (confirmed live 2026-08-23: the dock stopped tracking windows
  // because the push path was emitting raw, unenriched toplevel data).
  async normalizeToplevelSnapshot(rawWindows) {
    const windows = Array.isArray(rawWindows) ? rawWindows : [];
    const apps = await this.getRegisteredApps();

    // Clean up stale entries in our window map
    const activeIds = new Set(windows.map(w => w.id));
    for (const id of this.appHostWindowMap.keys()) {
      if (!activeIds.has(id)) {
        this.appHostWindowMap.delete(id);
      }
    }

    const listed = windows.filter(win => win.app_id !== "com.appmage.shell" && !win.app_id?.startsWith("appmage-embed:"));
    const workspaces = pairWindowWorkspaces(listed, await this.compositorViews());
    const normalized = listed.map(win => {
      const record = this.normalizeCompositorWindow(win, apps);
      // The workspace the window is on, for the workspace-local dock (absent when unknown).
      const paired = workspaces.get(String(win.id));
      if (!paired) return record;
      const { viewId, ...workspace } = paired;
      return { ...record, workspace, viewId };
    });
    // When each compositor view was last the focused window, so a launch can bring up the one used last.
    const now = performance.now();
    this._viewFocus ||= new Map();
    for (const win of normalized) if (win.active && !win.minimized && Number.isInteger(win.viewId)) this._viewFocus.set(win.viewId, now);
    // Pruned only from a snapshot that was paired with the compositor's views (or has no windows at all).
    if (!normalized.length || normalized.some(win => Number.isInteger(win.viewId))) {
      const live = new Set(normalized.map(win => win.viewId));
      for (const id of this._viewFocus.keys()) if (!live.has(id)) this._viewFocus.delete(id);
    }
    // Server observations only. Keep recency out of the public window events.
    const observed = performance.now();
    const focused = new Map();
    for (const win of normalized) {
      if (win.nativeAppId !== "org.appmage.Browser" || !win.windowInstanceId) continue;
      const time = win.active && !win.minimized ? observed : this.browserFocusTime(win);
      if (time !== null) focused.set(win.id, { time, instance: win.windowInstanceId, incarnation: win.nativeIncarnation });
    }
    this._browserFocus = focused;
    return normalized;
  }

  /** View id -> when it was last the focused window (this session's observations only). */
  viewFocusTimes() {
    return new Map(this._viewFocus || []);
  }

  /** The compositor's views (with their workspaces), or none when the compositor is not reachable. */
  async compositorViews() {
    try {
      const compositor = await this.appServer?.getService?.("AppMageCompositorService");
      if (!compositor?.listViews) return [];
      // Bounded: a slow compositor must not hold up the window list itself.
      let timer;
      const late = new Promise(resolve => { timer = setTimeout(() => resolve([]), 600); timer.unref?.(); });
      try { return await Promise.race([compositor.listViews(), late]); }
      finally { clearTimeout(timer); }
    } catch (error) {
      this.log?.debug?.("Compositor views unavailable; windows carry no workspace.", error);
      return [];
    }
  }

  browserFocusTime(win) {
    const last = this._browserFocus?.get(win.id);
    return last && last.instance === win.windowInstanceId && last.incarnation === win.nativeIncarnation ? last.time : null;
  }

  /** Mini mode (always on top, every workspace, corner) or back to normal. */
  windowModes() {
    if (!this._windowModes) {
      this._windowModes = new WindowModes({
        compositor: () => this.appServer.getService("AppMageCompositorService"),
        // events: desktop-window-mode-changed
        emit: (event, data) => this.appServer?.io?.emit?.(event, data),
        log: this.log,
        anchorFor: (appId) => this.miniAnchorFor(appId),
        reducedMotion: () => this.prefersReducedMotion(),
      });
    }
    return this._windowModes;
  }

  /** Settings > Appearance > Reduce Motion: window moves jump instead of gliding. */
  async prefersReducedMotion() {
    const config = await this.appServer.getService("OSConfigurationService");
    const appearance = (await config.getSettings("appearance").catch(() => null)) || {};
    return appearance.reducedMotion === true;
  }

  /** Where a mini window goes (Settings: desktop-behavior miniPosition). The Assistant has no mini
   * window: its voice overlay reads its own place (assistantPosition) in the overlay page. */
  async miniAnchorFor() {
    const config = await this.appServer.getService("OSConfigurationService");
    const behavior = (await config.getSettings("desktop-behavior").catch(() => null)) || {};
    return isAnchor(behavior.miniPosition) ? behavior.miniPosition : DEFAULT_MINI_ANCHOR;
  }

  async setWindowMode({ windowInstanceId, mode, appId, anchor, width, height }) {
    return this.windowModes().set(windowInstanceId, mode, { appId, anchor, width, height });
  }

  /**
   * Each app's last place (size, position, workspace), snapping to the grid
   * after a pointer move or resize, and reopening the open apps after a restart (WindowMemory).
   */
  windowMemory() {
    if (!this._windowMemory) {
      const unref = { setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; }, clearTimeout };
      const compositor = () => this.appServer.getService("AppMageCompositorService");
      const configService = () => this.appServer.getService("OSConfigurationService");
      // Runs from compositor events, outside any request: the session's own user (this server runs as it).
      const owner = async () => { const config = await configService(); return { config, user: config.identity.getDaemonUser() }; };
      // protected-place: where windows were last, nothing secret
      const file = async () => { const { config, user } = await owner(); return path.join(config.getCurrentUserConfigDir(user), "window-memory.json"); };
      let apps = null;
      let appsAt = 0;
      const registered = async () => {
        if (!apps || Date.now() - appsAt > 30000) { apps = await this.getRegisteredApps(); appsAt = Date.now(); }
        return apps || [];
      };
      this._windowMemory = new WindowMemory({
        compositor,
        openSession: () => new CompositorSession({ resolveSocketPath: async () => (await compositor()).ensureSocketPath(), log: this.log }),
        appOf: async (view) => (await this.appOfView(view, await registered()))?.id || null,
        skip: (appId) => this.windowMemorySkips(appId, apps || []),
        behavior: async () => { const { config, user } = await owner(); return (await config.getSettings("desktop-behavior", user).catch(() => null)) || {}; },
        store: { read: async () => readJsonFile(await file(), null), write: async (state) => writeJsonAtomic(await file(), state, { rebuildable: true }) },
        launch: async (appId) => {
          const result = await (await this.appServer.getService("DesktopAppRegistryService")).launchApp(appId);
          if (result?.success === false) throw new Error(result.error || "launch failed");
          return result;
        },
        // One marker per compositor start: the IPC socket is created anew each time.
        markerOf: async () => {
          const socket = await (await compositor()).ensureSocketPath();
          if (!socket) return null;
          const info = await stat(socket);
          return `${socket}|${Math.round(info.ctimeMs)}`;
        },
        log: this.log,
        timers: unref,
      });
    }
    return this._windowMemory;
  }

  /** The registered app a compositor view belongs to, or null (the shell's own surfaces). */
  appOfView(view, apps) {
    const title = String(view?.title || "");
    const hosted = title.includes("AppMageOS - ") ? title.split("AppMageOS - ").pop().trim() : null;
    if (hosted) return apps.find((app) => String(app.id).toLowerCase() === hosted.toLowerCase()) || null;
    if (!view?.appId || ["com.appmage.shell", "org.appmage.desktop"].includes(view.appId) || view.appId.startsWith("com.appmage.shell")) return null;
    return this.findAppForCompositorWindow({ app_id: view.appId, title }, apps) || null;
  }

  /** Apps whose windows are not remembered or snapped: one in mini mode, a resident app (its modes place it). */
  windowMemorySkips(appId, apps) {
    if (ResidentWindows.isResident(apps.find((a) => a.id === appId))) return true;
    for (const w of this._windowModes?.windows?.values?.() || []) if (w.appId === appId && w.mode === "mini") return true;
    return false;
  }

  async describeWindowMemory() {
    const memory = await this.windowMemory().describe();
    const config = await this.appServer.getService("OSConfigurationService");
    const behavior = (await config.getSettings("desktop-behavior").catch(() => null)) || {};
    return { ok: true, ...memory, options: memoryOptions(behavior) };
  }

  async forgetWindowMemory({ app = null } = {}) {
    let appId = app;
    if (app) {
      const apps = await this.getRegisteredApps();
      appId = appByName(apps, app)?.id || app;
    }
    if (!appId) return this.windowMemory().forget(null);
    // "Stop remembering where X goes": people don't tell the place they chose from where it was
    // last, so forgetting one app forgets both (2026-12-06: forgetWindowMemory left the chosen
    // place, and the reply said it was forgotten).
    const [memory, place] = await Promise.all([this.windowMemory().forget(appId), (await this._places()).forget({ app: appId })]);
    return { ...memory, placeForgotten: Boolean(place?.forgotten) };
  }

  /** Remembered window places, tiling and saved layouts (WindowPlaces). */
  windowPlaces() {
    if (!this._windowPlaces) {
      let apps = [];
      this._windowPlaces = new WindowPlaces({
        compositor: () => this.appServer.getService("AppMageCompositorService"),
        windows: this,
        settings: () => this.appServer.getService("OSConfigurationService"),
        launch: async (appId) => {
          const result = await (await this.appServer.getService("DesktopAppRegistryService")).launchApp(appId);
          if (result?.success === false) throw new Error(result.error || "launch failed");
          return result;
        },
        appByName: (name) => appByName(apps, name),
        // events: desktop-window-places-changed
        emit: (event, data) => this.appServer?.io?.emit?.(event, data),
        log: this.log,
      });
      // App names resolve against the installed apps; refreshed on each use below.
      this._refreshPlaceApps = async () => { apps = await (await this.appServer.getService("DesktopAppRegistryService")).getApps().catch(() => apps); };
    }
    return this._windowPlaces;
  }

  async _places() {
    const places = this.windowPlaces();
    await this._refreshPlaceApps();
    return places;
  }

  async rememberWindowPlace(request) { return (await this._places()).remember(request); }
  async forgetWindowPlace(request) {
    const place = await (await this._places()).forget(request);
    // Both memories of one app, as forgetWindowMemory does: it opens where the desktop puts it.
    if (place?.app) await this.windowMemory().forget(place.app).catch(() => null);
    return place;
  }
  async listWindowPlaces() { return (await this._places()).list(); }
  async tileWindows(request) { return (await this._places()).tile(request); }
  async saveWindowLayout(request) { return (await this._places()).saveLayout(request); }
  async restoreWindowLayout(request) { return (await this._places()).restoreLayout(request); }
  async deleteWindowLayout(request) { return (await this._places()).deleteLayout(request); }

  /**
   * Called by a launch before the window is created: tells the compositor where the app's next
   * window goes, so it appears there instead of centred and then moving. A mini start (wake word)
   * goes to its mini corner, or where the user last dragged it; otherwise a layout being restored
   * or the app's remembered place. Nothing when the app's window is already open (it is reused).
   */
  async prepareLaunchPlacement(app, { startsMini = false, reuse = false } = {}) {
    try {
      const compositor = await this.appServer.getService("AppMageCompositorService");
      const methods = new Set((await compositor.call("list-methods").catch(() => null))?.methods || []);
      if (!methods.has("appmage/place-next")) return null; // an older plugin: a fresh login loads the new one
      if (reuse && findAppWindow(await this.listWindows(), app.id)) return null;
      let request = null;
      if (startsMini) {
        const anchor = await this.miniAnchorFor(app.id);
        const last = this.windowModes().lastMini.get(app.id);
        request = last && last.anchor === anchor
          ? { appId: app.id, x: last.x, y: last.y, width: app.mini.width, height: app.mini.height }
          : { appId: app.id, corner: anchor, margin: MARGIN, width: app.mini.width, height: app.mini.height };
      } else {
        // A layout being restored or a place the person chose, else where it was last.
        request = await this.windowPlaces().launchPlacement(app.id) || await this.windowMemory().launchPlacement(app);
      }
      if (!request) return null;
      const reply = await compositor.call("appmage/place-next", request);
      if (reply?.error) { this.log.warn(`place-next refused for ${app.id}: ${reply.error}`); return null; }
      return request;
    } catch (error) {
      this.log.warn(`Launch placement for ${app.id} failed: ${error.message}`);
      return null;
    }
  }

  /** Work-along layouts (the Assistant's arrange_windows). */
  windowLayout() {
    if (!this._windowLayout) {
      this._windowLayout = new WindowLayout({
        compositor: () => this.appServer.getService("AppMageCompositorService"),
        reducedMotion: () => this.prefersReducedMotion(),
        // events: desktop-window-layout-changed
        emit: (event, data) => this.appServer?.io?.emit?.(event, data),
        log: this.log,
      });
    }
    return this._windowLayout;
  }

  async arrangeWindows({ threadId = "user", layout, app, secondApp }) {
    return this.windowLayout().arrange(threadId, { layout, app, secondApp });
  }

  async performWindowAction({ id, action, expectedIncarnation }) {
    if (!id || !action) {
      throw new Error("Window id and action are required.");
    }

    const response = await askWindowBridge("/action", { body: { id, action, ...(expectedIncarnation === undefined ? {} : { expectedIncarnation }) } });
    const result = response.value;
    if (!response.ok || result.ok === false) {
      throw Object.assign(new Error(`Compositor action failed: ${result.code || response.status}`),
        { code: result.code || "COMPOSITOR_ACTION_FAILED", outcome: result.outcome });
    }
    return result;
  }

  /** Act on an app's window by naming the app; confirmed against the live windows. */
  async windowAction(request) {
    return windowAction(this, request);
  }

  /** Snap an app's window to a side, keep it on top, or move it to a workspace; confirmed. */
  /** Place an app's window; an app with no window is opened there (WindowPlaces.place). */
  async placeWindow(request) {
    if (typeof request?.monitor === "string") {
      const picked = pickMonitor(await monitorsOf(this.appServer), request.monitor);
      if (picked.error) return { ok: false, verified: false, code: "NO_SUCH_MONITOR", error: picked.error };
      request = { ...request, monitor: picked };
    }
    return (await this._places()).place(request);
  }

  /** A window of the window list by its id, else the one in front: {win, view, compositor}, or {error}. */
  async _windowAndView(id) {
    const windows = await this.listCompositorWindows();
    const win = id ? windows.find((w) => String(w.compositorId || w.id) === String(id)) : windows.find((w) => w.active && !w.minimized);
    const compositor = await this.appServer.getService("AppMageCompositorService");
    const view = win && viewFor(await compositor.listViews(), win);
    return view ? { win, view, compositor } : { error: { ok: false, code: "NO_WINDOW", error: id ? "That window is not open any more." : "No window is in front." } };
  }

  /** A window (by its id, or the one in front) to another monitor, with the keyboard, or to a part of its own. */
  async arrangeWindow({ id, monitor, slot }) {
    const picked = monitor ? pickMonitor(await monitorsOf(this.appServer), monitor) : null;
    if (picked?.error) return { ok: false, code: "NO_SUCH_MONITOR", error: picked.error };
    const { win, view, compositor, error } = await this._windowAndView(id);
    if (error) return error;
    if (picked) return moveToMonitor(compositor, { id: Number(view.id), ...picked, focus: true });
    return this.placeWindow({ app: win.appId, windowId: win.id, slot });
  }

  /**
   * An app's second window on another monitor, full screen, with the keyboard left where it was: slides on the
   * projector while the notes stay on the laptop (openOnOtherMonitor in the app SDK).
   */
  async openOnOtherMonitor({ appId, fullscreen = true, ...options }, { waitMs = 8000 } = {}) {
    if ((await monitorsOf(this.appServer)).length < 2) return { ok: false, code: "NO_MONITOR_THERE", error: "There is no other monitor to show it on." };
    const before = (await this.listCompositorWindows()).find((w) => w.active && !w.minimized);
    const { windowInstanceId } = await (await this.appServer.getService("DesktopAppRegistryService")).launchApp(appId, { ...options, startupIntent: "new" });
    const until = Date.now() + waitMs;
    let win = null;
    while (windowInstanceId && !win && Date.now() < until) {
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      win = (await this.listCompositorWindows()).find((w) => w.windowInstanceId === windowInstanceId && Number.isInteger(w.viewId));
    }
    if (!win) return { ok: false, code: "NO_WINDOW", error: "The window did not open.", windowInstanceId };
    const moved = await moveToMonitor(await this.appServer.getService("AppMageCompositorService"), { id: win.viewId, direction: "next" });
    if (!moved.ok) return { ...moved, windowInstanceId };
    const id = String(win.compositorId || win.id);
    if (fullscreen) await this.performWindowAction({ id, action: "fullscreen" });
    if (before) await this.performWindowAction({ id: String(before.compositorId || before.id), action: "activate" });
    return { ...moved, windowInstanceId };
  }

  /** The window in front to the left or right side; pressed again, the next sensible width there. */
  async snapWindow(side) {
    const { win, view, compositor, error } = await this._windowAndView();
    if (error) return error;
    const now = await compositor.call("appmage/set-view-geometry", { id: Number(view.id), query: true });
    if (!now?.workarea) return { ok: false, code: "COMPOSITOR_REFUSED", error: String(now?.error || "No work area") };
    return this.placeWindow({ app: win.appId, windowId: win.id, slot: nextSnap(now.workarea, now, side) });
  }

  /**
   * Show the desktop (minimize every visible window) or bring those windows back. With `show`
   * (true/false) it sets that state, so asking twice changes nothing; without it, it toggles.
   * Corpus run 7, 2026-12-05: the result said showingDesktop: false right after hiding
   * the windows, the agent toggled again, and the desktop was hidden again.
   */
  async toggleShowDesktop({ show } = {}) {
    const windows = await this.listCompositorWindows();
    const anyVisible = windows.some(w => !w.minimized);
    const wanted = typeof show === "boolean" ? show : anyVisible;
    if (wanted === !anyVisible) return { success: true, showingDesktop: wanted, changed: false, verified: true };

    if (wanted) {
      this.minimizedByShowDesktop = [];
      for (const win of windows) {
        if (!win.minimized) {
          try {
            await this.performWindowAction({ id: win.id, action: "minimize" });
            this.minimizedByShowDesktop.push(win.id);
          } catch (e) {
            this.log.warn(`Failed to minimize window ${win.id}:`, e);
          }
        }
      }
    } else {
      for (const id of this.minimizedByShowDesktop) {
        try {
          await this.performWindowAction({ id, action: "unminimize" });
        } catch (e) {
          this.log.warn(`Failed to unminimize window ${id}:`, e);
        }
      }
      this.minimizedByShowDesktop = [];
    }
    const showingDesktop = !(await this.listCompositorWindows()).some(w => !w.minimized);
    return { success: true, showingDesktop, changed: true, verified: showingDesktop === wanted };
  }

  transientTarget(role = "system_overlay") {
    const socketId = (role === "dialog_overlay" && this.dialogHostSocketId)
      ? this.dialogHostSocketId
      : this.transientHostSocketId;
    return socketId
      ? this.appServer?.io?.sockets?.sockets?.get?.(socketId)
      : null;
  }

  async awaitTransientTarget(role = "system_overlay", timeoutMs = 500) {
    const ready = this.transientTarget(role);
    if (ready) return ready;
    this.appServer?.io?.emit("transient-surface-host-discovery");
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
      const target = this.transientTarget(role);
      if (target) return target;
    }
    return null;
  }

  /** `found` receives the source window's monitor and unconverted rectangle: the overlay may have to move there first. */
  async resolveTransientAnchor(source = {}, anchor = {}, found = {}) {
    const rect = {
      x: Number(anchor.x) || 0,
      y: Number(anchor.y) || 0,
      width: Math.max(0, Number(anchor.width) || 0),
      height: Math.max(0, Number(anchor.height) || 0)
    };
    if (source.coordinateSpace !== "window") return rect;
    try {
      const compositor = await this.appServer.getService("AppMageCompositorService");
      // Window geometry changes independently of workspace selection, so a
      // cached workspace snapshot is not authoritative for popover anchors.
      const state = await compositor.refresh();
      const compositorWindows = (state?.targets || []).flatMap(target =>
        (target.windows || []).map(win => ({ ...win, output: target.output }))
      );
      let apps = [];
      try {
        apps = (await this.listAvailableApps()) || [];
      } catch {}
      const ofApp = win => {
        if (source.appId) {
          const winAppId = win.appId || win.app_id;
          if (winAppId === source.appId) return true;
          if (String(win.title || "").endsWith(` - AppMageOS - ${source.appId}`)) return true;
          if (apps.length > 0) {
            const matchedApp = this.findAppForCompositorWindow(win, apps);
            if (matchedApp?.id === source.appId) return true;
          }
        }
        return false;
      };
      // An app can have several windows: the very one that asked, then the app's active one, then any of it.
      const owner = compositorWindows.find(win => source.windowInstanceId && String(win.title || "").includes(source.windowInstanceId))
        || compositorWindows.find(win => win.active && ofApp(win)) || compositorWindows.find(ofApp)
        || (source.appId ? compositorWindows.find(win => win.active) : null);

      if (owner) {
        found.output = owner.output || null;
        found.anchorSpace = { origin: { x: Number(owner.x) || 0, y: Number(owner.y) || 0 }, rect, sourceDpr: source.devicePixelRatio };
        return windowAnchorInHost({ origin: owner, insets: this.transientViewportInsets || {}, rect, sourceDpr: source.devicePixelRatio, hostScale: this.transientViewportScale });
      }
    } catch (error) {
      this.log?.debug?.("Authoritative compositor geometry unavailable for transient anchor.", error);
    }
    const windows = await this.listCompositorWindows();
    const owner = windows.find(win => source.windowInstanceId && (win.windowInstanceId === source.windowInstanceId || String(win.title || "").includes(source.windowInstanceId)))
      || windows.find(win => win.active && source.appId && win.appId === source.appId)
      || windows.find(win => source.appId && win.appId === source.appId)
      || windows.find(win => win.active);
    if (!owner) throw new Error("TRANSIENT_SOURCE_WINDOW_NOT_FOUND");
    return windowAnchorInHost({ origin: owner, rect, sourceDpr: source.devicePixelRatio, hostScale: this.transientViewportScale });
  }

  /** The monitor an overlay opens on (TransientPlace); null leaves it where it is. */
  async overlayPlace(source = {}, windowOutput = null, component = null) {
    const compositor = await Promise.resolve(this.appServer?.getService?.("AppMageCompositorService")).catch(() => null);
    return transientPlace({ source, windowOutput, compositor, component });
  }

  async openTransientSurface(request = {}, { requester = null, socketId = null } = {}) {
    const allowedComponents = new Set([
      "launcher", "quick", "calendar", "context_menu", "tasks", "cloudsync", "systemmonitor", "screenshot",
      "keyring_prompt", "workspaces", "app_shell_menu", "browser_panel", "resource_picker", "dialog", "agent", "window_preview",
      "displays", // Super+P
      "shortcuts", // TASK-661: the Super+/ keyboard shortcut sheet
      // The capture countdown, recording frame and after-capture thumbnail (lane "ambient": a dock hover card does not replace it)
      "capture_card", "quick_look"
    ]);
    if (!allowedComponents.has(request.component)) throw new Error("TRANSIENT_COMPONENT_NOT_REGISTERED");
    // The camera's picture is opened by the Screenshot tool itself, which lives in the overlay's own page; by nobody else.
    if (request.component === "capture_card" && request.props?.camera && !(socketId && socketId === this.transientHostSocketId)) throw Object.assign(new Error("Only Screenshot shows the camera in a recording"), { code: "CAMERA_NOT_ALLOWED" });
    if (await this.isSessionLocked()) throw sessionLockedError();
    const ensureDeadline = () => {
      if (request.notAfter !== undefined && (!Number.isFinite(request.notAfter) || request.notAfter <= Date.now())) throw Object.assign(new Error("Popup preparation deadline elapsed"), { code: "COMMAND_TIMEOUT" });
    };
    ensureDeadline();
    const ensureIdle = () => {
      if (request.requireIdle && this.activeTransientByLane.size) throw Object.assign(new Error("A user popup is already active"), { code: "CONTROL_NOT_ACTIONABLE" });
    };
    ensureIdle();
    const controllerService = request.expectedController ? await this.appServer.getService("UiControllerService") : null;
    const ensureController = target => {
      if (!controllerService) return;
      const exact = controllerService.resolveTarget(request.expectedController);
      if (!exact.socket || exact.socket.id !== target?.id) throw Object.assign(new Error("Transient host incarnation changed"), { code: "STALE_TARGET" });
    };
    const lane = request.lane || "interactive";
    const targetRole = ["resource_picker","dialog"].includes(request.component)
      ? (this.dialogHostSocketId ? "dialog_overlay" : "system_overlay")
      : "system_overlay";
    // Shell-owned interactive surfaces live on Layer::Overlay and remain
    // available above the Layer::Top app-dialog host. App modality must not
    // disable Launcher, Quick Settings, context menus or accessibility UI.
    const requestId = request.requestId || crypto.randomUUID();
    if (socketId && request.lane === "modal") {
      this._uiControllers = await this.appServer.getService("UiControllerService").catch(() => null);
      this._residents = (await this.appServer.getService("DesktopAppRegistryService").catch(() => null))?.residentWindows?.();
    }
    const askerPage = socketId && request.lane === "modal" ? this.transientAskers.page(socketId) : null;
    const active = this.activeTransientByLane.get(lane);
    const isSameSource = active && (
      (!request.source?.appId || active.source?.appId === request.source.appId) &&
      (!request.source?.windowInstanceId || active.source?.windowInstanceId === request.source.windowInstanceId)
    );
    if (request.behavior?.toggle && active?.component === request.component && isSameSource) {
      await this.closeTransientSurface({ requestId: active.requestId, generation: active.generation, reason: "toggled" });
      return { success: true, component: request.component, lane, visible: false, toggled: true };
    }
    const generation = ++this.transientGeneration;
    if (lane === "modal") {
      const interactive = this.activeTransientByLane.get("interactive");
      if (interactive) {
        this.transientTarget()?.emit("transient-surface-close", { requestId: interactive.requestId, generation: interactive.generation, reason: "suspended-by-modal" });
        this.activeTransientByLane.delete("interactive");
        this.emitTransientResult({ requestId: interactive.requestId, generation: interactive.generation, reason: "suspended-by-modal" });
      }
    }
    const previous = this.activeTransientByLane.get(lane);
    // A centered surface (a desktop dialog: logout, restart) has no anchor to place, so no window
    // needs to be open or focused for it (live 2026-12-06: with no window active the
    // dialog failed with TRANSIENT_SOURCE_WINDOW_NOT_FOUND and fell back to a native dialog).
    const found = {};
    const resolvedAnchor = request.placement === "center"
      ? await this.resolveTransientAnchor(request.source, request.anchor, found).catch(() => ({ x: 0, y: 0, width: 0, height: 0 }))
      : await this.resolveTransientAnchor(request.source, request.anchor, found);
    const place = await this.overlayPlace(request.source, found.output, request.component);
    const openedAt = Date.now();
    const deadlineMs = Number(request.deadlineMs);
    if (requester) (this.transientRequesters ||= new Map()).set(requestId, requester);
    // The owner is only ever a panel applet's menu (PanelMenuBar): anything else is dropped, so no other
    // surface can arm the panel's hover-switching.
    const owner = request.owner?.kind === "panel-applet" && typeof request.owner.panelId === "string" && typeof request.owner.appletId === "string"
      ? { kind: "panel-applet", panelId: request.owner.panelId, appletId: request.owner.appletId }
      : null;
    const record = {
      ...request, owner, requestId, generation, lane, targetRole, resolvedAnchor, openedAt, place,
      ...(found.anchorSpace ? { anchorSpace: found.anchorSpace } : {}),
      // Ordinary menus are user-owned and remain open until dismissal. A
      // deadline is an explicit caller contract for time-sensitive surfaces,
      // not a blanket auto-close timer.
      expiresAt: Number.isFinite(deadlineMs) && deadlineMs > 0
        ? openedAt + Math.min(300000, Math.max(1000, deadlineMs))
        : null
    };
    if (lane === "modal" && previous) {
      if (this.transientModalQueue.length >= 32) throw new Error("TRANSIENT_MODAL_QUEUE_FULL");
      this.transientModalQueue.push(record);
      this.transientAskers.watch(requestId, socketId, askerPage);
      return { success:true, requestId, generation, lane, queued:true };
    }
    const target = this.transientTarget(targetRole) || await this.awaitTransientTarget(targetRole);
    // No awaits between these checks and publication: never replace a newer popup
    // or deliver an exact-target request to a freshly reconnected host.
    ensureDeadline();
    ensureIdle();
    ensureController(target);
    if (this.sessionLock?.locked) throw sessionLockedError(); // locked while this was being prepared
    // Not recorded as open: a dialog nobody could see would hold back every later one until its deadline.
    if (!target) throw new Error("TRANSIENT_HOST_UNAVAILABLE");
    if (previous) target.emit("transient-surface-close", { requestId: previous.requestId, generation: previous.generation, reason: "replaced" });
    this.activeTransientByLane.set(lane, record);
    this._armTransientExpiry(record);
    this.transientAskers.watch(requestId, socketId, askerPage);
    target.emit("transient-surface-open", record);
    this.appServer?.io?.emit("transient-surface-open", record);
    this._noteTransient("open", record);
    this._expectShown(record);
    return { success: true, requestId, generation, lane };
  }

  async activateNextModal() {
    if (this.activeTransientByLane.has("modal") || this.sessionLock?.locked) return;
    const record=this.transientModalQueue.shift();
    if (!record) return;
    if (record.expiresAt && Date.now() >= record.expiresAt) {
      this.emitTransientResult({requestId:record.requestId,generation:record.generation,reason:"timeout"});
      return this.activateNextModal();
    }
    const target=this.transientTarget(record.targetRole)||await this.awaitTransientTarget(record.targetRole);
    if (!target) {
      this.emitTransientResult({requestId:record.requestId,generation:record.generation,reason:"host-unavailable"});
      return this.activateNextModal();
    }
    this.activeTransientByLane.set("modal",record);
    this._armTransientExpiry(record);
    target.emit("transient-surface-open",record);
    this.appServer?.io?.emit("transient-surface-open",record);
    this._noteTransient("open", record);
    this._expectShown(record);
  }

  /**
   * A surface that must not be missed (a question, PersonQuestion.js) ends as "not-shown" unless the overlay reports it on
   * the screen (noteTransientShown). Without this a question nobody saw timed out as the person's refusal.
   */
  _expectShown(record) {
    if (record?.mustShow !== true) return;
    const timer = setTimeout(() => {
      (this.transientShownTimers ||= new Map()).delete(record.requestId);
      this.log.warn("A surface did not reach the screen", { component: record.component, requestId: record.requestId });
      this.closeTransientSurface({ requestId: record.requestId, generation: record.generation, reason: "not-shown" }).catch(() => {});
    }, SHOWN_WITHIN_MS);
    timer.unref?.();
    (this.transientShownTimers ||= new Map()).set(record.requestId, timer);
  }

  /** The overlay host drew the surface and the shell confirmed that the overlay is on a monitor. */
  async noteTransientShown({ requestId, generation }) {
    const entry = [...this.activeTransientByLane.values()].find(item => item.requestId === requestId);
    if (!entry || entry.generation !== generation) return { success: false, stale: true };
    clearTimeout(this.transientShownTimers?.get(requestId));
    this.transientShownTimers?.delete(requestId);
    return { success: true };
  }

  /**
   * A surface with a deadline closes at it. Before (live 2026-12-06) expiry was only
   * checked when the window list changed: with no window activity an answered-by-timeout modal
   * dialog stayed "active" on the server and every later dialog queued behind it unseen.
   */
  _armTransientExpiry(record) {
    if (!Number.isFinite(record?.expiresAt)) return;
    const timer = setTimeout(() => {
      this.closeTransientSurface({ requestId: record.requestId, generation: record.generation, reason: "timeout" }).catch(() => {});
    }, Math.max(0, record.expiresAt - Date.now()));
    timer.unref?.();
  }

  /** Who asked for the open surfaces, and whether they are still there (desktop/TransientAskers.js). */
  get transientAskers() {
    return (this._transientAskers ||= new TransientAskers({
      sockets: () => this.appServer?.io?.sockets?.sockets,
      clients: () => this._uiControllers?.clients,
      isHidden: (id) => [...(this._residents?.windows?.values() || [])].some((window) => window.windowInstanceId === id),
      gone: (requestId) => {
        const entry = [...this.activeTransientByLane.values(), ...(this.transientModalQueue || [])].find((item) => item.requestId === requestId);
        if (entry) this.closeTransientSurface({ requestId, generation: entry.generation, reason: "source-destroyed" }).catch(() => {});
      }
    }));
  }

  /** Takes away what a closed window asked, also what still waits behind another question, and what is past its deadline. */
  async reconcileTransientSources(windows = []) {
    const now = Date.now(), gone = this.transientAskers.windows(windows), closes = [];
    // The waiting ones first, or one of them would come up only to go again.
    for (const entry of [...(this.transientModalQueue || []), ...this.activeTransientByLane.values()]) {
      const sourceGone = gone(entry);
      if (sourceGone || (Number.isFinite(entry.expiresAt) && now >= entry.expiresAt)) {
        closes.push(this.closeTransientSurface({ requestId: entry.requestId, generation: entry.generation, reason: sourceGone ? "source-destroyed" : "timeout" }));
      }
    }
    await Promise.all(closes);
  }

  async updateTransientSurface({ requestId, generation, patch = {} }) {
    const entry = [...this.activeTransientByLane.values()].find(item => item.requestId === requestId);
    if (!entry || entry.generation !== generation) return { success: false, stale: true };
    if (entry.component === "capture_card" && patch.props?.camera) throw Object.assign(new Error("Only Screenshot shows the camera in a recording"), { code: "CAMERA_NOT_ALLOWED" });
    const next = { ...entry, props: { ...(entry.props || {}), ...(patch.props || {}) } };
    this.activeTransientByLane.set(entry.lane, next);
    this.transientTarget(entry.targetRole)?.emit("transient-surface-update", { requestId, generation, patch });
    return { success: true };
  }

  /**
   * Where the open surface's card is on screen (logical pixels), reported by the overlay host once it has laid
   * the card out. Kept on the record and sent to every client; the panel's menu bar uses it for its safe triangle.
   */
  async noteTransientGeometry({ requestId, generation, rect, screen }) {
    const entry = [...this.activeTransientByLane.values()].find(item => item.requestId === requestId);
    if (!entry || entry.generation !== generation) return { success: false, stale: true };
    const num = value => (Number.isFinite(Number(value)) ? Number(value) : 0);
    const geometry = {
      rect: { x: num(rect?.x), y: num(rect?.y), width: Math.max(0, num(rect?.width)), height: Math.max(0, num(rect?.height)) },
      screen: { width: Math.max(0, num(screen?.width)), height: Math.max(0, num(screen?.height)) }
    };
    this.activeTransientByLane.set(entry.lane, { ...entry, geometry });
    this.appServer?.io?.emit?.("transient-surface-geometry", { requestId, generation, ...geometry });
    return { success: true };
  }

  async closeTransientSurface({ requestId, generation, reason = "programmatic" }) {
    const waiting = this.transientModalQueue?.findIndex(item => item.requestId === requestId && item.generation === generation) ?? -1;
    if (waiting >= 0) { // a dialog behind another one: it never opens
      this.transientModalQueue.splice(waiting, 1);
      this.emitTransientResult({ requestId, generation, reason });
      return { success: true };
    }
    const entry = [...this.activeTransientByLane.values()].find(item => item.requestId === requestId);
    if (!entry || entry.generation !== generation) return { success: false, stale: true };
    this.activeTransientByLane.delete(entry.lane);
    this.transientTarget(entry.targetRole)?.emit("transient-surface-close", { requestId, generation, reason });
    this.emitTransientResult({ requestId, generation, reason });
    if (entry.lane === "modal") void this.activateNextModal();
    return { success: true };
  }

  async dismissTransientSurface({ lane = "interactive", reason = "programmatic", component = null, sourceWindowInstanceId = null } = {}) {
    const entry = this.activeTransientByLane.get(lane);
    if (!entry) return { success: true, visible: false, alreadyClosed: true };
    if (component && entry.component !== component) return { success: false, stale: true };
    if (sourceWindowInstanceId && entry.source?.windowInstanceId !== sourceWindowInstanceId) return { success: false, stale: true };
    return this.closeTransientSurface({ requestId: entry.requestId, generation: entry.generation, reason });
  }

  /**
   * Watches popups and dialogs as they show and end ({change: "open"|"end", record|result}); returns the unwatch
   * function. A recorded take keeps them (CaptureService), so a take with an error dialog over it is caught.
   */
  observeTransients(fn) {
    (this.transientObservers ||= new Set()).add(fn);
    return () => this.transientObservers.delete(fn);
  }

  _noteTransient(change, data) {
    for (const fn of this.transientObservers ?? []) { try { fn(change, data); } catch (error) { this.log.warn("transient observer failed", { error: error?.message }); } }
  }

  /** Every transient request ends here (action, close, timeout, replaced, host gone). */
  emitTransientResult(result) {
    clearTimeout(this.transientShownTimers?.get(result?.requestId));
    this.transientShownTimers?.delete(result?.requestId);
    this._noteTransient("end", result);
    // The person's own surfaces (event-topics.js) learn that a surface ended, by its ids only (never what was chosen): the panel
    // that opened a menu keeps it as "open" until told, and "transient-surface-close" goes to the
    // overlay host alone. A quick-settings menu closed with Escape left the panel thinking it was
    // open, so the next click toggled it "closed" and nothing opened (s10 on a test laptop, 2026-12-11).
    this.appServer?.io?.emit?.("transient-surface-ended", { requestId: result?.requestId ?? null, generation: result?.generation ?? null, reason: result?.reason ?? null });
    // Only to the connection that opened the request and others of the same app and person: a
    // result can carry what the person chose (picked file paths), and other apps must not see it.
    // Requests opened on the server (permission prompt, file picker) end in their waiter only.
    const requester = this.transientRequesters?.get(result?.requestId) || null;
    this.transientRequesters?.delete(result?.requestId);
    const io = this.appServer?.io;
    if (typeof io?.emitWhere === "function") {
      // A shared system id ("user-session-server", the default of every OS client and os-cfg) is no
      // app of its own: then only the exact opening connection gets it.
      const ownApp = Boolean(requester?.appId) && !SHARED_CALLER_IDS.has(requester.appId);
      io.emitWhere("transient-surface-result", result, (identity) => Boolean(requester) && (identity === requester
        || (ownApp && identity?.appId === requester.appId && identity?.userId === requester.userId)));
    } else {
      io?.emit?.("transient-surface-result", result); // an app server without per-connection delivery
    }
    const resolve = this.transientResultWaiters?.get(result?.requestId);
    if (resolve) { this.transientResultWaiters.delete(result.requestId); resolve(result); }
  }

  /**
   * Server-side wait for a transient request's end (the permission prompt). Register
   * before opening, with the requestId passed to openTransientSurface, so no result is missed.
   */
  awaitTransientResult(requestId) {
    this.transientResultWaiters ||= new Map();
    return new Promise((resolve) => this.transientResultWaiters.set(requestId, resolve));
  }

  /** Drop a waiter whose open failed. */
  forgetTransientResult(requestId) {
    this.transientResultWaiters?.delete(requestId);
  }

  get chosenFiles() { return this.config?.chosenFiles || chosenFiles; }

  async triggerTransientAction({ requestId, generation, action, payload = null }) {
    const entry = [...this.activeTransientByLane.values()].find(item => item.requestId === requestId);
    if (!entry || entry.generation !== generation) return { success: false, stale: true };
    this.activeTransientByLane.delete(entry.lane);
    const result = { requestId, generation, reason: "action", action, payload };
    // The person's finished choice in the save window (after "Replace it?"), noted for the app that opened the window.
    if (entry.component === "resource_picker" && entry.props?.mode === "save-file" && action === "confirm") {
      await this.chosenFiles.note(this.transientRequesters?.get(requestId)?.appId, payload?.path).catch((error) => this.log.warn("The chosen file could not be noted", { code: error?.code }));
    }
    this.emitTransientResult(result);
    this.transientTarget(entry.targetRole)?.emit("transient-surface-close", result);
    if (entry.lane === "modal") void this.activateNextModal();
    return { success: true };
  }

  async interactTransientSurface({ requestId, generation, action, payload = null }) {
    const entry = [...this.activeTransientByLane.values()].find(item => item.requestId === requestId);
    if (!entry || entry.generation !== generation) return { success: false, stale: true };
    this.appServer?.io?.emit("transient-surface-interaction", { requestId, generation, action, payload });
    return { success: true };
  }

  async getRegisteredApps() {
    try {
      const registry = await this.appServer.getService("DesktopAppRegistryService");
      return registry.getApps();
    } catch {
      return [];
    }
  }

  normalizeCompositorWindow(win, apps) {
    const app = this.findAppForCompositorWindow(win, apps);
    let displayTitle = win.title || app?.name || win.app_id || "Window";
    if (displayTitle.includes(" - AppMageOS - ")) {
      displayTitle = displayTitle.split(" - AppMageOS - ")[0];
    }
    let windowInstanceId = null;
    if (displayTitle.includes(" | ")) {
      const parts = displayTitle.split(" | ");
      windowInstanceId = parts.pop();
      displayTitle = parts.join(" | ");
    }
    // An app that never set a title falls back to its reverse-DNS app id
    // ("org.appmage.Files"); people should see the app's name instead.
    const embeddedAppId = String(win.title || "").split(" - AppMageOS - ")[1]?.trim();
    if (!displayTitle.trim() || [app?.id, win.app_id, embeddedAppId].includes(displayTitle)) {
      displayTitle = app?.name || displayTitle;
    }
    return {
      id: win.id,
      compositorId: win.id,
      nativeIncarnation: win.incarnation || null,
      sequence: Number.isSafeInteger(win.sequence) ? win.sequence : null,
      appId: app?.id || win.app_id || win.id,
      nativeAppId: win.app_id || null,
      shellAppId: shellAppId(win),
      title: displayTitle,
      windowInstanceId: windowInstanceId,
      icon: app?.icon || win.app_id || "window",
      launchMode: "native",
      running: true,
      active: Boolean(win.active),
      minimized: Boolean(win.minimized),
      maximized: Boolean(win.maximized),
      fullscreen: Boolean(win.fullscreen)
      ,x: Number(win.x) || 0
      ,y: Number(win.y) || 0
      ,width: Number(win.width) || 0
      ,height: Number(win.height) || 0
      ,output: win.output || null
    };
  }

  findAppForCompositorWindow(win, apps) {
    // 1. Check our cached mapping first
    const incarnation = win.incarnation || null;
    const cached = this.appHostWindowMap.get(win.id);
    if (cached && cached.incarnation === incarnation) {
      const exact = apps.find(app => app.id === cached.appId);
      if (exact) return exact;
    }

    if (win.app_id === "com.appmage.shell.apphost" || win.app_id === "com.appmage.shell.desktop") {
      // 2. Parse from title: "AppMageOS - <app_id>" or "<title> - AppMageOS - <app_id>"
      if (win.title) {
        let targetAppId = null;
        if (win.title.startsWith("AppMageOS - ")) {
          targetAppId = win.title.substring("AppMageOS - ".length).trim();
        } else if (win.title.includes(" - AppMageOS - ")) {
          targetAppId = win.title.split(" - AppMageOS - ").pop().trim();
        }
        if (targetAppId) {
          const exact = apps.find(app => String(app.id).toLowerCase() === targetAppId.toLowerCase());
          if (exact) {
            this.appHostWindowMap.set(win.id, { appId: exact.id, incarnation });
            return exact;
          }
        }
      }
      // 3. Fallback title mapping: check if the title matches app ID or app Name
      if (win.title) {
        const titleNormalized = this.normalizeId(win.title);
        const matchByNameOrId = apps.find(app => {
          const id = this.normalizeId(app.id);
          const name = this.normalizeId(app.name);
          return id === titleNormalized || name === titleNormalized || String(app.id).toLowerCase().endsWith(`.${titleNormalized}`);
        });
        if (matchByNameOrId) {
          this.appHostWindowMap.set(win.id, { appId: matchByNameOrId.id, incarnation });
          return matchByNameOrId;
        }
      }
    }

    const rawAppId = String(win.app_id || "").trim().toLowerCase().replace(/\.desktop$/, "");
    const exact = apps.find(app => {
      const registeredId = String(app.id || "").trim().toLowerCase().replace(/\.desktop$/, "");
      return rawAppId === registeredId || rawAppId.startsWith(`com.appmage.shell.app.${registeredId}.window-`);
    });
    if (exact) return exact;
    // A provider's native window identity outranks an unrelated app's title.
    if (rawAppId) {
      const native = apps.find(app => Array.isArray(app.nativeAppIds) &&
        app.nativeAppIds.some(value => String(value).toLowerCase().replace(/\.desktop$/, "") === rawAppId));
      if (native) return native;
      // A bundled guest app has no standalone export. Keep it with its
      // desktop instead of borrowing a host app's identity from a shared title.
      const desktop = apps.find(app => app.launchMode === "box-desktop" &&
        app.nativeAppPrefixes?.some(prefix => prefix && rawAppId.startsWith(prefix.toLowerCase())));
      if (desktop) return desktop;
    }
    const appId = this.normalizeId(win.app_id);
    const title = this.normalizeId(win.title);

    return apps.find(app => {
      const id = this.normalizeId(app.id);
      const name = this.normalizeId(app.name);
      const icon = this.normalizeId(app.icon);
      const command = this.normalizeId(this.getExecutableName(app.command));
      return [id, name, icon, command].some(candidate => candidate && (candidate === appId || `${candidate}.desktop` === appId || candidate === title));
    });
  }

  normalizeId(value = "") {
    return String(value)
      .trim()
      .toLowerCase()
      .replace(/\.desktop$/, "")
      .replace(/^com\.appmage\.shell\.app\./, "")
      .replace(/^org\.appmage\./, "")
      .replace(/[^a-z0-9._-]+/g, "");
  }

  getExecutableName(command) {
    if (!command) return "";
    const trimmed = command.trim();
    const match = trimmed.match(/^"([^"]+)"|^'([^']+)'|^(\S+)/);
    const executable = match?.[1] || match?.[2] || match?.[3] || "";
    return path.basename(executable);
  }

  async requestContextMenu(payload) {
    if (this.appServer?.io) this.appServer.io.emit("desktop-context-menu-request", payload);
    return { success: true };
  }

  async triggerMenuAction(payload) {
    this.log.info("DesktopWindowService: Broadcasting context menu click event via socket");
    if (this.appServer?.io) {
      this.appServer.io.emit("desktop-context-menu-click", payload);
    }
    return { success: true };
  }

  /** Desktop-behavior.isolateWorkspaces (on unless set to false). */
  async isolateWorkspaces() {
    try {
      const config = await this.appServer.getService("OSConfigurationService");
      const behavior = await config.getSettings("desktop-behavior");
      return behavior?.isolateWorkspaces !== false;
    } catch {
      return true;
    }
  }

  /**
   * Which pinned list a dock read or change applies to: the current (or the given, 1-based)
   * workspace's own list when the dock shows only this workspace's windows, else the one global list.
   */
  async dockPinScope(workspace) {
    if (!(await this.isolateWorkspaces())) return pinScope({ isolate: false });
    let number = Number.isInteger(workspace) ? workspace : null;
    if (number === null) {
      const compositor = await this.appServer.getService("AppMageCompositorService").catch(() => null);
      const shown = () => compositor?.currentTarget?.(workspaceOutput(compositor.state) || null);
      const target = shown() || (await compositor?.refresh?.().catch(() => null), shown());
      number = workspaceNumber(target);
    }
    return pinScope({ isolate: true, workspace: number });
  }

  async getPinnedAppIds({ workspace } = {}) {
    try {
      const configService = await this.appServer.getService("OSConfigurationService");
      const dockSettings = await configService.getSettings("dock");
      const scope = await this.dockPinScope(workspace);
      if (scope.scope === "workspace") return pinnedFor(dockSettings, scope, this.pinnedAppIds);
      if (dockSettings && Array.isArray(dockSettings.pinnedAppIds)) {
        return dockSettings.pinnedAppIds;
      }
    } catch (err) {
      this.log.warn?.("Failed to get pinned apps from OSConfigurationService:", err);
    }
    return this.pinnedAppIds;
  }

  async peekDesktop({ active }) {
    if (this.appServer?.io) {
      this.appServer.io.emit("desktop-peek-state", { active });
    }
    return { success: true };
  }

  async setPinnedAppIds(ids, { workspace } = {}) {
    if (!Array.isArray(ids) || ids.length > 256 || new Set(ids).size !== ids.length || ids.some(id => typeof id !== "string" || !id.length || id.length > 256 || /[\u0000-\u001f\u007f]/u.test(id))) {
      throw Object.assign(new Error("Pinned application IDs must be a bounded unique list"), { code: "INVALID_COMMAND_INPUT" });
    }
    const pinnedAppIds = [...ids];
    const configService = await this.appServer.getService("OSConfigurationService");
    const dockSettings = await configService.getSettings("dock");
    const scope = await this.dockPinScope(workspace);
    await configService.saveSettings("dock", withPinned(dockSettings, scope, pinnedAppIds));
    if (scope.scope === "global") this.pinnedAppIds = pinnedAppIds;
    if (this.appServer?.io) {
      this.appServer.io.emit("desktop-dock-settings-updated", [...pinnedAppIds]);
    }
    return { success: true, ...(scope.scope === "workspace" ? { workspace: scope.workspace } : {}) };
  }

  /** An app that is gone comes off every dock list, the global one and each workspace's own. */
  async unpinFromEveryDockList(appId) {
    const configService = await this.appServer.getService("OSConfigurationService");
    let removed = false;
    await configService.updateSettingsStrict("dock", current => {
      const drop = ids => {
        if (!Array.isArray(ids) || !ids.includes(appId)) return ids;
        removed = true;
        return ids.filter(id => id !== appId);
      };
      const lists = current.workspacePinnedAppIds && typeof current.workspacePinnedAppIds === "object" ? current.workspacePinnedAppIds : null;
      return {
        ...current,
        ...(Array.isArray(current.pinnedAppIds) ? { pinnedAppIds: drop(current.pinnedAppIds) } : {}),
        ...(lists ? { workspacePinnedAppIds: Object.fromEntries(Object.entries(lists).map(([n, ids]) => [n, drop(ids)])) } : {})
      };
    });
    if (removed) {
      this.pinnedAppIds = this.pinnedAppIds.filter(id => id !== appId);
      this.appServer?.io?.emit("desktop-dock-settings-updated", await this.getPinnedAppIds());
    }
    return removed;
  }

  async setAppPinned({ appId, pinned, beforeAppId, workspace }) {
    if (typeof appId !== "string" || !appId.length || appId.length > 256 || /[\u0000-\u001f\u007f]/u.test(appId) || typeof pinned !== "boolean")
      throw Object.assign(new Error("Invalid app pin target/value"), { code: "INVALID_COMMAND_INPUT" });
    if (beforeAppId !== undefined && (!pinned || typeof beforeAppId !== "string" || !beforeAppId.length || beforeAppId.length > 256 || beforeAppId === appId || /[\u0000-\u001f\u007f]/u.test(beforeAppId)))
      throw Object.assign(new Error("Invalid pin placement anchor"), { code: "INVALID_COMMAND_INPUT" });
    const configService = await this.appServer.getService("OSConfigurationService");
    const scope = await this.dockPinScope(workspace);
    // A workspace without a list of its own starts from the global one.
    const listOf = settings => scope.scope === "workspace" ? pinnedFor(settings, scope, this.pinnedAppIds) : settings.pinnedAppIds;
    const saved = await configService.updateSettingsStrict("dock", current => {
      const ids = listOf(current) ?? [];
      if (!Array.isArray(ids) || ids.length > 256 || new Set(ids).size !== ids.length || ids.some(id => typeof id !== "string" || !id.length || id.length > 256 || /[\u0000-\u001f\u007f]/u.test(id)))
        throw Object.assign(new Error("Stored dock pin list is invalid"), { code: "INVALID_SETTINGS" });
      let next = pinned ? (ids.includes(appId) ? [...ids] : [...ids, appId]) : ids.filter(id => id !== appId);
      if (beforeAppId !== undefined) {
        if (!ids.includes(beforeAppId)) throw Object.assign(new Error("Pin placement anchor disappeared"), { code: "STALE_TARGET" });
        next = next.filter(id => id !== appId);
        next.splice(next.indexOf(beforeAppId), 0, appId);
      }
      if (next.length > 256) throw Object.assign(new Error("Dock pin limit reached"), { code: "CONTROL_NOT_ACTIONABLE" });
      return withPinned(current, scope, next);
    });
    const savedIds = listOf(saved) ?? [];
    if (savedIds.includes(appId) !== pinned || (beforeAppId !== undefined && savedIds.indexOf(appId) + 1 !== savedIds.indexOf(beforeAppId))) throw Object.assign(new Error("Dock pin readback failed"), { code: "VERIFICATION_FAILED" });
    if (scope.scope === "global") this.pinnedAppIds = [...savedIds];
    this.appServer?.io?.emit("desktop-dock-settings-updated", [...savedIds]);
    return { success: true, appId, pinned, pinnedAppIds: [...savedIds], ...(scope.scope === "workspace" ? { workspace: scope.workspace } : {}), verificationScope: "persisted-settings" };
  }
}
