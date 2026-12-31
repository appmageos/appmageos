import { downloadState, downloadText, isActiveDownload } from "@appmage/app-sdk/download-status";

// Full downloads history page (not just the current session's live
// progress) -- persisted list backs this (see
// OsBrowserDownloadsDrawer._persist), with Open/Show in Files/Remove per
// entry and a "Clear all" action, matching chrome://downloads instead of
// a bare percentage list.
export class DownloadsPanel {
  constructor(host) {
    this.host = host;
    this.rows = new Map();
  }

  /**
   * Progress only: updates the rows in place, so a button is not replaced under the pointer.
   * Returns false when the list itself changed and needs a render.
   */
  update(props) {
    const downloads = props.downloads || [];
    if (!downloads.length || downloads.length !== this.rows.size) return false;
    if (downloads.some(item => this.rows.get(item.id)?.state !== downloadState(item))) return false;
    for (const item of downloads) {
      const row = this.rows.get(item.id);
      row.status.textContent = this._text(item);
      if (row.fill) row.fill.style.inlineSize = `${(item.progress || 0) * 100}%`;
    }
    return true;
  }

  _text(item) {
    return downloadText(item, (key, vars) => this.host.t(key, vars));
  }

  render(props) {
    const { host } = this;
    this.rows.clear();
    const header = host.el("div", "obtp-site-head");

    const title = host.el("div", "obtp-title");
    title.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--os-accent, #6366f1);"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg> <span>${host.t("Downloads")}</span>`;
    header.append(title);

    const downloads = props.downloads || [];
    if (downloads.length) {
      const clearAll = host.button("obtp-link", host.t("Clear all"), () => host.interact("clear-all-downloads"));
      clearAll.style.fontSize = "var(--os-text-xs, 12px)";
      header.append(clearAll);
    }
    host.container.append(header);

    if (!downloads.length) {
      const emptyBox = host.el("div", "obtp-row-hint", host.t("No downloads yet"));
      emptyBox.style.padding = "16px 8px";
      emptyBox.style.textAlign = "center";
      return host.container.append(emptyBox);
    }

    const listContainer = host.el("div");
    listContainer.style.display = "flex";
    listContainer.style.flexDirection = "column";
    listContainer.style.gap = "8px";

    for (const item of downloads) {
      const card = host.el("div");
      card.style.background = "var(--os-surface-2, rgba(255, 255, 255, 0.04))";
      card.style.border = "var(--os-border-width, 1px) solid var(--os-border-color, rgba(255, 255, 255, 0.1))";
      card.style.borderRadius = "var(--os-radius-sm, 8px)";
      card.style.padding = "8px 10px";

      const topRow = host.el("div");
      topRow.style.display = "flex";
      topRow.style.alignItems = "center";
      topRow.style.gap = "8px";

      const fileIcon = host.el("span");
      fileIcon.style.color = "var(--os-accent, #6366f1)";
      fileIcon.style.display = "inline-flex";
      fileIcon.style.alignItems = "center";
      fileIcon.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg>`;

      const filename = host.el("span", "obtp-row-main", { name: item.filename || "file" });
      filename.style.fontWeight = "var(--os-weight-medium, 500)";

      topRow.append(fileIcon, filename);
      card.append(topRow);

      const state = downloadState(item);
      const isComplete = state === "completed";
      const isFailed = state === "failed";
      const isActive = isActiveDownload(item);
      const row = { state };
      this.rows.set(item.id, row);

      if (isActive) {
        const progressTrack = host.el("div", "obtp-progress");
        row.fill = host.el("i");
        row.fill.style.inlineSize = `${(item.progress || 0) * 100}%`;
        progressTrack.append(row.fill);
        card.append(progressTrack);
      }

      const bottomRow = host.el("div");
      bottomRow.style.display = "flex";
      bottomRow.style.alignItems = "center";
      bottomRow.style.justifyContent = "space-between";
      bottomRow.style.marginBlockStart = "4px";

      const statusHint = row.status = host.el("span", "obtp-row-hint", this._text(item));
      statusHint.style.whiteSpace = "normal";
      if (isFailed && item.reason !== "cancelled") statusHint.style.color = "var(--bs-danger, #ef4444)";
      if (isComplete) statusHint.style.color = "var(--bs-success, #10b981)";
      bottomRow.append(statusHint);

      const actionButtons = host.el("div");
      actionButtons.style.display = "flex";
      actionButtons.style.alignItems = "center";
      actionButtons.style.gap = "4px";

      if (!isFailed && isComplete) {
        const openBtn = host.button("obtp-link", host.t("Open"), () => host.interact("open-download", { id: item.id }));
        const showBtn = host.button("obtp-link", host.t("Show in Files"), () => host.interact("show-download-in-files", { id: item.id }));
        actionButtons.append(openBtn, showBtn);
      }

      if (isFailed && item.uri) {
        actionButtons.append(host.button("obtp-link", host.t("Try again"), () => host.interact("retry-download", { id: item.id })));
      }
      const endBtn = isActive
        ? host.button("obtp-link", host.t("Cancel"), () => host.interact("cancel-download", { id: item.id }))
        : host.button("obtp-link", host.t("Remove"), () => host.interact("remove-download", { id: item.id }));
      endBtn.style.color = "var(--os-text-muted, #94a3b8)";
      actionButtons.append(endBtn);

      bottomRow.append(actionButtons);
      card.append(bottomRow);
      listContainer.append(card);
    }
    host.container.append(listContainer);
  }
}
