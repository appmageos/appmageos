import { DesktopComponentBase } from "@appmage/app-sdk";
import { mediaName, mediaReason, mediaStateText } from "@appmage/app-sdk/tasks";
import { acceptDrops } from "../filesDrop.js";

export class FileSidebar extends DesktopComponentBase {
  // The places sidebar is the shared UI kit (.os-sidebar*, framework-base.css): fonts, sizes, rows
  // and states come from --os-sidebar-* tokens. Only what is particular to Files stays here.
  static styles = `
    .ofm-sidebar {
      inline-size: 100%;
      block-size: 100%;
    }
    .ofm-sidebar-item-wrapper {
      display: flex;
      align-items: center;
      gap: 2px;
      min-inline-size: 0;
    }
    .ofm-sidebar-item-wrapper > .ofm-sidebar-item {
      flex: 1 1 auto;
    }
    .ofm-sidebar-eject-btn {
      flex: 0 0 auto;
      background: transparent;
      border: 0;
      color: var(--os-sidebar-item-icon-color);
      padding: var(--os-space-1) var(--os-space-2);
      cursor: pointer;
      border-radius: var(--os-button-radius);
    }
    .ofm-sidebar-eject-btn:hover:not(:disabled) {
      background: var(--os-sidebar-item-hover-bg);
      color: var(--os-sidebar-item-color);
    }
    .ofm-sidebar-eject-btn:active:not(:disabled) { transform: scale(0.94); }
    .ofm-sidebar-eject-btn:disabled { cursor: default; }
    .ofm-sidebar-note {
      margin: 0;
      padding: 0 var(--os-space-2) var(--os-space-1);
      font-size: var(--os-text-xs);
      color: var(--bs-secondary-color);
      overflow-wrap: anywhere;
    }
  `;

  constructor(config) {
    super(config);
    this.app = config.app;
    this.container = null;
    this.activePath = "";
    this.shortcuts = [];
    this.cloudDrives = [];
    this.removableMedia = [];
    this.applyStyles("FileSidebar-style", this.constructor.styles);
  }

  async initialize() {
    this.container = this.el("aside", "os-sidebar ofm-sidebar");
    // The places draw at once with the standard folders; the real folder paths, cloud
    // drives and removable media fill in when their calls answer. Waiting for all three (the
    // disk inventory is the slow one) held the whole Files window's first paint.
    this.shortcuts = this.placesFrom({});
    this.render();
    this.loaded = this.loadPlaces();
    this._socket = this.app?.appClient?.rpcClient?.socket;
    this._onMedia = list => this.setMedia(list);
    this._socket?.on?.("removable-media-changed", this._onMedia);
    await super.initialize();
  }

  destroy() {
    this._socket?.off?.("removable-media-changed", this._onMedia);
    return super.destroy?.();
  }

  /** The disks that are plugged in, whenever something about them changed. */
  setMedia(list) {
    const folders = disks => disks.flatMap(disk => disk.volumes.map(volume => volume.path)).filter(Boolean);
    const before = folders(this.removableMedia);
    this.removableMedia = Array.isArray(list) ? list : [];
    const now = new Set(folders(this.removableMedia));
    this.render();
    const gone = before.filter(folder => !now.has(folder));
    if (gone.length) this.app?.leaveFolders?.(gone);
  }

  placesFrom(dirs) {
    return [
      { labelKey: "Home", path: dirs.home || "~", icon: "house" },
      { labelKey: "Desktop", path: dirs.desktop || "~/Desktop", icon: "display" },
      { labelKey: "Documents", path: dirs.documents || "~/Documents", icon: "file-earmark-text" },
      { labelKey: "Downloads", path: dirs.downloads || "~/Downloads", icon: "download" },
      { labelKey: "Pictures", path: dirs.pictures || "~/Pictures", icon: "image" },
      { labelKey: "Music", path: dirs.music || "~/Music", icon: "music-note-beamed" },
      { labelKey: "Videos", path: dirs.videos || "~/Videos", icon: "film" },
      { labelKey: "Trash", path: dirs.trash || "~/.local/share/Trash/files", icon: "trash" }
    ];
  }

  /** Places the path bar and tabs name instead of their real path: Home, the Trash and each Cloud Drive. */
  placeRoots() {
    const home = this.shortcuts.find(p => p.labelKey === "Home")?.path;
    return [
      ...(home && home.startsWith("/") ? [{ path: home, label: this.t("Home"), icon: "house" }] : []),
      ...(this.trashPath?.startsWith("/") ? [{ path: this.trashPath, label: this.t("Trash"), icon: "trash" }] : []),
      ...this.cloudDrives.filter(d => d.mountPath).map(d => ({ path: d.mountPath, label: d.label || this.t("Cloud Drive"), icon: "cloud" }))
    ];
  }

  /** Fills in the places, cloud drives and removable media as each answers. */
  loadPlaces() {
    const redraw = () => { this.render(); this.updateActiveItems(); this.app?.breadcrumbs?.render?.(); this.app?.updateTabs?.(); };
    const places = this.rpc("FileManagerRpc.getUserDirectories").then(dirs => {
      this.shortcuts = this.placesFrom(dirs || {});
      redraw();
    }, () => {});
    const cloud = this.rpc("StorageRpc.listDrives").then(drives => {
      this.cloudDrives = Array.isArray(drives) ? drives.filter(d => d.enabled) : [];
      if (this.cloudDrives.length) redraw();
    }, () => {});
    const disks = this.rpc("RemovableMediaRpc.list").then(list => { if (list?.length) this.setMedia(list); },
      error => this.log.warn("Files sidebar: plugged-in disks did not load", { error: error?.message }));
    return Promise.all([places, cloud, disks]);
  }

  /** The Trash's folder: what is dropped there is trashed, not moved. */
  get trashPath() { return this.shortcuts?.find(item => item.labelKey === "Trash")?.path || null; }

  setActivePath(path) {
    this.activePath = path;
    this.updateActiveItems();
  }

  render() {
    this.container.replaceChildren();

    // Favorites / Places section
    const favSection = this.el("section", "os-sidebar-section ofm-sidebar-section");
    const favTitle = this.el("div", "os-sidebar-heading ofm-sidebar-title", this.t("Places"));
    favTitle.setAttribute("data-i18n", "Places");
    favSection.appendChild(favTitle);

    for (const shortcut of this.shortcuts) {
      const itemBtn = this.button("os-sidebar-item ofm-sidebar-item", "", () => {
        this.app.navigateTo(shortcut.path);
      });
      
      const icon = this.el("i", `bi bi-${shortcut.icon}`);
      const label = this.el("span", "", this.t(shortcut.labelKey));
      label.setAttribute("data-i18n", shortcut.labelKey);
      
      itemBtn.append(icon, label);
      itemBtn.dataset.path = shortcut.path;
      acceptDrops(itemBtn, shortcut.path, () => this.app.browser);
      itemBtn.title = label.textContent; // the full name when it is ellipsized
      favSection.appendChild(itemBtn);
    }
    this.container.appendChild(favSection);

    // Cloud Drives Section
    if (this.cloudDrives.length > 0) {
      const cloudSection = this.el("section", "os-sidebar-section ofm-sidebar-section");
      const cloudTitle = this.el("div", "os-sidebar-heading ofm-sidebar-title", this.t("Cloud Drives"));
      cloudSection.appendChild(cloudTitle);

      for (const drive of this.cloudDrives) {
        const itemBtn = this.button("os-sidebar-item ofm-sidebar-item", "", () => {
          this.app.navigateTo(drive.mountPath);
        });
        const icon = this.el("i", drive.serviceState === "active" ? "bi bi-cloud-check text-primary" : "bi bi-cloud-slash text-warning");
        const label = this.el("span", "", drive.label || this.t("Cloud Drive"));
        itemBtn.append(icon, label);
        itemBtn.dataset.path = drive.mountPath;
        acceptDrops(itemBtn, drive.mountPath, () => this.app.browser);
        itemBtn.title = label.textContent; // the full name when it is ellipsized
        cloudSection.appendChild(itemBtn);
      }
      this.container.appendChild(cloudSection);
    }

    // Removable Media Section with Eject Button
    if (this.removableMedia.length > 0) {
      const remSection = this.el("section", "os-sidebar-section ofm-sidebar-section");
      const remTitle = this.el("div", "os-sidebar-heading ofm-sidebar-title", this.t("Removable Media"));
      remSection.appendChild(remTitle);

      for (const disk of this.removableMedia) this.renderDisk(remSection, disk);
      this.container.appendChild(remSection);
    }

    // Bookmarks Section
    const bookSection = this.el("section", "os-sidebar-section ofm-sidebar-section");
    const bookTitle = this.el("div", "os-sidebar-heading ofm-sidebar-title", this.t("Bookmarks"));
    bookTitle.setAttribute("data-i18n", "Bookmarks");
    bookSection.appendChild(bookTitle);

    const defaultBookmarks = [
      { label: "Root File System", path: "/", icon: "hdd" },
      { label: "Mounts", path: "/mnt", icon: "server" }
    ];

    for (const book of defaultBookmarks) {
      const itemBtn = this.button("os-sidebar-item ofm-sidebar-item", "", () => {
        this.app.navigateTo(book.path);
      });
      const icon = this.el("i", `bi bi-${book.icon}`);
      const label = this.el("span", "", this.t(book.label));
      label.setAttribute("data-i18n", book.label);
      itemBtn.append(icon, label);
      itemBtn.dataset.path = book.path;
      itemBtn.title = label.textContent; // the full name when it is ellipsized
      bookSection.appendChild(itemBtn);
    }
    this.container.appendChild(bookSection);

    this.updateActiveItems();
    return this.container;
  }

  /** One row for each volume of a disk, one Eject for the whole disk, and a line that says what it is doing. */
  renderDisk(section, disk) {
    const t = (key, params) => this.t(key, params);
    const busy = ["opening", "writing"].includes(disk.state);
    disk.volumes.forEach((volume, index) => {
      const row = this.el("div", "ofm-sidebar-item-wrapper", "");
      const name = mediaName(t, volume.name ? volume : disk);
      const item = this.button("os-sidebar-item ofm-sidebar-item", "", () => volume.path ? this.app.navigateTo(volume.path) : this.app.useDisk("open", { ...disk, id: volume.id, name: volume.name || disk.name }));
      const icon = this.el("i", volume.problem ? "bi bi-exclamation-triangle" : disk.state === "ejected" ? "bi bi-check-circle" : "bi bi-usb-drive");
      item.append(icon, this.el("span", "", name));
      if (volume.path) { item.dataset.path = volume.path; acceptDrops(item, volume.path, () => this.app.browser); }
      item.disabled = busy;
      item.title = name; // the full name when it is ellipsized
      row.append(item);
      if (index === 0 && disk.state !== "ejected") {
        const eject = this.button("ofm-sidebar-eject-btn", busy ? '<i class="bi bi-arrow-repeat spin"></i>' : '<i class="bi bi-eject-fill"></i>', event => {
          event.stopPropagation();
          eject.disabled = true;
          void Promise.resolve(this.app.useDisk("eject", disk)).finally(() => { eject.disabled = false; });
        });
        eject.disabled = busy;
        eject.title = this.t("Safe Eject");
        eject.setAttribute("aria-label", `${this.t("Safe Eject")} ${mediaName(t, disk)}`);
        row.append(eject);
      }
      section.append(row);
      if (volume.problem) section.append(this.el("p", "ofm-sidebar-note", mediaReason(t, volume.problem)));
    });
    const state = mediaStateText(t, disk);
    if (state) {
      const note = this.el("p", "ofm-sidebar-note", state);
      note.setAttribute("role", "status");
      section.append(note);
    }
  }

  updateActiveItems() {
    if (!this.container) return;
    const items = this.container.querySelectorAll(".ofm-sidebar-item");
    for (const item of items) {
      const itemPath = item.dataset.path;
      item.setAttribute("data-active", String(this.activePath === itemPath));
    }
  }

  async renderElement() {
    return this.container;
  }
}

