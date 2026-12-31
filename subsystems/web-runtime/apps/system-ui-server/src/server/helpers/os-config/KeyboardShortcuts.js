import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { BaseClass, readJsonSafe, withFileLock, writeJsonAtomic } from "../../../../../user-session-server/src/runtime-kit/index.js";
import { keyChoices, keysOf, keysText, normalizeShortcut, shortcutProblem } from "../../../client/core/ShortcutKeys.js";
import { APP_MENU, APP_MENU_DEFAULT, GLOBAL_SHORTCUTS, applyShortcuts, bindingName, chosenShortcuts, currentValue, defaultValue, layoutSwitch, readIni, readMetadata,
  usedBindings, withChosen } from "../../desktop/GlobalShortcuts.js";
import { applyToWayfireIni, changeWayfireIni, wayfireIniPath } from "../../desktop/WayfireIni.js";
import { setIniKeys } from "./CompositorAnimations.js";
import { withPlugin } from "./WindowSnapping.js";
import { notInForce } from "../settings-apply.js";

const SHORTCUT = (action) => `curl -s --unix-socket /run/appmage/sessions/$(id -u)/runtime.sock -X POST http://localhost/api/shortcut -d action=${action}`;

/**
 * Capture shortcuts added after a person's wayfire.ini was created from the skeleton: Print opens the
 * screenshot toolbar, Shift+Print and Alt+Print capture the screen or the active window at once, Super+Shift+R starts
 * or stops a screen recording. Option names avoid the "binding_screenshot" prefix the settings writer rewrites.
 */
export const CAPTURE_BINDINGS = [
  ["print_screen", "KEY_SYSRQ", "screenshot"],
  ["capture_screen", "<shift> KEY_SYSRQ", "capture_screen"],
  ["capture_window", "<alt> KEY_SYSRQ", "capture_window"],
  ["screen_record", "<super> <shift> KEY_R", "screen_record"],
  // The shortcut sheet: a person's file from before it had no Super+/.
  ["shortcuts", "<super> KEY_SLASH", "shortcuts"],
  // The screen reader on/off (the GNOME key; Super+S alone opens Quick Settings).
  ["screen_reader", "<super> <alt> KEY_S", "screen_reader"],
  // Talk to the Assistant: its voice overlay opens, or closes when pressed again.
  ["voice", "<super> <shift> KEY_A", "voice"],
  // The window in front to a side of its monitor, and to the monitor on that side.
  ["window_snap_left", "<super> KEY_LEFT", "window_snap_left"],
  ["window_snap_right", "<super> KEY_RIGHT", "window_snap_right"],
  ["window_monitor_left", "<super> <shift> KEY_LEFT", "window_monitor_left"],
  ["window_monitor_right", "<super> <shift> KEY_RIGHT", "window_monitor_right"],
  ["window_monitor_up", "<super> <shift> KEY_UP", "window_monitor_up"],
  ["window_monitor_down", "<super> <shift> KEY_DOWN", "window_monitor_down"],
  // How the displays are used; the second is the key many laptops have for it.
  ["displays", "<super> KEY_P", "displays"],
  ["displays_key", "KEY_SWITCHVIDEOMODE", "displays"],
  // A laptop's own keys; the last value repeats while the key is held.
  ["brightness_up", "KEY_BRIGHTNESSUP", "brightness_up", true],
  ["brightness_down", "KEY_BRIGHTNESSDOWN", "brightness_down", true],
  ["mic_mute", "KEY_MICMUTE", "mic_mute"]
];

/** Super+P opened Phone before it chose the displays: a file from then gets Phone's new keys, unless the person chose Super+P for it. */
export function movePhoneShortcut(content, chosen = null) {
  if (chosen === "<super> KEY_P" || /^\s*binding_displays\s*=/mu.test(content)) return content;
  return String(content).replace(/^(\s*binding_dialer\s*=\s*)<super> KEY_P\s*$/mu, (_line, option) => `${option}<super> <shift> KEY_D`);
}

/**
 * Super+Left and Super+Right are ours (window_snap_*), and the grid plugin has them by default too: Wayfire would run
 * both. The plugin keeps its other default, the number pad. A file that already says something there is left alone.
 */
export function freeSnapKeys(content) {
  const ini = readIni(content);
  const values = {};
  for (const [side, slot, key] of [["left", "slot_l", "<super> KEY_KP4"], ["right", "slot_r", "<super> KEY_KP6"]])
    if (ini.command?.[`binding_window_snap_${side}`] && ini.grid?.[slot] === undefined) values[slot] = key;
  return Object.keys(values).length ? setIniKeys(content, "grid", values) : content;
}

/** Adds any missing capture binding to the [command] section; a binding the person already has is left alone. */
export function ensureCaptureBindings(content) {
  const lines = String(content).split("\n");
  const start = lines.findIndex(line => line.trim() === "[command]");
  if (start < 0) return content;
  let end = lines.findIndex((line, i) => i > start && /^\s*\[.+\]\s*$/.test(line));
  if (end < 0) end = lines.length;
  const section = lines.slice(start + 1, end).map(line => line.trim());
  const used = new Set(section.filter(line => line.startsWith("binding_")).map(line => line.split("=").slice(1).join("=").trim()));
  const add = [];
  for (const [name, keys, action, repeats] of CAPTURE_BINDINGS) {
    if (section.some(line => line.startsWith(`binding_${name} `) || line.startsWith(`binding_${name}=`))) continue;
    if (used.has(keys)) continue; // the person put something else on these keys
    add.push(`binding_${name} = ${keys}`, `command_${name} = ${SHORTCUT(action)}`, `release_binding_${name} = none`, `repeatable_binding_${name} = ${repeats ? keys : "none"}`, "");
  }
  if (!add.length) return content;
  lines.splice(start + 1, 0, ...add);
  return lines.join("\n");
}

/**
 * Settings records a shortcut that is already in use, so the compositor must let the pressed keys through while the
 * recorder is open. Wayfire's own plugin does that for a window that asks; only the Settings window may ask.
 */
export function letSettingsRecord(content) {
  if (!/^\s*\[core\]\s*$/mu.test(content)) return content;
  const next = withPlugin(content, "shortcuts-inhibit");
  return readIni(next)["shortcuts-inhibit"] ? next : setIniKeys(next, "shortcuts-inhibit", { ignore_views: RECORDER_ONLY });
}
export const RECORDER_ONLY = '!(title contains "AppMageOS - org.appmage.Settings")';

const APPLIED = "keyboard-applied.json";

/** The app menu's own key: apps look for the letter M, which is on another key of a French keyboard. */
const appMenuKey = (letters) => normalizeShortcut("Alt + M", letters) || APP_MENU_DEFAULT;

/**
 * The global shortcuts (Settings, Keyboard Shortcuts): the "keyboard" settings keep what a person chose
 * ({ bindings: { files: "<super> KEY_J" } }), this puts it into their wayfire.ini. Wayfire reloads that file
 * when it changes, so a shortcut works at once; at session start it is put in again if the file lost it.
 */
export default class KeyboardShortcuts extends BaseClass {
  constructor(service) {
    super(service?.appServer);
    this.service = service;
    this.boundSettingsName = "keyboard";
    this.shippedFile = "/etc/skel/.config/wayfire.ini";
    this.metadataDir = process.env.WAYFIRE_PLUGIN_XML_PATH || "/usr/share/wayfire/metadata";
  }

  async onInitialize(service) {
    try {
      const user = service.identity.getDaemonUser();
      const settings = await service.getSettings("keyboard", user);
      const { dialer } = chosenShortcuts(settings);
      await changeWayfireIni(service, user, (content) => letSettingsRecord(freeSnapKeys(ensureCaptureBindings(movePhoneShortcut(content, dialer)))));
      await this.onSettingsChanged(settings, { user });
    } catch (error) {
      this.log.warn("Shortcuts not brought up to date at start", { error: error?.message });
    }
  }

  async onSettingsChanged(settings, { user = null, previous = null } = {}) {
    if (!settings) return;
    const owner = user || this.service.identity.requireCurrentUser();
    const { defaults, shipped } = await this._system();
    const chosen = chosenShortcuts(settings);
    const appliedFile = this._appliedFile(owner);
    let result = null;
    await withFileLock(appliedFile, async () => {
      const applied = (await readJsonSafe(appliedFile)) || {};
      const changed = await applyToWayfireIni(this.service, owner, async (content) => {
        result = applyShortcuts(content, { chosen, applied, shipped, defaults });
        // Written first: if the session ends here, the next start still knows which keys were a choice.
        if (!isDeepStrictEqual(applied, result.applied)) await writeJsonAtomic(appliedFile, { ...applied, ...result.applied });
        return result.text;
      });
      if (changed) this.log.info("Updated the shortcuts in wayfire.ini");
      if (result && !isDeepStrictEqual(applied, result.applied)) {
        await writeJsonAtomic(appliedFile, result.applied);
        this.service.chownToUser?.(appliedFile, owner);
      }
    });
    if (!result?.refused.length) return;
    this.log.warn("Chosen shortcuts left out", { refused: result.refused });
    // One left out before stays left out; only a choice made now is answered.
    const before = chosenShortcuts(previous || settings);
    const now = result.refused.filter(({ id }) => chosen[id] && chosen[id] !== before[id]);
    if (now.length) throw notInForce("SHORTCUT_NOT_POSSIBLE", `Shortcuts left out: ${now.map(({ id }) => id).join(", ")}`);
  }

  /** Every shortcut that can be changed, as it is now, and every binding there is (to name a conflict before saving). */
  async getShortcuts(user = this.service.identity.requireCurrentUser()) {
    const [{ ini, defaults, shipped, chosen }, letters] = await Promise.all([this._state(user), this.service.keyboardLetters()]);
    const appMenuDefault = appMenuKey(letters);
    const appMenu = chosen[APP_MENU] || appMenuDefault;
    const shortcuts = Object.keys(GLOBAL_SHORTCUTS).map((id) => {
      const value = keyChoices(currentValue(ini, id, defaults)).join(" | ");
      return { id, name: bindingName(id), value, keys: keysText(value, letters), changed: value !== keyChoices(defaultValue(id, shipped, defaults)).join(" | ") };
    });
    shortcuts.push({ id: APP_MENU, name: APP_MENU, value: appMenu, keys: keysText(appMenu, letters), changed: appMenu !== appMenuDefault });
    return { shortcuts, used: this._used(ini, defaults, appMenu), xkbOptions: layoutSwitch(ini), letters };
  }

  /** Set one shortcut (keys null: back to the shipped one). Checks first, then saves, then reads it back from wayfire.ini. */
  async setShortcut({ id, keys = null }, user = this.service.identity.requireCurrentUser()) {
    if (!GLOBAL_SHORTCUTS[id] && id !== APP_MENU) return { ok: false, code: "UNKNOWN_SHORTCUT", error: `There is no shortcut "${id}".`, hint: Object.keys(GLOBAL_SHORTCUTS).join(", ") };
    const [{ ini, defaults, shipped, chosen }, letters] = await Promise.all([this._state(user), this.service.keyboardLetters()]);
    const reset = !keys;
    const wanted = !reset ? [normalizeShortcut(keys, letters)] : id === APP_MENU ? [appMenuKey(letters)] : keyChoices(defaultValue(id, shipped, defaults));
    const used = this._used(ini, defaults, chosen[APP_MENU] || appMenuKey(letters));
    for (const shortcut of wanted) {
      const problem = shortcutProblem(shortcut, { id, used, xkbOptions: layoutSwitch(ini) });
      if (problem) return { ok: false, code: `SHORTCUT_${problem.code.toUpperCase()}`, error: refusal(problem, keysOf(shortcut, letters) || String(keys)), ...(problem.by ? { usedBy: { id: problem.by.name, does: problem.by.does } } : {}) };
    }
    if (reset) {
      await this._forget(user, { [id]: currentValue(ini, id, defaults) });
      delete chosen[id];
    } else chosen[id] = wanted[0];
    await this.service.updateSettingsStrict("keyboard", (settings) => withChosen(settings, chosen), user);
    if (id !== APP_MENU) {
      const now = keyChoices(currentValue((await this._state(user)).ini, id, defaults)).join(" | ");
      if (now !== wanted.join(" | ")) return { ok: false, code: "NOT_APPLIED", error: "The shortcut was saved, but the desktop's own file could not be changed." };
    }
    return { ok: true, id, value: wanted.join(" | "), keys: keysText(wanted.join(" | "), letters) };
  }

  /** Every shortcut back on what the system ships. */
  async resetShortcuts(user = this.service.identity.requireCurrentUser()) {
    const { ini, defaults } = await this._state(user);
    await this._forget(user, Object.fromEntries(Object.keys(GLOBAL_SHORTCUTS).map((id) => [id, currentValue(ini, id, defaults)])));
    await this.service.updateSettingsStrict("keyboard", (settings) => withChosen(settings, {}), user);
    const { shortcuts } = await this.getShortcuts(user);
    const left = shortcuts.filter((shortcut) => shortcut.changed).map((shortcut) => shortcut.id);
    return left.length ? { ok: false, code: "NOT_APPLIED", error: "Some shortcuts could not be put back.", left } : { ok: true };
  }

  _used(ini, defaults, appMenu) {
    return [...usedBindings(ini, defaults), { id: APP_MENU, name: APP_MENU, does: "open the app menu", value: appMenu }];
  }

  /** Note keys as set by us, so the next save without them puts the shipped ones back (also over a line edited by hand). */
  async _forget(user, keys) {
    const file = this._appliedFile(user);
    await withFileLock(file, async () => writeJsonAtomic(file, { ...((await readJsonSafe(file)) || {}), ...keys }));
  }

  _appliedFile(user) {
    return path.join(this.service.getCurrentUserConfigDir(user), APPLIED);
  }

  async _state(user) {
    const [{ defaults, shipped }, text, settings] = await Promise.all([this._system(), readFile(wayfireIniPath(this.service, user), "utf8"), this.service.getSettings("keyboard", user)]);
    return { ini: readIni(text), defaults, shipped, chosen: chosenShortcuts(settings) };
  }

  /** What the system ships: its wayfire.ini and the default keys in Wayfire's metadata. Neither changes while it runs. */
  _system() {
    return this._systemRead ||= (async () => {
      const files = (await readdir(this.metadataDir).catch(() => [])).filter((name) => name.endsWith(".xml"));
      if (!files.length) this.log.warn("No Wayfire metadata found; its default keys are unknown", { dir: this.metadataDir });
      const parts = await Promise.all(files.map(async (name) => readMetadata(await readFile(path.join(this.metadataDir, name), "utf8"))));
      return { defaults: Object.assign({}, ...parts), shipped: readIni(await readFile(this.shippedFile, "utf8").catch(() => "")) };
    })();
  }
}

function refusal({ code, by }, keys) {
  if (code === "used") return `${keys} is already used to ${by.does}. Choose other keys, or change that shortcut first.`;
  if (code === "text") return `${keys} is used for typing and selecting text. Choose another shortcut.`;
  if (code === "layout") return `${keys} switches the keyboard layout. Choose another shortcut.`;
  if (code === "app") return `${keys} cannot open the app menu: apps do not see the Super key. Choose another shortcut.`;
  if (code === "system") return `${keys} is reserved by the system. Choose another shortcut.`;
  return `"${keys}" is not a key combination this desktop knows. Write it like "Super + Shift + E".`;
}
