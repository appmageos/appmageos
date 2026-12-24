import { DesktopComponentBase, path, fileTypes, fieldOwnsKey } from "@appmage/app-sdk";
import { openQuickLook } from "../QuickLookOpen.js";
import { overlayBus } from "@appmage/app-sdk/hosting";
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
    .ofm-tree-expander {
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
  sortItems() {
    if (!this.items || this.items.length === 0) return;
    this.items.sort((a, b) => {
      // Directories are always grouped first
      if (a.isDir && !b.isDir) return -1;
      if (!a.isDir && b.isDir) return 1;
      let valA, valB;
      if (this.sortBy === "name") {
        valA = (a.name || "").toLowerCase();
        valB = (b.name || "").toLowerCase();
      } else if (this.sortBy === "size") {
        valA = Number(a.size) || 0;
        valB = Number(b.size) || 0;
      } else if (this.sortBy === "type") {
        valA = this.getFileTypeDesc(a.name).toLowerCase();
        valB = this.getFileTypeDesc(b.name).toLowerCase();
      } else if (this.sortBy === "date") {
        valA = Number(a.mtime) || 0;
        valB = Number(b.mtime) || 0;
      } else {
        valA = (a.name || "").toLowerCase();
        valB = (b.name || "").toLowerCase();
      }
      if (valA < valB) return this.sortOrder === "asc" ? -1 : 1;
      if (valA > valB) return this.sortOrder === "asc" ? 1 : -1;
      return 0;
    });
  }
  render() {
    this.sortItems();
    this.container.replaceChildren();
    if (this.items.length === 0) {
      const empty = this.el("div", "ofm-empty-state");
      empty.append(
        this.el("i", "bi bi-folder2-open"),
        this.el("span", "", this.t("No files found"))
      );
      this.container.appendChild(empty);
      return this.container;
    }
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
      if (item.isSymlink) {
        const badge = this.el("i", "bi bi-arrow-up-right-circle-fill ofm-symlink-badge");
        iconWrap.appendChild(badge);
      } else if (item.isDir && this.isPathSynced(item.path)) {
        const badge = this.el("i", "bi bi-cloud-check-fill ofm-sync-badge");
        badge.title = this.t("Cloud Synchronized");
        iconWrap.appendChild(badge);
      }
      const label = this.el("span", "ofm-item-name", item.name);
      card.append(iconWrap, label);
      // Event listeners
      card.addEventListener("click", (e) => this.handleItemClick(e, index));
      card.addEventListener("dblclick", () => this.handleItemDoubleClick(item));
      card.addEventListener("contextmenu", (e) => this.handleContextMenu(e, item));
      card.addEventListener("dragstart", (e) => this.handleDragStart(e, item));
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
      if (item.isSymlink) {
        const badge = this.el("i", "bi bi-arrow-up-right-circle-fill ofm-symlink-badge-list");
        iconWrap.appendChild(badge);
      } else if (item.isDir && this.isPathSynced(item.path)) {
        const badge = this.el("i", "bi bi-cloud-check-fill ofm-sync-badge-list");
        badge.title = this.t("Cloud Synchronized");
        iconWrap.appendChild(badge);
      }
      const nameText = item.isSymlink ? `${item.name} -> ${item.symlinkTarget || ""}` : item.name;
      const name = this.el("span", "", nameText);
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
      table.appendChild(row);
    });
    this.container.appendChild(table);
    this.updateSelections();
  }
  renderTreeView() {
    const tree = this.el("div", "ofm-browser-tree");
    this.items.forEach((item, index) => {
      const node = this.el("div", "ofm-tree-node");
      const row = this.el("div", "ofm-tree-item");
      row.dataset.path = item.path;
      row.dataset.index = index;
      // Expand arrow for folders
      const arrow = this.el("span", "ofm-tree-expander");
      if (item.isDir) arrow.innerHTML = '<i class="bi bi-chevron-right"></i>';
      const iconInfo = this.getFileIconInfo(item);
      const iconWrap = this.el("div", "ofm-icon-wrapper");
      const icon = this.el("i", `bi ${iconInfo.icon} ofm-list-icon ${iconInfo.colorClass}`);
      iconWrap.appendChild(icon);
      if (item.isSymlink) {
        const badge = this.el("i", "bi bi-arrow-up-right-circle-fill ofm-symlink-badge-list");
        iconWrap.appendChild(badge);
      } else if (item.isDir && this.isPathSynced(item.path)) {
        const badge = this.el("i", "bi bi-cloud-check-fill ofm-sync-badge-list");
        badge.title = this.t("Cloud Synchronized");
        iconWrap.appendChild(badge);
      }
      const nameText = item.isSymlink ? `${item.name} -> ${item.symlinkTarget || ""}` : item.name;
      const label = this.el("span", "", nameText);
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
  formatBytes(bytes) {
    if (bytes === 0) return "0 B";
    const k = 1024;
    const sizes = ["B", "KB", "MB", "GB"];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
  }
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
    const elements = this.container.querySelectorAll(".ofm-browser-item, .ofm-list-item, .ofm-tree-item");
    let cutPaths = new Set();
    try {
      const clipRaw = localStorage.getItem("appmage.files.clipboard");
      if (clipRaw) {
        const clip = JSON.parse(clipRaw);
        if (clip.mode === "cut" && Array.isArray(clip.paths)) {
          cutPaths = new Set(clip.paths);
        }
      }
    } catch (e) {
      this.log.error("Error reading clipboard for styling:", e);
    }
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
        });
      }
    }
  }
  // --- Context Menu & Operations ---
  handleContainerContextMenu(e) {
    if (e.target.closest(".ofm-browser-item, .ofm-list-item, .ofm-tree-item, .ofm-list-header")) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    this.container.focus();
    const readOnly = Boolean(this.app.currentTab.readOnly);
    const hasClipboard = Boolean(localStorage.getItem("appmage.files.clipboard"));
    const isTrash = this.app.currentPath.includes(".local/share/Trash/files");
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
        { label: this.t("Refresh"), icon: "arrow-clockwise", action: "folder_refresh", _fn: () => this.app.refreshWorkspace() }
      ];
    }
    this._pendingContextMenuActions = new Map();
    for (const menuItem of menuModel) {
      if (menuItem._fn) this._pendingContextMenuActions.set(menuItem.action, menuItem._fn);
    }
    this._setupContextMenuClickListener();
    const serializableItems = menuModel.map(({ _fn, ...rest }) => rest);
    this.rpc("DesktopWindowRpc.requestContextMenu", {
      type: "folder",
      x: e.screenX,
      y: e.screenY,
      appId: "org.appmage.Files",
      items: serializableItems
    }).catch(() => {});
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
          this.log.error("Failed to create folder:", err);
          teardown();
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
          this.log.error("Failed to create file:", err);
          teardown();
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
    const hasClipboard = Boolean(localStorage.getItem("appmage.files.clipboard"));
    const isTrash = this.app.currentPath.includes(".local/share/Trash/files");
    let menuModel;
    if (isTrash) {
      menuModel = [
        { label: this.t("Open"), icon: "arrow-up-right-square", action: "file_open", _fn: () => this.handleItemDoubleClick(item) },
        { type: "separator" },
        { label: this.t("Restore"), icon: "arrow-counterclockwise", action: "file_restore", _fn: () => this.restoreSelected() },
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
          _fn: () => this.rpc("FileManagerRpc.extractArchive", { archivePath: item.path, targetPath: this.app.currentPath })
        });
      } else {
        menuModel.push({
          label: this.t("Compress to ZIP"),
          icon: "file-earmark-zip",
          disabled: readOnly,
          action: "file_compress",
          _fn: () => this.rpc("FileManagerRpc.compressPaths", {
            paths: Array.from(this.selectedIds),
            archivePath: path.join(this.app.currentPath, `${item.name}.zip`),
            format: "zip"
          })
        });
      }
    }
    // Register actions locally — JS functions cannot cross the socket boundary,
    // so we store them in a Map keyed by `action` string and execute on click event.
    this._pendingContextMenuActions = new Map();
    for (const menuItem of menuModel) {
      if (menuItem._fn) this._pendingContextMenuActions.set(menuItem.action, menuItem._fn);
      if (Array.isArray(menuItem.children)) {
        for (const child of menuItem.children) {
          if (child._fn) this._pendingContextMenuActions.set(child.action, child._fn);
        }
      }
    }
    // Register a one-time socket listener to receive the click action
    this._setupContextMenuClickListener();
    // Strip non-serializable _fn before sending over RPC
    const serializableItems = menuModel.map(({ _fn, ...rest }) => ({
      ...rest,
      children: Array.isArray(rest.children) ? rest.children.map(({ _fn: _cf, ...cr }) => cr) : undefined
    }));
    // Trigger frame context menu emission
    this.rpc("DesktopWindowRpc.requestContextMenu", {
      type: "file",
      x: e.screenX,
      y: e.screenY,
      appId: "org.appmage.Files",
      items: serializableItems
    }).catch(() => {});
  }
  _setupContextMenuClickListener() {
    const handleAction = (data) => {
      const actionId = data?.action;
      if (!actionId || !this._pendingContextMenuActions) return;
      const now = Date.now();
      const clickId = data?.clickId || `${actionId}-${now}`;
      if (this._lastHandledClickId === clickId || (this._lastHandledAction === actionId && now - (this._lastHandledActionTime || 0) < 600)) {
        return;
      }
      this._lastHandledClickId = clickId;
      this._lastHandledAction = actionId;
      this._lastHandledActionTime = now;
      const fn = this._pendingContextMenuActions.get(actionId);
      this._pendingContextMenuActions = null;
      if (typeof fn === "function") {
        fn();
      }
    };
    if (this._contextMenuClickHandler) {
      const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
      if (socket) socket.off("desktop-context-menu-click", this._contextMenuClickHandler);
      this._offMenuAction?.();
      if (this._contextMenuCustomHandler) window.removeEventListener("desktop-context-menu-click", this._contextMenuCustomHandler);
    }
    this._contextMenuClickHandler = (data) => handleAction(data);
    this._contextMenuCustomHandler = (e) => handleAction(e.detail);
    const socket = this.appClient?.socket || this.appClient?.rpcClient?.socket || (typeof window !== "undefined" ? (window.appClient?.socket || window.appClient?.rpcClient?.socket) : null);
    if (socket) {
      socket.on("desktop-context-menu-click", this._contextMenuClickHandler);
    }
    this._offMenuAction = overlayBus().onMenuAction(this._contextMenuClickHandler);
    window.addEventListener("desktop-context-menu-click", this._contextMenuCustomHandler);
  }
  async openDefaultAssociationDialog(mimeType, apps) {
    const dialog = window.AppMageDialog;
    if (!dialog) return;
    const choices = apps.map(a => `${a.name} (${a.id})`);
    const selection = await dialog.choice(
      this.t("Select the default application for MIME type: ") + mimeType,
      choices,
      { title: this.t("Set Default File Association") }
    );
    if (selection !== null) {
      const selectedApp = apps[selection];
      await this.rpc("DesktopAppRegistryRpc.setFileAssociation", { mimeType, appId: selectedApp.id });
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

  // --- Keyboard Shortcuts & Operations ---
  handleKeyDown(e) {
    if (fieldOwnsKey(e)) return;
    const readOnly = Boolean(this.app.currentTab.readOnly);
    if (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "ArrowLeft" || e.key === "ArrowRight") {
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
      } else if (key === "a") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        this.selectedIds.clear();
        this.items.forEach(i => this.selectedIds.add(i.path));
        const selected = [...this.items];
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
    this.app.handleSelectionChanged(this.items.filter(entry => this.selectedIds.has(entry.path)));
    this.updateSelections();
  }
  async deleteSelected() {
    if (this.selectedIds.size === 0) return;
    const confirm = await this.destructiveDialog(this.t("Are you sure you want to permanently delete these ")+this.selectedIds.size+this.t(" items? This action cannot be undone."),{title:this.t("Delete permanently"),labels:{primary:this.t("Delete"),secondary:this.t("Cancel")}});
    if (confirm) {
      // The dialog above is the human confirmation; the command guards protected folders and confirms the deletion.
      try {
        const paths = Array.from(this.selectedIds);
        for (let index = 0; index < paths.length; index += 50) await this.app.execute("files.entry.delete", { paths: paths.slice(index, index + 50) });
        this.selectedIds.clear();
      } catch (err) {
        this.log.error("Failed to delete paths:", err);
        await this.reportFailure(this.t("Delete failed"), err);
      }
    }
  }
  async trashSelected() {
    if (this.selectedIds.size === 0) return;
    try {
      const paths = Array.from(this.selectedIds);
      for (let index = 0; index < paths.length; index += 50) await this.app.execute("files.entry.trash", { paths: paths.slice(index, index + 50) });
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
  setClipboard(mode) {
    if (this.selectedIds.size === 0) return;
    localStorage.setItem("appmage.files.clipboard", JSON.stringify({
      mode,
      paths: Array.from(this.selectedIds)
    }));
    this.app.refreshMenu();
    this.updateSelections();
  }
  async pasteClipboard() {
    if (this._isPasting) return;
    this._isPasting = true;
    const clipRaw = localStorage.getItem("appmage.files.clipboard");
    if (!clipRaw) {
      this._isPasting = false;
      return;
    }
    try {
      const clip = JSON.parse(clipRaw);
      if (!Array.isArray(clip.paths) || clip.paths.length === 0) {
        this._isPasting = false;
        return;
      }
      const isMove = clip.mode === "cut";
      const validSources = clip.paths.filter(src => {
        const dest = path.join(this.app.currentPath, path.basename(src));
        return src !== dest || !isMove;
      });
      if (validSources.length === 0) {
        this._isPasting = false;
        return;
      }
      // usage B1: the question names every entry that would be replaced, hidden ones included. In the same folder a
      // copy is duplicated as " (Copy)" without asking, so it never conflicts.
      const checked = validSources.filter(src => isMove || path.dirname(src) !== this.app.currentPath);
      const conflicts = await this.destinationConflicts(checked);
      if (conflicts.length > 0) {
        const confirmed = await this.confirmDialog(this.conflictQuestion(conflicts),{title:this.t("File Conflict"),labels:{primary:this.t("Replace"),secondary:this.t("Cancel")}});
        if (!confirmed) {
          this._isPasting = false;
          return;
        }
      }
      // The conflict dialog above is the human decision: only the entries it named are sent with "replace"; every other
      // entry keeps "refuse", so a name that appears meanwhile is never replaced (usage B1).
      for (const batch of this.transferBatches(validSources, checked, conflicts)) {
        await this.app.execute("files.entry.transfer", { paths: batch.paths, targetDirectory: this.app.currentPath, move: isMove, onConflict: batch.onConflict });
      }
      if (isMove) {
        localStorage.removeItem("appmage.files.clipboard");
      }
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
  async destinationConflicts(sources) {
    if (!sources.length) return [];
    const listing = await this.rpc("FileManagerRpc.listDirectory", { directoryPath: this.app.currentPath, showHidden: true });
    if (!Array.isArray(listing?.files)) throw new Error(this.t("The destination folder could not be read"));
    const existing = new Set(listing.files.map(item => item.name));
    return [...new Set(sources.map(src => path.basename(src)).filter(name => existing.has(name)))];
  }

  /** Batches of at most 50: the confirmed conflicting entries with "replace", everything else with "refuse". */
  transferBatches(sources, checked, confirmedNames) {
    const named = new Set(confirmedNames);
    const replacing = new Set(checked.filter(src => named.has(path.basename(src))));
    const batches = [];
    for (const [onConflict, list] of [["refuse", sources.filter(src => !replacing.has(src))], ["replace", sources.filter(src => replacing.has(src))]]) {
      for (let index = 0; index < list.length; index += 50) batches.push({ paths: list.slice(index, index + 50), onConflict });
    }
    return batches;
  }

  /** The replace question names each entry (the first five, then "and N more"). */
  conflictQuestion(names) {
    if (names.length === 1) return this.t("\"{name}\" already exists in this folder. Do you want to replace it?", { name: names[0] });
    const shown = names.slice(0, 5).map(name => `"${name}"`).join(", ");
    const list = names.length > 5 ? this.t("{names} and {count} more", { names: shown, count: names.length - 5 }) : shown;
    return this.t("{count} items already exist in this folder: {names}. Do you want to replace them?", { count: names.length, names: list });
  }

  /** usage B2/B3: every failed file operation is shown; a partial result says how many succeeded. */
  async reportFailure(title, err) {
    const partial = err?.partial;
    let message = err?.message || this.t("The operation failed");
    if (partial?.operation === "trash") message = this.t("Moved {done} of {total} items to the Trash. \"{name}\" could not be moved ({code}).", partial);
    else if (partial?.operation === "restore") message = this.t("Restored {done} of {total} items. \"{name}\" could not be restored ({code}).", partial);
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
    const uris = Array.from(this.selectedIds).map(p => `file://${p}`);
    e.dataTransfer.setData("text/uri-list", uris.join("\n"));
    e.dataTransfer.setData("application/x-appmage-file-list", JSON.stringify(Array.from(this.selectedIds)));
    e.dataTransfer.setData("text/plain", Array.from(this.selectedIds).join("\n"));
    localStorage.setItem("appmage.desktop.pending-file-drag", JSON.stringify({ paths: Array.from(this.selectedIds), timestamp: Date.now() }));
  }
  handleDragOver(e) {
    if (e.dataTransfer.types.includes("text/uri-list")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
    }
  }
  async handleDrop(e) {
    e.preventDefault();
    if (this._isDropping) return;
    this._isDropping = true;
    try {
      const data = e.dataTransfer.getData("text/uri-list");
      if (!data) return;
      const sourcePaths = data.split("\n")
        .map(u => u.trim())
        .filter(u => u.startsWith("file://"))
        .map(u => decodeURIComponent(u.substring(7)));
      if (sourcePaths.length === 0) return;
      const readOnly = Boolean(this.app.currentTab.readOnly);
      if (readOnly) return;
      // Trigger the verified move into the current workspace
      const moving = sourcePaths.filter(src => src !== path.join(this.app.currentPath, path.basename(src)));
      if (moving.length > 0) {
        const conflicts = await this.destinationConflicts(moving);
        if (conflicts.length > 0) {
          const replace = await this.confirmDialog(this.conflictQuestion(conflicts), { title: this.t("File Conflict"), labels: { primary: this.t("Replace"), secondary: this.t("Cancel") } });
          if (!replace) return;
        }
        for (const batch of this.transferBatches(moving, moving, conflicts)) {
          await this.app.execute("files.entry.transfer", { paths: batch.paths, targetDirectory: this.app.currentPath, move: true, onConflict: batch.onConflict });
        }
      }
    } catch (err) {
      this.log.error("Drop failed:", err);
      await this.reportFailure(this.t("Move failed"), err);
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
    this._offMenuAction?.();
    this._offFormats?.();
    if (this._onWindowPointerDown) {
      window.removeEventListener("pointerdown", this._onWindowPointerDown);
    }
    super.destroy();
  }
}
