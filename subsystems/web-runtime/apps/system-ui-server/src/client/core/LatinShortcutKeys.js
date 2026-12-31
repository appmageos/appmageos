// Shortcuts while a keyboard layout without the letters a-z is active. With Ctrl, Alt or Super held,
// the key C of a Russian layout arrives as "с", so a handler that asks for "c" never matched. Such a
// key press gets the letter it has on the person's Latin layout, before any handler of the page sees
// it. Typing is untouched: without one of these keys, or with AltGr, the event stays as it is.
//
// Shift+Tab is corrected here too: GTK calls that key ISO_Left_Tab, and WebKit then reports key "Unidentified" and
// only code "Tab". A handler that asks for "Tab" missed it, and the focus left the lock screen, dialogs and lists.

const US_KEYS = Object.freeze({
  ...Object.fromEntries([..."abcdefghijklmnopqrstuvwxyz"].map((letter) => [`Key${letter.toUpperCase()}`, letter])),
  ...Object.fromEntries([..."0123456789"].map((digit) => [`Digit${digit}`, digit])),
  Comma: ",", Period: ".", Slash: "/", Semicolon: ";", Quote: "'", BracketLeft: "[", BracketRight: "]", Backquote: "`", Backslash: "\\", Minus: "-", Equal: "=",
});

/** The key of a shortcut pressed in a layout without a-z, or null when the event's own key is right. LATIN:
 *  where a letter is not on its US key ({ KeyQ: "a" } on a French keyboard). */
export function latinShortcutKey(event, latin = {}) {
  if (!event || event.isComposing || !(event.ctrlKey || event.metaKey || event.altKey) || event.getModifierState?.("AltGraph")) return null;
  const key = String(event.key || "");
  // A letter, sign or digit of another script; "é" and "ö" are keys of a Latin layout.
  if (![...key].length || [...key].length > 2 || !/^[\p{L}\p{M}\p{Nd}]+$/u.test(key) || /[\p{Script=Latin}\p{ASCII}]/u.test(key)) return null;
  const letter = latin[event.code] || US_KEYS[event.code];
  if (!letter) return null;
  return event.shiftKey ? letter.toUpperCase() : letter;
}

/** "Tab" for a Shift+Tab that WebKit could not name, or null. */
export const unnamedTab = (event) => (event?.key === "Unidentified" && event.code === "Tab" ? "Tab" : null);

/** Listens before every handler of the page. READ answers with the keyboard ({ latinKeys }), and is asked
 *  once, the first time a shortcut needs it. */
export function installLatinShortcutKeys(target, read = null) {
  if (!target?.addEventListener || target.__appmageLatinShortcutKeys) return;
  target.__appmageLatinShortcutKeys = true;
  let latin = {}, asked = false;
  const name = (event, key) => Object.defineProperty(event, "key", { value: key, configurable: true });
  const correct = (event) => {
    const tab = unnamedTab(event);
    if (tab) { name(event, tab); return; }
    const key = latinShortcutKey(event, latin);
    if (key === null) return;
    name(event, key);
    if (asked || !read) return;
    asked = true;
    // An installed app may not ask; the US places are then used.
    Promise.resolve().then(read).then((keyboard) => { latin = keyboard?.latinKeys || {}; }, () => {});
  };
  target.addEventListener("keydown", correct, true);
  target.addEventListener("keyup", correct, true);
}
