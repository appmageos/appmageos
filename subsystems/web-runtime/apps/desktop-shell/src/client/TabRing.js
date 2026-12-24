// Tab goes round inside the login and the lock page. When Tab leaves a page, WebKit forgets which of its parts had
// the focus and GTK gives the window's focus back to the same page: from then on no key reaches it until someone
// clicks. There is nothing outside these two pages, so Tab never leaves them.

const STOPS = "a[href], button, input, select, textarea, [tabindex]";

const usable = (element) => element.tabIndex >= 0 && !element.disabled && !element.closest?.("[inert]")
  && element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden";

/** The controls Tab stops at now, in the browser's order: a positive tabindex first. */
function stopsOf(page) {
  // An open question keeps Tab to itself.
  const question = [...page.querySelectorAll('[aria-modal="true"]')].find((dialog) => dialog.getClientRects().length > 0);
  const all = [...(question || page).querySelectorAll(STOPS)].filter(usable);
  return [...all.filter((stop) => stop.tabIndex > 0).sort((a, b) => a.tabIndex - b.tabIndex), ...all.filter((stop) => stop.tabIndex === 0)];
}

/** Whether a form of its own above the page has the focus (the recovery key): its Tab and its letters are its own. */
export function focusIsAbove(target, page) {
  const active = target.activeElement;
  return Boolean(active) && active !== target.body && !page.contains(active);
}

/** `target` hears the keys (the document). Returns the function that stops it. */
export function keepTabInside(target, page) {
  const down = (event) => {
    // With Shift our WebKit names the key "Unidentified"; the code is right.
    if ((event.key !== "Tab" && event.code !== "Tab") || event.ctrlKey || event.altKey) return;
    if (focusIsAbove(target, page)) return;
    // Also without any control (a password is being checked, all are disabled).
    event.preventDefault();
    const stops = stopsOf(page);
    const at = stops.indexOf(target.activeElement);
    const next = event.shiftKey ? (at > 0 ? at - 1 : stops.length - 1) : (at + 1) % stops.length;
    stops[next]?.focus();
  };
  target.addEventListener("keydown", down, { capture: true });
  return () => target.removeEventListener("keydown", down, { capture: true });
}
