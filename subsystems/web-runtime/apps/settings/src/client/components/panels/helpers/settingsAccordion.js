// The collapsible row of Settings pages such as Settings › AI Agent and Launcher & Apps: an icon
// tile, a bold title and a one-line description, then an optional status badge and switch, and a
// chevron that opens the row's detail. The look is the shared .settings-accordion-* and .pa-badge
// rules (system-ui-server styles.css, OsSettingsShell); this module only writes the markup and the
// open/close behaviour so a page does not copy them.
//
// A page that repaints a row (live status, progress) keeps which rows are open in `openRows`, a Set
// of section names it owns, and passes it to both functions.


import { escapeHtml } from "@appmage/app-sdk";
/** The tones a badge can have: the dot and text colour of .pa-badge-<tone>. */
const TONES = new Set(["connected", "warning", "offline", "disabled"]);

/** A status badge for a row header (`text` is escaped). */
export function accordionBadgeHtml(tone, text, attrs = "") {
  const kind = TONES.has(tone) ? tone : "disabled";
  return `<span class="pa-badge pa-badge-${escapeHtml(kind)}" ${/* html-ok: markup by contract */ attrs}><span></span>${escapeHtml(text)}</span>`;
}

/**
 * One collapsible row. `title` and `subtitle` are plain text (escaped here); `badges`, `control`
 * and `body` are markup the caller built and escaped. `attrs` goes on the row element (test ids,
 * data-requires). `open` shows the body. A row whose detail is another page gives `opens` (a
 * name passed to bindAccordion's onOpen) instead of a body: it shows a forward chevron.
 */
export function accordionRowHtml({ section, icon, title, subtitle = "", badges = "", control = "", body = "", open = false, attrs = "", opens = "" }) {
  const id = `settings-accordion-${escapeHtml(section)}`;
  const header = opens
    ? `role="link" tabindex="0" data-opens="${escapeHtml(opens)}"`
    : `role="button" tabindex="0" aria-expanded="${open ? "true" : "false"}" aria-controls="${id}"`;
  return `
    <div class="settings-accordion-group${open && !opens ? " expanded" : ""}" data-section="${escapeHtml(section)}" ${/* html-ok: markup by contract, checked at the callers */ attrs}>
      <div class="settings-accordion-header" ${header}>
        <div class="settings-accordion-title-wrap">
          <div class="settings-accordion-icon"><i class="bi ${escapeHtml(icon)}" aria-hidden="true"></i></div>
          <div class="settings-accordion-info">
            <h4 class="settings-accordion-title">${escapeHtml(title)}</h4>
            ${subtitle ? `<span class="settings-accordion-subtitle">${escapeHtml(subtitle)}</span>` : ""}
          </div>
        </div>
        <div class="settings-accordion-actions">
          ${/* html-ok: as attrs */ badges}
          ${/* html-ok: as attrs */ control}
          <i class="bi ${opens ? "bi-chevron-right" : "bi-chevron-down"} settings-accordion-chevron" aria-hidden="true"></i>
        </div>
      </div>
      ${opens ? "" : `<div class="settings-accordion-body" id="${id}">${/* html-ok: as attrs */ body}</div>`}
    </div>`;
}

/**
 * Which rows the person opened or closed, kept by a card across its repaints; a row nobody touched
 * yet shows its default (open while there is something to do in it, for example).
 */
export class OpenRows {
  constructor() { this.rows = new Map(); }
  add(section) { this.rows.set(section, true); }
  delete(section) { this.rows.set(section, false); }
  isOpen(section, byDefault = false) { return this.rows.has(section) ? this.rows.get(section) : Boolean(byDefault); }
}

/** Clicks on a control inside the header (a switch, a button, a link) never open or close the row. */
const CONTROL = ".settings-switch, a, button, input, select, label, textarea";

/**
 * Opening and closing: a click on the header, or Enter/Space on it. The state is kept in
 * `openRows` so the next repaint draws the row the same way. A row with `opens` calls
 * `onOpen(name)` instead.
 */
export function bindAccordion(root, openRows = null, { onOpen = null } = {}) {
  root?.querySelectorAll?.(".settings-accordion-header").forEach((header) => {
    const toggle = () => {
      if (header.dataset?.opens) { onOpen?.(header.dataset.opens); return; }
      const group = header.closest(".settings-accordion-group");
      if (!group) return;
      const open = group.classList.toggle("expanded");
      header.setAttribute("aria-expanded", open ? "true" : "false");
      const section = group.dataset?.section;
      if (openRows && section) { if (open) openRows.add(section); else openRows.delete(section); }
    };
    header.addEventListener("click", (event) => {
      if (event.target?.closest?.(CONTROL)) return;
      toggle();
    });
    // not-a-text-field: acts on the header itself only, never on a control in it
    header.addEventListener("keydown", (event) => {
      if (event.target !== header || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      toggle();
    });
  });
}

/**
 * The few rules for what sits inside a row's detail on a page built from these rows (wrap the page
 * in .settings-accordion-page): .settings-row rows with a label/description pair (.aa-text,
 * .row-label, .row-desc) and a control cluster (.aa-controls), chips, status lines and a folded
 * Details block. Phone and tablet widths let the header and controls wrap.
 */
export const ACCORDION_PAGE_STYLE = `
  .settings-accordion-page .settings-accordion-body { display:none; flex-direction:column; gap:10px; }
  .settings-accordion-page .settings-accordion-group.expanded .settings-accordion-body { display:flex; }
  .settings-accordion-page .settings-accordion-actions { gap:10px; }
  .settings-accordion-page .settings-row { flex-wrap:wrap; padding:12px 16px; }
  .settings-accordion-page .aa-text { display:flex; flex-direction:column; gap:2px; min-inline-size:0; flex:1 1 220px; }
  .settings-accordion-page .row-label { display:block; font-weight:600; overflow-wrap:anywhere; }
  .settings-accordion-page .row-desc { display:block; font-size:var(--os-text-xs); font-weight:400; color:var(--os-text-secondary, var(--bs-secondary-color)); }
  .settings-accordion-page .aa-intro { margin:0; font-size:var(--os-text-sm); color:var(--os-text-secondary, var(--bs-secondary-color)); }
  .settings-accordion-page .aa-controls { display:flex; flex-wrap:wrap; gap:6px; align-items:center; justify-content:flex-end; min-inline-size:0; }
  .settings-accordion-page .aa-actions { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
  .settings-accordion-page .settings-row > input[type="checkbox"] { inline-size:20px; block-size:20px; flex:none; cursor:pointer; }
  .settings-accordion-page .aa-chips { display:flex; flex-wrap:wrap; gap:6px; margin-top:4px; }
  .settings-accordion-page .oa-chip { display:inline-flex; align-items:center; gap:5px; padding:3px 8px; border-radius:var(--os-radius-sm); font-size:var(--os-text-xs, 12px); font-weight:600;
    background:var(--os-surface-3, rgba(255,255,255,0.08)); color:var(--os-text-secondary, var(--bs-secondary-color)); border:1px solid var(--os-border-color, var(--bs-border-color)); }
  .settings-accordion-page .oa-chip.active { background:color-mix(in srgb, var(--os-accent) 15%, transparent); color:var(--os-accent, var(--bs-primary)); border-color:color-mix(in srgb, var(--os-accent) 30%, transparent); }
  .settings-accordion-page .aa-status { margin:0; font-size:var(--os-text-sm); color:var(--os-text-secondary, var(--bs-secondary-color)); }
  .settings-accordion-page .aa-status.ok { color:var(--os-success, var(--os-text-secondary)); }
  .settings-accordion-page .aa-status.err, .settings-accordion-page .row-desc.err { color:var(--os-danger, var(--bs-danger)); }
  .settings-accordion-page .aa-sub { display:flex; flex-wrap:wrap; gap:4px 16px; padding-inline-start:16px; font-size:var(--os-text-xs); color:var(--os-text-secondary, var(--bs-secondary-color)); }
  .settings-accordion-page .aa-sub label { display:flex; align-items:center; gap:6px; }
  .settings-accordion-page .aa-name-input { flex:1 1 180px; min-inline-size:0; }
  .settings-accordion-page .aa-details { padding:12px 16px; background:var(--os-surface-2, var(--bs-tertiary-bg)); border:1px solid var(--os-border-color, var(--bs-border-color)); border-radius:var(--os-radius-sm, 8px); }
  .settings-accordion-page .aa-details > summary { cursor:pointer; font-weight:600; }
  .settings-accordion-page .aa-details-body { display:flex; flex-direction:column; gap:6px; margin-top:10px; }
  .settings-accordion-page .aa-kv { display:flex; justify-content:space-between; gap:12px; flex-wrap:wrap; font-size:var(--os-text-sm); }
  .settings-accordion-page .mono { font-family:var(--os-font-mono, monospace); overflow-wrap:anywhere; }
  .settings-accordion-page .aa-qr { inline-size:148px; block-size:148px; flex:none; border-radius:var(--os-radius-sm); overflow:hidden; background:#fff; }
  .settings-accordion-page .aa-code { font-family:var(--os-font-mono, monospace); font-size:var(--os-text-2xl); font-weight:700; letter-spacing:0.08em; }
  .oas-root:is([data-os-size="phone"], [data-os-size="tablet"]) .settings-accordion-page .settings-accordion-header { flex-wrap:wrap; row-gap:8px; }
  .oas-root:is([data-os-size="phone"], [data-os-size="tablet"]) .settings-accordion-page .settings-accordion-actions { flex-wrap:wrap; margin-inline-start:auto; }
  .oas-root[data-os-size="phone"] .settings-accordion-page .settings-accordion-subtitle { white-space:normal; }
  .oas-root[data-os-size="phone"] .settings-accordion-page .aa-controls { justify-content:flex-start; }
`;
