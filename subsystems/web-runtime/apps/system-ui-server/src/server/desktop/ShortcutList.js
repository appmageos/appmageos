// The keyboard shortcuts as they really are: read from the user's wayfire.ini, the file the
// compositor itself uses. So "what's the shortcut for X?" is answered from the live bindings,
// never from memory (2026-12-06: the Assistant said Super+F for Files; it is Super+E).

import { keysOf } from "../../client/core/ShortcutKeys.js";

export { keysOf };

// The xkb option that switches the keyboard layout, as people read it.
const LAYOUT_KEYS = { "grp:win_space_toggle": "Super + Space", "grp:alt_shift_toggle": "Alt + Shift", "grp:ctrl_shift_toggle": "Ctrl + Shift", "grp:caps_toggle": "Caps Lock" };

// What a binding does, in the words people use. Anything not listed is named from its option.
const LABELS = {
  "command:terminal": "open Terminal",
  "command:dialer": "open Phone (the dialer)",
  "command:agent": "open the Assistant",
  "command:voice": "talk to the Assistant (open or close its voice panel)",
  "command:media": "open Media",
  "command:files": "open Files (the file manager)",
  "command:launcher": "open the app launcher (show all apps)",
  "command:quick_settings": "open Quick Settings (volume, Wi-Fi, brightness)",
  "command:notifications": "open notifications and the calendar",
  "command:tasks": "show background tasks",
  "command:shortcuts": "show the keyboard shortcuts",
  "command:screen_reader": "turn the screen reader on or off",
  "command:displays": "choose how the displays are used (laptop only, same picture, extend, second only) and presentation mode",
  "command:lock": "lock the screen",
  "command:logout": "log out",
  "command:screenshot": "take a screenshot (open the screenshot and recording toolbar)",
  "command:capture_screen": "screenshot the whole screen now",
  "command:capture_window": "screenshot the active window now",
  "command:screen_record": "start or stop a screen recording",
  "command:workspace_left": "go to the workspace on the left (previous workspace)",
  "command:workspace_right": "go to the workspace on the right (next workspace)",
  "command:workspace_overview": "show all workspaces (overview)",
  "command:window_menu": "open the window menu",
  "command:window_snap_left": "put the window on the left side; again for another width",
  "command:window_snap_right": "put the window on the right side; again for another width",
  "command:window_monitor_left": "move the window to the monitor on the left",
  "command:window_monitor_right": "move the window to the monitor on the right",
  "command:window_monitor_up": "move the window to the monitor above",
  "command:window_monitor_down": "move the window to the monitor below",
  "command:reboot": "restart the computer",
  "command:shutdown": "shut down the computer",
  "command:show_desktop": "show the desktop (hide all windows)",
  "command:volume_up": "turn the volume up",
  "command:volume_down": "turn the volume down",
  "command:volume_mute": "mute the sound",
  "command:mic_mute": "mute the microphone",
  "command:brightness_up": "make the screen brighter",
  "command:brightness_down": "make the screen darker",
  "command:media_play_pause": "play or pause media",
  "command:media_play_pause_hk": "play or pause media",
  "command:media_next": "next track",
  "command:media_prev": "previous track",
  "command:media_seek_forward": "skip forward in media",
  "command:media_seek_backward": "skip back in media",
  "wm-actions:minimize": "minimize the window",
  "wm-actions:toggle_fullscreen": "make the window full screen (or back)",
  "wm-actions:toggle_maximize": "maximize the window (or back)",
  "core:close_top_view": "close the window",
  "grid:slot_l": "put the window on the left half",
  "grid:slot_r": "put the window on the right half",
  "appmage-a11y:zoom_in": "zoom in (magnifier)",
  "appmage-a11y:zoom_out": "zoom out (magnifier)",
  "appmage-a11y:zoom_reset": "turn the magnifier off",
  "switcher:next_view": "switch to the next window",
  "switcher:prev_view": "switch to the previous window",
};

/** The id a binding is known by: [command] ones by the desktop action they run (action=agent), so
 * a second binding for the same action (binding_agent_c) reads the same; others by section:option. */
export function idOf(section, option, actions = {}) {
  const name = option.replace(/^binding_/u, "");
  return section === "command" ? `command:${actions[name] || name}` : `${section}:${option}`;
}

// Where a shortcut belongs on the cheat sheet. Anything else is "system".
const AREA_RULES = [
  ["workspaces", /^(vswitch:|command:workspace_|wsets:|expo:)/u],
  ["windows", /^(wm-actions:|switcher:|fast-switcher:|scale:|grid:|move:|resize:|command:(window_menu|window_(?:snap|monitor)_\w+|show_desktop)$)/u],
  ["media", /^command:(volume_|media_|mic_|brightness_)/u],
  ["apps", /^command:(terminal|dialer|agent|voice|media|files|launcher|screenshot|dock_\d+)$/u],
];

/** The cheat-sheet area of a binding id: apps, windows, workspaces, media or system. */
export function areaOf(id) {
  return AREA_RULES.find(([, rule]) => rule.test(id))?.[0] || "system";
}

export function labelOf(section, option, actions = {}) {
  const key = idOf(section, option, actions);
  if (LABELS[key]) return LABELS[key];
  const dock = option.match(/^binding_dock_(\d)$/u);
  if (section === "command" && dock) return `open the app in dock place ${dock[1]}`;
  const ws = option.match(/^binding_(\d+)$/u);
  if (section === "vswitch" && ws) return `go to workspace ${ws[1]}`;
  return `${section} ${option.replace(/^binding_/u, "")}`.replace(/[_-]/gu, " ");
}

/** Every key binding in a wayfire.ini text: [{ does, keys, section, option, id, area }]. LETTERS: what is
 *  printed on the person's keys (ShortcutKeys.js). */
export function parseShortcuts(ini, letters = {}) {
  const out = [];
  const seen = new Set();
  const actions = {};
  for (const m of String(ini || "").matchAll(/^\s*command_([\w-]+)\s*=.*\baction=(\w+)/gmu)) actions[m[1]] = m[2];
  let section = "";
  for (const raw of String(ini || "").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const head = line.match(/^\[(.+)\]$/u);
    if (head) { section = head[1]; continue; }
    const kv = line.match(/^([\w-]+)\s*=\s*(.+)$/u);
    if (!kv) continue;
    const [, option, value] = kv;
    if (/^(release_|repeatable_)/u.test(option) || option.startsWith("command_")) continue;
    const keys = keysOf(value, letters);
    if (!keys) continue;
    const does = labelOf(section, option, actions);
    if (seen.has(`${does}|${keys}`)) continue;
    seen.add(`${does}|${keys}`);
    const id = idOf(section, option, actions);
    out.push({ does, keys, section, option, id, area: areaOf(id) });
  }
  // The key that changes the keyboard layout is an xkb option, not a binding.
  const layoutKey = /^\s*xkb_layout\s*=.*,/mu.test(String(ini || "")) && Object.keys(LAYOUT_KEYS).find((option) => new RegExp(`^\\s*xkb_options\\s*=.*${option}\\b`, "mu").test(ini));
  if (layoutKey) out.push({ does: "switch to the next keyboard layout", keys: LAYOUT_KEYS[layoutKey], section: "input", option: "xkb_options", id: "input:keyboard-layout", area: "system" });
  return out;
}

const AREAS = ["apps", "windows", "workspaces", "media", "system"];

/** The shortcuts grouped for the cheat sheet, areas in a fixed order, empty areas left out. */
export function groupShortcuts(list) {
  return AREAS.map((area) => ({ area, shortcuts: list.filter((s) => s.area === area).map(({ id, does, keys }) => ({ id, does, keys })) }))
    .filter((group) => group.shortcuts.length);
}

const STOP = new Set(["the", "a", "an", "to", "for", "of", "my", "with", "what", "whats", "what's", "which", "is", "how", "do", "i", "open", "key", "keys", "shortcut", "shortcuts", "keyboard", "show", "me", "can", "use", "press"]);

/** The shortcuts that fit some words ("quick settings", "full screen"); all of them when none fit. */
export function findShortcuts(list, about = "") {
  const words = String(about).toLowerCase().split(/[^a-z0-9]+/u).filter((w) => w && !STOP.has(w));
  if (!words.length) return { shortcuts: list, matched: false };
  const stem = (w) => w.replace(/(ings|ing|es|s)$/u, "");
  // Whole words, not substrings: "screen" inside "screenshot" made "screenshot the whole screen"
  // tie with the toolbar, and the model named the toolbar's keys (2026-12-06).
  const scored = list.map((s) => {
    const split = (t) => String(t || "").toLowerCase().split(/[^a-z0-9]+/u).filter(Boolean).map(stem);
    // An option named after its key (binding_print_screen) says nothing about what it does.
    const keyWords = new Set(split(s.keys));
    const own = new Set([...split(`${s.does} ${s.section}`), ...split(s.option).filter((w) => !keyWords.has(w))]);
    const hits = words.filter((w) => own.has(stem(w))).length;
    return { s, hits };
  }).filter((x) => x.hits > 0).sort((a, b) => b.hits - a.hits);
  if (!scored.length) return { shortcuts: list, matched: false };
  const best = scored[0].hits;
  return { shortcuts: scored.filter((x) => x.hits === best).map((x) => x.s), matched: true };
}
