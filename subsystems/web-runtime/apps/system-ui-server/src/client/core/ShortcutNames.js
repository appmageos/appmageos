// What each global shortcut is called, for the shortcut sheet and Settings > Keyboard Shortcuts.
// Shortcut names by binding id (SHORTCUT_LABELS: the i18n scanner reads this map's values).
// A binding missing here shows the server's own English description.
export const SHORTCUT_LABELS = {
  "command:terminal": "Open Terminal",
  "command:dialer": "Open Phone",
  "command:agent": "Open the Assistant",
  "command:voice": "Talk to the Assistant",
  "command:media": "Open Media",
  "command:files": "Open Files",
  "command:launcher": "Open the app launcher",
  "command:screenshot": "Take a screenshot",
  "command:capture_screen": "Take a screenshot of the whole screen",
  "command:capture_window": "Take a screenshot of the window",
  "command:screen_record": "Start or stop a screen recording",
  "command:screen_reader": "Turn the screen reader on or off",
  "command:quick_settings": "Open Quick Settings",
  "command:notifications": "Open notifications and calendar",
  "command:tasks": "Show background tasks",
  "command:shortcuts": "Show keyboard shortcuts",
  "command:lock": "Lock the screen",
  "command:logout": "Log out",
  "command:reboot": "Restart the computer",
  "command:shutdown": "Shut down the computer",
  "command:workspace_left": "Previous workspace",
  "command:workspace_right": "Next workspace",
  "command:workspace_overview": "Show all workspaces",
  "command:window_menu": "Open the window menu",
  "command:show_desktop": "Show the desktop",
  "command:displays": "Choose how displays are used",
  "command:window_snap_left": "Snap Window Left",
  "command:window_snap_right": "Snap Window Right",
  "command:window_monitor_left": "Move Window to the Left Display",
  "command:window_monitor_right": "Move Window to the Right Display",
  "command:window_monitor_up": "Move Window to the Display Above",
  "command:window_monitor_down": "Move Window to the Display Below",
  "command:volume_up": "Volume up",
  "command:volume_down": "Volume down",
  "command:volume_mute": "Mute",
  "command:mic_mute": "Mute the microphone",
  "command:brightness_up": "Brighter screen",
  "command:brightness_down": "Darker screen",
  "command:media_play_pause": "Play or pause",
  "command:media_play_pause_hk": "Play or pause",
  "command:media_next": "Next track",
  "command:media_prev": "Previous track",
  "command:media_seek_forward": "Skip forward",
  "command:media_seek_backward": "Skip back",
  "wm-actions:minimize": "Minimize the window",
  "wm-actions:toggle_fullscreen": "Full screen",
  "wm-actions:toggle_maximize": "Maximize the window",
  "core:close_top_view": "Close Active Window",
  "grid:slot_l": "Snap Window Left",
  "grid:slot_r": "Snap Window Right",
  "app_menu": "Toggle Application Menu",
  "appmage-a11y:zoom_in": "Zoom in",
  "appmage-a11y:zoom_out": "Zoom out",
  "appmage-a11y:zoom_reset": "Turn the magnifier off",
  "switcher:next_view": "Next window",
  "switcher:prev_view": "Previous window",
};

/** A binding's name in the person's language. item: { id, does }; t: the caller's translator. */
export function shortcutName(item, t) {
  if (SHORTCUT_LABELS[item.id]) return t(SHORTCUT_LABELS[item.id]);
  const dock = item.id.match(/^command:dock_(\d+)$/u);
  if (dock) return t("Open dock app {n}", { n: dock[1] });
  const ws = item.id.match(/^vswitch:binding_(\d+)$/u);
  if (ws) return t("Go to workspace {n}", { n: ws[1] });
  const does = String(item.does || item.id);
  return does.charAt(0).toUpperCase() + does.slice(1);
}
