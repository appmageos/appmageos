import { BaseService } from "../../../../user-session-server/src/runtime-kit/index.js";
import { openAssistantVoice } from "../desktop/AssistantVoiceSurface.js";
import { LevelKeys } from "../desktop/LevelKeys.js";
import { allowedWhileLocked } from "../desktop/SessionLock.js";

/**
 * Executes compositor-originated desktop shortcuts in the session backend.
 * The browser renders resulting state, but is not the delivery mechanism.
 */
/** The panels a shortcut shows or hides, and the lane each opens in. */
const SURFACE_OF = {
  launcher: { component: "launcher", lane: "interactive" },
  screenshot: { component: "screenshot", lane: "modal" },
  quick_settings: { component: "quick", lane: "interactive" },
  notifications: { component: "calendar", lane: "interactive" },
  tasks: { component: "tasks", lane: "interactive" },
  workspace_overview: { component: "workspaces", lane: "interactive" },
  shortcuts: { component: "shortcuts", lane: "interactive" },
  displays: { component: "displays", lane: "interactive" },
};

/** What each media key asks of the active player. */
const MEDIA_KEYS = {
  media_play_pause: { action: "toggle" },
  media_stop: { action: "stop" },
  media_next: { action: "next" },
  media_prev: { action: "previous" },
  media_seek_forward: { action: "seek", seconds: 10 },
  media_seek_backward: { action: "seek", seconds: -10 },
};

export default class DesktopShortcutService extends BaseService {
  /** The volume tick after a volume key (feedback sounds; off by default). */
  _volumeTick() {
    Promise.resolve(this.appServer.getService("AudioEngineService"))
      .then((audio) => audio?.playEvent?.("audio-volume-change"))
      .catch((error) => this.log.debug?.("Volume tick not played", { error: error?.message }));
  }

  /** The keys for loudness, the microphone and the brightness; the answer says the level after it. */
  async _levelKey(action) {
    this._levels ||= new LevelKeys(this.appServer, { log: this.log, volumeTick: () => this._volumeTick() });
    const { kind, unavailable, ...level } = await this._levels.press(action);
    if (!unavailable) return { action, success: true, ...level };
    const error = kind === "brightness" ? "The brightness of this screen can't be changed from the computer." : "No sound device answered.";
    return { action, success: false, code: "NOT_AVAILABLE", error };
  }

  /** Media keys act on whatever plays: a browser tab, the Media app, any MPRIS player. */
  async _mediaKey(action) {
    const playback = await this.appServer.getService("MediaPlaybackService");
    const result = await playback.control(MEDIA_KEYS[action]);
    if (!result?.ok) this.log.info("Media key had no effect", { action, code: result?.code, player: result?.player });
    return { action, success: result?.ok === true, ...(result?.code ? { code: result.code, error: result.error } : {}) };
  }

  async execute(rawAction, { open, view } = {}) {
    const action = String(rawAction || "").trim();
    if (!action) throw new Error("Shortcut action is required");
    if (!allowedWhileLocked(action)) {
      const desktop = await this.appServer.getService("DesktopWindowService");
      if (await desktop?.isSessionLocked?.()) {
        this.log.info("Shortcut ignored: the screen is locked", { action });
        return { action, success: false, code: "SESSION_LOCKED", error: "The screen is locked. Unlock it first." };
      }
    }
    // "close the shortcuts sheet" toggled it, and a second call opened it again (2026-12-07
    // run 170113, g.sheet2.fu.close). With open given, a panel ends in that state: asking twice
    // changes nothing.
    const panel = SURFACE_OF[action];
    if (panel && typeof open === "boolean") {
      const service = await this.appServer.getService("DesktopWindowService");
      const shown = service.activeTransientByLane?.get(panel.lane)?.component === panel.component;
      if (shown === open) return { success: true, component: panel.component, lane: panel.lane, visible: open, changed: false };
      if (!open) {
        const closed = await service.dismissTransientSurface({ lane: panel.lane, component: panel.component, reason: "asked" });
        return { ...closed, success: closed?.success !== false, component: panel.component, lane: panel.lane, visible: false, changed: true };
      }
    }

    const windows = () => this.appServer.getService("DesktopWindowService");
    const apps = () => this.appServer.getService("DesktopAppRegistryService");
    const session = () => this.appServer.getService("DesktopSessionService");
    // No source edge or region: a shortcut opens the surface where a click on its applet does.
    // The overlay finds the applet in the panel layout the style shows (OsSystemOverlay
    // resolveOverlayEdge/Region). A fixed "top left" put the Windows Start menu in the corner
    // of the screen instead of above its centred button.
    const toggleSurface = async (component, lane = "interactive", props = {}) => (await windows()).openTransientSurface({
      component, lane,
      source: { coordinateSpace: "screen" },
      anchor: {}, placement: "center",
      behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: true, toggle: true },
      props
    });

    switch (action) {
      case "launcher": {
        // Super in the workspace overview leaves it (GNOME), instead of swapping it for the launcher.
        const service = await windows();
        if (service.activeTransientByLane?.get("interactive")?.component === "workspaces") {
          const closed = await service.dismissTransientSurface({ lane: "interactive", component: "workspaces", reason: "super" });
          return { ...closed, success: closed?.success !== false, component: "workspaces", visible: false, changed: true };
        }
        return toggleSurface("launcher");
      }
      case "screenshot":
        return toggleSurface("screenshot", "modal");
      // Shift+Print, Alt+Print and Super+Shift+R act at once through the same Screenshot component
      case "capture_screen":
      case "capture_window":
      case "screen_record":
        return (await windows()).openTransientSurface({
          component: "screenshot", lane: "modal",
          source: { coordinateSpace: "screen" }, anchor: {}, placement: "center",
          behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: false, dismissOnFocusLoss: false },
          props: { quick: action }
        });
      case "terminal":
        return (await apps()).launchApp("org.appmage.Terminal", { startupIntent: "default" });
      case "dialer":
      case "phone":
        return (await apps()).launchApp("org.appmage.Phone", { startupIntent: "default" });
      case "agent":
        return (await apps()).launchApp("org.appmage.Agent", { startupIntent: "default" });
      // Super+Shift+A: talk to the Assistant. The voice overlay opens (or closes, pressed again).
      case "voice":
        return openAssistantVoice(this.appServer, { action: open === false ? "close" : open === true ? "open" : "toggle", view: "panel", source: "shortcut" });
      case "media":
        return (await apps()).launchApp("org.appmage.Media", { startupIntent: "default" });
      case "files":
        return (await apps()).launchApp("org.appmage.Files", { startupIntent: "default" });
      case "volume_up":
      case "volume_down":
      case "volume_mute":
      case "mic_mute":
      case "brightness_up":
      case "brightness_down":
        return this._levelKey(action);
      case "media_play_pause":
      case "media_stop":
      case "media_next":
      case "media_prev":
      case "media_seek_forward":
      case "media_seek_backward":
        return this._mediaKey(action);
      case "quick_settings":
        // The power button's Ask opens it on the power view.
        return toggleSurface("quick", "interactive", typeof view === "string" && /^[a-z-]{1,20}$/u.test(view) ? { view } : {});
      // The compositor's power-button binding and the idle timer's suspend (swayidle);
      // PowerService decides what happens (Settings > Power).
      case "power_button":
        return { action, success: true, ...(await (await this.appServer.getService("PowerService")).powerButton()) };
      case "idle_suspend":
        return { action, success: true, ...(await (await this.appServer.getService("PowerService")).idleSuspend()) };
      case "notifications":
        return toggleSurface("calendar");
      case "tasks":
        return toggleSurface("tasks");
      case "show_desktop":
        return (await windows()).toggleShowDesktop();
      case "lock":
        return (await session()).requestAction("lock");
      case "reboot":
        return (await session()).requestAction("reboot");
      case "shutdown":
        return (await session()).requestAction("poweroff");
      case "workspace_left":
        return (await this.appServer.getService("AppMageCompositorService")).switchRelative(-1, 0);
      case "workspace_right":
        return (await this.appServer.getService("AppMageCompositorService")).switchRelative(1, 0);
      case "window_snap_left":
      case "window_snap_right":
        return (await windows()).snapWindow(action.slice("window_snap_".length));
      case "window_monitor_left":
      case "window_monitor_right":
      case "window_monitor_up":
      case "window_monitor_down":
        return (await windows()).arrangeWindow({ monitor: action.slice("window_monitor_".length) });
      case "workspace_overview":
        return toggleSurface("workspaces");
      case "shortcuts":
        return toggleSurface("shortcuts");
      case "displays":
        return toggleSurface("displays");
      // Super+Alt+S turns the screen reader on or off through the same setting as
      // Settings > Accessibility and the Assistant, so all three always agree.
      case "screen_reader": {
        // A key press comes from the compositor, outside any request: act as the session's own user.
        const config = await this.appServer.getService("OSConfigurationService");
        const toggle = async () => {
          const current = await config.getSettings("accessibility");
          const enabled = !current?.screenReader;
          await config.setSetting("accessibility", "screenReader", enabled);
          return enabled;
        };
        const asOwner = (fn) => (config.runAsSessionOwner ? config.runAsSessionOwner(fn) : fn());
        try {
          return { action, success: true, screenReader: await asOwner(toggle) };
        } catch (error) {
          if (error?.code !== "SETTINGS_NOT_APPLIED") throw error;
          // A key press has nobody to answer to: the notification says it.
          await asOwner(() => config.tellNotApplied(error.details));
          return { action, success: false, code: error.code, reason: error.details.reason };
        }
      }
      case "logout":
        return (await session()).requestAction("logout");
      default:
        // Window-menu, dock-index and other UI-only actions remain compatible
        // while they are migrated to explicit backend services.
        this.appServer.io?.emit("trigger-desktop-shortcut", { action });
        return { action, delegatedToUi: true };
    }
  }
}
