import { DesktopComponentBase } from "@appmage/app-sdk/component";
import { STALL_MS, downloadState, downloadText, isActiveDownload } from "@appmage/app-sdk/download-status";

/**
 * Slide-out Downloads Drawer component for AppMageOS Web Browser.
 */
export class OsBrowserDownloadsDrawer extends DesktopComponentBase {
  static styles = `
    .oba-downloads-drawer { position: absolute; inset-block-start: 42px; inset-inline-end: 16px; z-index: var(--os-z-modal, 1050); display: none; flex-direction: column; inline-size: 340px; max-block-size: 380px; border: var(--os-border-width, 1px) solid var(--os-border-color); border-radius: var(--os-radius-md, 12px); background: var(--os-surface-overlay, rgba(18, 20, 28, 0.96)); backdrop-filter: var(--os-surface-overlay-blur, blur(24px)) saturate(140%); -webkit-backdrop-filter: var(--os-surface-overlay-blur, blur(24px)) saturate(140%); box-shadow: var(--os-shadow-lg); overflow: hidden; -webkit-app-region: no-drag; }
    .oba-downloads-drawer[data-open="true"] { display: flex; }
    .oba-downloads-header { display: flex; justify-content: space-between; align-items: center; padding: 10px 14px; border-block-end: var(--os-border-width, 1px) solid var(--os-border-color); font-weight: var(--os-weight-semibold, 600); font-size: var(--os-text-sm, 13px); color: var(--os-text-primary); }
    .oba-downloads-list { flex: 1 1 auto; overflow-y: auto; padding: 8px; display: flex; flex-direction: column; gap: 8px; }
    .oba-download-item { display: flex; flex-direction: column; gap: 4px; padding: 8px 10px; border-radius: var(--os-radius-sm, 8px); background: var(--os-surface-2, rgba(255, 255, 255, 0.04)); border: var(--os-border-width, 1px) solid var(--os-border-color, rgba(255, 255, 255, 0.08)); font-size: var(--os-text-xs, 12px); }
    .oba-download-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
    .oba-download-name { font-weight: var(--os-weight-medium, 500); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; color: var(--os-text-primary); }
    .oba-download-actions { display: flex; gap: 6px; }
    .oba-dl-btn { border: 0; background: transparent; color: var(--os-accent, #6366f1); font-size: var(--os-text-2xs, 11px); font-weight: var(--os-button-weight); cursor: pointer; padding: 0; text-decoration: none; }
    .oba-dl-btn:hover { text-decoration: underline; color: var(--os-text-primary); }
    .oba-download-bar { block-size: 5px; border-radius: var(--os-radius-pill, 9999px); background: var(--os-surface-3, rgba(255, 255, 255, 0.1)); overflow: hidden; margin-block-start: 2px; }
    .oba-download-fill { block-size: 100%; background: var(--os-accent, #6366f1); border-radius: var(--os-radius-pill, 9999px); inline-size: 0%; transition: inline-size var(--os-t-base, var(--os-motion-duration-base) var(--os-motion-easing-standard)); }
    .oba-download-empty { text-align: center; color: var(--os-text-muted); padding: 24px 8px; font-size: var(--os-text-xs, 12px); }
  `;

  constructor(config = {}) {
    super(config);
    this.bus = config.bus;
    this.profileStorage = config.profileStorage;
    // Persisted across restarts (same pattern as bookmarks/preferences) --
    // previously this list was purely in-memory and reset to empty on every
    // reload/restart, so there was no real "downloads history" at all, only
    // whatever happened to download in the current session. Not persisted
    // in incognito, matching how incognito already skips bookmarks/session
    // persistence elsewhere in this file.
    this.downloads = config.incognito ? [] : this._loadPersisted();
    this.applyStyles("OsBrowserDownloadsDrawer-style", this.constructor.styles);
  }

  _loadPersisted() {
    try { return JSON.parse(this.profileStorage.getItem("appmage.browser.downloads") || "[]"); } catch { return []; }
  }

  _persist() {
    if (this.config?.incognito) return;
    try { this.profileStorage.setItem("appmage.browser.downloads", JSON.stringify(this.downloads.slice(0, 200))); } catch (error) {
      // The list on the screen is right; only after a restart it is the older one.
      this.log.warn("The Downloads list was not saved", { message: error?.message });
    }
  }

  async render() {
    this.container = this.el("div", "oba-downloads-drawer");
    this.header = this.el("div", "oba-downloads-header");
    const title = this.el("span", "", this.t("Downloads"));
    const clearBtn = this.button("btn btn-sm p-0 text-muted", '<i class="bi bi-trash"></i>', () => {
      this.clearAll();
      this.renderDownloads();
    });
    clearBtn.title = this.t("Clear completed");
    this.header.append(title, clearBtn);

    this.list = this.el("div", "oba-downloads-list");
    this.container.append(this.header, this.list);

    this.renderDownloads();
    this._wireBus();
    return this.container;
  }

  renderDownloads() {
    this.list.innerHTML = "";
    if (!this.downloads.length) {
      this.list.appendChild(this.el("div", "oba-download-empty", this.t("No downloads yet")));
      return;
    }

    for (const dl of this.downloads) {
      const item = this.el("div", "oba-download-item");
      const top = this.el("div", "oba-download-top");
      top.appendChild(this.el("span", "oba-download-name", { name: dl.filename || "file" }));

      const actions = this.el("div", "oba-download-actions");
      if (downloadState(dl) === "completed") {
        const openBtn = this.el("button", "oba-dl-btn", this.t("Open"));
        openBtn.addEventListener("click", () => this.emit("open-file", { path: dl.path }));
        const showBtn = this.el("button", "oba-dl-btn", this.t("Show in Files"));
        showBtn.addEventListener("click", () => this.emit("show-in-files", { path: dl.path }));
        actions.append(openBtn, showBtn);
      } else {
        actions.appendChild(this.el("span", "text-muted", downloadText(dl, (key, vars) => this.t(key, vars))));
      }
      top.appendChild(actions);

      const bar = this.el("div", "oba-download-bar");
      const fill = this.el("div", "oba-download-fill");
      fill.style.inlineSize = `${Math.round((dl.progress || 0) * 100)}%`;
      bar.appendChild(fill);

      item.append(top, bar);
      this.list.appendChild(item);
    }
  }

  toggle(force) {
    const isOpen = this.container.dataset.open === "true";
    const open = force !== undefined ? force : !isOpen;
    this.container.dataset.open = String(open);
  }

  _wireBus() {
    this.bus?.on("download:progress", (download) => this.apply(download));
  }

  /** One native status. The list is stored when a download starts or ends, not on every tick. */
  apply(download) {
    if (!download?.id) return null;
    let item = this.downloads.find(d => d.id === download.id);
    const before = item && downloadState(item);
    if (before === "failed") return item; // Already ended with its own reason (no space, then cancelled).
    if (item) Object.assign(item, download);
    else this.downloads.unshift(item = { ...download });
    item.lastEventAt = Date.now();
    item.stalled = false;
    if (downloadState(item) !== before) this._persist();
    this.renderDownloads();
    return item;
  }

  fail(id, reason, details = {}) {
    return this.apply({ id, ...details, state: "failed", failed: true, reason });
  }

  active() {
    return this.downloads.filter(isActiveDownload);
  }

  /** Marks downloads that get no data for a while. Returns true when a mark changed. */
  markStalled(now = Date.now()) {
    let changed = false;
    for (const item of this.active()) {
      const stalled = now - (item.lastEventAt || 0) >= STALL_MS;
      if (stalled !== Boolean(item.stalled)) { item.stalled = stalled; changed = true; }
    }
    return changed;
  }

  /**
   * Corrects stored downloads that never ended. `known` is what the Browser process reports; a
   * download it does not know was cut off when the Browser closed.
   */
  reconcile(known = []) {
    const byId = new Map(known.map(status => [status.id, status]));
    for (const item of this.active()) {
      if (byId.has(item.id)) this.apply(byId.get(item.id));
      else this.fail(item.id, "interrupted");
    }
  }

  removeDownload(id) {
    this.downloads = this.downloads.filter(d => d.id !== id);
    this._persist();
  }

  /** Clears the list. A running download stays, so it never continues unseen. */
  clearAll() {
    this.downloads = this.active();
    this._persist();
  }
}
