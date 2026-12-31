// The global shortcuts a person can change, where each one lives in wayfire.ini, and the text of that
// file with their choices in it. Pure functions: KeyboardShortcuts.js reads and writes the files.
import { bindingTakesTextKey } from "../../client/core/TextFieldKeys.js";
import { keyChoices, normalizeShortcut, sameKeys, shortcutProblem } from "../../client/core/ShortcutKeys.js";
import { setIniKeys } from "../helpers/os-config/CompositorAnimations.js";
import { idOf, labelOf } from "./ShortcutList.js";

const command = (name, action, also) => ({ section: "command", name, action, also });
const option = (section, name, also) => ({ section, option: name, also });

/** Shortcut id -> its wayfire.ini option. `action`: what the command asks the session server for, when that is not the id. `also`: another option that does the same thing on the same default key. */
export const GLOBAL_SHORTCUTS = Object.freeze({
  terminal: command("terminal"), dialer: command("dialer"), agent: command("agent"), voice: command("voice"), media: command("media"),
  files: command("files"), launcher: command("launcher"), quick_settings: command("quick_settings"), notifications: command("notifications"),
  tasks: command("tasks"), shortcuts: command("shortcuts"), lock: command("lock"), logout: command("logout"), screenshot: command("screenshot"),
  screen_record: command("screen_record"), volume_up: command("volume_up"), volume_down: command("volume_down"), volume_mute: command("volume_mute"),
  mic_mute: command("mic_mute"), brightness_up: command("brightness_up"), brightness_down: command("brightness_down"),
  media_play_pause: command("media_play_pause"), media_next: command("media_next"), media_prev: command("media_prev"),
  media_seek_forward: command("media_seek_fwd"), media_seek_backward: command("media_seek_back"), reboot: command("reboot"), shutdown: command("shutdown"),
  show_desktop: command("show_desktop"), workspace_left: command("workspace_left"), workspace_right: command("workspace_right"),
  workspace_overview: command("workspace_overview"), window_menu: command("window_menu"),
  close_window: option("core", "close_top_view"), minimize_window: option("wm-actions", "minimize"),
  maximize_window: option("wm-actions", "toggle_maximize", ["grid", "slot_c"]),
  snap_left: command("window_snap_left", "window_snap_left", ["grid", "slot_l"]), snap_right: command("window_snap_right", "window_snap_right", ["grid", "slot_r"]),
  window_monitor_left: command("window_monitor_left"), window_monitor_right: command("window_monitor_right"), window_monitor_up: command("window_monitor_up"),
  window_monitor_down: command("window_monitor_down"), displays: command("displays"),
  next_window: option("switcher", "next_view"), previous_window: option("switcher", "prev_view")
});

/** The in-app menu key: apps handle it themselves, so it is a choice without a wayfire.ini option. */
export const APP_MENU = "app_menu";
export const APP_MENU_DEFAULT = "<alt> KEY_M";

/** Keys our own compositor plugins bind in code: they are in no metadata file (checked against their sources by a test). */
export const PLUGIN_DEFAULTS = Object.freeze({
  "appmage-a11y": { zoom_in: "<super> <alt> KEY_EQUAL", zoom_out: "<super> <alt> KEY_MINUS", zoom_reset: "<super> <alt> KEY_0" }
});

/** wayfire.ini as { section: { option: value } }, continuation lines joined. */
export function readIni(text) {
  const out = {};
  let section = null;
  for (const line of String(text || "").replace(/\\\n/gu, " ").split("\n")) {
    const head = /^\s*\[(.+)\]\s*$/u.exec(line);
    if (head) { section = out[head[1].trim()] ||= {}; continue; }
    const kv = section && /^\s*([\w-]+)\s*=\s*(.*?)\s*$/u.exec(line);
    if (kv) section[kv[1]] = kv[2];
  }
  return out;
}

/** The binding options of one Wayfire metadata file with their defaults: { plugin: { option: value } }. */
export function readMetadata(xml) {
  const out = {};
  const decode = (text) => text.replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&amp;/gu, "&").trim();
  for (const [, name, body] of String(xml || "").matchAll(/<plugin\s+name="([\w-]+)"[^>]*>(.*?)<\/plugin>/gsu)) {
    for (const [, attributes, inner] of body.matchAll(/<option\s([^>]*)>(.*?)<\/option>/gsu)) {
      if (!/type="(?:activator|key)"/u.test(attributes)) continue;
      const id = /name="([\w-]+)"/u.exec(attributes)?.[1];
      const value = /<default>(.*?)<\/default>/su.exec(inner)?.[1];
      if (id && value !== undefined) (out[name] ||= {})[id] = decode(value);
    }
  }
  return out;
}

const loadedPlugins = (ini) => new Set(["core", ...String(ini.core?.plugins || "").split(/\s+/u).filter(Boolean)]);
const pluginDefault = (defaults, section, name) => defaults[section]?.[name] ?? PLUGIN_DEFAULTS[section]?.[name];
const optionOf = ({ section, name, option: own }) => own || (section === "command" ? `binding_${name}` : name);
/** The binding id the shortcut sheet knows it by ("command:files", "grid:slot_l"). */
export const bindingName = (id) => (GLOBAL_SHORTCUTS[id].section === "command" ? `command:${GLOBAL_SHORTCUTS[id].action || id}` : `${GLOBAL_SHORTCUTS[id].section}:${GLOBAL_SHORTCUTS[id].option}`);
// A repeatable command (volume) has its keys in this option as well.
const COMMAND_PREFIXES = ["", "repeatable_", "release_", "always_"];
const isOff = (value) => !value || /^\s*(?:none|disabled)\s*$/u.test(value);

/** Every key binding the compositor has now, from the file and from the defaults of its loaded plugins: [{ id, does, value }]. */
export function usedBindings(ini, defaults = {}) {
  const byOption = new Map(Object.entries(GLOBAL_SHORTCUTS).map(([id, where]) => [`${where.section}:${optionOf(where)}`, id]));
  for (const [id, { also }] of Object.entries(GLOBAL_SHORTCUTS)) if (also) byOption.set(also.join(":"), id);
  const loaded = loadedPlugins(ini);
  const actions = {};
  for (const [key, value] of Object.entries(ini.command || {})) {
    const action = /^command_/u.test(key) && /\baction=(\w+)/u.exec(value)?.[1];
    if (action) actions[key.slice(8)] = action;
  }
  const sections = new Map(Object.entries(ini).map(([name, options]) => [name, { ...options }]));
  for (const source of [defaults, PLUGIN_DEFAULTS]) {
    for (const [plugin, options] of Object.entries(source)) {
      if (loaded.has(plugin)) sections.set(plugin, { ...options, ...sections.get(plugin) });
    }
  }
  const out = [];
  for (const [section, options] of sections) {
    for (const [name, value] of Object.entries(options)) {
      if (/^command_/u.test(name) || !keyChoices(value).length) continue;
      const own = name.replace(/^(?:repeatable|release|always)_/u, "");
      out.push({ id: byOption.get(`${section}:${own}`) || idOf(section, own, actions), name: idOf(section, own, actions), does: labelOf(section, own, actions), value });
    }
  }
  return out;
}

/** The layout switch in force: xkb_options, or "" with a single layout. */
export const layoutSwitch = (ini) => (String(ini.input?.xkb_layout || "").includes(",") ? String(ini.input?.xkb_options || "") : "");

/** The keys of one shortcut now (a wayfire.ini value, gestures included). */
export function currentValue(ini, id, defaults = {}) {
  const where = GLOBAL_SHORTCUTS[id];
  if (!where) return "";
  const name = optionOf(where);
  return ini[where.section]?.[name] ?? pluginDefault(defaults, where.section, name) ?? "";
}

// Defaults that older versions of Settings wrote into every file, changed or not: they are nobody's choice.
const OLD_DEFAULTS = {
  shortcuts: { terminal: "<super> KEY_ENTER", dialer: "<super> KEY_P", agent: "<super> KEY_A", media: "<super> KEY_M", files: "<super> KEY_E", launcher: "<super> KEY_R",
    quick_settings: "<super> KEY_S", notifications: "<super> KEY_N", tasks: "<super> <shift> KEY_P", lock: "<super> KEY_L", logout: "<super> <shift> KEY_L",
    screenshot: "KEY_SYSRQ", volume_up: "KEY_VOLUMEUP", volume_down: "KEY_VOLUMEDOWN", volume_mute: "KEY_MUTE", media_play_pause: "KEY_PLAYPAUSE",
    media_next: "KEY_NEXTSONG", media_prev: "KEY_PREVIOUSSONG", media_seek_forward: "<super> <alt> KEY_RIGHT", media_seek_backward: "<super> <alt> KEY_LEFT",
    reboot: "<super> <ctrl> KEY_R", shutdown: "<super> <ctrl> KEY_Q", show_desktop: "<super> KEY_D", workspace_left: "<ctrl> <alt> KEY_LEFT",
    workspace_right: "<ctrl> <alt> KEY_RIGHT", workspace_overview: "<super> KEY_W" },
  nativeShortcuts: { dialer: "Meta+P", toggleLauncher: "Meta", toggleQuickSettings: "Meta+S", toggleAppMenu: "Alt+M", lock: "Meta+L", closeWindow: "Alt+F4",
    minimizeWindow: "Meta+M", maximizeWindow: "Meta+ArrowUp", snapLeft: "Meta+ArrowLeft", snapRight: "Meta+ArrowRight", workspaceLeft: "Ctrl+Alt+ArrowLeft",
    workspaceRight: "Ctrl+Alt+ArrowRight", switchNext: "Alt+Tab", switchPrevious: "Alt+Shift+Tab" }
};
const OLD_NATIVE_IDS = { dialer: "dialer", toggleLauncher: "launcher", toggleQuickSettings: "quick_settings", toggleAppMenu: APP_MENU, lock: "lock", closeWindow: "close_window",
  minimizeWindow: "minimize_window", maximizeWindow: "maximize_window", snapLeft: "snap_left", snapRight: "snap_right", workspaceLeft: "workspace_left",
  workspaceRight: "workspace_right", switchNext: "next_window", switchPrevious: "previous_window" };
// The very first form: { terminal: "<super> KEY_ENTER" } at the top level, with this one default different.
const OLD_FLAT_DEFAULTS = { ...OLD_DEFAULTS.shortcuts, screenshot: "<super> <shift> KEY_S" };

/** The shortcuts a person chose: { id: "<super> KEY_J" }. Also reads the three forms older versions stored. */
export function chosenShortcuts(settings) {
  const out = {};
  const add = (id, value, old) => {
    if (typeof value !== "string" || (!GLOBAL_SHORTCUTS[id] && id !== APP_MENU)) return;
    const shortcut = normalizeShortcut(value);
    if (!shortcut || bindingTakesTextKey(shortcut) || (old && sameKeys(shortcut, normalizeShortcut(old)))) return;
    out[id] = shortcut;
  };
  for (const [key, value] of Object.entries(settings || {})) if (Object.hasOwn(OLD_FLAT_DEFAULTS, key)) add(key, value, OLD_FLAT_DEFAULTS[key]);
  for (const [key, value] of Object.entries(settings?.nativeShortcuts || {})) add(OLD_NATIVE_IDS[key], value, OLD_DEFAULTS.nativeShortcuts[key]);
  for (const [key, value] of Object.entries(settings?.shortcuts || {})) add(key, value, OLD_DEFAULTS.shortcuts[key]);
  for (const [key, value] of Object.entries(settings?.bindings || {})) add(key, value);
  return out;
}

/** The keyboard settings with these choices, in the one form kept from now on. */
export function withChosen(settings, chosen) {
  const { shortcuts, nativeShortcuts, ...rest } = settings || {};
  for (const key of Object.keys(OLD_FLAT_DEFAULTS)) delete rest[key];
  return { ...rest, bindings: chosen };
}

/** The value a shortcut has when nobody changed it: the shipped file's, else the plugin's own default. */
export function defaultValue(id, shipped, defaults = {}) {
  if (id === APP_MENU) return APP_MENU_DEFAULT;
  return currentValue(shipped, id, defaults);
}

/** wayfire.ini text without some options of a section. */
function withoutOptions(text, section, names) {
  let inside = false;
  return text.split("\n").filter((line) => {
    const head = /^\s*\[(.+)\]\s*$/u.exec(line);
    if (head) inside = head[1].trim() === section;
    return !(inside && names.includes(/^\s*([\w-]+)\s*=/u.exec(line)?.[1]));
  }).join("\n");
}

/** wayfire.ini text with one shortcut on `keys`; touchpad gestures and hot corners in the same option stay. */
function setShortcutKeys(text, id, keys, defaults) {
  const where = GLOBAL_SHORTCUTS[id];
  const ini = readIni(text);
  const name = optionOf(where);
  const rest = currentValue(ini, id, defaults).split("|").map((part) => part.trim()).filter((part) => part && !isOff(part) && !/\bKEY_/u.test(part));
  const values = { [name]: [keys, ...rest].filter(Boolean).join(" | ") || "none" };
  if (where.section === "command") for (const prefix of COMMAND_PREFIXES.slice(1)) if (!isOff(ini.command?.[prefix + name])) values[prefix + name] = keys || "none";
  let next = setIniKeys(text, where.section, values);
  if (where.also) {
    const [section, other] = where.also;
    const before = pluginDefault(defaults, section, other) || "";
    const main = pluginDefault(defaults, where.section, name) || "";
    const old = [currentValue(ini, id, defaults), main].join("|");
    const kept = keyChoices(ini[section]?.[other] ?? before).filter((choice) => !sameKeys(choice, old));
    next = setIniKeys(next, section, { [other]: kept.join(" | ") || "none" });
  }
  return next;
}

/** wayfire.ini text with one shortcut back on what the system ships. */
function resetShortcutKeys(text, id, shipped, defaults) {
  const where = GLOBAL_SHORTCUTS[id];
  const name = optionOf(where);
  if (shipped[where.section]?.[name] === undefined) {
    let next = withoutOptions(text, where.section, [name]);
    return withShippedAlso(next, where, shipped);
  }
  const next = setShortcutKeys(text, id, keyChoices(shipped[where.section][name]).join(" | "), defaults);
  return withShippedAlso(next, where, shipped);
}

/** The second option of a shortcut back on what the system ships: its line there, else the plugin's own default. */
function withShippedAlso(text, { also }, shipped) {
  if (!also) return text;
  const [section, name] = also;
  const value = shipped[section]?.[name];
  return value === undefined ? withoutOptions(text, section, [name]) : setIniKeys(text, section, { [name]: value });
}

/**
 * wayfire.ini text with the chosen shortcuts in it. An option nobody chose is not touched, except one
 * this function set earlier (`applied`, what the last call returned) that is no longer chosen.
 * A choice whose keys something else has is left out and named in `refused`.
 * @returns {{ text: string, applied: Object<string, string>, refused: Array<{ id: string, code: string, by?: string }> }}
 */
export function applyShortcuts(text, { chosen = {}, applied = {}, shipped = {}, defaults = {} } = {}) {
  let next = String(text);
  const now = {};
  const refused = [];
  const wanted = Object.entries(chosen).filter(([id]) => GLOBAL_SHORTCUTS[id]);
  for (const [id, was] of Object.entries(applied)) {
    if (chosen[id] || !GLOBAL_SHORTCUTS[id]) continue;
    const value = currentValue(readIni(next), id, defaults);
    if (!sameKeys(value, was) && (keyChoices(value).length || keyChoices(was).length)) continue; // changed by hand since
    // Its shipped keys may have gone to another shortcut meanwhile: then it has none, never both.
    const holder = wanted.find(([, keys]) => sameKeys(keys, defaultValue(id, shipped, defaults)));
    if (holder) {
      refused.push({ id, code: "used", by: holder[0] });
      now[id] = "none"; // it gets its keys back when they are free again
    }
    next = !holder ? resetShortcutKeys(next, id, shipped, defaults) : setShortcutKeys(next, id, "", defaults);
  }
  // Two shortcuts can change places, so one that still has to move does not hold its old keys.
  const waiting = new Map(wanted);
  for (const [id, keys] of wanted) {
    const ini = readIni(next);
    const taken = usedBindings(ini, defaults).filter((binding) => !waiting.has(binding.id) || sameKeys(waiting.get(binding.id), binding.value));
    const problem = shortcutProblem(keys, { id, used: taken, xkbOptions: layoutSwitch(ini) });
    if (problem) { refused.push({ id, code: problem.code, by: problem.by?.id }); waiting.delete(id); continue; }
    if (keyChoices(currentValue(ini, id, defaults)).join("|") !== keyChoices(keys).join("|")) next = setShortcutKeys(next, id, keys, defaults);
    now[id] = keys;
    waiting.delete(id);
  }
  return { text: next, applied: now, refused };
}
