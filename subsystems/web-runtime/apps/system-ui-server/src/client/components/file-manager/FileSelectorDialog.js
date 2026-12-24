import { DesktopComponentBase } from "../DesktopComponentBase.js";
import { path } from "../../helpers/path.js";
import { fieldOwnsKey } from "../../core/TextFieldKeys.js";

export class FileSelectorDialog extends DesktopComponentBase {
  static lastSelectedPath = "~";

  static styles = `
    .ofm-dialog-root {
      display: flex;
      flex-direction: column;
      inline-size: 100%;
      block-size: 100%;
      background: var(--bs-body-bg, #0f0f14);
      border-radius: var(--os-radius-lg, 12px);
      color: var(--bs-body-color, #f8fafc);
      font-family: inherit;
      overflow: hidden;
      border: 1px solid var(--bs-border-color, rgba(255,255,255,0.1));
      box-shadow: var(--os-shadow-lg);
      outline: none;
    }

    /* --- Toolbar (breadcrumb + sort controls) --- */
    .ofm-dialog-toolbar {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 6px 12px;
      background: var(--bs-secondary-bg, rgba(0,0,0,0.2));
      border-block-end: 1px solid var(--bs-border-color-translucent, rgba(255,255,255,0.08));
      flex-shrink: 0;
      min-block-size: 36px;
    }
    .ofm-dialog-nav-btn {
      background: transparent;
      border: 0;
      border-radius: var(--os-radius-sm, 4px);
      color: var(--bs-body-color, #f8fafc);
      inline-size: 26px;
      block-size: 26px;
      display: grid;
      place-items: center;
      cursor: pointer;
      flex-shrink: 0;
      font-size: var(--os-text-sm);
    }
    .ofm-dialog-nav-btn:hover { background: var(--os-hover-bg, rgba(255,255,255,0.06)); }
    .ofm-dialog-nav-btn:disabled { opacity: 0.35; cursor: default; }
    .ofm-dialog-breadcrumb {
      display: flex;
      align-items: center;
      gap: 2px;
      flex: 1 1 auto;
      min-inline-size: 0;
      overflow: hidden;
      flex-wrap: nowrap;
    }
    .ofm-dialog-crumb {
      background: transparent;
      border: 0;
      border-radius: var(--os-radius-sm, 4px);
      color: var(--bs-secondary-color, #94a3b8);
      font-size: var(--os-text-xs, 12px);
      padding: 2px 6px;
      cursor: pointer;
      white-space: nowrap;
      max-inline-size: 140px;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .ofm-dialog-crumb:hover { background: var(--os-hover-bg); color: var(--bs-body-color); }
    .ofm-dialog-crumb:last-child { color: var(--bs-body-color); font-weight: 500; cursor: default; }
    .ofm-dialog-crumb-sep {
      color: var(--bs-border-color, rgba(255,255,255,0.2));
      font-size: calc(var(--os-text-base) * 0.714);
      flex-shrink: 0;
    }

    /* --- Main workspace (sidebar + list) --- */
    .ofm-dialog-workspace {
      flex: 1 1 auto;
      display: flex;
      min-block-size: 0;
    }

    .ofm-dialog-sidebar {
      flex: 0 0 clamp(150px, 24%, 220px);
      gap: var(--os-sidebar-gap);
      border-inline-end: 1px solid var(--bs-border-color-translucent, rgba(255,255,255,0.1));
      overflow-y: auto;
    }
    .ofm-dialog-sidebar-item {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    /* --- List Panel --- */
    .ofm-dialog-browser-pane {
      flex: 1 1 auto;
      display: flex;
      flex-direction: column;
      min-inline-size: 0;
    }

    /* Column header row */
    .ofm-dialog-list-header {
      display: grid;
      grid-template-columns: 20px minmax(0, 1fr) 80px 100px;
      gap: 0;
      padding: 0 12px;
      border-block-end: 1px solid var(--bs-border-color-translucent, rgba(255,255,255,0.08));
      background: var(--bs-secondary-bg, rgba(0,0,0,0.1));
      flex-shrink: 0;
    }
    .ofm-dialog-col-btn {
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 5px 4px;
      background: transparent;
      border: 0;
      color: var(--bs-secondary-color, #94a3b8);
      font-size: var(--os-text-2xs);
      font-weight: var(--os-button-weight);
      text-transform: uppercase;
      letter-spacing: 0.05em;
      cursor: pointer;
      user-select: none;
      white-space: nowrap;
    }
    .ofm-dialog-col-btn:first-child { cursor: default; }
    .ofm-dialog-col-btn:hover { color: var(--bs-body-color); }
    .ofm-dialog-col-btn[data-sort="asc"]::after { content: " ↑"; font-size: calc(var(--os-text-base) * 0.643); }
    .ofm-dialog-col-btn[data-sort="desc"]::after { content: " ↓"; font-size: calc(var(--os-text-base) * 0.643); }

    /* File list */
    .ofm-dialog-browser-list {
      flex: 1 1 auto;
      overflow-y: auto;
      padding: 4px 0;
    }
    .ofm-dialog-browser-list:empty::after {
      content: "No files";
      display: block;
      padding: 24px;
      text-align: center;
      color: var(--bs-secondary-color);
      font-size: var(--os-text-xs);
    }

    /* File row */
    .ofm-browser-item {
      display: grid;
      grid-template-columns: 20px minmax(0, 1fr) 80px 100px;
      gap: 0;
      align-items: center;
      padding: 3px 12px;
      cursor: pointer;
      border: 1px solid transparent;
      border-radius: 0;
      user-select: none;
      transition: background var(--os-t-fast, var(--os-motion-duration-fast));
    }
    .ofm-browser-item:hover { background: color-mix(in srgb, var(--os-text-primary) 4%, transparent); }
    .ofm-browser-item[data-selected="true"] {
      background: color-mix(in srgb, var(--os-accent) 14%, transparent);
      border-color: transparent;
    }
    .ofm-browser-item[data-selected="true"]:hover {
      background: color-mix(in srgb, var(--os-accent) 20%, transparent);
    }
    .ofm-item-icon {
      font-size: var(--os-text-base);
      color: var(--os-text-muted);
      display: flex;
      align-items: center;
    }
    .ofm-item-icon[data-folder="true"] { color: var(--os-warning); }
    .ofm-browser-item[data-selected="true"] .ofm-item-icon:not([data-folder="true"]) {
      color: var(--bs-primary, #6366f1);
    }
    .ofm-item-name {
      font-size: var(--os-text-sm);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      padding-inline-end: 8px;
    }
    .ofm-item-type {
      font-size: var(--os-text-2xs);
      color: var(--bs-secondary-color, #64748b);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .ofm-item-size {
      font-size: var(--os-text-2xs);
      color: var(--bs-secondary-color, #64748b);
      text-align: end;
    }

    /* Footer */
    .ofm-dialog-footer {
      padding: 10px 14px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      background: var(--bs-secondary-bg, rgba(0,0,0,0.15));
      border-block-start: 1px solid var(--bs-border-color-translucent, rgba(255,255,255,0.1));
      flex-shrink: 0;
    }
    .ofm-dialog-input-row {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .ofm-dialog-input-label {
      font-size: var(--os-text-xs, 12px);
      color: var(--bs-secondary-color, #94a3b8);
      flex: 0 0 72px;
      font-weight: 500;
    }
    .ofm-dialog-input {
      flex: 1 1 auto;
      background: var(--bs-tertiary-bg, rgba(0,0,0,0.3));
      border: 1px solid var(--bs-border-color, rgba(255,255,255,0.15));
      border-radius: var(--os-field-radius);
      padding: 5px 10px;
      color: var(--bs-body-color, #f8fafc);
      font-size: var(--os-field-size);
      outline: none;
      transition: border-color var(--os-t-fast, var(--os-motion-duration-fast));
    }
    .ofm-dialog-input:focus { border-color: var(--bs-primary, #6366f1); }
    .ofm-dialog-filter { flex:1 1 auto;min-inline-size:0;background:var(--bs-tertiary-bg,rgba(0,0,0,.3));border:1px solid var(--bs-border-color,rgba(255,255,255,.15));border-radius:var(--os-radius-sm,6px);padding:5px 9px;color:var(--bs-body-color,#f8fafc);font-size:var(--os-text-xs,12px);outline:none }
    .ofm-dialog-filter:focus { border-color:var(--bs-primary,#6366f1) }
    .ofm-dialog-buttons {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
    }
    .ofm-dialog-btn {
      padding: 6px 18px;
      border: 0;
      border-radius: var(--os-button-radius);
      font-size: var(--os-text-xs, 12px);
      font-weight: var(--os-button-weight);
      cursor: pointer;
      transition: background var(--os-t-fast, var(--os-motion-duration-fast));
    }
    .ofm-dialog-btn-primary { background: var(--bs-primary, #6366f1); color: var(--os-on-color); }
    .ofm-dialog-btn-primary:hover { filter: brightness(1.1); }
    .ofm-dialog-btn-secondary { background: color-mix(in srgb, var(--os-text-primary) 8%, transparent); color: var(--bs-body-color, #f8fafc); }
    .ofm-dialog-btn-secondary:hover { background: color-mix(in srgb, var(--os-text-primary) 13%, transparent); }
    .ofm-dialog-selection-error { color: var(--bs-danger, #ef4444); font-size: var(--os-text-xs); line-height: 1.35; }
  `;

  constructor(config = {}) {
    super(config);
    this.mode = config.mode || "open-file"; // open-file | open-folder | save-file
    const configuredGroups = Array.isArray(config.filterGroups) ? config.filterGroups : [];
    const legacyFilters = Array.isArray(config.filters) ? config.filters : [];
    this.filterGroups = configuredGroups.length
      ? configuredGroups.map((group, index) => ({ label:String(group?.label || `File type ${index + 1}`), patterns:(Array.isArray(group?.patterns) ? group.patterns : []).map(String) })).filter(group => group.patterns.length)
      : (legacyFilters.length ? [{ label:String(config.filterLabel || "Supported files"), patterns:legacyFilters.map(String) }] : []);
    this.allowAllFiles = config.allowAllFiles !== false;
    if (this.allowAllFiles || !this.filterGroups.length) this.filterGroups.push({ label:"All files", patterns:["*"] });
    this.activeFilterIndex = Math.max(0, Math.min(Number(config.defaultFilterIndex) || 0, this.filterGroups.length - 1));
    this.filters = this.filterGroups[this.activeFilterIndex]?.patterns || ["*"];
    this.multiSelect = config.multiSelect || false;
    this.onSelect = config.onSelect || (() => {});
    this.onCancel = config.onCancel || (() => {});

    let startPath = "~";
    let initialSelectedName = "";
    if (config.path) {
      if (config.path.includes(".") && !config.path.endsWith("/")) {
        startPath = path.dirname(config.path);
        initialSelectedName = path.basename(config.path);
      } else {
        startPath = config.path;
      }
    } else {
      startPath = FileSelectorDialog.lastSelectedPath || "~";
    }

    this.currentPath = startPath;
    this._history = [this.currentPath];
    this._historyIndex = 0;

    this.items = [];
    this.pickerPlaces = null;
    this.selectedItem = initialSelectedName ? {
      name: initialSelectedName,
      path: path.join(startPath, initialSelectedName),
      isDir: false
    } : null;
    this.selectedItems = new Map(this.selectedItem ? [[this.selectedItem.path, this.selectedItem]] : []);
    this.container = null;

    // Sort state
    this._sortBy = "name";    // "name" | "type" | "size"
    this._sortAsc = true;

    this.applyStyles("FileSelectorDialog-style", this.constructor.styles);
  }

  /** Select one file by its place in the list (keyboard), and give its row focus. */
  selectIndex(index) {
    if (!this.items.length) return;
    const at = Math.max(0, Math.min(this.items.length - 1, index));
    const item = this.items[at];
    this.selectedItem = item;
    if (this.multiSelect) this.selectedItems = new Map([[item.path, item]]);
    if (this.nameInput && !item.isDir) this.nameInput.value = item.name;
    const rows = [...(this.container?.querySelectorAll(".ofm-browser-item") || [])];
    rows.forEach((row, i) => { row.setAttribute("data-selected", String(i === at)); row.setAttribute("aria-selected", String(i === at)); row.tabIndex = i === at ? 0 : -1; });
    rows[at]?.focus();
    rows[at]?.scrollIntoView?.({ block: "nearest" });
  }

  /** Quick Look on the selected file, with the folder's other files a press of an arrow away. */
  async quickLook() {
    const index = this.items.findIndex(item => item.path === this.selectedItem?.path);
    if (index < 0) return null;
    return this.rpc("DesktopWindowRpc.openTransientSurface", {
      component: "quick_look", lane: "stacked", placement: "center",
      behavior: { keyboard: "exclusive", dismissOnEscape: true, dismissOnOutsideClick: true, dismissOnFocusLoss: true },
      props: { items: this.items.map(({ path, name, isDir, size }) => ({ path, name, isDir: Boolean(isDir), size: Number(size) || 0 })), index }
    });
  }

  async initialize() {
    this.container = this.el("div", "ofm-dialog-root");
    this.container.tabIndex = 0;

    this.handleKeyDown = (e) => {
      if (fieldOwnsKey(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.onCancel();
      } else if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        this.confirmSelection();
      } else if (e.key === "Backspace" && e.altKey) {
        e.preventDefault();
        this._navigateBack();
      } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !e.target?.closest?.("input, textarea, select")) {
        // The keyboard moves through the files, as in Files
        e.preventDefault();
        const at = this.items.findIndex(item => item.path === this.selectedItem?.path);
        this.selectIndex(at < 0 ? 0 : at + (e.key === "ArrowDown" ? 1 : -1));
      } else if (e.key === " " && this.selectedItem && !e.target?.closest?.("input, textarea, select, button")) {
        // Space previews the selected file above the picker, which stays open underneath
        e.preventDefault();
        void this.quickLook().catch(error => this.log.warn("Quick Look did not open", error?.message));
      }
    };
    this.container.addEventListener("keydown", this.handleKeyDown);

    await Promise.all([this.loadPickerPlaces(), this.updateBrowser()]);
    await super.initialize();

    setTimeout(() => {
      if (this.nameInput) {
        this.nameInput.focus();
        this.nameInput.select();
      }
    }, 50);
  }

  async loadPickerPlaces() {
    try {
      this.pickerPlaces = await this.rpc("FileManagerRpc.getPickerPlaces", {});
      if (this.container) this.render();
    } catch (error) {
      this.log.warn("Could not load mounted places for file picker:", error);
    }
  }

  async updateBrowser(pushHistory = false) {
    if (pushHistory) {
      // Trim forward history, push new entry
      this._history = this._history.slice(0, this._historyIndex + 1);
      this._history.push(this.currentPath);
      this._historyIndex = this._history.length - 1;
    }
    try {
      const res = await this.rpc("FileManagerRpc.listDirectory", { directoryPath: this.currentPath });
      this.items = res.files || [];
      if ((this.mode === "open-file" || this.mode === "save-file") && this.filters.length > 0) {
        this.items = this.items.filter(f => f.isDir || this.matchesFilters(f.name));
      }
      this.render();
    } catch (err) {
      this.log.error("Dialog listing failed:", err);
    }
  }

  matchesFilters(name) {
    const lower=String(name).toLowerCase();
    return this.filters.some(raw=>{
      const filter=String(raw).toLowerCase().trim();
      if(filter==="*"||filter==="*.*")return true;
      if(filter.startsWith(".")&&!filter.includes("*"))return lower.endsWith(filter);
      const expression=filter.replace(/[.+^${}()|[\]\\]/g,"\\$&").replace(/\*\*/g,"§§").replace(/\*/g,"[^/]*").replace(/\?/g,"[^/]").replace(/§§/g,".*");
      return new RegExp(`^${expression}$`,"i").test(name);
    });
  }

  /** Sort items in-place based on current sort state */
  sortItems() {
    this.items.sort((a, b) => {
      // Directories always first
      if (a.isDir && !b.isDir) return -1;
      if (!a.isDir && b.isDir) return 1;

      let va, vb;
      if (this._sortBy === "name") {
        va = (a.name || "").toLowerCase();
        vb = (b.name || "").toLowerCase();
      } else if (this._sortBy === "type") {
        va = a.isDir ? "" : (a.name.split(".").pop() || "").toLowerCase();
        vb = b.isDir ? "" : (b.name.split(".").pop() || "").toLowerCase();
      } else if (this._sortBy === "size") {
        va = Number(a.size) || 0;
        vb = Number(b.size) || 0;
      } else {
        va = (a.name || "").toLowerCase();
        vb = (b.name || "").toLowerCase();
      }

      if (va < vb) return this._sortAsc ? -1 : 1;
      if (va > vb) return this._sortAsc ? 1 : -1;
      return 0;
    });
  }

  formatSize(bytes, isDir) {
    if (isDir) return "";
    if (!bytes) return "—";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  formatType(item) {
    if (item.isDir) return "Folder";
    const ext = item.name.split(".").pop();
    if (!ext || ext === item.name) return "File";
    return ext.toUpperCase();
  }

  /** Build breadcrumb segments from currentPath */
  buildCrumbs() {
    const parts = this.currentPath.replace(/\/$/, "").split("/").filter(Boolean);
    const crumbs = [{ label: "Root", path: "/" }];
    let accum = "";
    for (const part of parts) {
      accum += "/" + part;
      const label = part === "appmage" && accum.startsWith("/home/") ? "Home" : part;
      crumbs.push({ label, path: accum });
    }
    return crumbs;
  }

  _navigate(p) {
    this.currentPath = p;
    FileSelectorDialog.lastSelectedPath = p;
    this.selectedItem = null;
    if (this.nameInput) this.nameInput.value = "";
    this.updateBrowser(true);
  }

  _navigateBack() {
    if (this._historyIndex <= 0) return;
    this._historyIndex--;
    this.currentPath = this._history[this._historyIndex];
    FileSelectorDialog.lastSelectedPath = this.currentPath;
    this.selectedItem = null;
    this.updateBrowser(false);
  }

  _navigateForward() {
    if (this._historyIndex >= this._history.length - 1) return;
    this._historyIndex++;
    this.currentPath = this._history[this._historyIndex];
    FileSelectorDialog.lastSelectedPath = this.currentPath;
    this.selectedItem = null;
    this.updateBrowser(false);
  }

  _setSort(col) {
    if (this._sortBy === col) {
      this._sortAsc = !this._sortAsc;
    } else {
      this._sortBy = col;
      this._sortAsc = true;
    }
    this.render();
  }

  render() {
    this.container.replaceChildren();
    this.sortItems();

    // --- Toolbar (Back / Forward / Breadcrumb) ---
    const toolbar = this.el("div", "ofm-dialog-toolbar");

    const backBtn = this.button("ofm-dialog-nav-btn", '<i class="bi bi-arrow-left"></i>', () => this._navigateBack());
    backBtn.title = (globalThis.translationManager?.t("Back (Alt+Backspace)") ?? "Back (Alt+Backspace)");
    backBtn.disabled = this._historyIndex <= 0;

    const fwdBtn = this.button("ofm-dialog-nav-btn", '<i class="bi bi-arrow-right"></i>', () => this._navigateForward());
    fwdBtn.title = (globalThis.translationManager?.t("Forward") ?? "Forward");
    fwdBtn.disabled = this._historyIndex >= this._history.length - 1;

    const upBtn = this.button("ofm-dialog-nav-btn", '<i class="bi bi-arrow-up"></i>', () => {
      const parent = path.dirname(this.currentPath);
      if (parent && parent !== this.currentPath) this._navigate(parent);
    });
    upBtn.title = (globalThis.translationManager?.t("Parent folder") ?? "Parent folder");

    toolbar.append(backBtn, fwdBtn, upBtn);

    // Breadcrumb
    const bc = this.el("div", "ofm-dialog-breadcrumb");
    const crumbs = this.buildCrumbs();
    crumbs.forEach((crumb, i) => {
      if (i > 0) {
        const sep = this.el("span", "ofm-dialog-crumb-sep", "/");
        bc.appendChild(sep);
      }
      const btn = this.button("ofm-dialog-crumb", this.escapeHtml(crumb.label), () => {
        if (i < crumbs.length - 1) this._navigate(crumb.path);
      });
      bc.appendChild(btn);
    });
    toolbar.appendChild(bc);
    this.container.appendChild(toolbar);

    // --- Main workspace ---
    const workspace = this.el("div", "ofm-dialog-workspace");

    // Sidebar shortcuts
    const sidebar = this.el("div", "os-sidebar ofm-dialog-sidebar");
    const sidebarLabel = this.el("div", "os-sidebar-heading ofm-dialog-sidebar-label", "Places");
    sidebar.appendChild(sidebarLabel);

    const fallbackShortcuts = [
      { label: "Home", path: "~", icon: "house-fill" },
      { label: "Desktop", path: "~/Desktop", icon: "display" },
      { label: "Documents", path: "~/Documents", icon: "file-earmark-text" },
      { label: "Downloads", path: "~/Downloads", icon: "download" },
      { label: "Pictures", path: "~/Pictures", icon: "image" },
      { label: "Videos", path: "~/Videos", icon: "camera-video" },
      { label: "Music", path: "~/Music", icon: "music-note-beamed" },
      { label: "Root", path: "/", icon: "hdd" },
    ];

    const sections = this.pickerPlaces ? [
      { label:"Places", items:this.pickerPlaces.places || [] },
      { label:"Cloud Drives", items:this.pickerPlaces.cloudDrives || [] },
      { label:"Mounted Drives", items:this.pickerPlaces.mountedDrives || [] }
    ] : [{ label:"Places", items:fallbackShortcuts }];

    sidebar.replaceChildren();
    for (const section of sections) {
      if (!section.items.length) continue;
      const label = this.el("div", "os-sidebar-heading ofm-dialog-sidebar-label", this.t(section.label));
      sidebar.appendChild(label);
      for (const sh of section.items) {
        const btn = this.button("os-sidebar-item ofm-dialog-sidebar-item", "", () => {
          if (sh.available !== false) this._navigate(sh.path);
        });
        const icon = this.el("i", `bi bi-${sh.icon}`);
        btn.append(icon, this.el("span", "", this.t(sh.label)));
        btn.disabled = sh.available === false;
        btn.title = sh.available === false ? this.t("Drive is currently unavailable") : sh.path;
        btn.setAttribute("data-active", String(this.currentPath === sh.path));
        btn.dataset.kind = sh.kind || "place";
        sidebar.appendChild(btn);
      }
    }
    workspace.appendChild(sidebar);

    // Browser Panel
    const browserPane = this.el("div", "ofm-dialog-browser-pane");

    // Column header
    const header = this.el("div", "ofm-dialog-list-header");
    const iconCol = this.el("div", "ofm-dialog-col-btn"); // no sort on icon col
    iconCol.innerHTML = "";
    const nameCol = this.button("ofm-dialog-col-btn", "Name", () => this._setSort("name"));
    if (this._sortBy === "name") nameCol.dataset.sort = this._sortAsc ? "asc" : "desc";
    const typeCol = this.button("ofm-dialog-col-btn", "Type", () => this._setSort("type"));
    if (this._sortBy === "type") typeCol.dataset.sort = this._sortAsc ? "asc" : "desc";
    const sizeCol = this.button("ofm-dialog-col-btn", "Size", () => this._setSort("size"));
    sizeCol.style.justifyContent = "flex-end";
    if (this._sortBy === "size") sizeCol.dataset.sort = this._sortAsc ? "asc" : "desc";
    header.append(iconCol, nameCol, typeCol, sizeCol);
    browserPane.appendChild(header);

    // File list
    const list = this.el("div", "ofm-dialog-browser-list");
    list.setAttribute("role", "listbox");
    if (this.multiSelect) list.setAttribute("aria-multiselectable", "true");

    for (const item of this.items) {
      const row = this.el("div", "ofm-browser-item");
      const selected = this.multiSelect ? this.selectedItems.has(item.path) : this.selectedItem?.path === item.path;
      row.setAttribute("data-selected", String(selected));
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(selected));
      row.tabIndex = selected ? 0 : -1;

      const iconEl = this.el("i", `bi ${item.isDir ? "bi-folder-fill" : this._fileIcon(item.name)} ofm-item-icon`);
      if (item.isDir) iconEl.dataset.folder = "true";

      const nameEl = this.el("span", "ofm-item-name", item.name);
      const typeEl = this.el("span", "ofm-item-type", this.formatType(item));
      const sizeEl = this.el("span", "ofm-item-size", this.formatSize(item.size, item.isDir));

      row.append(iconEl, nameEl, typeEl, sizeEl);

      row.addEventListener("click", (event) => {
        if(this.multiSelect){
          if(!event.ctrlKey&&!event.metaKey&&!event.shiftKey)this.selectedItems.clear();
          this.selectedItems.has(item.path)?this.selectedItems.delete(item.path):this.selectedItems.set(item.path,item);
          this.selectedItem=item;this.render();return;
        }
        list.querySelectorAll(".ofm-browser-item").forEach(r => { r.setAttribute("data-selected", "false"); r.setAttribute("aria-selected", "false"); r.tabIndex = -1; });this.selectedItem = item;row.setAttribute("data-selected", "true");row.setAttribute("aria-selected", "true");row.tabIndex = 0;
        if (this.nameInput && !item.isDir) {
          this.nameInput.value = item.name;
          this.nameInput.focus();
        }
      });

      row.addEventListener("dblclick", () => {
        if (item.isDir) {
          this._navigate(item.path);
        } else {
          this.confirmSelection();
        }
      });

      list.appendChild(row);
    }

    if (this.items.length === 0) {
      const empty = this.el("div", "");
      empty.style.cssText = "padding:24px;text-align:center;color:var(--bs-secondary-color);font-size:var(--os-text-xs)";
      empty.textContent = (globalThis.translationManager?.t("Empty folder") ?? "Empty folder");
      list.appendChild(empty);
    }

    browserPane.appendChild(list);
    workspace.appendChild(browserPane);
    this.container.appendChild(workspace);

    // --- Footer ---
    const footer = this.el("div", "ofm-dialog-footer");

    if (this.selectionError) {
      const error = this.el("div", "ofm-dialog-selection-error", this.selectionError);
      error.setAttribute("role", "alert");
      footer.appendChild(error);
    }

    const inputRow = this.el("div", "ofm-dialog-input-row");
    const inputLabel = this.el("span", "ofm-dialog-input-label",
      this.mode === "save-file" ? this.t("Save As:") : this.t("Selection:"));
    this.nameInput = this.el("input", "ofm-dialog-input");
    this.nameInput.type = "text";
    this.nameInput.value = this.selectedItem ? this.selectedItem.name : "";
    this.nameInput.placeholder = this.mode === "open-folder"
      ? this.t("Select a folder")
      : this.t("Enter filename");
    this.nameInput.readOnly = this.mode !== "save-file";
    // Keep keydown working even when focused in input
    this.nameInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); this.confirmSelection(); }
      else if (e.key === "Escape") { e.preventDefault(); this.onCancel(); }
    });
    inputRow.append(inputLabel, this.nameInput);
    footer.appendChild(inputRow);

    if (this.mode !== "open-folder" && this.filterGroups.length) {
      const filterRow = this.el("label", "ofm-dialog-input-row");
      const filterLabel = this.el("span", "ofm-dialog-input-label", this.t("File type:"));
      const filterSelect = this.el("select", "ofm-dialog-filter");
      this.filterGroups.forEach((group, index) => {
        const option = this.el("option", "", `${this.t(group.label)} (${group.patterns.join(", ")})`);
        option.value = String(index);
        option.selected = index === this.activeFilterIndex;
        filterSelect.append(option);
      });
      filterSelect.onchange = () => {
        this.activeFilterIndex = Number(filterSelect.value) || 0;
        this.filters = this.filterGroups[this.activeFilterIndex]?.patterns || ["*"];
        this.selectedItem = null;
        this.selectedItems.clear();
        void this.updateBrowser(false);
      };
      filterRow.append(filterLabel, filterSelect);
      footer.append(filterRow);
    }

    const btnRow = this.el("div", "ofm-dialog-buttons");
    const okLabel = this.mode === "save-file" ? this.t("Save") : (this.mode === "open-folder" ? this.t("Select Folder") : this.t("Open"));
    const okBtn = this.button("ofm-dialog-btn ofm-dialog-btn-primary", okLabel, () => this.confirmSelection());
    const cancelBtn = this.button("ofm-dialog-btn ofm-dialog-btn-secondary", this.t("Cancel"), () => this.onCancel());
    btnRow.append(cancelBtn, okBtn);
    footer.appendChild(btnRow);
    this.container.appendChild(footer);

    // Re-focus the input after re-render to keep keyboard capture
    setTimeout(() => {
      if (this.nameInput) {
        this.nameInput.focus();
        if (this.nameInput.value) this.nameInput.select();
      }
    }, 20);

    return this.container;
  }

  _fileIcon(name) {
    const ext = (name.split(".").pop() || "").toLowerCase();
    const iconMap = {
      pdf: "bi-file-earmark-pdf", doc: "bi-file-earmark-word", docx: "bi-file-earmark-word",
      xls: "bi-file-earmark-excel", xlsx: "bi-file-earmark-excel",
      ppt: "bi-file-earmark-ppt", pptx: "bi-file-earmark-ppt",
      txt: "bi-file-earmark-text", md: "bi-file-earmark-text",
      js: "bi-file-earmark-code", ts: "bi-file-earmark-code",
      html: "bi-file-earmark-code", css: "bi-file-earmark-code",
      json: "bi-file-earmark-code", xml: "bi-file-earmark-code",
      py: "bi-file-earmark-code", rs: "bi-file-earmark-code",
      sh: "bi-file-earmark-code", yaml: "bi-file-earmark-code",
      zip: "bi-file-earmark-zip", tar: "bi-file-earmark-zip",
      gz: "bi-file-earmark-zip", bz2: "bi-file-earmark-zip", zst: "bi-file-earmark-zip",
      png: "bi-file-earmark-image", jpg: "bi-file-earmark-image",
      jpeg: "bi-file-earmark-image", gif: "bi-file-earmark-image",
      svg: "bi-file-earmark-image", webp: "bi-file-earmark-image",
      mp4: "bi-file-earmark-play", mkv: "bi-file-earmark-play",
      webm: "bi-file-earmark-play", avi: "bi-file-earmark-play",
      mp3: "bi-file-earmark-music", flac: "bi-file-earmark-music",
      ogg: "bi-file-earmark-music", wav: "bi-file-earmark-music",
    };
    return iconMap[ext] || "bi-file-earmark";
  }

  async confirmSelection() {
    let candidates = [];
    if(this.multiSelect){
      const items=[...this.selectedItems.values()].filter(item=>this.mode==="open-folder"?item.isDir:!item.isDir);
      if(!items.length&&this.mode==="open-folder")items.push({path:this.currentPath,name:path.basename(this.currentPath),isDir:true});
      if(!items.length)return;
      candidates=items.map(item=>item.path);
      return this.finishValidatedSelection(candidates);
    }
    if (this.mode === "open-folder") {
      // Single click chooses a folder; double click remains the navigation
      // gesture. This avoids the old ambiguity where Select Folder navigated.
      candidates=[this.selectedItem?.isDir ? this.selectedItem.path : this.currentPath];
      return this.finishValidatedSelection(candidates);
    }

    if (this.selectedItem?.isDir) {
      this._navigate(this.selectedItem.path);
      return;
    }

    const customName = this.nameInput ? this.nameInput.value.trim() : "";
    if (this.mode === "save-file") {
      if (!customName) return;
      return this.finishValidatedSelection([path.join(this.currentPath, customName)]);
    } else if (this.selectedItem) {
      return this.finishValidatedSelection([this.selectedItem.path]);
    }
  }

  async finishValidatedSelection(paths) {
    try {
      const validated=await this.rpc("FileManagerRpc.validatePickerSelection",{mode:this.mode,paths});
      FileSelectorDialog.lastSelectedPath=this.currentPath;
      this.onSelect({path:validated.path,paths:validated.paths,items:validated.paths.map(selectedPath=>({path:selectedPath,isDir:this.mode==="open-folder"}))});
    } catch(error) {
      this.selectionError=error?.message||this.t("That selection is not available.");
      this.render();
    }
  }

  async renderElement() {
    return this.container;
  }
}
