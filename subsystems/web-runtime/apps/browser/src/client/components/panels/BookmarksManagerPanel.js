// Bookmarks Manager (chrome://bookmarks-equivalent): every bookmark,
// grouped by folder, with inline title/URL editing, folder reassignment
// (type a new name to create one), remove, and client-side search --
// previously the only bookmark UI was the bar itself plus a flat,
// unmanageable list of every bookmark dumped into the main menu.
/** Rows drawn at once; each has three fields. */
const PAGE = 200;

export class BookmarksManagerPanel {
  constructor(host) {
    this.host = host;
  }

  render(props) {
    const { host } = this;
    const bookmarks = props.bookmarks || [];
    const folders = props.folders || [];

    const header = host.el("div", "obtp-title");
    header.innerHTML = `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="color: var(--os-accent, #6366f1);"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"></path></svg> <span>${host.t("Bookmark Manager")}</span>`;
    host.container.append(header);

    const searchInput = host.el("input", "obtp-input");
    searchInput.placeholder = host.t("Search bookmarks…");
    searchInput.style.inlineSize = "100%";
    searchInput.style.borderRadius = "var(--os-radius-pill, 9999px)";
    searchInput.style.marginBlockEnd = "12px";
    searchInput.style.paddingInline = "14px";
    host.container.append(searchInput);

    const problem = { TOO_MANY: "Your bookmarks are not syncing: sync takes up to 5,000. Remove some to sync again.",
      NO_ROOM: "Bookmarks from your other computers can't be stored here: the Browser's storage is full. Nothing was deleted." }[props.syncProblem];
    if (problem) {
      const note = host.el("p", "", host.t(problem));
      note.setAttribute("role", "status");
      note.style.color = "var(--os-warning, #f59e0b)";
      host.container.append(note);
    }

    const file = host.el("div", "obtp-actions");
    // A private window keeps nothing, so nothing is brought in there.
    if (!props.incognito) file.append(host.button("obtp-btn", host.t("Import…"), () => host.interact("import")));
    if (bookmarks.length) file.append(host.button("obtp-btn", host.t("Export…"), () => host.interact("export")));
    host.container.append(file);

    const list = host.el("div");
    list.style.display = "flex";
    list.style.flexDirection = "column";
    list.style.gap = "10px";
    host.container.append(list);

    const folderListId = "obtp-bm-folders";
    const datalist = host.el("datalist");
    datalist.id = folderListId;
    for (const folder of folders) {
      const option = host.el("option");
      option.value = folder;
      datalist.append(option);
    }
    host.container.append(datalist);

    const renderRow = bm => {
      const row = host.el("div", "obtp-row");
      row.style.background = "var(--os-surface-2, rgba(255, 255, 255, 0.04))";
      row.style.border = "var(--os-border-width, 1px) solid var(--os-border-color, rgba(255, 255, 255, 0.08))";
      row.style.borderRadius = "var(--os-radius-sm, 8px)";
      row.style.padding = "6px 8px";
      row.style.gap = "8px";
      row.style.marginBlock = "4px";

      const titleInput = host.el("input", "obtp-input");
      titleInput.value = bm.title || "";
      titleInput.placeholder = host.t("Title");
      titleInput.style.flex = "1 1 35%";
      titleInput.style.blockSize = "28px";
      titleInput.style.fontSize = "var(--os-text-sm, 12px)";
      titleInput.addEventListener("change", () => host.interact("update", { id: bm.id, title: titleInput.value }));

      const urlInput = host.el("input", "obtp-input");
      urlInput.value = bm.url || "";
      urlInput.placeholder = host.t("URL");
      urlInput.style.flex = "1 1 40%";
      urlInput.style.blockSize = "28px";
      urlInput.style.fontSize = "var(--os-text-xs, 11.5px)";
      urlInput.addEventListener("change", () => host.interact("update", { id: bm.id, url: urlInput.value }));

      const folderInput = host.el("input", "obtp-input");
      folderInput.value = bm.folder || "";
      folderInput.placeholder = host.t("Folder");
      folderInput.setAttribute("list", folderListId);
      folderInput.style.flex = "0 1 20%";
      folderInput.style.blockSize = "28px";
      folderInput.style.fontSize = "var(--os-text-xs, 11.5px)";
      folderInput.addEventListener("change", () => host.interact("update", { id: bm.id, folder: folderInput.value }));

      const removeBtn = host.button("obtp-link", host.t("Remove"), () => host.interact("remove", { id: bm.id }));
      removeBtn.style.color = "var(--bs-danger, #ef4444)";
      removeBtn.style.fontSize = "var(--os-text-xs, 11.5px)";

      row.append(titleInput, urlInput, folderInput, removeBtn);
      return row;
    };

    let limit = PAGE;
    const renderList = filterText => {
      list.replaceChildren();
      const q = filterText.trim().toLowerCase();
      const filtered = q
        ? bookmarks.filter(b => b.title?.toLowerCase().includes(q) || b.url?.toLowerCase().includes(q))
        : bookmarks;
      if (!filtered.length) {
        const emptyHint = host.el("div", "obtp-row-hint", q ? host.t("No matching bookmarks.") : host.t("No bookmarks yet."));
        emptyHint.style.padding = "16px 8px";
        emptyHint.style.textAlign = "center";
        list.append(emptyHint);
        return;
      }
      let drawn = 0;
      const grouped = new Map();
      for (const bm of filtered) {
        const key = bm.folder || "";
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(bm);
      }
      const orderedKeys = [...grouped.keys()].sort((a, b) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b)));
      for (const key of orderedKeys) {
        const section = host.el("div", "obtp-site-section");

        const folderHeader = host.el("div", "obtp-site-head");
        const originLabel = host.el("div", "obtp-site-origin");
        // B-SEC-3: folder names come from people and from synced devices; text only.
        const folderIcon = host.el("span", "", "📁");
        folderIcon.style.color = "var(--os-accent, #6366f1)";
        folderIcon.style.marginInlineEnd = "6px";
        originLabel.append(folderIcon, document.createTextNode(` ${key || host.t("(No folder)")}`));

        const countBadge = host.el("span", "obtp-row-hint", `${grouped.get(key).length}`);
        countBadge.style.background = "var(--os-surface-3, rgba(255, 255, 255, 0.08))";
        countBadge.style.padding = "1px 6px";
        countBadge.style.borderRadius = "var(--os-radius-pill, 9999px)";
        countBadge.style.fontSize = "var(--os-text-2xs, 10.5px)";

        folderHeader.append(originLabel, countBadge);
        section.append(folderHeader);

        for (const bm of grouped.get(key).slice(0, limit - drawn)) section.append(renderRow(bm));
        drawn += grouped.get(key).length;
        list.append(section);
        if (drawn > limit) {
          list.append(host.button("obtp-btn", host.t("Show more"), () => { limit += PAGE; renderList(searchInput.value || ""); }));
          break;
        }
      }
    };

    searchInput.addEventListener("input", () => { limit = PAGE; renderList(searchInput.value); });
    renderList("");
  }
}
