// Phone draws its whole page again when a call changes. The person may be typing at that moment: the field they are in,
// their cursor or selection, and how far the list is scrolled stay as they were. What was typed is kept by the app itself.

const dataAttributes = element => [...(element.attributes || [])].filter(({ name }) => name.startsWith("data-") && !name.startsWith("data-i18n"));
const quoted = value => `"${String(value).replace(/["\\]/gu, "\\$&")}"`;

/** Runs `draw`, which replaces everything in `host`, and puts the person back where they were. */
export function redrawInPlace(host, draw) {
  const active = globalThis.document?.activeElement;
  const attributes = active && host.contains?.(active) ? dataAttributes(active) : [];
  const selectors = attributes.length ? [attributes.map(({ name, value }) => `[${name}=${quoted(value)}]`).join(""), `[${attributes[0].name}=${quoted(attributes[0].value)}]`] : [];
  const selection = selectors.length && typeof active.selectionStart === "number" ? [active.selectionStart, active.selectionEnd, active.selectionDirection || "none"] : null;
  const scrolled = host.querySelector("[data-scroll]")?.scrollTop || 0;
  draw();
  const scroller = scrolled ? host.querySelector("[data-scroll]") : null;
  if (scroller) scroller.scrollTop = scrolled;
  const again = selectors.map(selector => host.querySelector(selector)).find(Boolean);
  if (!again) return;
  again.focus({ preventScroll: true });
  if (selection) again.setSelectionRange?.(...selection);
}
