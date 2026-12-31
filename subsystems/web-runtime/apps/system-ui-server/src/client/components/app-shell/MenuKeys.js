// A key shown in the application menu works, and does what its entry does: the shell runs the entry itself, for every
// app. An app that handles the key on its own (Browser, Media) goes first; it says so with preventDefault(), as every
// handler does. Guideline: built-in-app-development-guidelines.md, "Keys in the menu". Check: tests/menu-keys.test.js.
import { controlOwnsKey, fieldOwnsKey } from "../../core/TextFieldKeys.js";
import { menuEntryFlags } from "./AppMenuState.js";

const NAMES = { space: " ", del: "Delete", esc: "Escape", left: "ArrowLeft", right: "ArrowRight", up: "ArrowUp", down: "ArrowDown" };
const MODIFIERS = { Ctrl: "ctrlKey", Alt: "altKey", Shift: "shiftKey", Meta: "metaKey", Super: "metaKey" };

/** "Ctrl+Shift+Del" as { key: "Delete", ctrlKey: true, … }; null for what is no key. */
export function parseKey(text) {
  const written = String(text ?? "").trim(), plus = /(?:^|\+)\s*\+$/u.test(written);
  const parts = (plus ? written.replace(/\+?\s*\+$/u, "") : written).split("+").map((part) => part.trim()).filter(Boolean);
  const name = plus ? "+" : parts.pop();
  if (!name || name in MODIFIERS || parts.some((part) => !(part in MODIFIERS))) return null;
  const keys = { key: NAMES[name.toLowerCase()] || (name.length === 1 ? name.toLowerCase() : name), ctrlKey: false, altKey: false, shiftKey: false, metaKey: false };
  for (const part of parts) keys[MODIFIERS[part]] = true;
  return keys;
}

/** Is this the key? Ctrl also takes Meta, as in HotkeyManager; "+" is typed with Shift on some keyboards. */
function pressed(event, keys) {
  return String(event.key).toLowerCase() === keys.key.toLowerCase()
    && (keys.ctrlKey ? event.ctrlKey || event.metaKey : !event.ctrlKey && event.metaKey === keys.metaKey)
    && event.altKey === keys.altKey && (event.shiftKey === keys.shiftKey || keys.key === "+");
}

/** The entries of a menu that show a key, below open and usable parents. */
export function* entriesWithKey(items) {
  for (const raw of items || []) {
    const item = typeof raw === "function" ? raw() : raw;
    if (!item) continue;
    const { visible, disabled } = menuEntryFlags(item);
    if (!visible || disabled) continue;
    if (item.shortcut) yield item;
    yield* entriesWithKey(item.children || item.items);
  }
}

const shown = (element) => element.getClientRects().length > 0;

export class MenuKeys {
  /** `menu` gives the entries as they are now, `run(entry)` runs one; `paused(event)` is true while something covers the app. */
  constructor({ menu, run, paused = () => false, win = window }) {
    Object.assign(this, { menu, run, paused, win });
    // Heard first, answered last: the listener is put at the end of the window's own at every key.
    this._last = (event) => this.onKey(event);
    this._first = () => { win.removeEventListener("keydown", this._last); win.addEventListener("keydown", this._last); };
    win.addEventListener("keydown", this._first, true);
  }

  onKey(event) {
    // On a key that can't be cancelled preventDefault() leaves no mark, so nobody can say that it was used (the native
    // window hands such keys to the Browser's toolbar): it belongs to the app alone, or one press would do it twice.
    if (event.cancelable === false) return;
    if (event.defaultPrevented || event.repeat || event.isComposing || fieldOwnsKey(event) || controlOwnsKey(event)) return;
    const target = event.composedPath?.()?.[0] ?? event.target;
    if (target?.closest?.('[role="menu"], [role="dialog"], dialog')) return;
    if (String(target?.tagName).toUpperCase() === "SELECT" && !event.ctrlKey && !event.altKey && !event.metaKey) return; // it looks for the letter in its list
    if ([...this.win.document.querySelectorAll('[aria-modal="true"], dialog[open]')].some(shown) || this.paused(event)) return;
    for (const item of entriesWithKey(this.menu())) {
      const keys = parseKey(item.shortcut);
      if (!keys || !pressed(event, keys) || typeof item.action !== "function") continue;
      event.preventDefault();
      void this.run(item);
      return;
    }
  }

  destroy() {
    this.win.removeEventListener("keydown", this._first, true);
    this.win.removeEventListener("keydown", this._last);
  }
}
