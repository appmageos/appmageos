import { FolderTree, outermost, ownItems } from "../FolderTree.js";
import { DesktopComponentBase, PictureThumbnails, path, fileTypes, fieldOwnsKey } from "@appmage/app-sdk";
import { copiedFiles, copyFiles, droppedFilePaths, filesForMenu, seenFiles, setMenuKeyTarget } from "@appmage/app-sdk/component";
import { printKind } from "../FilePrint.js";
import { openQuickLook } from "../QuickLookOpen.js";
import { acceptDrops, dropMode, toUriList } from "../filesDrop.js";
import { compareNames, formatBytes } from "../filesText.js";
import { fileOutcomeText, fileReason, taskOutcome } from "@appmage/app-sdk/tasks";
import { watchSessionFormats, sessionFormatsTag } from "@appmage/app-sdk/region-formats";
export class FileBrowser extends DesktopComponentBase {
  static styles = `
    .ofm-browser {
      flex: 1 1 auto;
      display: flex;
      flex-direction: column;
      inline-size: 100%;
      block-size: 100%;
      background: transparent;
      overflow-y: auto;
      padding: 16px;
      user-select: none;
      -webkit-user-select: none;
      outline: none;
    }
    /* View: Icons / Grid */
    .ofm-browser-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(100px, 1fr));
      gap: 16px;
    }
    .ofm-browser-item {
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      padding: 10px 6px;
      border-radius: var(--os-radius-sm);
      cursor: pointer;
      gap: 8px;
      transition: background var(--os-motion-duration-base), transform var(--os-motion-duration-fast);
      position: relative;
      user-select: none;
      -webkit-user-select: none;
    }
    .ofm-browser-item:hover {
      background: rgba(255, 255, 255, 0.05);
    }
    .ofm-drop-target { outline: 2px solid var(--os-accent, var(--bs-primary)); outline-offset: -2px; }
    .ofm-browser-item[data-selected="true"] {
      background: rgba(138, 43, 226, 0.25);
      border: 1px solid rgba(138, 43, 226, 0.4);
    }
    .ofm-browser-item[data-focused="true"], .ofm-list-item[data-focused="true"], .ofm-tree-item[data-focused="true"] {
      outline: 2px solid var(--fm-primary) !important;
      outline-offset: -2px;
      box-shadow: 0 0 8px rgba(138, 43, 226, 0.4);
    }
    .ofm-item-icon {
      font-size: 2.5rem;
    }
    /* Premium Icon Colors */
    .ofm-icon-dir { color: #f3a638 !important; }      /* Amber gold */
    .ofm-icon-archive { color: #a855f7 !important; }  /* Royal purple */
    .ofm-icon-image { color: #06b6d4 !important; }    /* Ocean teal */
    .ofm-icon-video { color: #ef4444 !important; }    /* Crimson red */
    .ofm-icon-audio { color: #ec4899 !important; }    /* Deep pink */
    .ofm-icon-pdf { color: #f97316 !important; }      /* Tangerine orange */
    .ofm-icon-code { color: #3b82f6 !important; }     /* Cobalt blue */
    .ofm-icon-file { color: var(--os-text-muted) !important; }     /* Slate gray */
    /* Symlink badge overlays */
    .ofm-icon-wrapper {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    /* The preview takes the icon's place in the same box: nothing moves. */
    .ofm-browser-grid .ofm-icon-wrapper { block-size: 64px; inline-size: 72px; }
    .ofm-icon-wrapper[data-preview="true"] > .ofm-item-icon, .ofm-icon-wrapper[data-preview="true"] > .ofm-list-icon { visibility: hidden; }
    .ofm-icon-wrapper > .os-file-preview { position: absolute; inset: 0; inline-size: 100%; block-size: 100%; object-fit: contain; pointer-events: none; }
    .ofm-list-name-col .ofm-icon-wrapper, .ofm-tree-item .ofm-icon-wrapper { block-size: 26px; inline-size: 26px; flex: none; }
    .ofm-browser-grid .os-file-preview { border-radius: var(--os-radius-sm); }
    .ofm-symlink-badge {
      position: absolute;
      inset-block-end: -2px;
      inset-inline-end: -2px;
      font-size: 0.95rem;
      color: var(--bs-primary);
      background: var(--bs-body-bg);
      border-radius: 50%;
      line-height: 1;
      display: grid;
      place-items: center;
      border: 1px solid var(--fm-border);
    }
    .ofm-symlink-badge-list {
      position: absolute;
      inset-block-end: -4px;
      inset-inline-end: -4px;
      font-size: 0.65rem;
      color: var(--bs-primary);
      background: var(--bs-body-bg);
      border-radius: 50%;
      line-height: 1;
      display: grid;
      place-items: center;
      border: 1px solid var(--fm-border);
    }
    .ofm-sync-badge {
      position: absolute;
      inset-block-start: -3px;
      inset-inline-end: -3px;
      font-size: 0.85rem;
      color: #38bdf8 !important;
      background: var(--os-surface-active, rgba(15, 23, 42, 0.9));
      border-radius: 50%;
      line-height: 1;
      display: grid;
      place-items: center;
      padding: 1px;
      border: 1px solid var(--fm-border, rgba(255, 255, 255, 0.2));
      box-shadow: 0 0 5px rgba(56, 189, 248, 0.5);
    }
    .ofm-sync-badge-list {
      position: absolute;
      inset-block-start: -4px;
      inset-inline-end: -4px;
      font-size: 0.65rem;
      color: #38bdf8 !important;
      background: var(--os-surface-active, rgba(15, 23, 42, 0.9));
      border-radius: 50%;
      line-height: 1;
      display: grid;
      place-items: center;
      padding: 1px;
      border: 1px solid var(--fm-border, rgba(255, 255, 255, 0.2));
      box-shadow: 0 0 4px rgba(56, 189, 248, 0.5);
    }
    .ofm-item-name {
      font-size: var(--os-text-sm);
      color: var(--fm-text);
      word-break: break-all;
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
      line-height: 1.25;
    }
    .ofm-inline-editor-input {
      width: 100%;
      box-sizing: border-box;
      background: var(--os-surface-active, rgba(15, 23, 42, 0.95)) !important;
      color: var(--os-text-primary, #ffffff) !important;
      border: 1.5px solid var(--os-accent, var(--bs-primary, #a855f7)) !important;
      border-radius: var(--os-field-radius);
      padding: 2px 5px;
      font-size: var(--os-field-size);
      font-family: inherit;
      text-align: inherit;
      outline: none !important;
      box-shadow: 0 0 6px rgba(168, 85, 247, 0.4);
      z-index: 10;
    }
    /* View: List / Grid Detail Table */
    .ofm-browser-list {
      display: flex;
      flex-direction: column;
      inline-size: 100%;
      border-collapse: collapse;
    }
    .ofm-list-header {
      display: grid;
      grid-template-columns: 2fr 1fr 1fr 1fr;
      padding: 8px 12px;
      border-block-end: 1px solid var(--fm-border);
      font-weight: 600;
      color: var(--fm-text-muted);
      font-size: var(--os-text-sm);
      position: sticky;
      top: -16px;
      background: var(--fm-bg, var(--bs-body-bg, #1a1a2e));
      z-index: 10;
    }
    .ofm-list-header span:hover {
      color: var(--fm-primary, #8a2be2);
    }
    .ofm-list-item {
      display: grid;
      grid-template-columns: 2fr 1fr 1fr 1fr;
      padding: 10px 12px;
      align-items: center;
      border-radius: var(--os-radius-xs);
      cursor: pointer;
      font-size: var(--os-text-sm);
      color: var(--fm-text);
      user-select: none;
      -webkit-user-select: none;
    }
    .ofm-list-item:hover {
      background: rgba(255, 255, 255, 0.05);
    }
    .ofm-list-item[data-selected="true"] {
      background: rgba(138, 43, 226, 0.25);
    }
    .ofm-list-name-col {
      display: flex;
      align-items: center;
      gap: 10px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ofm-list-icon {
      font-size: 1.2rem;
    }
    /* View: Tree Expandable Hierarchy */
    .ofm-browser-tree {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .ofm-tree-node {
      display: flex;
      flex-direction: column;
    }
    .ofm-tree-item {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 12px;
      border-radius: var(--os-radius-sm);
      cursor: pointer;
      font-size: var(--os-text-sm);
      user-select: none;
      -webkit-user-select: none;
    }
    .ofm-tree-item:hover {
      background: rgba(255, 255, 255, 0.05);
    }
    .ofm-tree-item[data-selected="true"] {
      background: rgba(138, 43, 226, 0.25);
    }
    .ofm-trash-bar { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; padding-block-end: 10px; }
    .ofm-tree-expander {
      background: transparent;
      border: 0;
      padding: 0;
      font-size: 0.8rem;
      inline-size: 16px;
      display: inline-grid;
      place-items: center;
      color: var(--fm-text-muted);
    }
    .ofm-tree-children {
      margin-inline-start: 24px;
      border-inline-start: 1px solid var(--fm-border);
      padding-inline-start: 8px;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    /* Empty states */
    .ofm-empty-state {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 12px;
      block-size: 200px;
      color: var(--fm-text-muted);
    }
    .ofm-search-again {
      border: 1px solid var(--fm-border);
      border-radius: var(--os-radius-xs);
      background: transparent;
      color: var(--os-text-primary);
      font: inherit;
      padding: 6px 16px;
      cursor: pointer;
      transition: background var(--os-motion-duration-base);
    }
    .ofm-search-again:hover:not(:disabled) { background: color-mix(in srgb, var(--os-text-primary) 10%, transparent); }
    .ofm-search-again:active:not(:disabled) { background: color-mix(in srgb, var(--os-text-primary) 18%, transparent); }
    .ofm-search-again:disabled { opacity: 0.5; cursor: default; }
    .ofm-empty-state i {
      font-size: 3rem;
    }
    .ofm-browser-item[data-cut="true"],
    .ofm-list-item[data-cut="true"],
    .ofm-tree-item[data-cut="true"] {
      opacity: 0.45;
      filter: grayscale(40%);
    }
  `;
  constructor(config) {
    super(config);
    this.app = config.app;
    this.container = null;
    this.items = [];
    this.selectedIds = new Set(); // Set of absolute paths of selected files
    this.viewMode = "icon"; // icon | grid | tree
    this.focusedIndex = -1;
    this.lastSelectedIndex = -1; // Anchor index for Shift range selections
    this.sortBy = "name";
    this.sortOrder = "asc";
    this.applyStyles("FileBrowser-style", this.constructor.styles);
  }
  /** The folders that are open in the tree view (made when it is first used). */
  get tree() {
    return this._tree ||= new FolderTree({
      list: async directoryPath => (await this.rpc("FileManagerRpc.listDirectory", { directoryPath, showHidden: this.app.showHidden })).files || [],
      changed: () => { if (this.viewMode === "tree" && this.container && !this._isEditingInline) this.redrawTree(); },
      failed: (target, error) => { this.log.warn("A folder in the tree did not open", { code: error?.code }); void this.reportNotOpened(target, error); }
    });
  }
  /** Draws the tree again; the focus and the selection stay on the same files, where these are still shown. */
  redrawTree() {
    const focused = this.items[this.focusedIndex]?.path, anchor = this.items[this.lastSelectedIndex]?.path;
    this.render();
    const at = target => target ? this.items.findIndex(item => item.path === target) : -1;
    this.focusedIndex = at(focused); this.lastSelectedIndex = at(anchor);
    const shown = new Set(this.items.map(item => item.path));
    this.selectedIds = new Set([...this.selectedIds].filter(target => shown.has(target)));
    this.app.handleSelectionChanged(this.items.filter(item => this.selectedIds.has(item.path)));
    this.updateSelections();
    this.renderFocus();
  }
  get inTrash() {
    const trash = this.app?.sidebar?.trashPath, at = this.app?.currentPath || "";
    return Boolean(trash && (at === trash || at.startsWith(`${trash}/`))) || at.includes(".local/share/Trash/files");
  }
  async initialize() {
    this.container = this.el("div", "ofm-browser");
    this.container.tabIndex = 0; // Focusable for hotkeys
    // Bind Keyboard Shortcuts
    this.container.addEventListener("keydown", (e) => this.handleKeyDown(e));
    this.container.addEventListener("focus", () => {
      if (this.focusedIndex === -1 && this.items.length > 0) {
        this.focusedIndex = 0;
        this.renderFocus();
      }
    });
    // Bind Drag and Drop targets on container
    this.container.addEventListener("dragover", (e) => this.handleDragOver(e));
    this.container.addEventListener("drop", (e) => this.handleDrop(e));
    // Background click clears selection
    this._onWindowPointerDown = (e) => {
      const appRoot = this.container?.closest(".ofm-root");
      if (!appRoot || !appRoot.contains(e.target)) return;
      const isInsideBrowser = e.target.closest(".ofm-browser, .ofm-browser-pane");
      if (!isInsideBrowser) return;
      // Check if click was on scrollbar of the container
      const rect = this.container.getBoundingClientRect();
      const isScrollbarX = e.clientX >= rect.left + this.container.clientWidth;
      const isScrollbarY = e.clientY >= rect.top + this.container.clientHeight;
      if (isScrollbarX || isScrollbarY) return;
      const isItemClick = e.target.closest(".ofm-browser-item, .ofm-list-item, .ofm-tree-item");
      if (isItemClick) return;
      const isExcluded = e.target.closest("button, input, select, textarea, .ofm-list-header, .ofm-divider, .ofm-terminal-divider");
      if (isExcluded) return;
      this.clearSelection();
    };
    window.addEventListener("pointerdown", this._onWindowPointerDown);
    // Bind Container empty-space Context Menu
    this.container.addEventListener("contextmenu", (e) => this.handleContainerContextMenu(e));
    this._offMenuKey = setMenuKeyTarget(this.container, () => this.menuKeyItem());
    // Sync badges come when the sync state answers (setItems redraws then); the
    // browser does not hold the Files window's mount for it.
    this.render();
    // Dates follow the regional formats (locale.formats), redrawn when they change.
    const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    this._offFormats = watchSessionFormats({ rpc: (method, params) => this.rpc(method, params), socket, onChange: () => { if (this.viewMode === "tree") this.render(); } });
    await super.initialize();
  }

  /** A modified time in the person's regional formats. */
  formatDate(mtime) {
    return mtime ? new Date(mtime).toLocaleString(sessionFormatsTag() || []) : "--";
  }
  /** Loads the sync policies and accounts; resolves true when they differ from what was drawn. */
  async loadSyncState() {
    const before = JSON.stringify([this.activeSyncPolicies || [], this.activeSyncAccounts || []]);
    try {
      const [policies, accounts] = await Promise.all([
        this.rpc("StorageRpc.listSyncPolicies").catch(() => []),
        this.rpc("StorageRpc.listAccounts").catch(() => [])
      ]);
      this.activeSyncPolicies = Array.isArray(policies) ? policies : [];
      this.activeSyncAccounts = Array.isArray(accounts) ? accounts : [];
      this.activeSyncPaths = new Set();
      // No home known yet: no synced-folder badges rather than another user's paths.
      const home = this.app?.homePath || (typeof window !== "undefined" && window.__USER__ ? `/home/${window.__USER__}` : null);
      // Default common sync targets if accounts/policies exist
      if (home && (this.activeSyncPolicies.length > 0 || this.activeSyncAccounts.length > 0)) {
        this.activeSyncPaths.add(path.join(home, "Documents"));
        this.activeSyncPaths.add(path.join(home, "Pictures"));
        this.activeSyncPaths.add(path.join(home, "Desktop"));
        for (const pol of this.activeSyncPolicies) {
          if (pol.enabled !== false && pol.relativePath) {
            this.activeSyncPaths.add(path.join(home, pol.relativePath));
          }
        }
      }
    } catch { return false; }
    return JSON.stringify([this.activeSyncPolicies, this.activeSyncAccounts]) !== before;
  }
  isPathSynced(itemPath) {
    if (!itemPath) return false;
    const normalized = itemPath.replace(/\/+$/, "");
    if (this.activeSyncPaths && this.activeSyncPaths.has(normalized)) return true;
    if (this.activeSyncPolicies && this.activeSyncPolicies.length > 0) {
      for (const pol of this.activeSyncPolicies) {
        if (pol.enabled !== false) {
          const target = (pol.relativePath || pol.path || pol.localPath || "").replace(/\/+$/, "");
          if (target && (normalized.endsWith("/" + target) || normalized.includes("/" + target + "/"))) {
            return true;
          }
        }
      }
    }
    return false;
  }
  setViewMode(mode) {
    this.viewMode = mode;
    if (mode !== "tree" && this.items.some(item => item.treeDepth)) {
      this.items = ownItems(this.items);
      this.focusedIndex = this.lastSelectedIndex = -1;
      const own = new Set(this.items.map(item => item.path));
      if ([...this.selectedIds].some(target => !own.has(target))) this.clearSelection();
    }
    this.render();
  }
  setItems(items, append = false) {
    if (append) {
      this.items.push(...items);
    } else {
      this.items = items;
      this.selectedIds.clear();
      this.focusedIndex = -1;
      this.lastSelectedIndex = -1;
      this._tree?.shown(this.app.currentPath);
    }
    // The listing draws at once; sync badges redraw it only when the sync state
    // changed (it used to wait for two storage calls before the folder appeared at all).
    this.render();
    this.loadSyncState().then(changed => { if (changed) this.render(); }).catch(() => {});
  }
  /**
   * Restore a previous selection after a folder reload (e.g. tab switch).
   * @param {Array<{path:string}>} savedItems - items to re-select, matched by path
   */
  restoreSelection(savedItems) {
    if (!Array.isArray(savedItems) || savedItems.length === 0) return;
    const paths = new Set(savedItems.map(i => i.path).filter(Boolean));
    this.selectedIds.clear();
    this.items.forEach(item => {
      if (paths.has(item.path)) {
        this.selectedIds.add(item.path);
      }
    });
    const selected = this.items.filter(i => this.selectedIds.has(i.path));
    this.app.handleSelectionChanged(selected);
    this.updateSelections();
  }
  renderError(msg) {
    this.container.replaceChildren();
    const errorView = this.el("div", "ofm-empty-state");
    errorView.append(
      this.el("i", "bi bi-exclamation-triangle"),
      this.el("span", "", msg)
    );
    this.container.appendChild(errorView);
  }
  /** What stands in the place of results while a search goes on, was stopped or failed; null when it ended and found nothing. */
  renderSearchWithoutResults() {
    const model = this.app?.searchModel, phase = model?.current?.phase;
    if (!["running", "cancelled", "failed"].includes(phase)) return null;
    const view = this.el("div", "ofm-empty-state");
    const text = phase === "failed" ? this.t("The search didn't work.") : phase === "running" ? this.t("Searching…") : this.t("Cancelled");
    view.append(this.el("i", phase === "failed" ? "bi bi-exclamation-triangle" : "bi bi-search"), this.el("span", "", text));
    if (phase !== "failed") return view;
    view.setAttribute("role", "alert");
    const again = this.el("button", "ofm-search-again", this.t("Try again"));
    again.type = "button";
    again.addEventListener("click", () => { again.disabled = true; void model.retry(); });
    view.append(again);
    return view;
  }
  sortItems() {
    if (!this.items || this.items.length === 0) return;
    const sort = items => items.sort((a, b) => {
      // Directories are always grouped first
      if (a.isDir && !b.isDir) return -1;
      if (!a.isDir && b.isDir) return 1;
      const by = {
        size: () => (Number(a.size) || 0) - (Number(b.size) || 0),
        date: () => (Number(a.mtime) || 0) - (Number(b.mtime) || 0),
        type: () => compareNames(this.getFileTypeDesc(a.name), this.getFileTypeDesc(b.name))
      }[this.sortBy]?.() || 0;
      return (by || compareNames(a.name, b.name)) * (this.sortOrder === "asc" ? 1 : -1);
    });
    if (this.viewMode === "tree" && this._tree) this.items = this._tree.rows(ownItems(this.items), sort);
    else sort(this.items);
  }
  /** The small pictures of the folder's pictures and videos (specs/picture-previews.md). */
  get previews() { return (this._previews ||= new PictureThumbnails({ rpc: (name, input) => this.rpc(name, input), root: this.container })); }
  render() {
    this.sortItems();
    this.previews.clear();
    this.container.replaceChildren();
    if (this.items.length === 0) {
      const search = this.renderSearchWithoutResults();
      if (search) { this.container.appendChild(search); return this.container; }
      const empty = this.el("div", "ofm-empty-state");
      empty.append(
        this.el("i", "bi bi-folder2-open"),
        this.el("span", "", this.inTrash ? this.t("The Trash is empty") : this.t("No files found"))
      );
      this.container.appendChild(empty);
      return this.container;
    }
    if (this.inTrash) this.container.appendChild(this.trashBar());
    if (this.viewMode === "icon") {
      this.renderIconView();
    } else if (this.viewMode === "grid") {
      this.renderGridView();
    } else if (this.viewMode === "tree") {
      this.renderTreeView();
    }
    this.renderFocus();
    return this.container;
  }
  /** Only a whole item of the Trash can go back, not something inside a folder there. */
  get canRestore() {
    return this.selectedIds.size > 0 && !this.items.some(item => item.treeDepth && this.selectedIds.has(item.path));
  }
  /** In the Trash: what can be done there, on the screen and not only in the right-click menu. */
  trashBar() {
    const bar = this.el("div", "ofm-trash-bar");
    this.restoreBtn = this.button("os-btn os-btn-secondary", this.t("Restore"), () => void this.restoreSelected());
    const empty = this.button("os-btn os-btn-secondary", this.t("Empty Trash"), () => void this.emptyTrash());
    empty.setAttribute("data-human-only", "");
    bar.append(this.restoreBtn, empty);
    return bar;
  }
  // --- Rendering Modes ---
  renderIconView() {
    const grid = this.el("div", "ofm-browser-grid");
    this.items.forEach((item, index) => {
      const card = this.el("div", "ofm-browser-item");
      card.dataset.path = item.path;
      card.dataset.index = index;
      card.setAttribute("draggable", "true");
      const iconInfo = this.getFileIconInfo(item);
      const iconWrap = this.el("div", "ofm-icon-wrapper");
      const icon = this.el("i", `bi ${iconInfo.icon} ofm-item-icon ${iconInfo.colorClass}`);
      iconWrap.appendChild(icon);
      if (!item.isDir) this.previews.watch(iconWrap, item);
      if (item.isSymlink) {
        const badge = this.el("i", "bi bi-arrow-up-right-circle-fill ofm-symlink-badge");
        iconWrap.appendChild(badge);
      } else if (item.isDir && this.isPathSynced(item.path)) {
        const badge = this.el("i", "bi bi-cloud-check-fill ofm-sync-badge");
        badge.title = this.t("Cloud Synchronized");
        iconWrap.appendChild(badge);
      }
      const label = this.el("span", "ofm-item-name", { name: item.name });
      card.append(iconWrap, label);
      // Event listeners
      card.addEventListener("click", (e) => this.handleItemClick(e, index));
      card.addEventListener("dblclick", () => this.handleItemDoubleClick(item));
      card.addEventListener("contextmenu", (e) => this.handleContextMenu(e, item));
      card.addEventListener("dragstart", (e) => this.handleDragStart(e, item));
      if (item.isDir) acceptDrops(card, item.path, () => this);
      grid.appendChild(card);
    });
    this.container.appendChild(grid);
    this.updateSelections();
  }
  renderGridView() {
    const table = this.el("div", "ofm-browser-list");
    // Header
    const header = this.el("div", "ofm-list-header");
    const cols = [
      { key: "name", label: this.t("Name") },
      { key: "size", label: this.t("Size") },
      { key: "type", label: this.t("Type") },
      { key: "date", label: this.t("Date Modified") }
    ];
    cols.forEach(col => {
      let indicator = "";
      if (this.sortBy === col.key) {
        indicator = this.sortOrder === "asc" ? " ▲" : " ▼";
      }
      const colEl = this.el("span", "", col.label + indicator);
      colEl.style.cursor = "pointer";
      colEl.addEventListener("click", () => {
        if (this.sortBy === col.key) {
          this.sortOrder = this.sortOrder === "asc" ? "desc" : "asc";
        } else {
          this.sortBy = col.key;
          this.sortOrder = "asc";
        }
        this.render();
        this.app.refreshMenu();
      });
      header.appendChild(colEl);
    });
    table.appendChild(header);
    this.items.forEach((item, index) => {
      const row = this.el("div", "ofm-list-item");
      row.dataset.path = item.path;
      row.dataset.index = index;
      row.setAttribute("draggable", "true");
      const nameCol = this.el("div", "ofm-list-name-col");
      const iconInfo = this.getFileIconInfo(item);
      const iconWrap = this.el("div", "ofm-icon-wrapper");
      const icon = this.el("i", `bi ${iconInfo.icon} ofm-list-icon ${iconInfo.colorClass}`);
      iconWrap.appendChild(icon);
      if (!item.isDir) this.previews.watch(iconWrap, item);
      if (item.isSymlink) {
        const badge = this.el("i", "bi bi-arrow-up-right-circle-fill ofm-symlink-badge-list");
        iconWrap.appendChild(badge);
      } else if (item.isDir && this.isPathSynced(item.path)) {
        const badge = this.el("i", "bi bi-cloud-check-fill ofm-sync-badge-list");
        badge.title = this.t("Cloud Synchronized");
        iconWrap.appendChild(badge);
      }
      const nameText = item.isSymlink ? `${item.name} -> ${item.symlinkTarget || ""}` : item.name;
      const name = this.el("span", "", { name: nameText });
      nameCol.append(iconWrap, name);
      const sizeStr = item.isDir ? "--" : this.formatBytes(item.size);
      const size = this.el("span", "", sizeStr);
      const typeStr = item.isSymlink ? this.t("Symbolic Link") : (item.isDir ? this.t("Folder") : this.getFileTypeDesc(item.name));
      const type = this.el("span", "", typeStr);
      const dateStr = this.formatDate(item.mtime);
      const date = this.el("span", "", dateStr);
      row.append(nameCol, size, type, date);
      // Event listeners
      row.addEventListener("click", (e) => this.handleItemClick(e, index));
      row.addEventListener("dblclick", () => this.handleItemDoubleClick(item));
      row.addEventListener("contextmenu", (e) => this.handleContextMenu(e, item));
      row.addEventListener("dragstart", (e) => this.handleDragStart(e, item));
      if (item.isDir) acceptDrops(row, item.path, () => this);
      table.appendChild(row);
    });
    this.container.appendChild(table);
    this.updateSelections();
  }
  renderTreeView() {
    this.tree.folder ??= this.app.currentPath;
    const tree = this.el("div", "ofm-browser-tree");
    tree.setAttribute("role", "tree");
    this.items.forEach((item, index) => {
      const node = this.el("div", "ofm-tree-node");
      const row = this.el("div", "ofm-tree-item");
      row.dataset.path = item.path;
      row.dataset.index = index;
      // Expand arrow for folders
      row.setAttribute("role", "treeitem");
      row.setAttribute("aria-level", String((item.treeDepth || 0) + 1));
      if (item.treeDepth) row.style.marginInlineStart = `${item.treeDepth * 24}px`;
      let arrow = this.el("span", "ofm-tree-expander");
      if (item.isDir) {
        const open = this.tree.isOpen(item.path);
        row.setAttribute("aria-expanded", String(open));
        arrow = this.button("ofm-tree-expander", `<i class="bi bi-chevron-${open ? "down" : "right"}"></i>`, () => { this.container.focus(); void this.tree.set(item.path, !open); });
        arrow.tabIndex = -1; // the arrow keys open and close a folder
        arrow.setAttribute("aria-label", open ? this.t("Collapse") : this.t("Expand"));
        for (const name of ["click", "dblclick"]) arrow.addEventListener(name, (e) => e.stopPropagation());
      }
      const iconInfo = this.getFileIconInfo(item);
      const iconWrap = this.el("div", "ofm-icon-wrapper");
      const icon = this.el("i", `bi ${iconInfo.icon} ofm-list-icon ${iconInfo.colorClass}`);
      iconWrap.appendChild(icon);
      if (!item.isDir) this.previews.watch(iconWrap, item);
      if (item.isSymlink) {
        const badge = this.el("i", "bi bi-arrow-up-right-circle-fill ofm-symlink-badge-list");
        iconWrap.appendChild(badge);
      } else if (item.isDir && this.isPathSynced(item.path)) {
        const badge = this.el("i", "bi bi-cloud-check-fill ofm-sync-badge-list");
        badge.title = this.t("Cloud Synchronized");
        iconWrap.appendChild(badge);
      }
      const nameText = item.isSymlink ? `${item.name} -> ${item.symlinkTarget || ""}` : item.name;
      const label = this.el("span", "", { name: nameText });
      row.append(arrow, iconWrap, label);
      row.addEventListener("click", (e) => this.handleItemClick(e, index));
      row.addEventListener("dblclick", () => this.handleItemDoubleClick(item));
      row.addEventListener("contextmenu", (e) => this.handleContextMenu(e, item));
      node.appendChild(row);
      tree.appendChild(node);
    });
    this.container.appendChild(tree);
    this.updateSelections();
  }
  // --- Helpers ---
  getFileIconInfo(item) {
    if (item.isDir) {
      const name = item.name.toLowerCase();
      if (name.endsWith(".zip") || name.endsWith(".tar.gz") || name.endsWith(".tgz") || name.endsWith(".tar.xz")) {
        return { icon: "bi-file-earmark-zip-fill", colorClass: "ofm-icon-archive" };
      }
      return { icon: "bi-folder-fill", colorClass: "ofm-icon-dir" };
    }
    // One shared type table (core/FileTypes.js), also used by Open With routing.
    const type = fileTypes.fileType(item.name);
    return { icon: type.icon, colorClass: type.colorClass };
  }
  getFileTypeDesc(filename) {
    const type = fileTypes.fileType(filename);
    return this.t(type.label, type.params);
  }
  formatBytes(bytes) { return formatBytes(bytes); }
  // --- Selections ---
  handleItemClick(e, index) {
    e.stopPropagation();
    this.focusedIndex = index;
    const item = this.items[index];
    if (e.ctrlKey || e.metaKey) {
      // Toggle selection
      if (this.selectedIds.has(item.path)) {
        this.selectedIds.delete(item.path);
      } else {
        this.selectedIds.add(item.path);
      }
      this.lastSelectedIndex = index;
    } else if (e.shiftKey && this.lastSelectedIndex !== -1) {
      // Range selection
      this.selectedIds.clear();
      const start = Math.min(this.lastSelectedIndex, index);
      const end = Math.max(this.lastSelectedIndex, index);
      for (let i = start; i <= end; i++) {
        this.selectedIds.add(this.items[i].path);
      }
    } else {
      // Standard click
      this.selectedIds.clear();
      this.selectedIds.add(item.path);
      this.lastSelectedIndex = index;
    }
    this.selectedIds = outermost(this.items, this.selectedIds);
    const selected = this.items.filter(i => this.selectedIds.has(i.path));
    this.app.handleSelectionChanged(selected);
    this.updateSelections();
    this.renderFocus();
  }
  clearSelection() {
    this.selectedIds.clear();
    this.app.handleSelectionChanged([]);
    this.updateSelections();
    this.focusedIndex = -1;
    this.renderFocus();
  }
  updateSelections() {
    if (this.restoreBtn) this.restoreBtn.disabled = !this.canRestore;
    const elements = this.container.querySelectorAll(".ofm-browser-item, .ofm-list-item, .ofm-tree-item");
    const seen = seenFiles();
    const cutPaths = new Set(seen?.move ? seen.paths : []);
    for (const el of elements) {
      const path = el.dataset.path;
      el.setAttribute("data-selected", String(this.selectedIds.has(path)));
      el.setAttribute("data-cut", String(cutPaths.has(path)));
    }
  }
  renderFocus() {
    const elements = this.container.querySelectorAll(".ofm-browser-item, .ofm-list-item, .ofm-tree-item");
    elements.forEach((el) => el.removeAttribute("data-focused"));
    if (this.focusedIndex !== -1 && elements[this.focusedIndex]) {
      const el = elements[this.focusedIndex];
      el.setAttribute("data-focused", "true");
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }
  // --- Open Operations ---
  handleItemDoubleClick(item) {
    if (item.isDir) {
      this.app.navigateTo(item.path);
    } else {
      const lower = item.name.toLowerCase();
      // Handle virtual browsing inside archive files
      if (lower.endsWith(".zip") || lower.endsWith(".tar.gz") || lower.endsWith(".tar.xz") || lower.endsWith(".tgz") || lower.endsWith(".tar")) {
        this.app.navigateTo(item.path);
      } else {
        // Run standard file open RPC
        this.rpc("DesktopAppRegistryRpc.openFile", { filePath: item.path }).catch((err) => {
          this.log.error("Failed to open file:", err);
          return this.reportNotOpened(item.path, err);
        });
      }
    }
  }
  // --- Context Menu & Operations ---
  /** The menu key is for the selection: at its focused item, else at its first. With nothing selected, for the folder (null). */
  menuKeyItem() {
    const chosen = (item) => Boolean(item && this.selectedIds.has(item.path));
    const index = chosen(this.items[this.focusedIndex]) ? this.focusedIndex : this.items.findIndex(chosen);
    const element = index < 0 ? null : this.container.querySelectorAll(".ofm-browser-item, .ofm-list-item, .ofm-tree-item")[index];
    element?.scrollIntoView({ block: "nearest", inline: "nearest" });
    return element ?? null;
  }
  async handleContainerContextMenu(e) {
    if (e.target.closest(".ofm-browser-item, .ofm-list-item, .ofm-tree-item, .ofm-list-header")) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    this.container.focus();
    const readOnly = Boolean(this.app.currentTab.readOnly);
    const hasClipboard = Boolean(await filesForMenu((method, params) => this.rpc(method, params)));
    const isTrash = this.inTrash;
    let menuModel;
    if (isTrash) {
      menuModel = [
        { label: this.t("Empty Trash"), icon: "trash3-fill", disabled: this.items.length === 0, action: "trash_empty", _fn: () => this.emptyTrash() },
        { label: this.t("Refresh"), icon: "arrow-clockwise", action: "folder_refresh", _fn: () => this.app.refreshWorkspace() }
      ];
    } else {
      menuModel = [
        { label: this.t("New Folder..."), icon: "folder-plus", disabled: readOnly, action: "folder_new", _fn: () => this.createNewFolder() },
        { label: this.t("New File..."), icon: "file-plus", disabled: readOnly, action: "file_new", _fn: () => this.createNewFile() },
        { type: "separator" },
        { label: this.t("Paste"), icon: "clipboard", disabled: readOnly || !hasClipboard, action: "folder_paste", shortcut: "Ctrl+V", _fn: () => this.pasteClipboard() },
        { label: this.undoLabel(), icon: "arrow-counterclockwise", disabled: !this.app.model.undo.last, action: "folder_undo", shortcut: "Ctrl+Z", _fn: () => this.undoLast() },
        { label: this.t("Refresh"), icon: "arrow-clockwise", action: "folder_refresh", _fn: () => this.app.refreshWorkspace() }
      ];
    }
    return this.openMenu(e, menuModel, "folder");
  }
  /**
   * The element an inline "New Folder"/"New File" row is inserted into. A populated folder already renders a grid, list or
   * tree. A truly empty folder renders only the empty state, so a temporary grid host is mounted for the life of the editor and the
   * empty state is hidden meanwhile; release() puts the exact original appearance back (a committed create re-renders the browser).
   */
  _inlineCreationHost() {
    const found = {
      parentGrid: this.container.querySelector(".ofm-browser-grid"),
      parentList: this.container.querySelector(".ofm-browser-list"),
      parentTree: this.container.querySelector(".ofm-browser-tree"),
      release() {}
    };
    if (found.parentGrid || found.parentList || found.parentTree) return found;
    if (this.items.length !== 0) return found;   // unknown layout with items: behaviour unchanged
    const empty = this.container.querySelector(".ofm-empty-state");
    const grid = this.el("div", "ofm-browser-grid ofm-inline-host");
    this.container.insertBefore(grid, this.container.firstChild);
    if (empty) empty.style.display = "none";
    return {
      parentGrid: grid, parentList: null, parentTree: null,
      release: (restore = true) => { grid.remove(); if (empty && restore) empty.style.display = ""; }
    };
  }
  async createNewFolder() {
    if (this._isEditingInline || !this.container) return;
    this._isEditingInline = true;
    const host = this._inlineCreationHost();
    const { parentGrid, parentList, parentTree } = host;
    let tempEl = null;
    let input = null;
    if (parentGrid) {
      tempEl = this.el("div", "ofm-browser-item ofm-inline-new-item");
      tempEl.dataset.selected = "true";
      const iconWrap = this.el("div", "ofm-icon-wrapper");
      iconWrap.appendChild(this.el("i", "bi bi-folder-fill ofm-item-icon ofm-icon-dir"));
      input = this.el("input", "ofm-inline-editor-input");
      input.type = "text";
      input.value = this.t("New Folder");
      tempEl.append(iconWrap, input);
      parentGrid.insertBefore(tempEl, parentGrid.firstChild);
    } else if (parentList) {
      tempEl = this.el("div", "ofm-list-item ofm-inline-new-item");
      tempEl.dataset.selected = "true";
      const nameCol = this.el("div", "ofm-list-name-col");
      const iconWrap = this.el("div", "ofm-icon-wrapper");
      iconWrap.appendChild(this.el("i", "bi bi-folder-fill ofm-list-icon ofm-icon-dir"));
      input = this.el("input", "ofm-inline-editor-input");
      input.type = "text";
      input.value = this.t("New Folder");
      nameCol.append(iconWrap, input);
      tempEl.append(nameCol, this.el("span", "", "--"), this.el("span", "", this.t("Folder")), this.el("span", "", "--"));
      const header = parentList.querySelector(".ofm-list-header");
      if (header && header.nextSibling) {
        parentList.insertBefore(tempEl, header.nextSibling);
      } else {
        parentList.appendChild(tempEl);
      }
    } else if (parentTree) {
      tempEl = this.el("div", "ofm-tree-node ofm-inline-new-item");
      const row = this.el("div", "ofm-tree-item");
      const arrow = this.el("span", "ofm-tree-expander");
      arrow.innerHTML = '<i class="bi bi-chevron-right"></i>';
      const iconWrap = this.el("div", "ofm-icon-wrapper");
      iconWrap.appendChild(this.el("i", "bi bi-folder-fill ofm-list-icon ofm-icon-dir"));
      input = this.el("input", "ofm-inline-editor-input");
      input.type = "text";
      input.value = this.t("New Folder");
      row.append(arrow, iconWrap, input);
      tempEl.appendChild(row);
      parentTree.insertBefore(tempEl, parentTree.firstChild);
    }
    if (!input || !tempEl) {
      host.release(true);
      this._isEditingInline = false;
      return;
    }
    input.focus();
    input.select();
    let finished = false;
    // teardown always runs; cleanup() is the idempotent cancel path. A failed create must tear down too: `finished` is already true
    // by then, so calling cleanup() would leave the dead row (and a hidden empty state) in place.
    const token = Symbol("inline-create");
    this._inlineEditToken = token;
    const teardown = () => {
      // its own row and host are always removed; the shared empty state and the focus are restored only while this editor still owns
      // the editing token (a newer editor keeps the empty state hidden and its focus)
      const owns = this._inlineEditToken === token;
      if (owns) { this._isEditingInline = false; this._inlineEditToken = null; }
      tempEl.remove();
      host.release(owns);
      if (owns) this.container?.focus();
    };
    const cleanup = () => {
      if (finished) return;
      finished = true;
      teardown();
    };
    const commit = async () => {
      if (finished) return;
      const folderName = input.value.trim();
      if (folderName) {
        finished = true;
        if (this._inlineEditToken === token) this._isEditingInline = false;
        try {
          await this.app.execute("files.entry.create", { kind: "folder", name: folderName });
        } catch (err) {
          teardown();
          await this.reportFailure(this.t("The folder could not be created"), err?.reason ? err : { code: err?.code || "UNKNOWN" });
        }
      } else {
        cleanup();
      }
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") {
        e.preventDefault();
        commit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        cleanup();
      }
    });
    input.addEventListener("blur", () => {
      commit();
    });
    input.addEventListener("click", (e) => e.stopPropagation());
    input.addEventListener("dblclick", (e) => e.stopPropagation());
  }
  async createNewFile() {
    if (this._isEditingInline || !this.container) return;
    this._isEditingInline = true;
    const host = this._inlineCreationHost();
    const { parentGrid, parentList, parentTree } = host;
    let tempEl = null;
    let input = null;
    if (parentGrid) {
      tempEl = this.el("div", "ofm-browser-item ofm-inline-new-item");
      tempEl.dataset.selected = "true";
      const iconWrap = this.el("div", "ofm-icon-wrapper");
      iconWrap.appendChild(this.el("i", "bi bi-file-earmark-text ofm-item-icon ofm-icon-file"));
      input = this.el("input", "ofm-inline-editor-input");
      input.type = "text";
      input.value = "untitled.txt";
      tempEl.append(iconWrap, input);
      parentGrid.insertBefore(tempEl, parentGrid.firstChild);
    } else if (parentList) {
      tempEl = this.el("div", "ofm-list-item ofm-inline-new-item");
      tempEl.dataset.selected = "true";
      const nameCol = this.el("div", "ofm-list-name-col");
      const iconWrap = this.el("div", "ofm-icon-wrapper");
      iconWrap.appendChild(this.el("i", "bi bi-file-earmark-text ofm-list-icon ofm-icon-file"));
      input = this.el("input", "ofm-inline-editor-input");
      input.type = "text";
      input.value = "untitled.txt";
      nameCol.append(iconWrap, input);
      tempEl.append(nameCol, this.el("span", "", "--"), this.el("span", "", this.t("Plain Text Document")), this.el("span", "", "--"));
      const header = parentList.querySelector(".ofm-list-header");
      if (header && header.nextSibling) {
        parentList.insertBefore(tempEl, header.nextSibling);
      } else {
        parentList.appendChild(tempEl);
      }
    } else if (parentTree) {
      tempEl = this.el("div", "ofm-tree-node ofm-inline-new-item");
      const row = this.el("div", "ofm-tree-item");
      const arrow = this.el("span", "ofm-tree-expander");
      const iconWrap = this.el("div", "ofm-icon-wrapper");
      iconWrap.appendChild(this.el("i", "bi bi-file-earmark-text ofm-list-icon ofm-icon-file"));
      input = this.el("input", "ofm-inline-editor-input");
      input.type = "text";
      input.value = "untitled.txt";
      row.append(arrow, iconWrap, input);
      tempEl.appendChild(row);
      parentTree.insertBefore(tempEl, parentTree.firstChild);
    }
    if (!input || !tempEl) {
      host.release(true);
      this._isEditingInline = false;
      return;
    }
    input.focus();
    input.setSelectionRange(0, 8); // Select "untitled"
    let finished = false;
    // teardown always runs; cleanup() is the idempotent cancel path. A failed create must tear down too: `finished` is already true
    // by then, so calling cleanup() would leave the dead row (and a hidden empty state) in place.
    const token = Symbol("inline-create");
    this._inlineEditToken = token;
    const teardown = () => {
      // its own row and host are always removed; the shared empty state and the focus are restored only while this editor still owns
      // the editing token (a newer editor keeps the empty state hidden and its focus)
      const owns = this._inlineEditToken === token;
      if (owns) { this._isEditingInline = false; this._inlineEditToken = null; }
      tempEl.remove();
      host.release(owns);
      if (owns) this.container?.focus();
    };
    const cleanup = () => {
      if (finished) return;
      finished = true;
      teardown();
    };
    const commit = async () => {
      if (finished) return;
      const fileName = input.value.trim();
      if (fileName) {
        finished = true;
        if (this._inlineEditToken === token) this._isEditingInline = false;
        try {
          await this.app.execute("files.entry.create", { kind: "file", name: fileName });
        } catch (err) {
          teardown();
          await this.reportFailure(this.t("The file could not be created"), err?.reason ? err : { code: err?.code || "UNKNOWN" });
        }
      } else {
        cleanup();
      }
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") {
        e.preventDefault();
        commit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        cleanup();
      }
    });
    input.addEventListener("blur", () => {
      commit();
    });
    input.addEventListener("click", (e) => e.stopPropagation());
    input.addEventListener("dblclick", (e) => e.stopPropagation());
  }
  async handleContextMenu(e, item) {
    e.preventDefault();
    e.stopPropagation();
    this.container.focus();
    // Ensure item is selected on right click
    if (!this.selectedIds.has(item.path)) {
      this.selectedIds.clear();
      this.selectedIds.add(item.path);
      const index = this.items.findIndex(i => i.path === item.path);
      this.focusedIndex = index;
      this.lastSelectedIndex = index;
      const selected = this.items.filter(i => this.selectedIds.has(i.path));
      this.app.handleSelectionChanged(selected);
      this.updateSelections();
      this.renderFocus();
    }
    const readOnly = Boolean(this.app.currentTab.readOnly);
    const hasClipboard = Boolean(await filesForMenu((method, params) => this.rpc(method, params)));
    const isTrash = this.inTrash;
    let menuModel;
    if (isTrash) {
      menuModel = [
        { label: this.t("Open"), icon: "arrow-up-right-square", action: "file_open", _fn: () => this.handleItemDoubleClick(item) },
        { type: "separator" },
        { label: this.t("Restore"), icon: "arrow-counterclockwise", disabled: !this.canRestore, action: "file_restore", _fn: () => this.restoreSelected() },
        { label: this.t("Delete Permanently"), icon: "trash3", action: "file_delete", shortcut: "Shift+Del", _fn: () => this.deleteSelected() }
      ];
    } else {
      // Load available open-with associations
      let associations = { apps: [], defaultAppId: null };
      try {
        associations = await this.rpc("DesktopAppRegistryRpc.getAssociationsForFile", { filePath: item.path });
      } catch (err) {}
      const isArchive = item.name.toLowerCase().match(/\.(zip|tar\.gz|tar\.xz|tgz|tar|7z|rar|bz2)$/);
      const openWithChildren = associations.apps.map(app => ({
        label: app.name,
        hint: app.id === associations.defaultAppId ? "✓" : "",
        action: `openwith_${app.id}`,
        _fn: () => this.rpc("DesktopAppRegistryRpc.launchApp", { id: app.id, filePath: item.path })
      }));
      if (openWithChildren.length > 0) {
        openWithChildren.push({ type: "separator" });
      }
      openWithChildren.push({
        label: this.t("Other Application..."),
        action: "open_with_other",
        _fn: () => this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.OpenWith", filePath: item.path })
      });
      openWithChildren.push({
        label: this.t("Set Default Application..."),
        action: "set_default_association",
        _fn: () => this.rpc("DesktopAppRegistryRpc.launchApp", { id: "org.appmage.OpenWith", filePath: item.path, tab: "default" })
      });
      menuModel = [
        { label: this.t("Open"), icon: "arrow-up-right-square", action: "file_open", _fn: () => this.handleItemDoubleClick(item) },
        {
          type: "submenu",
          label: this.t("Open With"),
          icon: "box-arrow-up-right",
          visible: !item.isDir,
          children: openWithChildren
        },
        { label: this.t("Print"), icon: "printer", visible: this.items.every(({ path: at, name, isDir }) => !this.selectedIds.has(at) || (!isDir && printKind(name))), action: "file_print", _fn: () => this.app.printFiles([...this.selectedIds]) },
        { type: "separator" },
        { label: this.t("Cut"), icon: "scissors", disabled: readOnly, action: "file_cut", shortcut: "Ctrl+X", _fn: () => this.setClipboard("cut") },
        { label: this.t("Copy"), icon: "files", action: "file_copy", shortcut: "Ctrl+C", _fn: () => this.setClipboard("copy") },
        { label: this.t("Paste"), icon: "clipboard", disabled: readOnly || !hasClipboard, action: "file_paste", shortcut: "Ctrl+V", _fn: () => this.pasteClipboard() },
        { label: this.t("Move to Trash"), icon: "trash", disabled: readOnly, action: "file_trash", shortcut: "Delete", _fn: () => this.trashSelected() },
        { label: this.t("Delete Permanently"), icon: "trash3", disabled: readOnly, action: "file_delete", shortcut: "Shift+Del", _fn: () => this.deleteSelected() },
        { label: this.t("Rename"), icon: "pencil", disabled: readOnly, action: "file_rename", shortcut: "F2", _fn: () => this.renameSelected(item) },
        { type: "separator" }
      ];
      if (isArchive) {
        menuModel.push({
          label: this.t("Extract Here"),
          icon: "folder-symlink",
          disabled: readOnly,
          action: "file_extract",
          _fn: () => this.archiveTask("extract", { archivePath: item.path, targetDirectory: this.app.currentPath })
        });
      } else {
        menuModel.push({
          label: this.t("Compress to ZIP"),
          icon: "file-earmark-zip",
          disabled: readOnly,
          action: "file_compress",
          _fn: () => this.compressSelected(item)
        });
      }
    }
    return this.openMenu(e, menuModel, "file");
  }
  /** The menu at the pointer. A refused action is told to the person; it never ends as an unhandled error of the whole window. */
  async openMenu(event, model, type) {
    try { return await this.app.openPointerMenu(event, model, type); }
    catch (error) {
      this.log.error("Menu action failed", { code: error?.code, error: error?.message });
      return this.reportFailure(this.t("The operation failed"), { code: error?.code || "UNKNOWN" });
    }
  }
  /** Quick Look over this folder's list, at the focused or first selected item. */
  async quickLook() {
    let index = this.focusedIndex;
    if (index === -1) index = this.items.findIndex(item => this.selectedIds.has(item.path));
    if (index === -1) return null;
    try {
      return await openQuickLook((method, params) => this.rpc(method, params), this.items, index);
    } catch (error) {
      this.log.warn("Quick Look unavailable", { error: error?.message });
      return null;
    }
  }

  /** In the tree: right opens a folder or goes into it, left closes it or goes to the folder it is in. */
  treeKey(e) {
    const item = this.items[this.focusedIndex];
    if (!item || !["ArrowLeft", "ArrowRight"].includes(e.key) || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return false;
    const rtl = typeof getComputedStyle === "function" && getComputedStyle(this.container).direction === "rtl";
    const inwards = (e.key === "ArrowRight") !== rtl, open = item.isDir && this.tree.isOpen(item.path);
    if (inwards && item.isDir && !open) void this.tree.set(item.path, true);
    else if (inwards && open && this.items[this.focusedIndex + 1]?.treeParent === item.path) this.focusIndex(this.focusedIndex + 1);
    else if (!inwards && open) void this.tree.set(item.path, false);
    else if (!inwards && item.treeParent) this.focusIndex(this.items.findIndex(entry => entry.path === item.treeParent));
    return true;
  }

  // --- Keyboard Shortcuts & Operations ---
  handleKeyDown(e) {
    if (fieldOwnsKey(e)) return;
    if (["Enter", " "].includes(e.key) && e.target?.closest?.("button")) return; // the button's own
    const readOnly = Boolean(this.app.currentTab.readOnly);
    if (this.viewMode === "tree" && this.treeKey(e)) {
      e.preventDefault();
      e.stopPropagation();
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      e.stopPropagation();
      this.moveFocusGrid(e.key, { extend: e.shiftKey === true });
    } else if ((e.key === "Home" || e.key === "End") && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      e.stopPropagation();
      if (this.items.length) this.focusIndex(e.key === "Home" ? 0 : this.items.length - 1, { extend: e.shiftKey === true });
    } else if (e.key === "Escape" && this.selectedIds.size > 0 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // Esc selects none (usage: Selection and keyboard)
      e.preventDefault();
      e.stopPropagation();
      this.selectedIds.clear();
      this.app.handleSelectionChanged([]);
      this.updateSelections();
    } else if ((e.key === " " || e.code === "Space") && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // Space: Quick Look on the focused (or first selected) file, like macOS
      e.preventDefault();
      e.stopPropagation();
      void this.quickLook();
    } else if (e.key === " " || e.code === "Space") {
      // Ctrl+Space toggles the focused item in the selection. The old check compared e.key with "Space", which
      // KeyboardEvent.key never is, so this never ran.
      e.preventDefault();
      e.stopPropagation();
      if (this.focusedIndex !== -1) {
        const item = this.items[this.focusedIndex];
        if (this.selectedIds.has(item.path)) {
          this.selectedIds.delete(item.path);
        } else {
          this.selectedIds.add(item.path);
        }
        this.selectedIds = outermost(this.items, this.selectedIds);
        const selected = this.items.filter(i => this.selectedIds.has(i.path));
        this.app.handleSelectionChanged(selected);
        this.updateSelections();
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      if (this.focusedIndex !== -1) {
        this.handleItemDoubleClick(this.items[this.focusedIndex]);
      }
    } else if (e.key === "Backspace") {
      e.preventDefault();
      e.stopPropagation();
      this.app.navigateUp();
    } else if (e.key === "Delete") {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (!readOnly) {
        if (e.shiftKey) {
          this.deleteSelected();
        } else {
          this.trashSelected();
        }
      }
    } else if (e.key === "F2") {
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (!readOnly && this.focusedIndex !== -1) {
        this.renameSelected(this.items[this.focusedIndex]);
      }
    } else if (e.ctrlKey || e.metaKey) {
      const key = e.key.toLowerCase();
      if (key === "c") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        this.setClipboard("copy");
      } else if (key === "x") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (!readOnly) this.setClipboard("cut");
      } else if (key === "v") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        if (!readOnly) this.pasteClipboard();
      } else if (key === "z" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        void this.undoLast();
      } else if (key === "a") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        this.selectedIds.clear();
        const selected = ownItems(this.items);
        selected.forEach(i => this.selectedIds.add(i.path));
        this.app.handleSelectionChanged(selected);
        this.updateSelections();
      }
    }
  }
  moveFocusGrid(direction, { extend = false } = {}) {
    if (this.focusedIndex === -1) {
      if (this.items.length > 0) {
        this.focusedIndex = 0;
        this.renderFocus();
      }
      return;
    }
    const elements = Array.from(this.container.querySelectorAll(".ofm-browser-item, .ofm-list-item, .ofm-tree-item"));
    if (!elements.length) return;
    const currentRect = elements[this.focusedIndex].getBoundingClientRect();
    let bestIndex = -1;
    let minDistance = Infinity;
    for (let i = 0; i < elements.length; i++) {
      if (i === this.focusedIndex) continue;
      const rect = elements[i].getBoundingClientRect();
      let matches = false;
      if (direction === "ArrowUp") matches = rect.bottom <= currentRect.top + 2;
      else if (direction === "ArrowDown") matches = rect.top >= currentRect.bottom - 2;
      else if (direction === "ArrowLeft") matches = rect.right <= currentRect.left + 2;
      else if (direction === "ArrowRight") matches = rect.left >= currentRect.right - 2;
      if (matches) {
        const dx = (rect.left + rect.width / 2) - (currentRect.left + currentRect.width / 2);
        const dy = (rect.top + rect.height / 2) - (currentRect.top + currentRect.height / 2);
        const distance = dx * dx + dy * dy;
        if (distance < minDistance) {
          minDistance = distance;
          bestIndex = i;
        }
      }
    }
    if (bestIndex !== -1) this.focusIndex(bestIndex, { extend });
  }

  /**
   * Focus one item and select it; with `extend` (Shift) select the range from the anchor (the last item chosen
   * without Shift) to it instead, keeping the anchor.
   */
  focusIndex(index, { extend = false } = {}) {
    const item = this.items[index];
    if (!item) return;
    this.focusedIndex = index;
    this.renderFocus();
    this.selectedIds.clear();
    if (extend && this.lastSelectedIndex >= 0 && this.lastSelectedIndex < this.items.length) {
      const [from, to] = [Math.min(this.lastSelectedIndex, index), Math.max(this.lastSelectedIndex, index)];
      for (let i = from; i <= to; i++) this.selectedIds.add(this.items[i].path);
    } else {
      this.selectedIds.add(item.path);
      this.lastSelectedIndex = index;
    }
    this.selectedIds = outermost(this.items, this.selectedIds);
    this.app.handleSelectionChanged(this.items.filter(entry => this.selectedIds.has(entry.path)));
    this.updateSelections();
  }
  async deleteSelected() {
    // What the question names is what is deleted, whatever is chosen or listed again while it is open.
    const paths = [...this.selectedIds], names = paths.map(at => path.basename(at));
    if (!paths.length) return;
    const question = paths.length === 1 ? this.t("Permanently delete \"{name}\"? This cannot be undone.", { name: names[0] })
      : this.t("Permanently delete {count} items: {names}? This cannot be undone.", { count: paths.length, names: this.nameList(names) });
    if (!await this.destructiveDialog(question, { title: this.t("Delete permanently"), labels: { primary: this.t("Delete"), secondary: this.t("Cancel") } })) return;
    try {
      await this.app.startFileTask("delete", { paths }, this.t("Delete failed")); // the command guards protected folders and confirms the deletion
      for (const at of paths) this.selectedIds.delete(at);
    } catch (err) {
      this.log.error("Failed to delete paths:", err);
      await this.reportFailure(this.t("Delete failed"), err);
    }
  }
  /** Moves any number of items to the Trash, 50 in one command; for Undo they are one step. */
  trashAll(paths) {
    return this.app.model.undo.together(async () => {
      for (let index = 0; index < paths.length; index += 50) await this.app.execute("files.entry.trash", { paths: paths.slice(index, index + 50) });
    });
  }
  /** What Ctrl+Z takes back, in words. */
  undoLabel() {
    const kind = this.app.model.undo.last?.kind;
    return kind === "rename" ? this.t("Undo Rename") : kind === "move" ? this.t("Undo Move") : kind === "trash" ? this.t("Undo Move to Trash") : this.t("Undo");
  }
  async undoLast() {
    const { undo } = this.app.model, title = this.t("Undo failed");
    try {
      if (undo.last?.pending) await this.alertDialog(this.t("The items are still being moved. Wait until this has ended, or stop it."), { title: this.undoLabel(), icon: "info" });
      else if (await undo.undo({ move: input => this.app.startFileTask("transfer", input, title) })) await this.app.refreshWorkspace();
    } catch (err) {
      this.log.warn("Undo failed", { code: err?.code, error: err?.message });
      await this.reportFailure(title, err);
    }
  }
  async trashSelected() {
    if (this.selectedIds.size === 0) return;
    try {
      const paths = Array.from(this.selectedIds);
      await this.trashAll(paths);
      this.selectedIds.clear();
    } catch (err) {
      this.log.error("Failed to trash paths:", err);
      await this.reportFailure(this.t("Move to Trash failed"), err);
    }
  }
  async restoreSelected() {
    if (this.selectedIds.size === 0) return;
    try {
      const paths = Array.from(this.selectedIds);
      for (let index = 0; index < paths.length; index += 50) await this.app.execute("files.entry.restore", { paths: paths.slice(index, index + 50) });
      this.selectedIds.clear();
    } catch (err) {
      this.log.error("Failed to restore paths:", err);
      await this.reportFailure(this.t("Restore failed"), err);
    }
  }
  async emptyTrash() {
    const confirm = await this.destructiveDialog(this.t("Are you sure you want to permanently delete all items in the Trash? This cannot be undone."),{title:this.t("Empty Trash"),labels:{primary:this.t("Delete all"),secondary:this.t("Cancel")}});
    if (confirm) {
      try {
        await this.rpc("FileManagerRpc.emptyTrash");
        this.selectedIds.clear();
        this.app.refreshWorkspace();
      } catch (err) {
        this.log.error("Failed to empty trash:", err);
        this.app.refreshWorkspace(); // some of it may be gone
        await this.reportFailure(this.t("The Trash could not be emptied"), { code: err?.code || "UNKNOWN" });
      }
    }
  }
  async renameSelected(item) {
    if (!item || !this.container) return;
    if (this._isEditingInline) return;
    this._isEditingInline = true;
    // Find the item element in DOM
    const itemEl = this.container.querySelector(`[data-path="${CSS.escape(item.path)}"]`);
    if (!itemEl) {
      this._isEditingInline = false;
      return;
    }
    const nameEl = itemEl.querySelector(".ofm-item-name, .ofm-list-name-col span:last-child, .ofm-tree-item span:last-child");
    if (!nameEl) {
      this._isEditingInline = false;
      return;
    }
    const originalText = nameEl.textContent;
    nameEl.style.display = "none";
    const input = document.createElement("input");
    input.type = "text";
    input.className = "ofm-inline-editor-input";
    input.value = item.name;
    nameEl.parentNode.insertBefore(input, nameEl.nextSibling);
    input.focus();
    // Select base filename excluding extension if file
    const lastDot = item.isDir ? -1 : item.name.lastIndexOf(".");
    if (lastDot > 0) {
      input.setSelectionRange(0, lastDot);
    } else {
      input.select();
    }
    let finished = false;
    // teardown always runs, and only touches this editor's own nodes: if a newer render replaced the row, these are detached and inert,
    // and a newer editor's flag is never cleared. cleanup() is the idempotent cancel path.
    const token = Symbol("inline-rename");
    this._inlineEditToken = token;
    const teardown = () => {
      // an editor removes only its OWN input; the label, the focus and the flag are restored only while this editor still owns the
      // editing token, so a newer editor on the same row keeps its hidden label, its focus and its flag
      const owns = this._inlineEditToken === token;
      if (owns) { this._isEditingInline = false; this._inlineEditToken = null; }
      if (input.isConnected) input.remove();
      if (owns) {
        if (nameEl.isConnected) nameEl.style.display = "";
        this.container?.focus();
      }
    };
    const cleanup = () => {
      if (finished) return;
      finished = true;
      teardown();
    };
    const commit = async () => {
      if (finished) return;
      const newName = input.value.trim();
      if (newName && newName !== item.name) {
        finished = true;
        if (this._inlineEditToken === token) this._isEditingInline = false;
        try {
          try {
            await this.app.execute("files.entry.rename", { path: item.path, newName });
          } catch (conflictError) {
            // Replacing an existing entry is a human decision: ask, then run the same command with the explicit policy.
            if (!/already exists/u.test(conflictError.message)) throw conflictError;
            const replace = await this.confirmDialog(this.conflictQuestion([newName]), { title: this.t("File Conflict"), labels: { primary: this.t("Replace"), secondary: this.t("Cancel") } });
            if (!replace) { teardown(); return; }
            await this.app.execute("files.entry.rename", { path: item.path, newName, onConflict: "replace" });
          }
        } catch (err) {
          this.log.error("Failed to rename item:", err);
          teardown();
          await this.reportFailure(this.t("Rename failed"), err);
        }
      } else {
        cleanup();
      }
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") {
        e.preventDefault();
        commit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        cleanup();
      }
    });
    input.addEventListener("blur", () => {
      commit();
    });
    input.addEventListener("click", (e) => e.stopPropagation());
    input.addEventListener("dblclick", (e) => e.stopPropagation());
  }
  /** Copies or cuts the selected files for Files, the desktop and every other program. */
  async setClipboard(mode) {
    if (this.selectedIds.size === 0) return;
    const copied = copyFiles((method, params) => this.rpc(method, params), Array.from(this.selectedIds), mode === "cut");
    this.app.refreshMenu();
    this.updateSelections();
    try { await copied; }
    catch (error) {
      this.log.warn("The files were not put on the clipboard", { code: error?.code, error: error?.message });
      this.updateSelections();
      await this.alertDialog(this.t("The clipboard did not take the files. Try again."), { title: this.t(mode === "cut" ? "Nothing was cut" : "Nothing was copied"), severity: "error", icon: "error" });
    }
  }
  async pasteClipboard() {
    if (this._isPasting) return;
    this._isPasting = true;
    const folder = this.app.currentPath; // the folder that was open when the person pasted
    try {
      const clip = await copiedFiles((method, params) => this.rpc(method, params));
      if (!clip) {
        this._isPasting = false;
        return;
      }
      const isMove = clip.move;
      const validSources = clip.paths.filter(src => {
        const dest = path.join(folder, path.basename(src));
        return src !== dest || !isMove;
      });
      if (validSources.length === 0) {
        this._isPasting = false;
        return;
      }
      // usage B1: the question names every entry that would be replaced, hidden ones included. In the same folder a
      // copy is duplicated as " (Copy)" without asking, so it never conflicts.
      const checked = validSources.filter(src => isMove || path.dirname(src) !== folder);
      const conflicts = await this.destinationConflicts(checked, folder);
      if (conflicts.length > 0) {
        const confirmed = await this.confirmDialog(this.conflictQuestion(conflicts),{title:this.t("File Conflict"),labels:{primary:this.t("Replace"),secondary:this.t("Cancel")}});
        if (!confirmed) {
          this._isPasting = false;
          return;
        }
      }
      // The conflict dialog above is the human decision: only the entries it named may replace something; every other
      // entry keeps "refuse", so a name that appears meanwhile is never replaced (usage B1).
      await this.app.startFileTask("transfer", { paths: validSources, targetDirectory: folder, move: isMove, replacePaths: this.replacePaths(checked, conflicts) }, this.t("Paste failed"));
      // Cut files stay on the clipboard until the move succeeded (ClipboardService.cutPasted), so a failed one can be repeated.
      this.app.refreshWorkspace();
      this.app.refreshMenu();
      this.updateSelections();
    } catch (err) {
      this.log.error("Paste failed:", err);
      this.app.refreshWorkspace?.();
      await this.reportFailure(this.t("Paste failed"), err);
    } finally {
      setTimeout(() => {
        this._isPasting = false;
      }, 500);
    }
  }
  /**
   * usage B1: the names among `sources` that already exist in the current folder, read again from the file service
   * with hidden files included, whatever the view shows. A failed listing throws: nothing is transferred on a guess.
   */
  async destinationConflicts(sources, directory = this.app.currentPath) {
    if (!sources.length) return [];
    const listing = await this.rpc("FileManagerRpc.listDirectory", { directoryPath: directory, showHidden: true });
    if (!Array.isArray(listing?.files)) throw new Error(this.t("The destination folder could not be read"));
    const existing = new Set(listing.files.map(item => item.name));
    return [...new Set(sources.map(src => path.basename(src)).filter(name => existing.has(name)))];
  }

  /** The sources whose names the replace question showed and the person confirmed. */
  replacePaths(checked, confirmedNames) {
    const named = new Set(confirmedNames);
    return checked.filter(src => named.has(path.basename(src)));
  }

  /** The first five names, then "and N more". */
  nameList(names) {
    const shown = names.slice(0, 5).map(name => `"${name}"`).join(", ");
    return names.length > 5 ? this.t("{names} and {count} more", { names: shown, count: names.length - 5 }) : shown;
  }

  /** The replace question names each entry. */
  conflictQuestion(names) {
    if (names.length === 1) return this.t("\"{name}\" already exists in this folder. Do you want to replace it?", { name: names[0] });
    return this.t("{count} items already exist in this folder: {names}. Do you want to replace them?", { count: names.length, names: this.nameList(names) });
  }

  /** What to do with names that are there already: "keep-both", "skip", "replace" or "cancel". A folder is never replaced as a whole. */
  async askExtract(conflicts) {
    const names = conflicts.map(({ name }) => name);
    const question = names.length === 1 ? this.t("\"{name}\" is already in this folder. What do you want to do?", { name: names[0] })
      : this.t("{count} items are already in this folder: {names}. What do you want to do?", { count: names.length, names: this.nameList(names) });
    const choice = (value, label, more = {}) => ({ id: value, value, label: this.t(label), ...more });
    return this.choiceDialog(question, { title: this.t("File Conflict"), actions: [
      choice("cancel", "Cancel"), choice("skip", "Skip"), ...(conflicts.some(({ folder }) => folder) ? [] : [choice("replace", "Replace", { tone: "danger" })]), choice("keep-both", "Keep both", { primary: true })
    ] });
  }

  /** One item gives the archive its name; several get their folder's. */
  async compressSelected(item) {
    const paths = Array.from(this.selectedIds), targetDirectory = this.app.currentPath;
    try {
      const archiveName = paths.length > 1 ? await this.app.model.freeArchiveName(targetDirectory, "zip", this.t("Compressed files")) : `${item.name}.zip`;
      await this.archiveTask("compress", { paths, archiveName, format: "zip", targetDirectory });
    } catch (err) { await this.reportFailure(this.t("The archive could not be created"), err); }
  }

  /** Compress and Extract of the menu: a background task whose failure is shown, also when it fails after it started. */
  async archiveTask(kind, input) {
    const title = kind === "extract" ? this.t("The archive could not be extracted") : this.t("The archive could not be created");
    try {
      if (kind === "compress" && (await this.destinationConflicts([path.join(input.targetDirectory, input.archiveName)], input.targetDirectory)).length) {
        const replace = await this.confirmDialog(this.conflictQuestion([input.archiveName]), { title: this.t("File Conflict"), labels: { primary: this.t("Replace"), secondary: this.t("Cancel") } });
        if (!replace) return;
        input = { ...input, onConflict: "replace" };
      }
      if (kind === "extract") {
        const conflicts = await this.app.model.extractConflicts(input), onConflict = conflicts.length ? await this.askExtract(conflicts) : "refuse";
        if (onConflict === "cancel") return;
        input = { ...input, onConflict };
      }
      await this.app.startFileTask(kind, input, title);
    } catch (err) {
      this.log.error("Archive task failed", { kind, code: err?.code, error: err?.message });
      await this.reportFailure(title, err);
    }
  }

  /** A folder or file that did not open: its name and the reason, in the person's language. */
  reportNotOpened(target, err) {
    return this.reportFailure(this.t("{name} could not be opened", { name: path.basename(target) || target }), { code: err?.code || "UNKNOWN" });
  }

  /** usage B2/B3: every failed file operation is shown; a partial result says how many succeeded. */
  async reportFailure(title, err) {
    const partial = err?.partial;
    const reason = code => fileReason((key, params) => this.t(key, params), code);
    let message = this.t(err?.message || "The operation failed");
    if (partial?.operation === "trash") message = this.t("Moved {done} of {total} items to the Trash. \"{name}\" could not be moved ({code}).", { ...partial, code: reason(partial.code) });
    else if (partial?.operation === "restore") message = this.t("Restored {done} of {total} items. \"{name}\" could not be restored ({code}).", { ...partial, code: reason(partial.code) });
    else if (err?.task?.metadata?.results?.length) message = fileOutcomeText((key, params) => this.t(key, params), err.task.type, taskOutcome(err.task));
    else if (err?.task?.error) message = err.task.error;
    else if (err?.code && !err.message) message = this.t("The reason: {reason}.", { reason: reason(err.code) });
    else if (err?.reason) message = this.t("Nothing was changed: {reason}.", { reason: reason(err.reason) });
    try { await this.alertDialog(message, { title, severity: "error", icon: "error" }); }
    catch (dialogError) { this.log.warn("Could not show the failure", { message, error: dialogError?.message }); }
  }

  // --- HTML5 Drag & Drop Transfers ---
  handleDragStart(e, item) {
    if (!this.selectedIds.has(item.path)) {
      this.selectedIds.clear();
      this.selectedIds.add(item.path);
      this.updateSelections();
    }
    e.dataTransfer.effectAllowed = "copyMove";
    const dragImage = document.createElement("div");
    dragImage.className = "ofm-drag-image";
    dragImage.style.cssText = "position:fixed;left:-200px;top:-200px;width:48px;height:48px;display:grid;place-items:center;border-radius:var(--os-radius-md);background:var(--os-surface-overlay);color:var(--os-accent);font-size:calc(var(--os-text-base) * 2);box-shadow:0 8px 24px rgba(0,0,0,.25);pointer-events:none";
    dragImage.innerHTML = `<i class="bi bi-${item.isDir ? "folder-fill" : "file-earmark-fill"}"></i>`;
    document.body.appendChild(dragImage);
    e.dataTransfer.setDragImage(dragImage, 24, 24);
    setTimeout(() => dragImage.remove(), 0);
    const paths = Array.from(this.selectedIds);
    e.dataTransfer.setData("text/uri-list", toUriList(paths));
    e.dataTransfer.setData("application/x-appmage-file-list", JSON.stringify(paths));
    e.dataTransfer.setData("text/plain", paths.join("\n"));
    localStorage.setItem("appmage.desktop.pending-file-drag", JSON.stringify({ paths, timestamp: Date.now() }));
  }

  dropMode(e, sources, target) {
    const mounts = (this.app.sidebar?.cloudDrives || []).map(drive => drive.mountPath);
    return dropMode({ sources, target, mounts, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey });
  }

  handleDragOver(e, target = this.app.currentPath) {
    if (!e.dataTransfer.types.includes("text/uri-list")) return;
    e.stopPropagation();
    // The page may not read what is dragged before the drop; Files notes its own drags.
    let dragged = [];
    try {
      const noted = JSON.parse(localStorage.getItem("appmage.desktop.pending-file-drag") || "null");
      if (Date.now() - noted?.timestamp < 30_000) dragged = noted.paths || [];
    } catch { /* another program's drag */ }
    if (dragged.includes(target)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = target === this.app.sidebar?.trashPath ? "move" : this.dropMode(e, dragged, target);
  }

  async handleDrop(e, target = this.app.currentPath) {
    e.preventDefault();
    e.stopPropagation();
    if (this._isDropping) return;
    this._isDropping = true;
    let title = this.t("Move failed");
    try {
      const dropped = droppedFilePaths(e.dataTransfer); // WebKit keeps file:// addresses in text/uri-list from pages
      if (!dropped.length || dropped.includes(target)) return;
      if (target === this.app.currentPath && this.app.currentTab.readOnly) return;
      if (target === this.app.sidebar?.trashPath) {
        title = this.t("Move to Trash failed");
        await this.trashAll(dropped);
        return;
      }
      const move = this.dropMode(e, dropped, target) === "move";
      if (!move) title = this.t("The copy did not finish");
      const elsewhere = dropped.filter(src => path.dirname(src) !== target);
      const paths = move ? elsewhere : dropped; // a copy into its own folder gets a "(Copy)" name
      if (!paths.length) return;
      const conflicts = await this.destinationConflicts(elsewhere, target);
      if (conflicts.length > 0) {
        const replace = await this.confirmDialog(this.conflictQuestion(conflicts), { title: this.t("File Conflict"), labels: { primary: this.t("Replace"), secondary: this.t("Cancel") } });
        if (!replace) return;
      }
      await this.app.startFileTask("transfer", { paths, targetDirectory: target, move, replacePaths: this.replacePaths(elsewhere, conflicts) }, title);
    } catch (err) {
      this.log.error("Drop failed:", err);
      await this.reportFailure(title, err);
    } finally {
      setTimeout(() => {
        this._isDropping = false;
      }, 500);
    }
  }
  async renderElement() {
    return this.container;
  }
  destroy() {
    this._previews?.destroy();
    this._offFormats?.();
    this._offMenuKey?.();
    if (this._onWindowPointerDown) {
      window.removeEventListener("pointerdown", this._onWindowPointerDown);
    }
    super.destroy();
  }
}
