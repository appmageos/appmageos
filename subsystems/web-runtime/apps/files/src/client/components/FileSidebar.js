import { DesktopComponentBase } from "@appmage/app-sdk";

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
    .ofm-sidebar-eject-btn:hover {
      background: var(--os-sidebar-item-hover-bg);
      color: var(--os-sidebar-item-color);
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
    await super.initialize();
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

  /** Places the path bar and tabs name instead of their real path: Home and each Cloud Drive. */
  placeRoots() {
    const home = this.shortcuts.find(p => p.labelKey === "Home")?.path;
    return [
      ...(home && home.startsWith("/") ? [{ path: home, label: this.t("Home"), icon: "house" }] : []),
      ...this.cloudDrives.filter(d => d.mountPath).map(d => ({ path: d.mountPath, label: d.label || "Cloud Drive", icon: "cloud" }))
    ];
  }

  /** Fills in the places, cloud drives and removable media as each answers. */
  loadPlaces() {
    const redraw = () => { this.render(); this.updateActiveItems(); this.app?.breadcrumbs?.render?.(); this.app?.updateTabs?.(); };
    const places = this.rpc("FileManagerRpc.getUserDirectories").then(dirs => {
      this.shortcuts = this.placesFrom(dirs || {});
      redraw();
    }, () => {});
    const devices = Promise.all([
      this.rpc("StorageRpc.listDrives").catch(() => []),
      this.rpc("DiskRpc.inventory").catch(() => ({}))
    ]).then(([drives, diskInv]) => {
      this.cloudDrives = Array.isArray(drives) ? drives.filter(d => d.enabled) : [];
      this.removableMedia = (diskInv?.devices || []).filter(d => (d.removable || d.hotplug) && d.mountpoints?.length > 0);
      if (this.cloudDrives.length || this.removableMedia.length) redraw();
    }, error => this.log.warn("Files sidebar: drives did not load", { error: error?.message }));
    return Promise.all([places, devices]);
  }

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
        const label = this.el("span", "", drive.label || "Cloud Drive");
        itemBtn.append(icon, label);
        itemBtn.dataset.path = drive.mountPath;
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

      for (const media of this.removableMedia) {
        const mountPath = media.mountpoints[0] || "/media";
        const itemWrapper = this.el("div", "ofm-sidebar-item-wrapper", "");

        const itemBtn = this.button("os-sidebar-item ofm-sidebar-item", "", () => {
          this.app.navigateTo(mountPath);
        });
        const icon = this.el("i", "bi bi-usb-drive text-success");
        const label = this.el("span", "", media.filesystem?.label || media.name || "USB Drive");
        itemBtn.append(icon, label);
        itemBtn.dataset.path = mountPath;
        itemBtn.title = label.textContent; // the full name when it is ellipsized

        const ejectBtn = this.button("ofm-sidebar-eject-btn", '<i class="bi bi-eject-fill"></i>', async (e) => {
          e.stopPropagation();
          try {
            await this.rpc("DiskRpc.removable", { deviceId: media.deviceId, inventoryGeneration: 1, action: "eject" });
            itemWrapper.remove();
          } catch (err) {
            this.log.error("Failed to eject:", err);
          }
        });
        ejectBtn.title = this.t("Safe Eject");
        ejectBtn.setAttribute("aria-label", `${this.t("Safe Eject")} ${label.textContent}`);

        itemWrapper.append(itemBtn, ejectBtn);
        remSection.appendChild(itemWrapper);
      }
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

