const FIELDS = "input, select, textarea";
const keyOf = (field) => (field.type === "radio" ? `radio:${field.name}` : field.id);

/**
 * The create dialogs draw themselves again on every tab, filter, catalogue or size click, and when the catalogue arrives.
 * This keeps what the person entered through that: every field with an id, radio groups by name, rows added by hand (a
 * container marked `data-keep`, moved over as it is), keyboard focus and scroll positions. A field on a tab that isn't drawn
 * now gets its value back when it is drawn again.
 */
export class EnteredFields {
  constructor() { this.values = new Map(); }

  /** Draw DIALOG again and keep what was entered. FORGET names the fields this very action sets (a preset's sizes). */
  redraw(dialog, { forget = [], sameTab = true } = {}) {
    const root = dialog.container;
    if (!root) return;
    const active = globalThis.document?.activeElement;
    const focused = active?.id && root.contains(active) ? { id: active.id, start: active.selectionStart, end: active.selectionEnd } : null;
    const scrolls = sameTab ? [...root.querySelectorAll("[data-scroll]")].map(el => [el.dataset.scroll, el.scrollTop]) : [];
    const kept = [...root.querySelectorAll("[data-keep]")];
    this.read(root);
    for (const key of forget) this.values.delete(key);
    dialog.render();
    for (const el of kept) root.querySelector(`[data-keep="${el.dataset.keep}"]`)?.replaceWith(el);
    this.write(root);
    for (const [name, top] of scrolls) { const el = root.querySelector(`[data-scroll="${name}"]`); if (el) el.scrollTop = top; }
    if (focused) {
      const field = root.querySelector(`#${focused.id}`);
      field?.focus();
      if (focused.start != null) { try { field?.setSelectionRange(focused.start, focused.end); } catch { /* a number field has no selection */ } }
    }
  }

  read(root) {
    for (const field of root.querySelectorAll(FIELDS)) {
      const key = keyOf(field);
      if (!key || (field.type === "radio" && !field.checked)) continue;
      this.values.set(key, field.type === "checkbox" ? field.checked : field.value);
    }
  }

  write(root) {
    for (const field of root.querySelectorAll(FIELDS)) {
      const key = keyOf(field);
      if (!this.values.has(key)) continue;
      const value = this.values.get(key);
      if (field.type === "radio") field.checked = field.value === value;
      else if (field.type === "checkbox") field.checked = value;
      else if (field.tagName !== "SELECT" || [...field.options].some(option => option.value === value)) field.value = value;
    }
  }
}
