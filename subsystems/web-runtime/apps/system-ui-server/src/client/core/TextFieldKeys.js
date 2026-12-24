// Which keys belong to the text field a person is typing in. Every key handler outside the field
// (window, document, a list, a menu, a hotkey) asks fieldOwnsKey(event) first and leaves such a key
// alone; the compositor's bindings follow the same list (bindingTakesTextKey).
// Guideline: built-in-app-development-guidelines.md, "Keys in text fields".
// Gate: scripts/check-text-field-keys.mjs.

const NOT_TEXT_INPUTS = new Set(["button", "checkbox", "radio", "submit", "reset", "image", "color", "file", "range", "hidden"]);
const CARET_KEYS = new Set(["ArrowLeft", "ArrowRight", "Home", "End"]);
const LINE_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown"]);
const ERASE_KEYS = new Set(["Backspace", "Delete"]);

/** The text field an event happened in, also inside a shadow root or on a child of an editor; or null. */
export function textFieldOf(event) {
  let node = event?.composedPath?.()?.[0] ?? event?.target ?? null;
  if (node?.nodeType === 3) node = node.parentElement;
  if (!node) return null;
  const tag = String(node.tagName || "").toUpperCase();
  if (tag === "TEXTAREA") return node;
  if (tag === "INPUT") return NOT_TEXT_INPUTS.has(String(node.type || "text").toLowerCase()) ? null : node;
  return node.isContentEditable ? node : null;
}

/** True when the key edits, selects, copies or moves the caret in the text field the event is in. */
export function fieldOwnsKey(event) {
  const field = textFieldOf(event);
  if (!field) return false;
  if (event.isComposing) return true;
  const key = String(event.key || "");
  const writable = !field.readOnly;
  // AltGr types characters (@, €) and reports Ctrl+Alt on some layouts.
  if (key.length === 1 && event.getModifierState?.("AltGraph")) return writable;
  if (event.altKey || event.metaKey) return false;
  const lines = String(field.tagName).toUpperCase() !== "INPUT";
  if (CARET_KEYS.has(key) || (lines && LINE_KEYS.has(key) && !(event.ctrlKey && key.startsWith("Page")))) return true;
  if (event.ctrlKey) {
    const letter = key.toLowerCase();
    if (event.shiftKey) return writable && (letter === "z" || letter === "v");
    if (letter === "a" || letter === "c" || key === "Insert") return true;
    return writable && (ERASE_KEYS.has(key) || letter === "x" || letter === "v" || letter === "z" || letter === "y");
  }
  if (!writable) return false;
  return key.length === 1 || ERASE_KEYS.has(key) || (event.shiftKey && key === "Insert") || (lines && key === "Enter");
}

const TYPED_KEYS = /^(?:[A-Z0-9]|SPACE|ENTER|TAB|MINUS|EQUAL|COMMA|DOT|SLASH|SEMICOLON|APOSTROPHE|GRAVE|BACKSLASH|LEFTBRACE|RIGHTBRACE|102ND|KP.+)$/u;
const MOVE_KEYS = /^(?:LEFT|RIGHT|UP|DOWN|HOME|END|PAGEUP|PAGEDOWN|BACKSPACE|DELETE|INSERT)$/u;

/**
 * True when a compositor binding (<ctrl> <shift> KEY_LEFT; alternatives are split by |) would take a
 * text editing key from every app: a global shortcut needs Super or Alt, or a key that is not for text.
 */
export function bindingTakesTextKey(binding) {
  return String(binding || "").split("|").some((choice) => {
    const key = /\bKEY_(\w+)/iu.exec(choice)?.[1]?.toUpperCase().replace(/^ARROW/u, "");
    if (!key || /<(?:super|alt)>/iu.test(choice)) return false;
    if (MOVE_KEYS.test(key)) return true;
    return /<ctrl>/iu.test(choice) ? /^[ACVXYZ]$/u.test(key) : TYPED_KEYS.test(key);
  });
}
