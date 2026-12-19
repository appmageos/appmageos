// One rule for focus rings on every first-party page ().
//
// A focus ring shows only when the person is moving around with the keyboard. After a mouse,
// pen or touch press there is no ring, and no ring appears on something a script focused while
// the person was using the pointer (a panel button, the selected Settings page, the first item
// of a menu that a click opened).
//
// Why our own signal and not `:focus-visible` alone: on WebKitGTK the panel's Assistant orb and
// Settings' sidebar buttons matched `:focus-visible` after a plain click (seen on the default VM,
// 2026-12-16): the button is focused by the press, then the layer surface or window takes the
// keyboard and the focus is restored as if from the keyboard. Scripts that move focus on open
// (`element.focus()`) are treated the same way. So every page records how it was last used, on
// <html data-input-modality="pointer|keyboard">, and framework-base.css hides the ring while it
// is "pointer". Text fields keep their focus look either way: where the caret is always matters.
//
// It starts as "pointer": a page shows no ring until a key that moves around (Tab, arrows,
// Home/End, Page Up/Down, Enter, Space, Escape, F6) is pressed in it. Shortcuts held with Ctrl,
// Alt or Super don't switch it (except Tab and arrows, which still move focus).
// Design: project/docs/architecture/design/ui/accessibility.md ("Focus ring").

const FLAG = "__appmageFocusModality";
export const MODALITY_ATTRIBUTE = "data-input-modality";

const NAVIGATION_KEYS = new Set([
  "Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown",
  "Enter", " ", "Spacebar", "Escape", "F6",
]);
const MOVE_WITH_MODIFIERS = new Set(["Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "F6"]);

/** The modality a key press switches to, or null when it leaves the current one. */
export function modalityForKey(event) {
  const key = event?.key;
  if (!NAVIGATION_KEYS.has(key)) return null;
  if ((event.ctrlKey || event.altKey || event.metaKey) && !MOVE_WITH_MODIFIERS.has(key)) return null;
  return "keyboard";
}

/** Install once per document. Listens in the capture phase so no component can swallow it. */
export function installFocusModality(doc = globalThis.document) {
  const root = doc?.documentElement;
  if (!doc?.addEventListener || !root?.setAttribute || doc[FLAG]) return false;
  doc[FLAG] = true;
  const set = (modality) => {
    if (root.getAttribute(MODALITY_ATTRIBUTE) !== modality) root.setAttribute(MODALITY_ATTRIBUTE, modality);
  };
  set("pointer");
  const onPointer = () => set("pointer");
  const onKey = (event) => {
    const modality = modalityForKey(event);
    if (modality) set(modality);
  };
  doc.addEventListener("pointerdown", onPointer, true);
  doc.addEventListener("mousedown", onPointer, true);
  doc.addEventListener("touchstart", onPointer, { capture: true, passive: true });
  doc.addEventListener("keydown", onKey, true);
  return true;
}
