// Full History page (chrome://history-equivalent): search box, a flat
// most-recent-first list (title/url/last-visit-time), per-item Open/Remove,
// and "Clear all". Real visits are recorded by OsBrowserApp off tab:url/
// tab:title (see OsBrowserHistoryStore) -- this only renders whatever's in
// that store, same "state lives in the app, rendering lives in the panel
// class" split every other panel here already follows.
//
// Search filters the already-fetched entry list client-side (in-memory
// array filter, not a round trip through interact()/handle.update() per
// keystroke) -- rebuilding the whole panel on every keystroke would
// recreate the search <input> itself each time and drop keyboard focus
// mid-type, the same class of bug this codebase's Find/omnibox panels
// already had to work around elsewhere.
export class HistoryPanel {
  constructor(host) {
    this.host = host;
  }

  render(props) {
    const { host } = this;
    const entries = props.entries || [];

    const header = host.el("div", "obtp-site-head");
    const title = host.el("div", "obtp-title");
    title.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--os-accent, #6366f1);"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg> <span>${host.t("Browsing History")}</span>`;
    header.append(title);

    if (entries.length) {
      const clearAll = host.button("obtp-link", host.t("Clear all"), () => host.interact("clear-all"));
      clearAll.style.color = "var(--bs-danger, #ef4444)";
      clearAll.style.fontSize = "var(--os-text-xs, 12px)";
      header.append(clearAll);
    }
    host.container.append(header);

    const searchInput = host.el("input", "obtp-input");
    searchInput.placeholder = host.t("Search history…");
    searchInput.style.inlineSize = "100%";
    searchInput.style.borderRadius = "var(--os-radius-pill, 9999px)";
    searchInput.style.marginBlockEnd = "12px";
    searchInput.style.paddingInline = "14px";
    host.container.append(searchInput);

    const list = host.el("div");
    list.style.display = "flex";
    list.style.flexDirection = "column";
    list.style.gap = "8px";
    host.container.append(list);

    const renderList = filterText => {
      list.replaceChildren();
      const q = filterText.trim().toLowerCase();
      const filtered = q
        ? entries.filter(e => e.title?.toLowerCase().includes(q) || e.url?.toLowerCase().includes(q))
        : entries;
      if (!filtered.length) {
        const emptyBox = host.el("div", "obtp-row-hint", q ? host.t("No matching history.") : host.t("No browsing history yet."));
        emptyBox.style.padding = "16px 8px";
        emptyBox.style.textAlign = "center";
        list.append(emptyBox);
        return;
      }
      for (const entry of filtered) {
        const card = host.el("div");
        card.style.background = "var(--os-surface-2, rgba(255, 255, 255, 0.04))";
        card.style.border = "var(--os-border-width, 1px) solid var(--os-border-color, rgba(255, 255, 255, 0.08))";
        card.style.borderRadius = "var(--os-radius-sm, 8px)";
        card.style.padding = "8px 10px";

        const topRow = host.el("div");
        topRow.style.display = "flex";
        topRow.style.alignItems = "center";
        topRow.style.justifyContent = "space-between";
        topRow.style.gap = "8px";

        const main = host.el("div", "obtp-row-main", entry.title || entry.url);
        main.style.fontWeight = "var(--os-weight-medium, 500)";

        const actions = host.el("div");
        actions.style.display = "flex";
        actions.style.alignItems = "center";
        actions.style.gap = "4px";

        const timeLabel = entry.lastVisitTime ? new Date(entry.lastVisitTime).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
        if (timeLabel) {
          const timeChip = host.el("span", "obtp-row-hint", timeLabel);
          timeChip.style.background = "var(--os-surface-3, rgba(255, 255, 255, 0.08))";
          timeChip.style.padding = "1px 6px";
          timeChip.style.borderRadius = "var(--os-radius-pill, 9999px)";
          timeChip.style.fontSize = "var(--os-text-2xs, 10.5px)";
          actions.append(timeChip);
        }

        const openBtn = host.button("obtp-link", host.t("Open"), () => host.interact("open", { url: entry.url }));
        const removeBtn = host.button("obtp-link", host.t("Remove"), () => host.interact("remove", { url: entry.url }));
        removeBtn.style.color = "var(--bs-danger, #ef4444)";

        actions.append(openBtn, removeBtn);
        topRow.append(main, actions);

        const urlHint = host.el("div", "obtp-row-hint", entry.url);
        urlHint.style.marginBlockStart = "2px";
        urlHint.style.fontSize = "var(--os-text-2xs, 11px)";

        card.append(topRow, urlHint);
        list.append(card);
      }
    };

    searchInput.addEventListener("input", () => renderList(searchInput.value));
    renderList("");
    requestAnimationFrame(() => searchInput.focus());
  }
}
