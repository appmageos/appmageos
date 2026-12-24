// The installer with the keyboard alone. OsInstallerApp redraws the whole
// page on every change (a network update, a progress poll, a choice), so without help the focus
// falls back to the page and a keyboard user starts again from the top. This module:
// - keeps the focus on the same control across a redraw of the same page (captureFocus before
//   the redraw, restoreFocus after it), so arrow keys on the install choices, Tab through the
//   account form and Wi-Fi rows keep working while the page updates;
// - on a new page, puts the focus on the page's heading (tabindex="-1": a screen reader reads it,
//   and no ring shows: framework-base.css), so the next Tab is the page's first control, never
//   the header or the window's own buttons;
// - Enter presses the page's primary action (Continue, Done, Install now) when the focus is not on
//   something that uses Enter itself (a text field, a button, a select, a list or picker) and the
//   action is enabled. Install now still asks before it writes to a drive;
// - Escape never closes the installer. An open picker closes itself first (the shared picker
//   stops the key); otherwise an open disclosure closes and its toggle takes the focus back;
// - Alt+Left is Back when there is one; Up/Down/Home/End move through the Wi-Fi list.
// The radio groups (install choices, reinstall mode) are native: the arrows move the choice.
// The time zone and formats pickers are the shared ones (OsTimezonePicker): arrows, Home/End,
// type to search, Enter to choose, Escape to close back to the field.
// The arrow rules are the desktop's (overlayKeyboardNav.menuIndex): Up/Down wrap, Home/End ends.

import { fieldOwnsKey } from "@appmage/app-sdk/component";

const FLAG = "__installerKeyboard";

export const FOCUSABLE = [
  "button:not([disabled])", "a[href]", "input:not([disabled]):not([type=hidden])", "select:not([disabled])",
  "textarea:not([disabled])", "summary", "[tabindex]:not([tabindex='-1'])",
].join(",");

// Attributes that name a control in the installer's markup, in the order they are tried.
const NAMING = ["id", "data-ssid", "data-installer-view", "data-installer-change", "data-password-toggle", "data-installer-power",
  "data-network-hidden", "data-network-rescan", "data-network-sign-in", "data-carry", "data-testid", "name"];

const TEXT_TYPES = new Set(["text", "search", "url", "tel", "password", "email", "number", ""]);

const cssEscape = (value) => (globalThis.CSS?.escape ? globalThis.CSS.escape(value) : String(value).replace(/["\\]/gu, "\\$&"));

/** Whether the element types text or uses Enter itself (fields, buttons, lists, pickers). */
export function ownsEnter(element) {
  if (!element) return false;
  const tag = element.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT" || tag === "BUTTON" || tag === "A" || tag === "SUMMARY" || element.isContentEditable) return true;
  if (tag === "INPUT") {
    const type = String(element.type || "text").toLowerCase();
    if (TEXT_TYPES.has(type) || ["button", "submit", "reset", "file", "color", "date", "time"].includes(type)) return true;
  }
  const role = element.getAttribute?.("role");
  if (["button", "link", "option", "listbox", "combobox", "menuitem", "tab", "switch"].includes(role)) return true;
  return Boolean(element.closest?.(".os-tz, [data-own-enter], [role=listbox], [role=menu]"));
}

/** A description of the focused control that survives a redraw: a selector, else its position. */
export function captureFocus(host, doc = globalThis.document) {
  const active = doc?.activeElement;
  if (!host || !active || active === host || typeof host.querySelectorAll !== "function" || !host.contains?.(active)) return null;
  if (active === pageHeading(host)) return { heading: true };
  const tag = String(active.tagName || "").toLowerCase();
  for (const attr of NAMING) {
    const value = active.getAttribute?.(attr);
    if (value == null) continue;
    let selector = attr === "id" ? `#${cssEscape(value)}` : `${tag}[${attr}="${cssEscape(value)}"]`;
    // Radio buttons share a name: their value tells them apart.
    if (attr === "name" && active.type === "radio") selector += `[value="${cssEscape(active.value)}"]`;
    if (host.querySelectorAll(selector).length === 1) return { selector };
  }
  const all = [...host.querySelectorAll(FOCUSABLE)];
  const index = all.indexOf(active);
  return index >= 0 ? { index, tag } : null;
}

/** Put the focus back on the control captureFocus described, when the redraw dropped it. */
export function restoreFocus(host, saved, doc = globalThis.document) {
  if (!host || !saved || typeof host.querySelector !== "function") return false;
  const active = doc?.activeElement;
  if (active && active !== doc.body && host.contains?.(active)) return false; // something already took it
  if (saved.heading) return focusPageHeading(host);
  let target = null;
  if (saved.selector) target = host.querySelector(saved.selector);
  else if (Number.isInteger(saved.index)) {
    const candidate = [...host.querySelectorAll(FOCUSABLE)][saved.index];
    if (String(candidate?.tagName || "").toLowerCase() === saved.tag) target = candidate;
  }
  if (!target || target.disabled) return false;
  target.focus({ preventScroll: true });
  return true;
}

/** The page's own heading (the content's first h2, else the header's h1), made focusable. */
export function pageHeading(host) {
  return host?.querySelector?.(".installer-main h2") || host?.querySelector?.(".installer-main h1, .installer-context h1") || null;
}

/** On a new page: the heading takes the focus (read out, no ring), so Tab goes on to its first control. */
export function focusPageHeading(host) {
  const heading = pageHeading(host);
  if (!heading || typeof heading.focus !== "function") return false;
  heading.setAttribute?.("tabindex", "-1");
  heading.focus({ preventScroll: true });
  return true;
}

/** The page's primary forward action, when it is there and enabled. */
export function primaryAction(host) {
  const button = host?.querySelector?.(".installer-navigation .installer-button.primary");
  return button && !button.disabled ? button : null;
}

/** Up/Down/Home/End within a list; the index to focus, or null (overlayKeyboardNav.menuIndex). */
export function listIndex(key, index, count) {
  if (!count) return null;
  switch (key) {
    case "ArrowDown": return index < 0 ? 0 : (index + 1) % count;
    case "ArrowUp": return index < 0 ? count - 1 : (index - 1 + count) % count;
    case "Home": return 0;
    case "End": return count - 1;
    default: return null;
  }
}

/** One keydown on the installer's page. Returns what it did, for tests and logs. */
export function handleInstallerKey(host, event, doc = globalThis.document) {
  if (!host || event.defaultPrevented) return null;
  const active = doc?.activeElement || event.target;
  const { key } = event;

  if (key === "Escape") {
    // Never closes the installer. An open picker already took the key (it stops it).
    event.preventDefault?.();
    const details = active?.closest?.("details[open]");
    if (details) {
      details.open = false;
      details.querySelector("summary")?.focus();
      return "close-disclosure";
    }
    const toggle = host.querySelector('[aria-expanded="true"][aria-controls]');
    if (toggle && active && host.querySelector(`#${cssEscape(toggle.getAttribute("aria-controls"))}`)?.contains?.(active)) {
      toggle.click();
      toggle.focus();
      return "close-disclosure";
    }
    return "ignored-escape";
  }

  if (key === "ArrowLeft" && event.altKey && !event.ctrlKey && !event.metaKey) {
    const back = host.querySelector(".installer-navigation .installer-back:not([disabled])");
    if (!back) return null;
    event.preventDefault?.();
    back.click();
    return "back";
  }

  if (event.altKey || event.ctrlKey || event.metaKey || fieldOwnsKey(event)) return null;

  if (["ArrowDown", "ArrowUp", "Home", "End"].includes(key) && active?.classList?.contains("installer-network-row")) {
    const rows = [...host.querySelectorAll(".installer-network-row:not([disabled])")];
    const to = listIndex(key, rows.indexOf(active), rows.length);
    if (to == null) return null;
    event.preventDefault?.();
    rows[to].focus();
    return "wifi-row";
  }

  if (key === "Enter" && !event.shiftKey && !event.isComposing && !ownsEnter(active)) {
    const primary = primaryAction(host);
    if (!primary) return null;
    event.preventDefault?.();
    // A submit button belongs to its form (form="…"): requestSubmit runs the form's checks.
    const form = primary.form || (primary.getAttribute?.("form") && doc?.getElementById?.(primary.getAttribute("form")));
    if (primary.type === "submit" && form?.requestSubmit) form.requestSubmit(primary);
    else primary.click();
    return "primary";
  }
  return null;
}

/** Listen once on the installer's page host (it stays while its content is redrawn). */
export function attachInstallerKeyboard(host, doc = globalThis.document) {
  // A page host that cannot take listeners (a test's plain stub) is left alone.
  if (!host || typeof host.addEventListener !== "function" || host[FLAG]) return false;
  host[FLAG] = true;
  host.addEventListener("keydown", (event) => handleInstallerKey(host, event, doc));
  return true;
}

/** After each redraw: a new page focuses its heading; the same page gets its control back. */
export function afterInstallerRender(host, { entering = false, focus = null } = {}, doc = globalThis.document) {
  attachInstallerKeyboard(host, doc);
  if (entering) return focusPageHeading(host) ? "heading" : null;
  return restoreFocus(host, focus, doc) ? "restored" : null;
}
