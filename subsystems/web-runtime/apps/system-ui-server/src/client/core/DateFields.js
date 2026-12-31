// A click into a date field of ours leaves the keyboard in the field, so a date can be typed: 01/03/2027. WebKit opens
// its calendar on every click, and that small window takes every key. Here the calendar opens from the sign at the
// field's end (themes.css draws it) and with Alt+Down. ApplicationClient installs it once for a page.
// Guideline: built-in-app-development-guidelines.md, "Date fields".
const FLAG = "__appmageDateFields";
const SIGN = 30; // the sign and the space around it, in pixels

/** The date field an event is for, or null. */
const fieldOf = (event) => {
  const field = event.composedPath?.()[0] ?? event.target;
  return field?.tagName === "INPUT" && /^(?:date|datetime-local)$/u.test(field.type) && !field.disabled && !field.readOnly ? field : null;
};

/** Whether a click at this place is on the sign at the field's end, which is left in a right-to-left interface. */
export function onSign(field, x, win = globalThis.window) {
  const { left, right } = field.getBoundingClientRect();
  return win.getComputedStyle(field).direction === "rtl" ? x <= left + SIGN : x >= right - SIGN;
}

export function installDateFields(win = globalThis.window) {
  if (!win?.addEventListener || win[FLAG]) return;
  win[FLAG] = true;
  const open = (field) => { try { field.showPicker?.(); } catch { /* only on a person's click or key; then there is no calendar to show */ } };
  win.addEventListener("click", (event) => {
    const field = fieldOf(event);
    if (!field) return;
    event.preventDefault(); // WebKit's own answer to the click is its calendar; the part that was clicked is already chosen
    if (event.isTrusted && onSign(field, event.clientX, win)) open(field);
  }, true);
  win.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const field = fieldOf(event);
    if (!field) return;
    event.preventDefault();
    open(field);
  }, true);
}
