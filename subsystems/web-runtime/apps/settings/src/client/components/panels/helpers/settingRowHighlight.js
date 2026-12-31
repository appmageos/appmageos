// Point at the row of a setting in the open Settings panel -- the one the Assistant
// just changed, or the one a "show me how" caption is about. Generic: a row says which setting it
// is with data-setting="<group>.<key>"; without one, the control whose id names the key
// (appearance-reduced-motion for reducedMotion), then the row whose text starts like the setting's
// label. Nothing found means the setting is on another panel (or not open): nothing is shown.

export const ROW_FLASH_CLASS = "os-assistant-row-flash";

const ROW = ".settings-row, .os-list-row, .settings-card, .os-card, .form-group, label";

export const ROW_FLASH_STYLES = `
  .${ROW_FLASH_CLASS} { outline: 2px solid var(--os-accent); outline-offset: 2px; border-radius: var(--os-radius-sm, 6px);
    box-shadow: 0 0 0 6px color-mix(in srgb, var(--os-accent) 16%, transparent); transition: box-shadow var(--os-motion-duration-base) var(--os-motion-easing-standard), outline-color var(--os-motion-duration-base) var(--os-motion-easing-standard); }
  @media (prefers-reduced-motion: reduce) { .${ROW_FLASH_CLASS} { transition: none; } }
`;

const kebab = (key) => String(key || "").replace(/([a-z0-9])([A-Z])/gu, "$1-$2").toLowerCase();
const css = (value) => (typeof CSS !== "undefined" && CSS.escape ? CSS.escape(value) : String(value).replace(/["\\]/gu, "\\$&"));

/** The element that shows one setting under `root`, or null. */
export function findSettingRow(root, { group, key, label } = {}) {
  if (!root || !key) return null;
  const exact = root.querySelector(`[data-setting="${css(`${group}.${key}`)}"]`) || root.querySelector(`[data-setting="${css(key)}"]`);
  if (exact) return exact.matches(ROW) ? exact : (exact.closest(ROW) || exact);
  const name = kebab(key);
  const controls = [...root.querySelectorAll("input[id], select[id], textarea[id], button[id]")];
  const control = controls.find((el) => el.id === name || el.id.endsWith(`-${name}`) || el.id === key || el.id.endsWith(`-${key}`))
    || controls.find((el) => el.id.includes(name) || el.id.includes(key));
  if (control) return control.closest(ROW) || control;
  // The label's words up to any explanation in brackets: "Reduce motion (animations off ...)".
  const words = String(label || "").split(/[(:]/u)[0].trim().toLowerCase();
  if (words.length < 4) return null;
  return [...root.querySelectorAll(ROW)].find((row) => row.textContent.replace(/\s+/gu, " ").trim().toLowerCase().startsWith(words)) || null;
}

/** The outline's look, once per page. */
export function flashStyles() {
  if (typeof document === "undefined" || document.getElementById("os-assistant-row-flash-styles")) return;
  const style = document.createElement("style");
  style.id = "os-assistant-row-flash-styles";
  style.textContent = ROW_FLASH_STYLES;
  document.head.appendChild(style);
}

/** Outline a row for `ms` and bring it into view. Returns the row, or null. */
export function flashSettingRow(root, setting, { ms = 2200, scroll = true } = {}) {
  const row = findSettingRow(root, setting);
  if (!row) return null;
  if (scroll) row.scrollIntoView?.({ block: "center", behavior: "auto" });
  row.classList.add(ROW_FLASH_CLASS);
  clearTimeout(row._assistantFlashTimer);
  row._assistantFlashTimer = setTimeout(() => row.classList.remove(ROW_FLASH_CLASS), ms);
  return row;
}
