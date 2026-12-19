/**
 * ShortcutManager.js
 * Parses, formats, records, and manages desktop and system keybindings.
 */
export const DEFAULT_SHORTCUTS = {
  terminal: "<super> KEY_ENTER",
  dialer: "<super> KEY_P",
  agent: "<super> KEY_A",
  media: "<super> KEY_M",
  files: "<super> KEY_E",
  launcher: "<super> KEY_R",
  quick_settings: "<super> KEY_S",
  notifications: "<super> KEY_N",
  tasks: "<super> <shift> KEY_P",
  toggle_app_menu: "<alt> KEY_M",
  lock: "<super> KEY_L",
  logout: "<super> <shift> KEY_L",
  screenshot: "KEY_SYSRQ",
  volume_up: "KEY_VOLUMEUP",
  volume_down: "KEY_VOLUMEDOWN",
  volume_mute: "KEY_MUTE",
  media_play_pause: "KEY_PLAYPAUSE",
  media_next: "KEY_NEXTSONG",
  media_prev: "KEY_PREVIOUSSONG",
  media_seek_forward: "<ctrl> <shift> KEY_RIGHT",
  media_seek_backward: "<ctrl> <shift> KEY_LEFT",
  reboot: "<super> <ctrl> KEY_R",
  shutdown: "<super> <ctrl> KEY_Q",
  show_desktop: "<super> KEY_D",
  workspace_left: "<ctrl> <alt> KEY_LEFT",
  workspace_right: "<ctrl> <alt> KEY_RIGHT",
  workspace_overview: "<super> KEY_W"
};

export const SHORTCUT_LABELS = {
  terminal: "Open Terminal",
  dialer: "Open Dialer",
  agent: "Open AI Assistant",
  media: "Open Media Player",
  files: "Open Files",
  launcher: "Application Launcher",
  quick_settings: "Quick Settings",
  notifications: "Notifications & Calendar",
  tasks: "Runtime Progress & Tasks",
  toggle_app_menu: "Toggle Application Menu",
  lock: "Lock Screen",
  logout: "Log Out",
  screenshot: "Take Screenshot",
  volume_up: "Volume Up",
  volume_down: "Volume Down",
  volume_mute: "Mute / Unmute Audio",
  media_play_pause: "Media Play / Pause",
  media_next: "Media Next Track",
  media_prev: "Media Previous Track",
  media_seek_forward: "Seek Forward (10s)",
  media_seek_backward: "Seek Backward (10s)",
  reboot: "Reboot System",
  shutdown: "Shut Down System",
  show_desktop: "Show Desktop",
  workspace_left: "Previous Workspace",
  workspace_right: "Next Workspace",
  workspace_overview: "Workspace Overview"
};

export const NATIVE_DEFAULT_SHORTCUTS = {
  dialer: "Meta+P",
  toggleLauncher: "Meta",
  toggleQuickSettings: "Meta+S",
  toggleAppMenu: "Alt+M",
  lock: "Meta+L",
  closeWindow: "Alt+F4",
  minimizeWindow: "Meta+M",
  maximizeWindow: "Meta+ArrowUp",
  snapLeft: "Meta+ArrowLeft",
  snapRight: "Meta+ArrowRight",
  workspaceLeft: "Ctrl+Alt+ArrowLeft",
  workspaceRight: "Ctrl+Alt+ArrowRight",
  switchNext: "Alt+Tab",
  switchPrevious: "Alt+Shift+Tab"
};

export const NATIVE_SHORTCUT_LABELS = {
  dialer: "Open Dialer",
  toggleLauncher: "Toggle App Launcher",
  toggleQuickSettings: "Toggle Quick Settings",
  toggleAppMenu: "Toggle Application Menu",
  lock: "Lock Session",
  closeWindow: "Close Active Window",
  minimizeWindow: "Minimize Active Window",
  maximizeWindow: "Maximize Active Window",
  snapLeft: "Snap Window Left",
  snapRight: "Snap Window Right",
  workspaceLeft: "Switch Workspace Left",
  workspaceRight: "Switch Workspace Right",
  switchNext: "Switch Window (Next)",
  switchPrevious: "Switch Window (Previous)"
};

export class ShortcutManager {
  static parseShortcut(value, type = "system") {
    const result = { ctrl: false, alt: false, shift: false, super: false, key: "" };
    if (!value) return result;

    const str = Array.isArray(value) ? value[0] : String(value);
    if (!str) return result;

    if (type === "system") {
      result.ctrl = str.includes("<ctrl>");
      result.alt = str.includes("<alt>");
      result.shift = str.includes("<shift>");
      result.super = str.includes("<super>");

      const match = str.match(/KEY_(\S+)/);
      if (match) {
        result.key = match[1];
      } else {
        const parts = str.split(/\s+/);
        const last = parts[parts.length - 1] || "";
        result.key = last.replace(/^KEY_/, "");
      }
    } else {
      const parts = str.split("+");
      result.ctrl = parts.includes("Ctrl");
      result.alt = parts.includes("Alt");
      result.shift = parts.includes("Shift");
      result.super = parts.includes("Meta") || parts.includes("Super");
      result.key = parts[parts.length - 1] || "";
    }
    return result;
  }

  static formatShortcut(parsed, type = "system") {
    if (type === "system") {
      const parts = [];
      if (parsed.ctrl) parts.push("<ctrl>");
      if (parsed.alt) parts.push("<alt>");
      if (parsed.shift) parts.push("<shift>");
      if (parsed.super) parts.push("<super>");

      let keyName = parsed.key.toUpperCase();
      if (keyName && !keyName.startsWith("KEY_")) {
        keyName = `KEY_${keyName}`;
      }
      parts.push(keyName || "KEY_NONE");
      return parts.join(" ");
    } else {
      const parts = [];
      if (parsed.ctrl) parts.push("Ctrl");
      if (parsed.alt) parts.push("Alt");
      if (parsed.shift) parts.push("Shift");
      if (parsed.super) parts.push("Meta");

      let keyName = parsed.key;
      if (keyName && keyName.startsWith("KEY_")) {
        keyName = keyName.replace("KEY_", "");
      }
      if (keyName.length === 1) {
        keyName = keyName.toUpperCase();
      } else if (keyName) {
        keyName = keyName.charAt(0).toUpperCase() + keyName.slice(1);
      }
      parts.push(keyName || "None");
      return parts.join("+");
    }
  }
}
