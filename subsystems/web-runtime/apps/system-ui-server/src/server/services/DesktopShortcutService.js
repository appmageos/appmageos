import { execFile } from "node:child_process";
import { BaseService, childEnvironment } from "../../../../user-session-server/src/runtime-kit/index.js";
import { openAssistantVoice } from "../desktop/AssistantVoiceSurface.js";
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
};

export default class DesktopShortcutService extends BaseService {
  /** The volume tick after a volume key (feedback sounds; off by default). */
  _volumeTick() {
    Promise.resolve(this.appServer.getService("AudioEngineService"))
      .then((audio) => audio?.playEvent?.("audio-volume-change"))
      .catch((error) => this.log.debug?.("Volume tick not played", { error: error?.message }));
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
        execFile("wpctl", ["set-volume", "@DEFAULT_AUDIO_SINK@", "5%+"], { env: childEnvironment() }, () => this._volumeTick());
        this.appServer.io?.emit("trigger-desktop-shortcut", { action });
        this.appServer.io?.emit("system-controls-changed", { type: "volume" });
        return { action, success: true };
      case "volume_down":
        execFile("wpctl", ["set-volume", "@DEFAULT_AUDIO_SINK@", "5%-"], { env: childEnvironment() }, () => this._volumeTick());
        this.appServer.io?.emit("trigger-desktop-shortcut", { action });
        this.appServer.io?.emit("system-controls-changed", { type: "volume" });
        return { action, success: true };
      case "volume_mute":
        execFile("wpctl", ["set-mute", "@DEFAULT_AUDIO_SINK@", "toggle"], { env: childEnvironment() });
        this.appServer.io?.emit("trigger-desktop-shortcut", { action });
        this.appServer.io?.emit("system-controls-changed", { type: "mute" });
        return { action, success: true };
      case "media_play_pause": {
        try {
          const audioEngine = await this.appServer.getService("AudioEngineService");
          const state = audioEngine?.getPlaybackState();
          if (state?.status === "playing") {
            audioEngine?.pauseTrack();
          } else {
            audioEngine?.resumeTrack();
          }
        } catch {}
        this.appServer.io?.emit("trigger-desktop-shortcut", { action });
        return { action, success: true };
      }
      case "media_stop": {
        try {
          const audioEngine = await this.appServer.getService("AudioEngineService");
          audioEngine?.stopTrack();
        } catch {}
        this.appServer.io?.emit("trigger-desktop-shortcut", { action });
        return { action, success: true };
      }
      case "media_next":
      case "media_prev":
      case "media_seek_forward":
      case "media_seek_backward":
        this.appServer.io?.emit("trigger-desktop-shortcut", { action });
        return { action, success: true };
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
      case "workspace_overview":
        return toggleSurface("workspaces");
      case "shortcuts":
        return toggleSurface("shortcuts");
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
        const enabled = await (config.runAsSessionOwner ? config.runAsSessionOwner(toggle) : toggle());
        return { action, success: true, screenReader: enabled };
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
