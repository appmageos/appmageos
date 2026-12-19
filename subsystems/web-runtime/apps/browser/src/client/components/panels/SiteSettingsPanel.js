import { PERMISSION_KINDS } from "./PermissionKinds.js";

// All-sites permission management ("chrome://settings/content"-equivalent).
// This is the single place permissions are edited -- the lock icon's quick
// popover (SiteInfoPanel) only shows a read-only summary and links here.
// Every site section always lists the full permission-kind catalogue
// (Block/Ask/Allow), not just kinds already decided, so a permission can be
// granted before the site has ever asked for it -- matching Chrome's own
// per-site settings page. When opened from the lock icon, `focusOrigin`
// names the current tab's site: its section is sorted first and given an
// accent outline so it's obvious which one to look at among a potentially
// long list.
export class SiteSettingsPanel {
  constructor(host) {
    this.host = host;
  }

  render(props) {
    const { host } = this;

    const header = host.el("div", "obtp-title");
    header.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--os-accent, #6366f1);"><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg> <span>${host.t("Site Permissions")}</span>`;
    host.container.append(header);

    const sites = props.sites || [];
    if (!sites.length) {
      const emptyHint = host.el("div", "obtp-row-hint", host.t("No sites have any permissions set yet."));
      emptyHint.style.padding = "16px 8px";
      emptyHint.style.textAlign = "center";
      host.container.append(emptyHint);
      return;
    }

    for (const { origin, entries } of sites) {
      const section = host.el("div", "obtp-site-section");
      if (origin === props.focusOrigin) section.dataset.focused = "true";

      const head = host.el("div", "obtp-site-head");
      const originSpan = host.el("span", "obtp-site-origin", origin);

      const headActions = host.el("div");
      headActions.style.display = "flex";
      headActions.style.alignItems = "center";
      headActions.style.gap = "6px";

      const clearDataBtn = host.button("obtp-link", host.t("Clear data"), () => host.interact("clear-site-data", { origin }));
      clearDataBtn.style.fontSize = "var(--os-text-xs, 12px)";
      headActions.append(clearDataBtn);

      if (Object.keys(entries).length) {
        const removeBtn = host.button("obtp-link", host.t("Remove all"), () => host.interact("remove-site", { origin }));
        removeBtn.style.color = "var(--bs-danger, #ef4444)";
        removeBtn.style.fontSize = "var(--os-text-xs, 12px)";
        headActions.append(removeBtn);
      }

      head.append(originSpan, headActions);
      section.append(head);

      if (props.clearStatus?.origin === origin) {
        const messages = {
          clearing: host.t("Clearing this site's data…"),
          cleared: host.t("This site's data was cleared."),
          "nothing-stored": host.t("This site had no stored data."),
          failed: host.t("This site's data could not be cleared.")
        };
        const note = host.el("div", "obtp-row-hint", messages[props.clearStatus.status] || "");
        note.dataset.clearStatus = props.clearStatus.status;
        section.append(note);
      }

      const permsList = host.el("div");
      permsList.style.display = "flex";
      permsList.style.flexDirection = "column";
      permsList.style.gap = "2px";
      permsList.style.marginBlockStart = "6px";

      for (const kind of PERMISSION_KINDS) {
        const current = kind in entries ? (entries[kind] ? "allow" : "block") : "ask";
        const row = host.el("div", "obtp-row");
        row.style.padding = "4px 6px";
        row.style.background = "var(--os-surface-2, rgba(255, 255, 255, 0.03))";
        row.style.borderRadius = "var(--os-radius-sm, 6px)";
        row.style.marginBlock = "2px";

        const mainLabel = host.el("span", "obtp-row-main", host.t(kind));
        mainLabel.style.fontSize = "var(--os-text-sm, 12.5px)";

        const group = host.el("div", "obtp-segmented-control");
        for (const [state, label] of [["block", host.t("Block")], ["ask", host.t("Ask")], ["allow", host.t("Allow")]]) {
          const btn = host.button("obtp-segmented-btn", label, () => {
            group.querySelectorAll(".obtp-segmented-btn").forEach(b => b.removeAttribute("data-selected"));
            btn.setAttribute("data-selected", "true");
            host.interact("set-permission", { origin, kind, state });
          });
          if (state === current) btn.setAttribute("data-selected", "true");
          group.append(btn);
        }
        row.append(mainLabel, group);
        permsList.append(row);
      }
      section.append(permsList);
      host.container.append(section);
    }
  }
}
