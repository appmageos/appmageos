// Global shortcuts, one description for Settings (which records them) and the session server (which
// writes them to wayfire.ini). A shortcut is stored the way Wayfire reads it: "<super> <shift> KEY_E".
// Wayfire compares the physical key, not the character on it, so a shortcut is recorded from event.code:
// it is the same in every keyboard layout. Guide: built-in-app-development-guidelines.md, "Global shortcuts and wayfire.ini".
import { bindingTakesTextKey } from "./TextFieldKeys.js";

/**
 * event.code -> the name Wayfire looks up (libevdev, linux/input-event-codes.h) without KEY_.
 * Follows WebKit's own table from hardware key to event.code. tests/compositor/global-shortcuts presses
 * every one of these keys and has the real Wayfire parser read every name.
 */
export const KEY_OF_CODE = Object.freeze({
  Escape: "ESC", Digit1: "1", Digit2: "2", Digit3: "3", Digit4: "4", Digit5: "5", Digit6: "6", Digit7: "7", Digit8: "8",
  Digit9: "9", Digit0: "0", Minus: "MINUS", Equal: "EQUAL", Backspace: "BACKSPACE", Tab: "TAB", KeyQ: "Q", KeyW: "W", KeyE: "E",
  KeyR: "R", KeyT: "T", KeyY: "Y", KeyU: "U", KeyI: "I", KeyO: "O", KeyP: "P", BracketLeft: "LEFTBRACE",
  BracketRight: "RIGHTBRACE", Enter: "ENTER", KeyA: "A", KeyS: "S", KeyD: "D", KeyF: "F", KeyG: "G", KeyH: "H", KeyJ: "J",
  KeyK: "K", KeyL: "L", Semicolon: "SEMICOLON", Quote: "APOSTROPHE", Backquote: "GRAVE", Backslash: "BACKSLASH", KeyZ: "Z",
  KeyX: "X", KeyC: "C", KeyV: "V", KeyB: "B", KeyN: "N", KeyM: "M", Comma: "COMMA", Period: "DOT", Slash: "SLASH",
  NumpadMultiply: "KPASTERISK", Space: "SPACE", F1: "F1", F2: "F2", F3: "F3", F4: "F4", F5: "F5", F6: "F6", F7: "F7", F8: "F8",
  F9: "F9", F10: "F10", Numpad7: "KP7", Numpad8: "KP8", Numpad9: "KP9", NumpadSubtract: "KPMINUS", Numpad4: "KP4", Numpad5: "KP5",
  Numpad6: "KP6", NumpadAdd: "KPPLUS", Numpad1: "KP1", Numpad2: "KP2", Numpad3: "KP3", Numpad0: "KP0", NumpadDecimal: "KPDOT",
  IntlBackslash: "102ND", F11: "F11", F12: "F12", IntlRo: "RO", Convert: "HENKAN", KanaMode: "KATAKANAHIRAGANA",
  NonConvert: "MUHENKAN", NumpadEnter: "KPENTER", NumpadDivide: "KPSLASH", PrintScreen: "SYSRQ", Home: "HOME", ArrowUp: "UP",
  PageUp: "PAGEUP", ArrowLeft: "LEFT", ArrowRight: "RIGHT", End: "END", ArrowDown: "DOWN", PageDown: "PAGEDOWN", Insert: "INSERT",
  Delete: "DELETE", AudioVolumeMute: "MUTE", AudioVolumeDown: "VOLUMEDOWN", AudioVolumeUp: "VOLUMEUP", NumpadEqual: "KPEQUAL",
  Pause: "PAUSE", NumpadComma: "KPCOMMA", Lang1: "HANGEUL", Lang2: "HANJA", IntlYen: "YEN", ContextMenu: "COMPOSE",
  BrowserStop: "STOP", Again: "AGAIN", Props: "PROPS", Undo: "UNDO", Select: "FRONT", Copy: "COPY", Open: "OPEN", Paste: "PASTE",
  Find: "FIND", Cut: "CUT", Help: "HELP", LaunchApp2: "CALC", WakeUp: "WAKEUP", LaunchApp1: "FILE", LaunchMail: "MAIL",
  BrowserFavorites: "BOOKMARKS", BrowserBack: "BACK", BrowserForward: "FORWARD", Eject: "EJECTCD", MediaTrackNext: "NEXTSONG",
  MediaPlayPause: "PLAYPAUSE", MediaTrackPrevious: "PREVIOUSSONG", MediaStop: "STOPCD", LaunchMediaPlayer: "CONFIG",
  BrowserHome: "HOMEPAGE", BrowserRefresh: "REFRESH", F13: "F13", F14: "F14", F15: "F15", F16: "F16", F17: "F17", F18: "F18",
  F19: "F19", F20: "F20", F21: "F21", F22: "F22", F23: "F23", F24: "F24", BrowserSearch: "SEARCH",
});
// A laptop's keys that the page is not told about: they have shortcuts, but the recorder cannot record them.
const KEYS = new Set([...Object.values(KEY_OF_CODE), "MICMUTE", "BRIGHTNESSUP", "BRIGHTNESSDOWN"]);
const MODIFIER_CODE = /^(?:Control|Shift|Alt|Meta|OS)(?:Left|Right)$/u;
const SUPER_CODE = /^(?:Meta|OS)(?:Left|Right)$/u;
/** Is this the Super key itself? WebKitGTK calls it "OSLeft" / "Super", others "MetaLeft" / "Meta"; no event of another key has metaKey while it is held. */
export const isSuperKey = (event) => SUPER_CODE.test(event.code || "") || event.key === "Super";
const MODS = ["ctrl", "alt", "shift", "super"];
const MOD_NAMES = { super: "Super", ctrl: "Ctrl", alt: "Alt", shift: "Shift" };
const MOD_WORDS = { super: "super", meta: "super", win: "super", ctrl: "ctrl", control: "ctrl", alt: "alt", shift: "shift" };

const KEY_NAMES = { ENTER: "Enter", SPACE: "Space", TAB: "Tab", ESC: "Esc", UP: "Up", DOWN: "Down", LEFT: "Left", RIGHT: "Right",
  VOLUMEUP: "Volume Up", VOLUMEDOWN: "Volume Down", MUTE: "Mute", MICMUTE: "Microphone Mute", BRIGHTNESSUP: "Brightness Up", BRIGHTNESSDOWN: "Brightness Down", PLAYPAUSE: "Play/Pause", NEXTSONG: "Next track",
  PREVIOUSSONG: "Previous track", STOPCD: "Media stop", SWITCHVIDEOMODE: "Display key", PRINT: "Print Screen", SYSRQ: "Print Screen", DELETE: "Delete", BACKSPACE: "Backspace",
  PAGEUP: "Page Up", PAGEDOWN: "Page Down", COMPOSE: "Menu", SLASH: "/", COMMA: ",", DOT: ".", MINUS: "-", EQUAL: "=", SEMICOLON: ";",
  APOSTROPHE: "'", GRAVE: "`", BACKSLASH: "\\", LEFTBRACE: "[", RIGHTBRACE: "]", "102ND": "<", CALC: "Calculator", HOMEPAGE: "Home page",
  KPASTERISK: "Num *", KPMINUS: "Num -", KPPLUS: "Num +", KPDOT: "Num .", KPSLASH: "Num /", KPENTER: "Num Enter", KPEQUAL: "Num =", KPCOMMA: "Num ," };

const CODE_OF_KEY = new Map(Object.entries(KEY_OF_CODE).map(([code, key]) => [key, code]));

/**
 * A key as it is printed on the person's keyboard. LETTERS (latinKeys of OSConfigurationRpc.getActiveKeyboard)
 * says what is on the keys that differ from a US keyboard, { KeyQ: "a", Semicolon: "m" } on a French one.
 * Only the shown name depends on it: a shortcut is stored as the physical key.
 */
function keyName(key, letters) {
  const letter = letters?.[CODE_OF_KEY.get(key)];
  // "ß" in capitals is two letters.
  if (letter) return [...letter.toUpperCase()].length === 1 ? letter.toUpperCase() : letter;
  return KEY_NAMES[key] || (/^KP\d$/u.test(key) ? `Num ${key[2]}` : key.length === 1 ? key : key[0] + key.slice(1).toLowerCase());
}

/** "<super> <shift> KEY_S" -> "Super + Shift + S"; null when the value is not a key binding. LETTERS: see keyName. */
export function keysOf(value, letters = {}) {
  // A Wayfire activator can list alternatives ("<super> KEY_W | swipe up 3"): the keys are the first
  // keyboard one; a touchpad gesture or hotspot alternative is not a shortcut.
  const alternatives = String(value || "").split("|");
  if (alternatives.length > 1) {
    for (const alternative of alternatives) { const keys = keysOf(alternative, letters); if (keys) return keys; }
    return null;
  }
  const parts = String(value || "").trim().split(/\s+/u).filter(Boolean);
  if (!parts.length || !parts.some((p) => /^(KEY_|BTN_)/u.test(p))) return null;
  const out = [];
  for (const p of parts) {
    const mod = p.match(/^<(\w+)>$/u);
    if (mod) out.push(MOD_NAMES[mod[1].toLowerCase()] || mod[1]);
    else if (p.startsWith("KEY_")) out.push(keyName(p.slice(4), letters));
    else if (p.startsWith("BTN_")) out.push(`${p.slice(4).toLowerCase()} mouse button`);
    else return null;
  }
  return out.join(" + ");
}

/** The keyboard alternatives of a value as { mods, key }; gestures, buttons and "none" are left out. */
function parsed(value) {
  return String(value || "").split("|").map((choice) => {
    const key = /(?:^|[\s>])KEY_(\w+)\s*$/u.exec(choice)?.[1];
    return key ? { mods: new Set([...choice.matchAll(/<(\w+)>/gu)].map((m) => m[1].toLowerCase())), key } : null;
  }).filter(Boolean);
}

const format = ({ mods, key }) => [...MODS.filter((m) => mods.has(m)).map((m) => `<${m}>`), `KEY_${key}`].join(" ");

/** The keyboard alternatives of a wayfire.ini value, each written the same way ("<ctrl> <super> KEY_E"). */
export const keyChoices = (value) => parsed(value).map(format);

/** Every keyboard alternative as people read it: "Super + Q, Alt + F4"; "" when there is none. */
export const keysText = (value, letters = {}) => keyChoices(value).map((choice) => keysOf(choice, letters)).join(", ");

/** True when two values share a key combination, whatever the order of their modifiers. */
export function sameKeys(a, b) {
  const others = new Set(keyChoices(b));
  return keyChoices(a).some((choice) => others.has(choice));
}

// What Settings stored before it recorded the physical key: event.key in capitals (KEY_ARROWLEFT, "KEY_/").
const OLD_KEY_NAMES = { ESCAPE: "ESC", "": "SPACE", PRINTSCREEN: "SYSRQ", CONTEXTMENU: "COMPOSE", AUDIOVOLUMEUP: "VOLUMEUP", AUDIOVOLUMEDOWN: "VOLUMEDOWN",
  AUDIOVOLUMEMUTE: "MUTE", MEDIAPLAYPAUSE: "PLAYPAUSE", MEDIATRACKNEXT: "NEXTSONG", MEDIATRACKPREVIOUS: "PREVIOUSSONG", MEDIASTOP: "STOPCD", RETURN: "ENTER",
  "/": "SLASH", "?": "SLASH", ",": "COMMA", "<": "COMMA", ".": "DOT", ">": "DOT", "-": "MINUS", _: "MINUS", "=": "EQUAL", "+": "EQUAL", ";": "SEMICOLON", ":": "SEMICOLON",
  "'": "APOSTROPHE", '"': "APOSTROPHE", "`": "GRAVE", "~": "GRAVE", "\\": "BACKSLASH", "|": "BACKSLASH", "[": "LEFTBRACE", "{": "LEFTBRACE", "]": "RIGHTBRACE", "}": "RIGHTBRACE",
  "!": "1", "@": "2", "#": "3", $: "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0" };

/**
 * One shortcut in Wayfire's form, or null when it cannot be one. Takes "<super> KEY_E", what people and the
 * Assistant write ("Super + Shift + E", "Meta+ArrowLeft") and what older versions stored ("<super> KEY_ARROWLEFT").
 * A written name is read as it is printed on the person's keyboard (LETTERS, see keyName): "Super + A" is the key
 * labelled A. A name that is on no key, or on two, is refused: guessing would set another shortcut.
 */
export function normalizeShortcut(value, letters = {}) {
  const text = String(value ?? "");
  const mods = new Set();
  let name;
  if (/<\w+>|KEY_/u.test(text)) {
    const m = /^\s*((?:<\w+>\s*)*)KEY_(.*)$/su.exec(text);
    if (!m) return null;
    for (const [, mod] of m[1].matchAll(/<(\w+)>/gu)) { if (!MODS.includes(mod)) return null; mods.add(mod); }
    name = m[2];
  } else {
    // The key first, by its name on screen: "Num +" and "Page Up" are keys, not modifiers.
    const lower = text.trim().toLowerCase();
    const found = [...KEYS].map((key) => [key, keyName(key, letters).toLowerCase()])
      .filter(([, label]) => lower.endsWith(label) && /(?:^|\+)\s*$/u.test(lower.slice(0, -label.length)));
    if (found.length > 1) return null;
    const [named] = found;
    const end = named ? lower.length - named[1].length : lower.lastIndexOf("+") + 1;
    for (const word of lower.slice(0, end).split("+").map((w) => w.trim()).filter(Boolean)) { if (!MOD_WORDS[word]) return null; mods.add(MOD_WORDS[word]); }
    name = named?.[0] || lower.slice(end);
    if (!name.trim()) return null;
    if (!named) {
      // Not printed on any key: a US name ("/", "q") whose own key has something else on it here.
      const us = name.trim().toUpperCase();
      if ([...us].length === 1 && letters?.[CODE_OF_KEY.get(KEYS.has(us) ? us : OLD_KEY_NAMES[us])]) return null;
    }
  }
  name = name.trim().toUpperCase().replace(/^ARROW/u, "").replace(/^NUM (?=\d$)/u, "KP");
  const key = KEYS.has(name) ? name : OLD_KEY_NAMES[name];
  return key ? format({ mods, key }) : null;
}

/**
 * Turns the key presses of a recorder into shortcuts. It follows the Super key itself: our WebKit says
 * metaKey: false while Super is held (pressed for real in tests/compositor/global-shortcuts).
 */
export class ShortcutRecorder {
  #super = new Set();

  /** { shortcut } in Wayfire's form, { waiting: true } for modifiers alone, or { unknown: true } for a key without a name. */
  keydown(event) {
    if (SUPER_CODE.test(event.code)) this.#super.add(event.code);
    if (MODIFIER_CODE.test(event.code)) return { waiting: true };
    const key = KEY_OF_CODE[event.code];
    if (!key) return { unknown: true };
    const mods = new Set([event.ctrlKey && "ctrl", event.altKey && "alt", event.shiftKey && "shift", (event.metaKey || this.#super.size) && "super"].filter(Boolean));
    return { shortcut: format({ mods, key }) };
  }

  keyup(event) {
    this.#super.delete(event.code);
  }
}

// The keys of the keyboard layout switch (an xkb option, not a binding).
const LAYOUT_SWITCHES = [
  ["grp:win_space_toggle", ({ mods, key }) => key === "SPACE" && mods.has("super")],
  ["grp:alt_space_toggle", ({ mods, key }) => key === "SPACE" && mods.has("alt")],
  ["grp:alt_shift_toggle", ({ mods }) => mods.has("alt") && mods.has("shift")],
  ["grp:ctrl_shift_toggle", ({ mods }) => mods.has("ctrl") && mods.has("shift")],
  ["grp:ctrl_alt_toggle", ({ mods }) => mods.has("ctrl") && mods.has("alt")]
];

/**
 * Why a shortcut cannot be set for the action `id`, or null when it can:
 * { code: "invalid" | "text" | "system" | "layout" | "app" | "used", by } (by: the binding that has the keys).
 * used: [{ id, value }], every binding of the desktop now; xkbOptions: the active layout switch, "" with one layout.
 */
export function shortcutProblem(shortcut, { id = null, used = [], xkbOptions = "" } = {}) {
  const [keys] = parsed(shortcut);
  if (!keys || !KEYS.has(keys.key)) return { code: "invalid" };
  if (bindingTakesTextKey(shortcut) || (keys.key === "ESC" && !keys.mods.size)) return { code: "text" };
  // The compositor changes to a text console on these before it looks at any binding.
  if (/^F(?:[1-9]|10)$/u.test(keys.key) && keys.mods.size === 2 && keys.mods.has("ctrl") && keys.mods.has("alt")) return { code: "system" };
  const options = String(xkbOptions).split(",").map((option) => option.trim());
  if (LAYOUT_SWITCHES.some(([option, takes]) => options.includes(option) && takes(keys))) return { code: "layout" };
  if (id === "app_menu" && keys.mods.has("super")) return { code: "app" }; // pages do not see the Super key
  const by = used.find((binding) => binding.id !== id && sameKeys(binding.value, shortcut));
  return by ? { code: "used", by } : null;
}

/** "<alt> KEY_M" as the apps' own hotkeys write it ("Alt+M", "Ctrl+ArrowUp"): they compare event.key, so with
 *  LETTERS (see keyName) it is the character the key types. */
export function appMenuKeys(shortcut, letters = {}) {
  const [{ mods, key }] = parsed(shortcut);
  const code = CODE_OF_KEY.get(key);
  const word = (letters?.[code] && keyName(key, letters)) || /^(?:Key|Digit|Numpad(?=\d))(.)$/u.exec(code)?.[1] || (KEY_NAMES[key]?.length === 1 ? KEY_NAMES[key] : code);
  return [mods.has("ctrl") && "Ctrl", mods.has("alt") && "Alt", mods.has("shift") && "Shift", mods.has("super") && "Meta", word].filter(Boolean).join("+");
}

// The desktop page's own keys (used while the desktop itself has the keyboard) and the shortcut each one belongs to.
const DESKTOP_PAGE_KEYS = { closeWindow: "close_window", workspaceLeft: "workspace_left", workspaceRight: "workspace_right", switchNext: "next_window", switchPrevious: "previous_window" };

/** The desktop page's keys without those of a shortcut the person changed: the compositor runs the new one, and the old one is free. */
export function desktopPageShortcuts(settings) {
  const chosen = settings?.bindings || {};
  return Object.fromEntries(Object.entries(settings?.desktopShortcuts || {}).map(([action, keys]) => [action, chosen[DESKTOP_PAGE_KEYS[action]] ? [] : keys]));
}
