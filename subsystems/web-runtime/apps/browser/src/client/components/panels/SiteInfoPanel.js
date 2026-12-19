import { PERMISSION_KINDS } from "./PermissionKinds.js";

// Combined security + permissions panel -- one icon/panel, matching
// Chrome/Epiphany's own merged site-info dialog, rather than a separate
// lock icon and permission-status icon. Confirmed against a real Chrome
// screenshot the user provided: this quick popup only lists permissions
// that are actually *set* (granted or blocked), not the full ~30-item
// catalogue with "(default)" annotations. Editing every permission kind
// (including ones not yet decided) happens on the single merged Site
// Settings page instead of a second inline "manage" mode here -- see
// SiteSettingsPanel.
export class SiteInfoPanel {
  constructor(host) {
    this.host = host;
  }

  render(props) {
    const { host } = this;
    const isSecure = Boolean(props.secure);

    // Header title with security shield / lock icon
    const title = host.el("div", "obtp-title");
    const iconSpan = host.el("span");
    iconSpan.style.color = isSecure ? "var(--bs-success, #10b981)" : "var(--bs-danger, #ef4444)";
    iconSpan.style.display = "inline-flex";
    iconSpan.style.alignItems = "center";
    iconSpan.innerHTML = isSecure
      ? `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path></svg>`
      : `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>`;

    const textSpan = host.el("span", null, isSecure ? host.t("Connection is secure") : host.t("Connection is not secure"));
    title.append(iconSpan, textSpan);
    host.container.append(title);

    // URL / origin hint
    if (props.url || props.origin) {
      const urlHint = host.el("div", "obtp-row-hint", props.url || props.origin);
      urlHint.style.marginBlockEnd = "10px";
      host.container.append(urlHint);
    }

    if (!props.origin) return;
    const entries = props.entries || {};
    const decidedKinds = PERMISSION_KINDS.filter(k => k in entries);
    const list = host.el("div", "obtp-permissions-list");

    if (decidedKinds.length) {
      for (const kind of decidedKinds) {
        const isAllowed = Boolean(entries[kind]);
        const row = host.el("div", "obtp-row");
        const main = host.el("span", "obtp-row-main", host.t(kind));

        const badge = host.el("span", "obtp-row-hint", isAllowed ? host.t("Allowed") : host.t("Blocked"));
        badge.style.padding = "2px 8px";
        badge.style.borderRadius = "var(--os-radius-pill, 9999px)";
        badge.style.fontWeight = "var(--os-weight-semibold, 600)";
        badge.style.fontSize = "var(--os-text-2xs, 11px)";
        if (isAllowed) {
          badge.style.background = "rgba(16, 185, 129, 0.15)";
          badge.style.color = "var(--bs-success, #10b981)";
        } else {
          badge.style.background = "rgba(239, 68, 68, 0.15)";
          badge.style.color = "var(--bs-danger, #ef4444)";
        }

        row.append(main, badge);
        list.append(row);
      }
    } else {
      const emptyNote = host.el("div", "obtp-row-hint", host.t("No permissions configured for this site."));
      emptyNote.style.padding = "6px 4px";
      list.append(emptyNote);
    }
    host.container.append(list);

    const settingsLink = host.el("button", "obtp-link");
    settingsLink.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg> <span>${host.t("Site settings")}</span>`;
    settingsLink.style.marginBlockStart = "12px";
    settingsLink.addEventListener("click", () => host.interact("open-site-settings"));
    host.container.append(settingsLink);
  }
}
