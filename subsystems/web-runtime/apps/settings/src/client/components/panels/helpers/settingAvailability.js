// First-Run Experience spec §5a: the one place Settings shows what does not apply on this
// computer. The availability resolver (system-ui-server helpers/availability.js, AvailabilityRpc)
// decides; panels only declare what they need:
//   - a whole panel: `static requires = ["feature:sync"]` (OSConfigurationRpc.getSettingsPanels
//     answers it; the shell shows unavailablePanelHtml instead of the panel);
//   - a part of a page: data-requires="feature:backupSchedule" on the card, section or button;
//   - a setting row: data-setting="<group>.<key>", when settings-schema.json declares its requires.
// An unavailable element is greyed, its controls are disabled, and the resolver's words (the
// translation key) and next step are shown with it. Nothing here decides availability itself.

import { escapeHtml } from "@appmage/app-sdk";
export const UNAVAILABLE_CLASS = "os-setting-unavailable";
const NOTE = "data-availability-note";
const DISABLED_BY_US = "data-availability-disabled";
const CONTROLS = "input, select, textarea, button";

export const AVAILABILITY_STYLES = `
  .${UNAVAILABLE_CLASS} { opacity: 0.55; filter: saturate(0.4); }
  .${UNAVAILABLE_CLASS} :is(${CONTROLS}) { cursor: not-allowed; }
  [${NOTE}] { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-block: 6px; font-size: var(--os-text-sm); color: var(--os-text-secondary, var(--bs-secondary-color)); opacity: 1; filter: none; }
  [${NOTE}] .bi { color: var(--os-text-secondary, var(--bs-secondary-color)); }
  .settings-unavailable-panel { display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 60px 40px; text-align: center; gap: 16px; inline-size: 100%; }
  .settings-unavailable-panel .settings-unavailable-icon { inline-size: 72px; block-size: 72px; border-radius: 50%; display: grid; place-items: center; background: color-mix(in srgb, var(--os-text-secondary, #94a3b8) 14%, transparent); color: var(--os-text-secondary, #94a3b8); font-size: calc(var(--os-text-base) * 2); }
  .settings-unavailable-panel p { margin: 0; max-inline-size: 420px; line-height: 1.5; color: var(--os-text-secondary, var(--bs-secondary-color)); }
  .sidebar-btn.is-unavailable { opacity: 0.6; }
`;

/** The settings group a page edits, for rows that name only their key (data-setting="accent"). */
const qualified = (value, group) => (value.includes(".") || !group ? value : `${group}.${value}`);

/** The ids one rendered page asks about: every data-requires condition and every data-setting row. */
export function availabilityIds(root, { group = null } = {}) {
  if (!root?.querySelectorAll) return [];
  const ids = new Set();
  for (const el of root.querySelectorAll("[data-requires]")) {
    for (const id of String(el.dataset.requires || "").split(/[\s,]+/u)) if (id) ids.add(id);
  }
  for (const el of root.querySelectorAll("[data-setting]")) {
    const value = String(el.dataset.setting || "").trim();
    if (value) ids.add(`setting:${qualified(value, group)}`);
  }
  return [...ids];
}

/** The first refusal among an element's ids, or null when everything it needs applies. */
function refusalFor(el, answers, group) {
  const ids = el.hasAttribute("data-requires")
    ? String(el.dataset.requires || "").split(/[\s,]+/u).filter(Boolean)
    : [`setting:${qualified(String(el.dataset.setting || "").trim(), group)}`];
  return ids.map((id) => answers[id]).find((answer) => answer && answer.available === false) || null;
}

function noteHtml(answer, t, escape) {
  const action = answer.action?.label ? `<button type="button" class="settings-btn" data-availability-action>${escape(t(answer.action.label))}</button>` : "";
  return `<i class="bi bi-info-circle" aria-hidden="true"></i><span>${escape(t(answer.words || "This is turned off on this computer."))}</span>${action}`;
}

/**
 * Grey every element of `root` whose requirement does not apply (answers: { [id]: answer }), and
 * undo it where it applies again. onAction(action) runs a note's button. Idempotent: safe to call
 * after every render and every re-render of a card. Returns how many elements are greyed.
 */
export function applyAvailability(root, answers = {}, { t = (k) => k, escape = escapeHtml, onAction = () => {}, group = null } = {}) {
  if (!root?.querySelectorAll) return 0;
  let greyed = 0;
  for (const el of root.querySelectorAll("[data-requires], [data-setting]")) {
    if (el.hasAttribute(NOTE)) continue;
    const answer = refusalFor(el, answers, group);
    const isControl = el.matches(CONTROLS);
    const noteHost = isControl ? el.parentElement : el;
    const existing = isControl ? el.nextElementSibling?.hasAttribute?.(NOTE) && el.nextElementSibling : [...el.children].find((child) => child.hasAttribute(NOTE));
    if (!answer) {
      if (!el.classList.contains(UNAVAILABLE_CLASS)) continue;
      el.classList.remove(UNAVAILABLE_CLASS);
      el.removeAttribute("aria-disabled");
      for (const control of [el, ...el.querySelectorAll(CONTROLS)]) {
        if (control.hasAttribute?.(DISABLED_BY_US)) { control.disabled = false; control.removeAttribute(DISABLED_BY_US); }
      }
      existing?.remove?.();
      continue;
    }
    greyed += 1;
    el.classList.add(UNAVAILABLE_CLASS);
    el.setAttribute("aria-disabled", "true");
    for (const control of isControl ? [el] : el.querySelectorAll(CONTROLS)) {
      if (control.closest?.(`[${NOTE}]`)) continue;
      if (!control.disabled) { control.disabled = true; control.setAttribute(DISABLED_BY_US, ""); }
    }
    if (!noteHost) continue;
    // Unchanged: leave the note alone, so the page observer that calls this again settles.
    if (existing && existing.getAttribute(NOTE) === (answer.reason || "") && existing.dataset.words === (answer.words || "")) continue;
    const note = existing || el.ownerDocument.createElement("div");
    note.setAttribute(NOTE, answer.reason || "");
    note.dataset.words = answer.words || "";
    note.setAttribute("role", "note");
    note.innerHTML = noteHtml(answer, t, escape);
    note.querySelector("[data-availability-action]")?.addEventListener("click", (event) => { event.preventDefault(); event.stopPropagation(); onAction(answer.action); });
    if (!existing) {
      if (isControl) el.insertAdjacentElement("afterend", note);
      else el.appendChild(note);
    }
  }
  return greyed;
}

/** A whole panel that does not apply here: its name, the words and the next step (no panel code runs). */
export function unavailablePanelHtml(panel, answer, { t = (k) => k, escape = escapeHtml } = {}) {
  const action = answer?.action?.label
    ? `<button type="button" class="settings-btn settings-btn-primary" data-availability-action>${escape(t(answer.action.label))}</button>` : "";
  return `<div class="settings-group glass settings-unavailable-panel" data-testid="settings-unavailable-panel" data-reason="${escape(answer?.reason || "")}">
    <div class="settings-unavailable-icon"><i class="bi bi-slash-circle" aria-hidden="true"></i></div>
    <h3 style="margin: 0; font-size: var(--os-text-lg); font-weight: 700;">${escape(t(panel?.label || ""))}</h3>
    <p>${escape(t(answer?.words || "This is turned off on this computer."))}</p>
    ${action}
  </div>`;
}
